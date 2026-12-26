// =============================================================================
// Extension navigateur — appariement (code à 6 chiffres) + appareils associés
// -----------------------------------------------------------------------------
// L'utilisateur génère ici un code valable 10 minutes, puis le saisit dans
// la popup de l'extension. Le code est échangé côté serveur contre un token
// d'appareil opaque : le token ne transite jamais par cette page.
// À monter dans ConnectInsurerPage (voir integration-snippet.md).
// =============================================================================

import React, { useEffect, useState } from 'react';
import { Copy, KeyRound, MonitorSmartphone, RefreshCw, ShieldCheck, XCircle } from 'lucide-react';
import {
  createPairingCode,
  listExtensionDevices,
  revokeExtensionDevice,
} from '../services/extensionService';
import type { ExtensionDevice } from '../services/extensionService';

export default function ExtensionPairing() {
  const [code, setCode] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [devices, setDevices] = useState<ExtensionDevice[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingList, setLoadingList] = useState(true);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  async function loadDevices() {
    try {
      const data = await listExtensionDevices();
      setDevices(data.devices.filter((d) => d.status === 'active'));
    } catch (e: any) {
      // Tables non créées ou fonction désactivée : on n'affiche pas la section
      // en erreur bloquante — le reste de la page reste utilisable.
      if (e?.code !== 'CONNECTORS_DISABLED') setError(e?.message || 'Impossible de charger les appareils associés.');
    } finally {
      setLoadingList(false);
    }
  }

  useEffect(() => {
    loadDevices();
  }, []);

  useEffect(() => {
    if (secondsLeft <= 0) return;
    const t = setTimeout(() => setSecondsLeft(secondsLeft - 1), 1000);
    return () => clearTimeout(t);
  }, [secondsLeft]);

  async function generateCode() {
    setLoading(true);
    setError('');
    setCopied(false);
    try {
      const result = await createPairingCode('MAI01');
      setCode(result.code);
      setExpiresAt(result.expiresAt);
      setSecondsLeft(result.expiresInSeconds);
    } catch (e: any) {
      setError(e?.message || 'Impossible de générer un code.');
    } finally {
      setLoading(false);
    }
  }

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      setError('Copie impossible — recopiez le code manuellement.');
    }
  }

  async function revoke(deviceId: number) {
    if (!window.confirm('Révoquer cet appareil ? L’extension cessera immédiatement de pouvoir importer.')) return;
    try {
      await revokeExtensionDevice(deviceId);
      setDevices(devices.filter((d) => d.id !== deviceId));
    } catch (e: any) {
      setError(e?.message || 'Révocation impossible.');
    }
  }

  const mm = String(Math.floor(secondsLeft / 60)).padStart(2, '0');
  const ss = String(secondsLeft % 60).padStart(2, '0');

  return (
    <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm space-y-4">
      <div className="flex items-start gap-3">
        <span className="w-10 h-10 shrink-0 rounded-2xl bg-primary-100 text-primary-700 flex items-center justify-center">
          <MonitorSmartphone className="w-5 h-5" />
        </span>
        <div>
          <h3 className="font-black text-slate-800">Extension navigateur — Import MAIF</h3>
          <p className="text-sm text-slate-500">
            Associez l’extension à votre compte en un code. Ensuite, quand vous êtes
            connecté sur maif.fr, elle envoie vos nouveaux documents automatiquement
            vers BienCouvert — seulement si vous l’autorisez dans la popup de
            l’extension (consentement révocable à tout moment).
          </p>
        </div>
      </div>

      <div className="text-xs text-slate-500 bg-slate-50 rounded-xl p-3 space-y-1">
        <p className="flex items-start gap-2">
          <ShieldCheck className="w-4 h-4 shrink-0 text-primary-600" />
          <span>
            L’extension ne voit jamais votre mot de passe MAIF : vous vous connectez
            vous-même sur maif.fr. Elle ne lit que les liens de vos documents, et
            n’envoie que les PDF couverts par votre consentement — l’envoi
            automatique se coupe en un clic dans la popup, ou en dissociant
            l’appareil ici.
          </span>
        </p>
        <p className="flex items-start gap-2">
          <ShieldCheck className="w-4 h-4 shrink-0 text-primary-600" />
          <span>
            Envoi automatique (v2) : vérification toutes les 5 minutes sur vos
            onglets maif.fr ouverts, déduplication des documents déjà importés,
            notification à chaque envoi. Sans votre consentement, rien n’est
            envoyé automatiquement — le bouton « Analyser » manuel reste
            disponible dans la popup.
          </span>
        </p>
      </div>

      {error && (
        <div className="bg-red-50 border border-red-200 text-red-800 rounded-2xl px-4 py-3 text-sm flex items-start gap-2">
          <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {code && secondsLeft > 0 ? (
        <div className="text-center space-y-2">
          <p className="text-sm text-slate-500">Saisissez ce code dans la popup de l’extension :</p>
          <p className="text-4xl font-black tracking-[0.3em] text-slate-800">{code}</p>
          <p className="text-sm text-slate-500">
            Valable encore {mm}:{ss} — puis générez-en un nouveau.
          </p>
          <div className="flex gap-2 justify-center">
            <button
              onClick={copyCode}
              className="inline-flex items-center gap-2 px-4 py-2 bg-white border border-slate-200 rounded-2xl font-bold text-sm"
            >
              <Copy className="w-4 h-4" /> {copied ? 'Copié !' : 'Copier le code'}
            </button>
            <button
              onClick={generateCode}
              disabled={loading}
              className="inline-flex items-center gap-2 px-4 py-2 bg-white border border-slate-200 rounded-2xl font-bold text-sm disabled:opacity-50"
            >
              <RefreshCw className="w-4 h-4" /> Nouveau code
            </button>
          </div>
        </div>
      ) : (
        <button
          onClick={generateCode}
          disabled={loading}
          className="inline-flex items-center gap-2 px-5 py-3 bg-gradient-to-r from-primary-600 to-cyan-600 text-white rounded-2xl font-black text-sm disabled:opacity-50"
        >
          <KeyRound className="w-4 h-4" /> Générer un code d’appariement
        </button>
      )}

      {!loadingList && devices.length > 0 && (
        <div className="space-y-2">
          <p className="text-sm font-bold text-slate-700">Appareils associés :</p>
          {devices.map((d) => (
            <div key={d.id} className="flex items-center justify-between gap-2 text-sm bg-slate-50 rounded-xl px-3 py-2">
              <span>
                {d.deviceName}
                <span className="text-slate-400"> — associé le {new Date(d.createdAt).toLocaleDateString('fr-FR')}</span>
                {d.lastUsedAt && (
                  <span className="text-slate-400">, dernière utilisation le {new Date(d.lastUsedAt).toLocaleDateString('fr-FR')}</span>
                )}
              </span>
              <button onClick={() => revoke(d.id)} className="text-red-600 font-bold text-xs shrink-0">
                Révoquer
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
