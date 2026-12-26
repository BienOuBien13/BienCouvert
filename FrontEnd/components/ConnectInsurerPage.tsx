// =============================================================================
// Connecter un assureur — onboarding mobile minimal
// -----------------------------------------------------------------------------
// Parcours en 3 étapes maximum, pensé d'abord pour le téléphone : gros boutons
// tactiles, textes courts, retour immédiat à chaque étape, zéro saisie.
//   1. Connecter : choisir son assureur, ouvrir son espace client (l'appli
//      MAIF s'ouvre si elle est installée, sinon le site mobile), se connecter
//      soi-même — BienCouvert ne voit jamais le mot de passe.
//   2. Partager : déposer ses PDF (depuis l'appli MAIF : Mes documents ->
//      Partager -> Fichiers) ou les choisir ici. Une seule case de
//      consentement, un seul bouton pour lancer la détection.
//   3. Valider : « X contrats trouvés », un seul bouton pour voir son
//      portefeuille.
// Les documents sont détectés automatiquement (assureur, type, formule),
// dédupliqués (CG déjà en base, document déjà importé) puis chaque contrat
// détecté est créé (ou retrouvé) directement dans le portefeuille.
// Les erreurs sont expliquées en langage simple, avec le geste à refaire.
// L'extension navigateur (bonus bureau) reste accessible en bas de page.
// Fonctionnalité derrière le feature flag serveur CONNECTORS_ENABLED
// (403 tant que la validation DPO n'est pas obtenue).
// =============================================================================

import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft, Check, CheckCircle2, ExternalLink, FileText, Link2, Lock,
  RefreshCw, ShieldCheck, UploadCloud, XCircle,
} from 'lucide-react';
import {
  getConnector, importConnectorDocuments, listConnectors, listConnections,
  revokeConnection,
} from '../services/connectorService';
import type { ConnectorConnection, ConnectorInfo, ImportResult } from '../services/connectorService';
import ExtensionPairing from './ExtensionPairing';

interface Props {
  onBack: () => void;
  onImported?: () => void;
  /** Ouvre le navigateur intégré (POC, pilote MAIF uniquement). */
  onOpenInAppBrowser?: (code: string) => void;
}

type Step = 'connect' | 'deposit' | 'done';

const STEP_LABELS = ['Connecter', 'Partager', 'Valider'];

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
  const code = String(e?.code || '');
  const msg = String(e?.message || '');
  if (code === 'CONSENT_REQUIRED' || /consent/i.test(msg)) {
    return 'Cochez « J’autorise » pour lancer la détection.';
  }
  if (code === 'CONNECTORS_DISABLED' || e?.status === 403) {
    return 'Cette fonction est en cours de validation — réessaie plus tard.';
  }
  if (/Failed to fetch|NetworkError|network|connexion/i.test(msg)) {
    return 'Connexion perdue — vérifie ta connexion puis réessaie.';
  }
  if (/taille|trop grand|too large|4 ?MB/i.test(msg)) {
    return 'Un fichier est trop lourd (4 Mo max par document).';
  }
  if (msg) return msg;
  return 'Quelque chose n’a pas marché — réessaie.';
}

