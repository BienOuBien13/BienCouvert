// =============================================================================
// POC navigateur intégré (pilote MAIF) — écran de collecte.
// -----------------------------------------------------------------------------
// Parcours : consentement explicite → ouverture du navigateur intégré sur
// maif.fr → l'utilisateur se connecte lui-même → exploration et
// téléchargement automatiques → inventaire → envoi → rapport.
//
// L'écran ne fait QUE piloter : la navigation et les téléchargements sont
// natifs (plugin InAppBrowser), l'envoi passe par l'API (cookie + CSRF).
// Un bouton « Arrêter » est visible pendant toute la collecte : il ferme
// le navigateur et stoppe la collecte — rien n'est envoyé après l'arrêt.
// =============================================================================

import React, { useState } from 'react';
import { CheckCircle2, XCircle, AlertTriangle, ArrowRight, Square, Globe } from 'lucide-react';
import { isInAppBrowserAvailable, InAppBrowser } from '../services/inAppBrowser';
import { runInAppCollection } from '../services/inAppCollection';
import type { InAppSyncEvent, InAppSyncPhase, InAppSyncReport } from '../services/inAppCollection';

interface Props {
  onBack: () => void;
  onImported?: () => void;
  insurerCode?: string;
  insurerName?: string;
  loginUrl?: string;
}

const MAIF = { code: 'MAI01', name: 'MAIF', loginUrl: 'https://www.maif.fr/' };

