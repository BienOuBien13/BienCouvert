# BienCouvert — Import MAIF (extension navigateur, v0.1)

Extension Chrome / Manifest V3, non publiée (mode développeur). Pilote MAIF
uniquement.

## Ce que fait l'extension

1. Vous vous connectez **vous-même** sur maif.fr, dans votre navigateur,
   avec vos propres identifiants.
2. Sur la page « Mes documents » (ou « Mes contrats »), vous cliquez
   « Analyser mes documents MAIF » dans la popup : l'extension repère les
   liens de documents PDF.
3. Vous cliquez « Envoyer à BienCouvert » : l'extension récupère les PDF
   avec votre session maif.fr et les envoie à l'API BienCouvert, qui les
   classe, les déduplique (un document déjà importé n'est pas ré-ingéré) et
   les rattache à votre compte.

## Ce que l'extension ne fait PAS

- Elle ne voit jamais votre mot de passe MAIF (elle ne lit aucun champ de
  connexion — elle vérifie seulement si un champ mot de passe est *présent*
  pour détecter une page de connexion).
- Elle ne se connecte jamais à votre place et ne stocke aucun identifiant.
- Elle ne contourne aucune protection anti-bot : elle agit dans votre
  navigateur, avec votre session.
- Elle ne lit que les liens de documents sur maif.fr — aucune autre page,
  aucun autre site.
- Elle n'envoie rien sans votre clic « Envoyer » (v0.1 — pas de
  synchronisation en arrière-plan).

## Permissions (minimales)

- `storage` : token d'appareil + état (en local uniquement, jamais synchronisé).
- Hôtes : `https://*.maif.fr/*` et `https://api.biencouvert.fr/*` uniquement.
  Pas de `<all_urls>`, pas de `cookies`, pas de `webRequest`. La permission
  `tabs` est nécessaire pour retrouver l'onglet maif.fr ouvert
  (`chrome.tabs.query`) — elle ne donne accès qu'aux URL/titres des onglets,
  pas au contenu des pages.

## Authentification

Code d'appariement à 6 chiffres (10 minutes), généré dans BienCouvert
(« Connecter un assureur » → section Extension). L'extension l'échange
contre un token d'appareil opaque (256 bits, stocké hashé côté serveur,
validité 90 jours, révocable depuis BienCouvert ou depuis la popup).

## Fichiers

- `manifest.json` — Manifest V3, permissions minimales.
- `background.js` — service worker : file d'envoi, appels API, état.
- `content.js` — content script maif.fr : détection des liens PDF,
  récupération des PDF avec la session de l'utilisateur.
- `popup.html` / `popup.css` / `popup.js` — popup : appariement, analyse,
  envoi, état, dissociation.
- `selectors-maif-v1.json` — sélecteurs de détection v1 (copie embarquée ;
  la version servie par l'API prime quand elle est joignable).
- `icons/` — icônes 16 / 48 / 128 px (non incluses dans ce premier push via
  API GitHub — binaire non transportable par cette voie ; à ajouter via
  l'upload web GitHub, puis restaurer les clés `icons` du manifest).

## Limites connues (v0.1, honnêtes)

- Sélecteurs **génériques** (liens PDF + mots-clés du titre) : non encore
  validés sur les vraies pages MAIF. Le test pilote avec un vrai compte
  fixera les sélecteurs v2.
- Documents générés à la demande sur maif.fr (lien qui ne renvoie pas
  directement un PDF) : signalés comme « à déposer manuellement », pas
  envoyés.
- Envoi déclenché par clic uniquement (la détection en arrière-plan, c'est
  la v2). Si la session MAIF a expiré, l'extension demande de se reconnecter
  sur maif.fr — elle ne se reconnecte jamais seule.
- Si MAIF modifie ses pages, la détection peut ne plus rien trouver :
  l'extension l'affiche clairement et propose le dépôt manuel en repli.