export default function ConnectInsurerPage({ onBack, onImported, onOpenInAppBrowser }: Props) {
  const [step, setStep] = useState<Step>('connect');
  const [connectors, setConnectors] = useState<ConnectorInfo[]>([]);
  const [selected, setSelected] = useState<ConnectorInfo | null>(null);
  const [connections, setConnections] = useState<ConnectorConnection[]>([]);
  const [files, setFiles] = useState<File[]>([]);
  const [importResult, setImportResult] = useState<ImportResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingList, setLoadingList] = useState(true);
  const [error, setError] = useState('');
  const [disabledFlag, setDisabledFlag] = useState(false);
  const [consentGiven, setConsentGiven] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const stepIndex = step === 'connect' ? 0 : step === 'deposit' ? 1 : 2;

  useEffect(() => {
    (async () => {
      try {
        const data = await listConnectors();
        setConnectors(data.connectors);
      } catch (e: any) {
        if (e?.code === 'CONNECTORS_DISABLED' || e?.status === 403) {
          setDisabledFlag(true);
        } else {
          setError(friendlyError(e));
        }
      } finally {
        setLoadingList(false);
      }
    })();
  }, []);

  const openConnector = async (info: ConnectorInfo) => {
    setError('');
    setSelected(info);
    try {
      const data = await getConnector(info.code);
      setSelected(data);
      const conns = await listConnections(info.code);
      setConnections(conns.connections || []);
    } catch (e: any) {
      setError(friendlyError(e));
    }
  };

  const handleFiles = (list: FileList | null) => {
    if (!list) return;
    const pdfs = Array.from(list).filter((f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name));
    if (pdfs.length < list.length) {
      setError('Seuls les PDF sont acceptés — les autres fichiers ont été ignorés.');
    } else {
      setError('');
    }
    setFiles((prev) => [...prev, ...pdfs].slice(0, 10));
  };

  const handleImport = async () => {
    if (!selected || files.length === 0 || !consentGiven) return;
    setLoading(true);
    setError('');
    try {
      const result = await importConnectorDocuments(selected.code, files, consentGiven);
      setImportResult(result);
      setStep('done');
      onImported?.();
    } catch (e: any) {
      setError(friendlyError(e));
    } finally {
      setLoading(false);
    }
  };

  const handleRevoke = async (connectionId: number) => {
    if (!selected) return;
    try {
      await revokeConnection(selected.code, connectionId);
      setConnections((prev) => prev.filter((c) => c.id !== connectionId));
    } catch (e: any) {
      setError(friendlyError(e));
    }
  };

  const resetSelection = () => {
    setStep('connect');
    setSelected(null);
    setFiles([]);
    setImportResult(null);
    setConsentGiven(false);
  };

  const retryDeposit = () => {
    setImportResult(null);
    setError('');
    setStep('deposit');
  };

  const contractsFound = importResult
    ? new Set(importResult.imported.map((d) => d.policyId).filter(Boolean)).size
    : 0;

  if (loadingList) {
    return (
      <div className="px-4 pt-10 text-center text-slate-500">
        <RefreshCw className="w-8 h-8 mx-auto animate-spin" />
        <p className="mt-3 text-base">Chargement des assureurs…</p>
      </div>
    );
  }

  if (disabledFlag) {
    return (
      <div className="px-4 pt-6 animate-fadeIn">
        <button onClick={onBack} className="flex items-center gap-2 text-base text-slate-500 mb-4 min-h-[44px]">
          <ArrowLeft className="w-5 h-5" /> Retour au portefeuille
        </button>
        <div className="bg-amber-50 border border-amber-200 rounded-2xl p-5">
          <div className="flex items-start gap-3">
            <Lock className="w-6 h-6 text-amber-600 shrink-0" />
            <div>
              <p className="font-bold text-amber-900 text-base">Connexion aux assureurs bientôt disponible</p>
              <p className="text-sm text-amber-800 mt-1">
                Cette fonction est en cours de validation juridique avant son ouverture.
                En attendant, vous pouvez ajouter vos contrats en déposant vos PDF
                depuis la page « Ajouter des contrats ».
              </p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="px-4 pt-6 pb-10 space-y-5 animate-fadeIn max-w-xl mx-auto">
      <button onClick={onBack} className="flex items-center gap-2 text-base text-slate-500 min-h-[44px]">
        <ArrowLeft className="w-5 h-5" /> Retour au portefeuille
      </button>

      <div>
        <h1 className="text-2xl font-black text-slate-900 flex items-center gap-2">
          <Link2 className="w-6 h-6 text-primary-600" /> Connecter un assureur
        </h1>
        <p className="text-base text-slate-600 mt-1">
          3 gestes : tu te connectes chez ton assureur, tu partages tes documents,
          BienCouvert retrouve tes contrats.
        </p>
        <p className="text-sm text-slate-500 mt-2 flex items-start gap-1.5">
          <ShieldCheck className="w-4 h-4 shrink-0 text-emerald-600 mt-0.5" />
          Tes identifiants ne transitent jamais par BienCouvert : tu les tapes
          uniquement sur le site de ton assureur.
        </p>
      </div>

      {/* Indicateur de progression — 3 étapes */}
      <ol className="flex items-center gap-1" aria-label="Progression">
        {STEP_LABELS.map((label, i) => (
          <li key={label} className="flex-1">
            <div
              className={`flex items-center gap-2 rounded-full px-3 py-2 text-sm font-bold ${
                i < stepIndex
                  ? 'bg-emerald-100 text-emerald-800'
                  : i === stepIndex
                    ? 'bg-primary-600 text-white'
                    : 'bg-slate-100 text-slate-400'
              }`}
            >
              <span className="w-5 h-5 shrink-0 rounded-full bg-white/25 flex items-center justify-center text-xs">
                {i < stepIndex ? <Check className="w-3.5 h-3.5" /> : i + 1}
              </span>
              <span className="truncate">{label}</span>
            </div>
          </li>
        ))}
      </ol>

      {error && (
        <div className="bg-red-50 border border-red-200 text-red-800 rounded-2xl px-4 py-3 text-base flex items-start gap-2">
          <XCircle className="w-5 h-5 shrink-0 mt-0.5" /> <span>{error}</span>
        </div>
      )}

      {/* Étape 1 — Connecter */}
      {step === 'connect' && (
        <div className="space-y-3">
          {!selected ? (
            <>
              {connectors.map((c) => (
                <button
                  key={c.code}
                  onClick={() => openConnector(c)}
                  className="w-full text-left bg-white border-2 border-slate-200 rounded-2xl p-5 shadow-sm hover:border-primary-400 active:border-primary-500 transition-all min-h-[72px]"
                >
                  <span className="font-black text-lg text-slate-900">{c.name}</span>
                  <span className="block text-sm text-slate-600 mt-0.5">{c.authMethod}</span>
                </button>
              ))}
              {connectors.length === 0 && (
                <p className="text-base text-slate-500">Aucun assureur disponible pour le moment.</p>
              )}
            </>
          ) : (
            <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="font-black text-lg text-slate-900">{selected.name}</h2>
                <button onClick={resetSelection} className="text-sm text-slate-500 underline min-h-[44px] px-2">
                  Changer
                </button>
              </div>
              <a
                href={selected.loginUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center justify-center gap-2 w-full min-h-[60px] px-5 py-4 bg-gradient-to-r from-primary-600 to-cyan-600 text-white rounded-2xl font-black text-lg hover:shadow-xl active:scale-[0.99] transition-all"
              >
                Ouvrir mon espace {selected.name} <ExternalLink className="w-5 h-5" />
              </a>
              <p className="text-base text-slate-600">
                Connecte-toi, puis ouvre « Mes documents » — c’est là que sont tes contrats.
              </p>
              {selected.code === 'MAI01' && onOpenInAppBrowser && (
                <button
                  onClick={() => onOpenInAppBrowser(selected.code)}
                  className="w-full min-h-[60px] px-5 py-4 bg-indigo-50 border-2 border-indigo-200 text-indigo-800 rounded-2xl font-black text-lg hover:border-indigo-400 active:scale-[0.99] transition-all"
                >
                  Ouvrir dans BienCouvert (navigateur intégré — test)
                </button>
              )}
              {selected.contractsPageHint && (
                <p className="text-sm text-slate-500">{selected.contractsPageHint}</p>
              )}
              <button
                onClick={() => setStep('deposit')}
                className="w-full min-h-[60px] px-5 py-4 bg-white border-2 border-primary-300 text-primary-700 rounded-2xl font-black text-lg hover:border-primary-500 active:scale-[0.99] transition-all"
              >
                J’ai mes documents →
              </button>
              {selected.notes.length > 0 && (
                <details className="text-sm text-slate-500">
                  <summary className="cursor-pointer min-h-[44px] flex items-center">Bon à savoir</summary>
                  <div className="bg-slate-50 rounded-xl p-3 space-y-1 mt-1">
                    {selected.notes.map((n, i) => <p key={i}>• {n}</p>)}
                  </div>
                </details>
              )}
            </div>
          )}
        </div>
      )}

      {/* Étape 2 — Partager */}
      {step === 'deposit' && selected && (
        <div className="space-y-4">
          <div
            onClick={() => fileInputRef.current?.click()}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => { e.preventDefault(); handleFiles(e.dataTransfer.files); }}
            className="border-2 border-dashed border-primary-300 rounded-2xl px-4 py-10 text-center cursor-pointer hover:border-primary-500 active:border-primary-500 transition-all bg-white min-h-[168px] flex flex-col items-center justify-center"
          >
            <UploadCloud className="w-10 h-10 mx-auto text-primary-500" />
            <p className="text-lg font-bold text-slate-800 mt-3">Touchez pour choisir vos PDF</p>
            <p className="text-sm text-slate-500 mt-1">
              Depuis l’appli {selected.name} : Mes documents → Partager → Enregistrer dans Fichiers, puis revenez ici.
            </p>
            <p className="text-xs text-slate-400 mt-1">PDF uniquement, 10 max.</p>
            <input
              ref={fileInputRef}
              type="file"
              accept="application/pdf,.pdf"
              multiple
              className="hidden"
              onChange={(e) => handleFiles(e.target.files)}
            />
          </div>

          {files.length > 0 && (
            <ul className="space-y-2">
              {files.map((f, i) => (
                <li key={i} className="flex items-center gap-2 text-base bg-white border border-slate-200 rounded-xl px-3 py-3">
                  <FileText className="w-5 h-5 text-slate-500 shrink-0" />
                  <span className="flex-1 truncate">{f.name}</span>
                  <button
                    onClick={() => setFiles(files.filter((_, j) => j !== i))}
                    className="text-slate-400 hover:text-red-500 text-sm min-h-[44px] px-2"
                  >
                    Retirer
                  </button>
                </li>
              ))}
            </ul>
          )}

          <label className="flex items-start gap-3 text-base bg-white border border-slate-200 rounded-2xl p-4 cursor-pointer min-h-[64px]">
            <input
              type="checkbox"
              checked={consentGiven}
              onChange={(e) => setConsentGiven(e.target.checked)}
              className="mt-1 w-6 h-6 shrink-0 accent-primary-600"
            />
            <span className="text-slate-700">
              J’autorise BienCouvert à traiter mes documents {selected.name} pour retrouver mes contrats.
            </span>
          </label>

          <button
            onClick={handleImport}
            disabled={files.length === 0 || loading || !consentGiven}
            className="w-full min-h-[60px] px-5 py-4 bg-gradient-to-r from-primary-600 to-cyan-600 text-white rounded-2xl font-black text-lg disabled:opacity-50 active:scale-[0.99] transition-all"
          >
            {loading ? 'Analyse en cours…' : `Détecter mes contrats (${files.length})`}
          </button>
          {!consentGiven && files.length > 0 && (
            <p className="text-sm text-slate-500 text-center">Cochez « J’autorise » ci-dessus pour lancer la détection.</p>
          )}
          <button onClick={() => setStep('connect')} className="w-full text-base text-slate-500 min-h-[44px]">
            ← Retour
          </button>
        </div>
      )}

      {/* Étape 3 — Valider */}
      {step === 'done' && importResult && (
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
                onClick={retryDeposit}
                className="w-full min-h-[60px] px-5 py-4 bg-gradient-to-r from-primary-600 to-cyan-600 text-white rounded-2xl font-black text-lg active:scale-[0.99] transition-all"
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
                onClick={onBack}
                className="w-full min-h-[60px] px-5 py-4 bg-gradient-to-r from-primary-600 to-cyan-600 text-white rounded-2xl font-black text-lg active:scale-[0.99] transition-all"
              >
                Voir mon portefeuille
              </button>
            </>
          )}
        </div>
      )}

      {/* Connexions enregistrées */}
      {connections.length > 0 && step !== 'done' && (
        <div className="bg-white border border-slate-200 rounded-2xl p-4 shadow-sm">
          <h3 className="font-bold text-slate-900 text-base">Connexions enregistrées</h3>
          {connections.filter((c) => c.status === 'active').map((c) => (
            <div key={c.id} className="flex items-center justify-between text-sm mt-2 gap-2">
              <span className="text-slate-600">
                Connecté le {new Date(c.created_at).toLocaleDateString('fr-FR')}
                {c.last_sync_at ? ` — dernière synchro le ${new Date(c.last_sync_at).toLocaleDateString('fr-FR')}` : ''}
              </span>
              <button onClick={() => handleRevoke(c.id)} className="text-sm text-red-600 underline min-h-[44px] px-2 shrink-0">Révoquer</button>
            </div>
          ))}
          <p className="text-xs text-slate-400 mt-2">
            La révocation supprime l’enregistrement côté BienCouvert. Pensez aussi à vous
            déconnecter sur le site de votre assureur.
          </p>
        </div>
      )}

      {/* Bonus bureau : extension navigateur (repliée par défaut sur mobile) */}
      <details className="bg-white border border-slate-200 rounded-2xl shadow-sm">
        <summary className="cursor-pointer px-5 py-4 font-bold text-base text-slate-800 min-h-[56px] flex items-center">
          Sur ordinateur : synchroniser avec l’extension
        </summary>
        <div className="px-2 pb-2">
          <ExtensionPairing />
        </div>
      </details>
    </div>
  );
}