export default function InAppBrowserPage({
  onBack,
  onImported,
  insurerCode = MAIF.code,
  insurerName = MAIF.name,
  loginUrl = MAIF.loginUrl,
}: Props) {
  const [consent, setConsent] = useState(false);
  const [phase, setPhase] = useState<InAppSyncPhase>('consent');
  const [message, setMessage] = useState('');
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [report, setReport] = useState<InAppSyncReport | null>(null);
  const [error, setError] = useState('');

  const available = isInAppBrowserAvailable();
  const running =
    phase === 'opening' || phase === 'waiting-login' || phase === 'collecting'
    || phase === 'inventory' || phase === 'uploading';

  const handleEvent = (event: InAppSyncEvent) => {
    setPhase(event.phase);
    setMessage(event.message);
    if (event.progress) setProgress({ done: event.progress.done, total: event.progress.total });
    else if (event.collected !== undefined && event.total !== undefined) {
      setProgress({ done: event.collected, total: event.total });
    }
  };

  const start = async () => {
    setError('');
    setReport(null);
    setProgress(null);
    let sawCancel = false;
    try {
      const result = await runInAppCollection({
        insurerCode,
        insurerName,
        loginUrl,
        consent,
        onEvent: (event) => {
          if (event.phase === 'cancelled') sawCancel = true;
          handleEvent(event);
        },
      });
      if (sawCancel) {
        setPhase('cancelled');
        setMessage('Navigateur fermé avant la connexion.');
        return;
      }
      setReport(result);
      setPhase('report');
      if (result.uploaded > 0) onImported?.();
    } catch (e: any) {
      setError(e?.message || 'Quelque chose n’a pas marché — réessaie.');
      setPhase('error');
    }
  };

  const stop = async () => {
    await InAppBrowser.close().catch(() => {});
    setPhase('cancelled');
    setMessage('Collecte arrêtée — aucun autre document ne sera envoyé.');
  };

  // --- Hors appli Android : le POC ne peut pas tourner sur le web --------
  if (!available) {
    return (
      <div className="space-y-4">
        <button onClick={onBack} className="flex items-center gap-2 text-base text-slate-500 min-h-[44px]">
          ← Retour
        </button>
        <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm space-y-3">
          <div className="flex items-center gap-3">
            <Globe className="w-6 h-6 text-slate-400" />
            <h2 className="font-black text-lg text-slate-900">Navigateur intégré — appli Android uniquement</h2>
          </div>
          <p className="text-base text-slate-600">
            Ce test a besoin de l’application Android BienCouvert : le navigateur intégré
            n’existe pas sur le web. Sur le web, utilise le parcours « Connecter un
            assureur » (partage de tes PDF depuis l’appli {insurerName}).
          </p>
          <button
            onClick={onBack}
            className="w-full min-h-[60px] px-5 py-4 bg-gradient-to-r from-primary-600 to-cyan-600 text-white rounded-2xl font-black text-lg"
          >
            Retour au parcours classique
          </button>
        </div>
      </div>
    );
  }

  // --- Rapport de synchronisation ------------------------------------------
  if (phase === 'report' && report) {
    return (
      <div className="space-y-4">
        <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm space-y-4">
          <div className="flex items-center gap-3">
            <CheckCircle2 className="w-8 h-8 text-emerald-500" />
            <h2 className="font-black text-xl text-slate-900">Synchronisation terminée</h2>
          </div>
          <ul className="space-y-2 text-base text-slate-700">
            <li>📄 {report.downloaded} document(s) récupéré(s) chez {report.insurerName}</li>
            <li>✅ {report.uploaded} nouveau(x) document(s) envoyé(s) pour analyse</li>
            {report.updated > 0 && <li>🔄 {report.updated} document(s) mis à jour (nouvelle version)</li>}
            {report.alreadyKnown > 0 && <li>✔️ {report.alreadyKnown} déjà connu(s) — pas renvoyé(s)</li>}
            {report.contractsFound > 0 && <li>📋 {report.contractsFound} contrat(s) créé(s) dans ton portefeuille</li>}
          </ul>
          {report.failed.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-3">
              <p className="font-bold text-sm text-amber-800">Non récupérés ({report.failed.length}) :</p>
              {report.failed.map((f, i) => (
                <p key={i} className="text-sm text-amber-700">• {f.fileName} — {f.reason}</p>
              ))}
            </div>
          )}
          {report.missing.length > 0 && (
            <div className="bg-slate-50 border border-slate-200 rounded-xl p-3">
              {report.missing.map((m, i) => (
                <p key={i} className="text-sm text-slate-600">• {m}</p>
              ))}
            </div>
          )}
          <p className="text-sm text-slate-500">
            Les garanties apparaîtront dans chaque contrat une fois l’analyse terminée.
          </p>
          <button
            onClick={() => { onImported?.(); onBack(); }}
            className="w-full min-h-[60px] px-5 py-4 bg-gradient-to-r from-primary-600 to-cyan-600 text-white rounded-2xl font-black text-lg flex items-center justify-center gap-2"
          >
            Voir mon portefeuille <ArrowRight className="w-5 h-5" />
          </button>
        </div>
      </div>
    );
  }

  // --- Erreur / annulation ---------------------------------------------------
  if (phase === 'error' || phase === 'cancelled') {
    return (
      <div className="space-y-4">
        <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm space-y-4">
          <div className="flex items-center gap-3">
            {phase === 'error'
              ? <XCircle className="w-8 h-8 text-red-500" />
              : <AlertTriangle className="w-8 h-8 text-amber-500" />}
            <h2 className="font-black text-xl text-slate-900">
              {phase === 'error' ? 'La collecte n’a pas abouti' : 'Collecte arrêtée'}
            </h2>
          </div>
          <p className="text-base text-slate-600">{error || message}</p>
          <p className="text-sm text-slate-500">
            Rien n’a été supprimé. Tu peux réessayer, ou utiliser le parcours classique
            (partage de tes PDF depuis l’appli {insurerName}).
          </p>
          <button
            onClick={() => { setPhase('consent'); setError(''); setMessage(''); }}
            className="w-full min-h-[60px] px-5 py-4 bg-gradient-to-r from-primary-600 to-cyan-600 text-white rounded-2xl font-black text-lg"
          >
            Réessayer
          </button>
          <button
            onClick={onBack}
            className="w-full min-h-[60px] px-5 py-4 bg-white border-2 border-slate-300 text-slate-700 rounded-2xl font-black text-lg"
          >
            Retour
          </button>
        </div>
      </div>
    );
  }

  // --- Écran principal : consentement + lancement + progression ------------
  return (
    <div className="space-y-4">
      <button onClick={onBack} className="flex items-center gap-2 text-base text-slate-500 min-h-[44px]">
        ← Retour
      </button>
      <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm space-y-4">
        <h2 className="font-black text-xl text-slate-900">Navigateur intégré — {insurerName} (test)</h2>
        <p className="text-base text-slate-600">
          Ton espace {insurerName} s’ouvre <strong>dans BienCouvert</strong>. Tu t’y connectes
          toi-même, comme d’habitude. Ensuite, BienCouvert explore tes rubriques et
          récupère tes documents tout seul — sans autre geste de ta part.
        </p>
        <ol className="space-y-1 text-base text-slate-600 list-decimal list-inside">
          <li>Tu te connectes chez {insurerName} (mot de passe, code éventuel).</li>
          <li>BienCouvert parcourt « Mes contrats » et « Mes documents ».</li>
          <li>Tes PDF sont envoyés pour analyse, sans doublon.</li>
        </ol>

        <label className="flex items-start gap-3 bg-slate-50 border border-slate-200 rounded-2xl p-4 cursor-pointer min-h-[64px]">
          <input
            type="checkbox"
            checked={consent}
            onChange={(e) => setConsent(e.target.checked)}
            disabled={running}
            className="mt-1 w-6 h-6 accent-indigo-600 shrink-0"
          />
          <span className="text-base text-slate-700">
            J’autorise BienCouvert à explorer mon espace {insurerName} et à récupérer
            mes documents d’assurance, pour les analyser et créer mes contrats.
            Je peux arrêter à tout moment.
          </span>
        </label>

        {running ? (
          <div className="space-y-3">
            <div className="bg-indigo-50 border border-indigo-100 rounded-2xl p-4">
              <p className="font-bold text-indigo-900">{message}</p>
              {progress && progress.total > 0 && (
                <>
                  <div className="h-2 bg-indigo-100 rounded-full overflow-hidden mt-3">
                    <div
                      className="h-full bg-indigo-500 rounded-full transition-all"
                      style={{ width: `${Math.round((progress.done / progress.total) * 100)}%` }}
                    />
                  </div>
                  <p className="text-sm text-indigo-700 mt-1">{progress.done} / {progress.total}</p>
                </>
              )}
              <p className="text-sm text-indigo-600 mt-2">
                Ne ferme pas l’appli pendant la collecte. Si tu dois lire un code par SMS,
                reviens ici ensuite : ta session est conservée.
              </p>
            </div>
            <button
              onClick={stop}
              className="w-full min-h-[60px] px-5 py-4 bg-white border-2 border-red-300 text-red-700 rounded-2xl font-black text-lg flex items-center justify-center gap-2"
            >
              <Square className="w-5 h-5" /> Arrêter la collecte
            </button>
          </div>
        ) : (
          <button
            onClick={start}
            disabled={!consent}
            className="w-full min-h-[60px] px-5 py-4 bg-gradient-to-r from-primary-600 to-cyan-600 text-white rounded-2xl font-black text-lg disabled:opacity-40"
          >
            Ouvrir mon espace {insurerName} dans BienCouvert
          </button>
        )}

        <p className="text-sm text-slate-500">
          BienCouvert ne voit jamais ton mot de passe et ne le stocke pas. Tes documents
          déjà connus ne sont pas renvoyés. Test — validation juridique (DPO) en cours.
        </p>
      </div>
    </div>
  );
}
