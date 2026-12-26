// =============================================================================
// Page de réception des documents partagés — /partage (PWA + appli Android)
// -----------------------------------------------------------------------------
// Point d'entrée unique du « partage automatique mobile » (1 geste) :
//   - PWA : le service worker (public/sw.js) a déposé les PDF partagés en
//     IndexedDB ; cette page les relit (shareInbox.ts).
//   - Appli Android : le plugin natif ShareReceiver a copié les PDF dans le
//     cache ; cette page les relit en base64 (shareReceiver.ts).
// Puis envoi automatique via POST /api/share/import (shareService.ts) :
//   - si le consentement permanent est actif (Profil → Imports automatiques),
//     l'envoi démarre tout seul, sans aucun geste ;
//   - sinon, une seule case à cocher + un bouton.
// Les fichiers restent en attente tant que l'envoi n'a pas réussi (reprise
// possible après reconnexion). L'écran de résultat reprend celui du parcours
// « Connecter un assureur » (ConnectInsurerPage.tsx).
// =============================================================================

import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  FileText,
  Loader2,
  RefreshCw,
  Share2,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type { User } from '../types';
import type { ImportResult } from '../services/connectorService';
import { authService } from '../services/authService';
import {
  listPendingFiles,
  removePendingFiles,
  type PendingSharedFile,
} from '../services/shareInbox';
import { importSharedFiles } from '../services/shareService';
import {
  clearNativeSharedFiles,
  getNativePendingShares,
  isNativeShareAvailable,
  onNativeShareReceived,
  readNativeSharedFileAsBlob,
} from '../services/shareReceiver';

const DOC_TYPE_LABELS: Record<string, string> = {
  CP: 'Conditions particulières',
  CG: 'Conditions générales',
  ATTESTATION: 'Attestation',
  AVIS_ECHEANCE: 'Avis d’échéance',
  RELEVE_INFORMATION: 'Relevé d’informations',
  AUTRE: 'Document',
};

