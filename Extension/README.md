# Extension BienCouvert — Import MAIF (v2 « automatique »)

Chargez ce dossier en mode développeur dans Chrome (`chrome://extensions` →
Mode développeur → « Charger l'extension non empaquetée »).

## Ce que fait la v2

Après l'appariement (code à 6 chiffres, comme en v0.1) **et** le consentement
explicite coché dans la popup, l'extension :

1. Surveille vos onglets maif.fr (à chaque navigation + vérification toutes
   les 5 min) ;
2. Détecte seule les nouveaux documents (attestations, conditions
   particulières, avis d'échéance, relevé d'informations…) ;
3. Les envoie seule à BienCouvert (déduplication par SHA-256 : un document
   déjà importé n'est jamais ré-envoyé) ;
4. Vous prévient par badge sur l'icône, notification et journal d'activité
   dans la popup.

Vous vous connectez **toujours vous-même** sur maif.fr : l'extension ne voit
jamais votre mot de passe. Le parcours manuel v0.1 (« Analyser » puis
« Envoyer ») reste disponible comme repli.

## Réglages (popup, section associée)

- **Envoi automatique** : case à cocher = consentement (horodaté, révocable
  en un clic ; dissocier l'appareil coupe tout).
- **Envoi automatique activé** : mise en pause sans retirer le consentement.
- **Me demander avant d'envoyer** : les nouveaux documents attendent votre
  validation dans la popup (badge = nombre en attente).
- **Types de documents** : choisissez lesquels envoyer (défaut : tous).

## Fichiers

| Fichier | Rôle |
|---|---|
| `manifest.json` | MV3, v0.2.0 — permissions : storage, tabs, alarms, notifications ; hôtes : `*.maif.fr`, `api.biencouvert.fr` uniquement |
| `background.js` | Service worker : alarme 5 min, `tabs.onUpdated`, consentement, déduplication SHA-256, backoff, badge, notifications, file d'attente |
| `content.js` | Détection des pages (documents / contrats / connexion) + scan des liens PDF + téléchargement via votre session |
| `popup.html` / `popup.js` / `popup.css` | Consentement, réglages, file d'attente, activité, repli manuel |
| `selectors-maif-v2.json` | Copie de secours des sélecteurs (la version servie par l'API prime) |
| `icons/` | Icônes 16 / 48 / 128 (à remettre dans le repo via l'interface web GitHub, les binaires ne passent pas par l'API) |
