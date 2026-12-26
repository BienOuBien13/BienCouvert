// =============================================================================
// Connecter un assureur — connexion assistée à l'espace client
// -----------------------------------------------------------------------------
// L'utilisateur se connecte LUI-MÊME sur le site de l'assureur (nouvel
// onglet) : BienCouvert ne voit jamais son mot de passe. Il télécharge ensuite
// ses documents (conditions particulières, attestations…) et les dépose ici :
// ils sont détectés automatiquement (assureur, type, formule), dédupliqués
// (conditions générales déjà en base, document déjà importé) puis chargés
// dans le pipeline d'ingestion existant — et chaque contrat détecté est créé
// (ou retrouvé) directement dans son portefeuille, sans ajout manuel.
// L'import exige le consentement explicite de l'utilisateur (case à cocher).
// Fonctionnalité derrière le feature flag serveur CONNECTORS_ENABLED
// (403 tant que la validation DPO n'est pas obtenue).
// =============================================================================

import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft, CheckCircle2, ExternalLink, FileText, Link2, Lock,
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
}

type Step = 'select' | 'guide' | 'import' | 'done';

const DOC_TYPE_LABELS: Record<string, string> = {
  CP: 'Conditions particulières',
  CG: 'Conditions générales',
  ATTESTATION: 'Attestation',
  AVIS_ECHEANCE: 'Avis d’échéance',
  RELEVE_INFORMATION: 'Relevé d’informations',
  AUTRE: 'Document',
};