/** Traduction des erreurs techniques en langage simple, avec le geste à refaire. */
function friendlyError(e: any): string {
  const msg = String(e?.message || '');
  if (e?.code === 'CONSENT_REQUIRED' || /consent/i.test(msg)) {
    return 'Cochez « J’autorise » ci-dessous pour lancer l’envoi.';
  }
  if (/Seuls les fichiers PDF/i.test(msg)) {
    return 'Seuls les fichiers PDF sont acceptés — partagez vos documents d’assurance en PDF.';
  }
  if (e?.status === 413 || /trop gros|too large/i.test(msg)) {
    return 'Un fichier dépasse 4 Mo — partagez des PDF plus légers.';
  }
  if (e?.status === 403) {
    return 'La fonction est momentanément indisponible. Réessayez dans un instant.';
  }
  return msg || 'L’envoi a échoué. Réessayez.';
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} o`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} Ko`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} Mo`;
}

interface Props {
  user: User;
  /** Après un import réussi : rafraîchir le portefeuille et l'afficher. */
  onDone: () => void;
  onBack: () => void;
}

type Phase = 'loading' | 'empty' | 'ready' | 'uploading' | 'done' | 'error';

export default function ShareReceivePage({ user, onDone, onBack }: Props) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [files, setFiles] = useState<PendingSharedFile[]>([]);
  const [consentGiven, setConsentGiven] = useState(false);
  const [autoConsent, setAutoConsent] = useState<boolean>(user.autoImportConsent || false);
  const [importResult, setImportResult] = useState<ImportResult | null>(null);
  const [error, setError] = useState('');
  const [receivedCount, setReceivedCount] = useState(0);
  const uploadingRef = useRef(false);

  /** Lit les fichiers en attente des deux sources (PWA + natif), sans doublon. */
  const loadPending = async (): Promise<PendingSharedFile[]> => {
    const fromInbox = await listPendingFiles();
    let fromNative: PendingSharedFile[] = [];
    if (isNativeShareAvailable()) {
      const shares = await getNativePendingShares();
      for (const share of shares) {
        try {
          const blob = await readNativeSharedFileAsBlob(share);
          fromNative.push({
            id: `android:${share.id}`,
            name: share.name,
            type: 'application/pdf',
            size: share.size,
            blob,
            receivedAt: share.receivedAt,
            origin: 'android-share',
            nativeId: share.id,
          });
        } catch {
          // Fichier natif illisible : ignoré ici (nettoyé à la prochaine ouverture).
        }
      }
    }
    const seen = new Set<string>();
    return [...fromInbox, ...fromNative].filter((f) => {
      const key = `${f.name}|${f.size}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };

  const startUpload = async (list: PendingSharedFile[], consent: boolean) => {
    if (uploadingRef.current || list.length === 0) return;
    uploadingRef.current = true;
    setPhase('uploading');
    setError('');
    try {
      const formFiles = list.map(
        (f) => new File([f.blob], f.name, { type: 'application/pdf' })
      );
      const source = list.some((f) => f.origin === 'android-share') ? 'android' : 'pwa';
      const result = await importSharedFiles(formFiles, consent, source);
      setImportResult(result);
      // Nettoyage des boîtes de réception (web + natif) — envoi réussi.
      await removePendingFiles(
        list.filter((f) => f.origin === 'pwa-share').map((f) => f.id)
      );
      const nativeIds = list
        .filter((f) => f.nativeId)
        .map((f) => f.nativeId as string);
      if (nativeIds.length > 0) await clearNativeSharedFiles(nativeIds);
      setPhase('done');
    } catch (e: any) {
      // Session expirée : le gestionnaire global d'App.tsx déconnecte et
      // affiche la connexion ; les fichiers restent en attente pour la reprise.
      if (e?.status === 401) {
        window.dispatchEvent(new Event('auth:session-expired'));
        return;
      }
      setError(friendlyError(e));
      setPhase('error');
    } finally {
      uploadingRef.current = false;
    }
  };

  // Chargement initial : fichiers en attente + consentement frais (GET /me —
  // le cache local peut être périmé). Envoi immédiat si l'import automatique
  // est activé.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const params = new URLSearchParams(window.location.search);
      const recus = parseInt(params.get('recus') || '0', 10);
      if (!Number.isNaN(recus) && recus > 0) setReceivedCount(recus);
      if (params.has('recus') || params.has('erreur')) {
        window.history.replaceState(null, '', '/partage');
      }
      const list = await loadPending();
      if (cancelled) return;
      setFiles(list);
      if (list.length === 0) {
        setPhase('empty');
        return;
      }
      const me = await authService.getMe();
      if (cancelled) return;
      const active = me?.autoImportConsent ?? user.autoImportConsent ?? false;
      setAutoConsent(active);
      setPhase('ready');
      if (active) void startUpload(list, true);
    })().catch(() => {
      if (!cancelled) {
        setError('Impossible de lire les documents partagés.');
        setPhase('error');
      }
    });
    return () => {
      cancelled = true;
    };
    // Montage uniquement : la page est l'écran d'arrivée du partage.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Partage reçu pendant que l'appli est déjà ouverte (Android natif).
  useEffect(() => {
    let handle: { remove: () => Promise<void> } | null = null;
    let cancelled = false;
    onNativeShareReceived(async () => {
      if (cancelled) return;
      const list = await loadPending();
      if (cancelled || list.length === 0) return;
      setFiles(list);
      setPhase((p) => (p === 'empty' || p === 'done' ? 'ready' : p));
      const me = await authService.getMe();
      if (!cancelled && me?.autoImportConsent) void startUpload(list, true);
    })
      .then((h) => {
        handle = h;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      void handle?.remove();
    };
    // Montage uniquement.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const contractsFound = importResult
    ? new Set(importResult.imported.map((d) => d.policyId).filter(Boolean)).size
    : 0;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <div className="w-12 h-12 rounded-2xl bg-primary-600 text-white flex items-center justify-center shrink-0">
          <Share2 className="w-6 h-6" />
        </div>
        <div>
          <h2 className="font-black text-xl text-slate-900">Documents partagés</h2>
          <p className="text-sm text-slate-500">Reçus depuis une autre appli, envoyés ici.</p>
        </div>
      </div>

      {/* Chargement */}
      {phase === 'loading' && (
        <div className="bg-white border border-slate-200 rounded-2xl p-8 text-center">
          <Loader2 className="w-8 h-8 mx-auto text-primary-600 animate-spin" />
          <p className="font-bold text-slate-900 mt-3">Récupération de vos documents…</p>
        </div>
      )}

      {/* Aucun fichier en attente */}
      {phase === 'empty' && (
        <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
          <p className="font-bold text-lg text-slate-900 flex items-center gap-2">
            <FileText className="w-6 h-6 shrink-0 text-slate-500" /> Aucun document en attente
          </p>
          <p className="text-base text-slate-700">
            Pour ajouter un contrat en 1 geste : ouvrez votre appli d’assurance
            (MAIF, AXA…), allez dans « Mes documents », puis
            <strong> Partager → BienCouvert</strong> sur le PDF.
          </p>
          <p className="text-sm text-slate-500">
            Astuce : installez BienCouvert sur votre écran d’accueil (Chrome → « Installer
            l’application ») pour qu’il apparaisse dans le menu Partager.
          </p>
          <button
            onClick={onBack}
            className="w-full min-h-[60px] px-5 py-4 bg-gradient-to-r from-primary-600 to-cyan-600 text-white rounded-2xl font-black text-lg active:scale-[0.99] transition-all"
          >
            Retour au portefeuille
          </button>
        </div>
      )}

      {/* Fichiers reçus — consentement puis envoi */}
      {(phase === 'ready' || phase === 'uploading') && (
        <div className="space-y-4">
          {receivedCount > 0 && (
            <p className="text-base text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-2xl px-4 py-3">
              {receivedCount} document{receivedCount > 1 ? 's' : ''} reçu
              {receivedCount > 1 ? 's' : ''} — envoi en cours…
            </p>
          )}
          <ul className="space-y-2">
            {files.map((f) => (
              <li
                key={f.id}
                className="flex items-center gap-2 text-base bg-white border border-slate-200 rounded-xl px-3 py-3"
              >
                <FileText className="w-5 h-5 text-slate-500 shrink-0" />
                <span className="flex-1 truncate">{f.name}</span>
                <span className="text-sm text-slate-400 shrink-0">{formatSize(f.size)}</span>
              </li>
            ))}
          </ul>

          {phase === 'ready' && !autoConsent && (
            <>
              <label className="flex items-start gap-3 text-base bg-white border border-slate-200 rounded-2xl p-4 cursor-pointer min-h-[64px]">
                <input
                  type="checkbox"
                  checked={consentGiven}
                  onChange={(e) => setConsentGiven(e.target.checked)}
                  className="mt-1 w-6 h-6 shrink-0 accent-primary-600"
                />
                <span className="text-slate-700">
                  J’autorise BienCouvert à traiter mes documents partagés pour retrouver
                  mes contrats.
                </span>
              </label>
              <button
                onClick={() => void startUpload(files, true)}
                disabled={files.length === 0 || !consentGiven}
                className="w-full min-h-[60px] px-5 py-4 bg-gradient-to-r from-primary-600 to-cyan-600 text-white rounded-2xl font-black text-lg disabled:opacity-50 active:scale-[0.99] transition-all"
              >
                Envoyer mes documents ({files.length})
              </button>
              {!consentGiven && (
                <p className="text-sm text-slate-500 text-center">
                  Cochez « J’autorise » ci-dessus pour lancer l’envoi.
                </p>
              )}
              <p className="text-sm text-slate-500 text-center">
                Astuce : activez l’import automatique dans Profil → Imports automatiques
                pour ne plus jamais cocher cette case.
              </p>
            </>
          )}
          {phase === 'ready' && autoConsent && (
            <p className="text-base text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-2xl px-4 py-3 flex items-center gap-2">
              <ShieldCheck className="w-5 h-5 shrink-0" />
              Import automatique activé — envoi en cours, sans autre geste.
            </p>
          )}
          {phase === 'uploading' && (
            <div className="bg-white border border-slate-200 rounded-2xl p-5 text-center">
              <Loader2 className="w-8 h-8 mx-auto text-primary-600 animate-spin" />
              <p className="font-bold text-slate-900 mt-3">Envoi et analyse en cours…</p>
              <p className="text-sm text-slate-500 mt-1">
                Cela prend 2 à 3 minutes pour un gros contrat.
              </p>
            </div>
          )}
        </div>
      )}

      {/* Erreur */}
      {phase === 'error' && (
        <div className="bg-amber-50 border border-amber-200 rounded-2xl p-5 space-y-3">
          <p className="font-bold text-lg text-amber-900 flex items-center gap-2">
            <XCircle className="w-6 h-6 shrink-0" /> L’envoi n’a pas abouti
          </p>
          <p className="text-base text-amber-800">{error}</p>
          <p className="text-sm text-amber-800">
            Vos documents sont toujours en attente — rien n’est perdu.
          </p>
          <button
            onClick={() => void startUpload(files, autoConsent || consentGiven)}
            disabled={files.length === 0}
            className="w-full min-h-[60px] px-5 py-4 bg-gradient-to-r from-primary-600 to-cyan-600 text-white rounded-2xl font-black text-lg disabled:opacity-50 active:scale-[0.99] transition-all"
          >
            <span className="inline-flex items-center gap-2">
              <RefreshCw className="w-5 h-5" /> Réessayer
            </span>
          </button>
          <button onClick={onBack} className="w-full text-base text-slate-500 min-h-[44px]">
            ← Retour au portefeuille
          </button>
        </div>
      )}

      {/* Résultat */}
      {phase === 'done' && importResult && (
        <div className="space-y-4">
          {importResult.imported.length === 0 ? (
            <div className="bg-amber-50 border border-amber-200 rounded-2xl p-5 space-y-3">
              <p className="font-bold text-lg text-amber-900 flex items-center gap-2">
                <XCircle className="w-6 h-6 shrink-0" /> Aucun document reconnu
              </p>
              <p className="text-base text-amber-800">
                Vérifie que tes PDF viennent bien de « Mes documents » de ton assureur,
                puis recommence.
              </p>
              {importResult.skipped.map((s) => (
                <p key={s.fileName} className="text-sm text-amber-800">
                  {s.fileName} — {s.reason}
                </p>
              ))}
              <button
                onClick={() => void startUpload(files, autoConsent || consentGiven)}
                disabled={files.length === 0}
                className="w-full min-h-[60px] px-5 py-4 bg-gradient-to-r from-primary-600 to-cyan-600 text-white rounded-2xl font-black text-lg disabled:opacity-50 active:scale-[0.99] transition-all"
              >
                Réessayer
              </button>
            </div>
          ) : (
            <>
              <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-5 text-center">
                <CheckCircle2 className="w-12 h-12 mx-auto text-emerald-600" />
                <p className="font-black text-xl text-emerald-800 mt-2">
                  {contractsFound > 0
                    ? `${contractsFound} contrat${contractsFound > 1 ? 's' : ''} trouvé${contractsFound > 1 ? 's' : ''}`
                    : `${importResult.imported.length} document${importResult.imported.length > 1 ? 's' : ''} chargé${importResult.imported.length > 1 ? 's' : ''}`}
                </p>
                <p className="text-base text-emerald-700 mt-1">Ils sont dans votre portefeuille.</p>
              </div>
              {importResult.imported.map((doc) => (
                <div key={doc.fileName} className="bg-white border border-slate-200 rounded-2xl p-4">
                  <p className="font-bold text-base text-slate-900 truncate">{doc.fileName}</p>
                  <p className="text-sm text-slate-700 mt-0.5">
                    {DOC_TYPE_LABELS[doc.classification.documentType] ?? doc.classification.documentType}
                    {doc.classification.insuranceTypeLabel ? ` — ${doc.classification.insuranceTypeLabel}` : ''}
                    {doc.classification.formula ? ` — ${doc.classification.formula}` : ''}
                  </p>
                  {doc.classification.contractNumber && (
                    <p className="text-slate-500 text-sm">N° de contrat : {doc.classification.contractNumber}</p>
                  )}
                  {doc.alreadyPresent && doc.alreadyPresentKind === 'central_cg' && (
                    <p className="text-emerald-700 text-sm mt-1">Conditions générales déjà dans notre base — rattachée à votre contrat.</p>
                  )}
                  {doc.alreadyPresent && doc.alreadyPresentKind === 'user_cg' && (
                    <p className="text-emerald-700 text-sm mt-1">Document déjà importé — rattaché à votre contrat, sans doublon.</p>
                  )}
                  {doc.classification.confidence < 0.5 && (
                    <p className="text-amber-700 text-sm mt-1">Détection incertaine — vérifiez le contrat dans votre portefeuille.</p>
                  )}
                </div>
              ))}
              {importResult.skipped.length > 0 && (
                <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4">
                  {importResult.skipped.map((s) => (
                    <p key={s.fileName} className="text-sm text-amber-800">
                      {s.fileName} — non importé : {s.reason}
                    </p>
                  ))}
                </div>
              )}
              <p className="text-sm text-slate-500 text-center">
                Vos documents sont en cours d’analyse : les garanties apparaîtront dans chaque contrat.
              </p>
              <button
                onClick={onDone}
                className="w-full min-h-[60px] px-5 py-4 bg-gradient-to-r from-primary-600 to-cyan-600 text-white rounded-2xl font-black text-lg active:scale-[0.99] transition-all"
              >
                <span className="inline-flex items-center gap-2">
                  Voir mon portefeuille <ArrowRight className="w-5 h-5" />
                </span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