export default function ConnectInsurerPage({ onBack, onImported }: Props) {
  const [step, setStep] = useState<Step>('select');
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

  useEffect(() => {
    (async () => {
      try {
        const data = await listConnectors();
        setConnectors(data.connectors);
      } catch (e: any) {
        if (e?.code === 'CONNECTORS_DISABLED' || e?.status === 403) {
          setDisabledFlag(true);
        } else {
          setError(e?.message || 'Impossible de charger la liste des assureurs.');
        }
      } finally {
        setLoadingList(false);
      }
    })();
  }, []);

  const openConnector = async (info: ConnectorInfo) => {
    setError('');
    setSelected(info);
    setStep('guide');
    try {
      const data = await getConnector(info.code);
      setSelected(data);
      const conns = await listConnections(info.code);
      setConnections(conns.connections || []);
    } catch (e: any) {
      setError(e?.message || 'Impossible de charger cet assureur.');
    }
  };

  const handleFiles = (list: FileList | null) => {
    if (!list) return;
    const pdfs = Array.from(list).filter((f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name));
    if (pdfs.length < list.length) {
      setError('Seuls les fichiers PDF sont acceptés — les autres ont été ignorés.');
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
      setError(e?.message || 'Échec de l’import.');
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
      setError(e?.message || 'Impossible de révoquer cette connexion.');
    }
  };

  const resetSelection = () => {
    setStep('select');
    setSelected(null);
    setFiles([]);
    setImportResult(null);
    setConsentGiven(false);
  };

  if (loadingList) {
    return (
      <div className="px-4 pt-6 text-center text-slate-500">
        <RefreshCw className="w-6 h-6 mx-auto animate-spin" />
        <p className="mt-2 text-sm">Chargement des assureurs…</p>
      </div>
    );
  }

  if (disabledFlag) {
    return (
      <div className="px-4 pt-6 animate-fadeIn">
        <button onClick={onBack} className="flex items-center gap-2 text-sm text-slate-500 mb-4">
          <ArrowLeft className="w-4 h-4" /> Retour au portefeuille
        </button>
        <div className="bg-amber-50 border border-amber-200 rounded-2xl p-5">
          <div className="flex items-start gap-3">
            <Lock className="w-6 h-6 text-amber-600 shrink-0" />
            <div>
              <p className="font-bold text-amber-900">Connexion aux assureurs bientôt disponible</p>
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
    <div className="px-4 pt-6 space-y-5 animate-fadeIn">
      <button onClick={onBack} className="flex items-center gap-2 text-sm text-slate-500">
        <ArrowLeft className="w-4 h-4" /> Retour au portefeuille
      </button>

      <div>
        <h1 className="text-xl font-black text-slate-900 flex items-center gap-2">
          <Link2 className="w-5 h-5 text-primary-600" /> Connecter un assureur
        </h1>
        <p className="text-sm text-slate-600 mt-1">
          Connectez-vous à votre espace client, téléchargez vos documents, déposez-les ici :
          BienCouvert détecte vos contrats automatiquement et les ajoute à votre portefeuille.
        </p>
        <p className="text-xs text-slate-500 mt-2 flex items-start gap-1.5">
          <ShieldCheck className="w-4 h-4 shrink-0 text-emerald-600" />
          Vos identifiants ne transitent jamais par BienCouvert : vous les tapez
          uniquement sur le site de votre assureur.
        </p>
      </div>

      {error && (
        <div className="bg-red-50 border border-red-200 text-red-800 rounded-2xl px-4 py-3 text-sm flex items-start gap-2">
          <XCircle className="w-5 h-5 shrink-0" /> <span>{error}</span>
        </div>
      )}

      {step === 'select' && (
        <div className="space-y-3">
          {connectors.map((c) => (
            <button
              key={c.code}
              onClick={() => openConnector(c)}
              className="w-full text-left bg-white border border-slate-200 rounded-2xl p-4 shadow-sm hover:border-primary-400 transition-all"
            >
              <div className="flex items-center justify-between">
                <span className="font-black text-slate-900">{c.name}</span>
                <span className="text-xs font-bold uppercase tracking-widest text-slate-400">
                  {c.twoFactor === 'sms' ? '2FA par SMS' : c.twoFactor === 'none' ? 'Sans 2FA' : 'Connexion sécurisée'}
                </span>
              </div>
              <p className="text-sm text-slate-600 mt-1">{c.authMethod}</p>
              <p className="text-xs text-slate-400 mt-1">{c.contractsPageHint}</p>
            </button>
          ))}
          {connectors.length === 0 && (
            <p className="text-sm text-slate-500">Aucun assureur disponible pour le moment.</p>
          )}
        </div>
      )}

      <ExtensionPairing />

      {step !== 'select' && selected && (
        <div className="space-y-5">
          <div className="bg-white border border-slate-200 rounded-2xl p-4 shadow-sm">
            <div className="flex items-center justify-between">
              <h2 className="font-black text-slate-900">{selected.name}</h2>
              <button onClick={resetSelection} className="text-xs text-slate-500 underline">
                Changer d’assureur
              </button>
            </div>

            {step === 'guide' && (
              <div className="mt-3 space-y-3">
                <ol className="space-y-2">
                  {[...selected.steps].sort((a, b) => a.order - b.order).map((s) => (
                    <li key={s.order} className="flex gap-3 text-sm">
                      <span className="w-6 h-6 shrink-0 rounded-full bg-primary-100 text-primary-700 font-black text-xs flex items-center justify-center">{s.order}</span>
                      <span><strong className="text-slate-900">{s.title}</strong><br /><span className="text-slate-600">{s.detail}</span></span>
                    </li>
                  ))}
                </ol>
                <a
                  href={selected.loginUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-2 px-5 py-3 bg-gradient-to-r from-primary-600 to-cyan-600 text-white rounded-2xl font-black text-sm hover:shadow-xl transition-all"
                >
                  Ouvrir mon espace {selected.name} <ExternalLink className="w-4 h-4" />
                </a>
                <div>
                  <button
                    onClick={() => setStep('import')}
                    className="mt-2 px-5 py-3 bg-white border-2 border-primary-200 text-primary-700 rounded-2xl font-black text-sm hover:border-primary-400 transition-all"
                  >
                    J’ai téléchargé mes documents — les déposer
                  </button>
                </div>
                {selected.notes.length > 0 && (
                  <div className="text-xs text-slate-500 bg-slate-50 rounded-xl p-3 space-y-1">
                    {selected.notes.map((n, i) => <p key={i}>• {n}</p>)}
                  </div>
                )}
              </div>
            )}

            {step === 'import' && (
              <div className="mt-3 space-y-3">
                <div
                  onClick={() => fileInputRef.current?.click()}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => { e.preventDefault(); handleFiles(e.dataTransfer.files); }}
                  className="border-2 border-dashed border-primary-300 rounded-2xl p-6 text-center cursor-pointer hover:border-primary-500 transition-all"
                >
                  <UploadCloud className="w-8 h-8 mx-auto text-primary-500" />
                  <p className="text-sm font-bold text-slate-800 mt-2">Déposez vos PDF {selected.name} ici</p>
                  <p className="text-xs text-slate-500">Conditions particulières, attestations, avis d’échéance… (PDF, 10 max)</p>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="application/pdf"
                    multiple
                    className="hidden"
                    onChange={(e) => handleFiles(e.target.files)}
                  />
                </div>
                {files.length > 0 && (
                  <ul className="space-y-2">
                    {files.map((f, i) => (
                      <li key={i} className="flex items-center gap-2 text-sm bg-slate-50 rounded-xl px-3 py-2">
                        <FileText className="w-4 h-4 text-slate-500 shrink-0" />
                        <span className="flex-1 truncate">{f.name}</span>
                        <button onClick={() => setFiles(files.filter((_, j) => j !== i))} className="text-slate-400 hover:text-red-500 text-xs">Retirer</button>
                      </li>
                    ))}
                  </ul>
                )}
                <label className="flex items-start gap-2 text-sm bg-slate-50 border border-slate-200 rounded-xl p-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={consentGiven}
                    onChange={(e) => setConsentGiven(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span className="text-slate-700">
                    J’autorise BienCouvert à traiter les documents que je télécharge depuis mon espace client {selected.name},
                    pour détecter et analyser mes contrats. Mes identifiants {selected.name} ne sont jamais transmis.
                  </span>
                </label>
                <div className="flex gap-2">
                  <button onClick={() => setStep('guide')} className="px-4 py-3 bg-white border border-slate-200 rounded-2xl font-bold text-sm">Retour</button>
                  <button
                    onClick={handleImport}
                    disabled={files.length === 0 || loading || !consentGiven}
                    className="flex-1 px-4 py-3 bg-gradient-to-r from-primary-600 to-cyan-600 text-white rounded-2xl font-black text-sm disabled:opacity-50"
                  >
                    {loading ? 'Analyse en cours…' : `Détecter et charger ${files.length} document${files.length > 1 ? 's' : ''}`}
                  </button>
                </div>
                {!consentGiven && files.length > 0 && (
                  <p className="text-xs text-slate-500">Cochez la case de consentement ci-dessus pour lancer la détection.</p>
                )}
              </div>
            )}

            {step === 'done' && importResult && (
              <div className="mt-3 space-y-3">
                <p className="font-bold text-emerald-700 flex items-center gap-2">
                  <CheckCircle2 className="w-5 h-5" /> {importResult.imported.length} document{importResult.imported.length > 1 ? 's' : ''} chargé{importResult.imported.length > 1 ? 's' : ''}
                </p>
                {importResult.imported.map((doc) => (
                  <div key={doc.fileName} className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 text-sm">
                    <p className="font-bold text-slate-900">{doc.fileName}</p>
                    <p className="text-slate-700">
                      Détecté : {DOC_TYPE_LABELS[doc.classification.documentType] ?? doc.classification.documentType}
                      {doc.classification.insuranceTypeLabel ? ` — ${doc.classification.insuranceTypeLabel}` : ''}
                      {doc.classification.formula ? ` — Formule ${doc.classification.formula}` : ''}
                    </p>
                    {doc.classification.contractNumber && (
                      <p className="text-slate-500 text-xs">N° de contrat : {doc.classification.contractNumber}</p>
                    )}
                    {doc.alreadyPresent && doc.alreadyPresentKind === 'central_cg' && (
                      <p className="text-emerald-700 text-xs mt-1">Conditions générales déjà dans notre base — rattachée à votre contrat, pas de nouvel import.</p>
                    )}
                    {doc.alreadyPresent && doc.alreadyPresentKind === 'user_cg' && (
                      <p className="text-emerald-700 text-xs mt-1">Document déjà importé précédemment — rattaché à votre contrat, sans doublon.</p>
                    )}
                    {doc.policyCreated && doc.policyId && (
                      <p className="text-emerald-700 text-xs mt-1">Contrat créé dans votre portefeuille.</p>
                    )}
                    {doc.policyId && !doc.policyCreated && (
                      <p className="text-slate-500 text-xs mt-1">Contrat déjà présent dans votre portefeuille.</p>
                    )}
                    {doc.policyNote && (
                      <p className="text-amber-700 text-xs mt-1">{doc.policyNote}</p>
                    )}
                    {doc.classification.confidence < 0.5 && (
                      <p className="text-amber-700 text-xs mt-1">Détection incertaine — vérifiez le contrat dans votre portefeuille.</p>
                    )}
                  </div>
                ))}
                {importResult.skipped.map((s) => (
                  <div key={s.fileName} className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-sm">
                    <p className="font-bold text-slate-900">{s.fileName} — non importé</p>
                    <p className="text-amber-800">{s.reason}</p>
                  </div>
                ))}
                <p className="text-xs text-slate-500">
                  Vos contrats détectés ont été créés (ou retrouvés) dans votre portefeuille.
                  Vos documents sont en cours d’analyse : les garanties apparaîtront dans chaque contrat.
                </p>
                <button onClick={onBack} className="px-5 py-3 bg-gradient-to-r from-primary-600 to-cyan-600 text-white rounded-2xl font-black text-sm">
                  Voir mon portefeuille
                </button>
              </div>
            )}
          </div>

          {connections.length > 0 && step !== 'done' && (
            <div className="bg-white border border-slate-200 rounded-2xl p-4 shadow-sm">
              <h3 className="font-bold text-slate-900 text-sm">Connexions enregistrées</h3>
              {connections.filter((c) => c.status === 'active').map((c) => (
                <div key={c.id} className="flex items-center justify-between text-sm mt-2">
                  <span className="text-slate-600">
                    Connecté le {new Date(c.created_at).toLocaleDateString('fr-FR')}
                    {c.last_sync_at ? ` — dernière synchro le ${new Date(c.last_sync_at).toLocaleDateString('fr-FR')}` : ''}
                  </span>
                  <button onClick={() => handleRevoke(c.id)} className="text-xs text-red-600 underline">Révoquer</button>
                </div>
              ))}
              <p className="text-xs text-slate-400 mt-2">
                La révocation supprime l’enregistrement côté BienCouvert. Pensez aussi à vous
                déconnecter sur le site de votre assureur.
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
