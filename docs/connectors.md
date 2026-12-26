# Connecteurs assureurs — connexion assistée aux espaces clients

**Statut :** code livré, **feature flag DÉSACTIVÉ par défaut** (`CONNECTORS_ENABLED=false`).
Activation décidée par Rémi le 26/12/2026 (19:19) : `CONNECTORS_ENABLED=true` à
définir dans Vercel (Production + Preview) puis redéployer — la validation
DPO/juridique du pilote (§5) n'est PAS encore obtenue, elle reste ouverte et
doit être traitée en parallèle (voir §5).

## 1. Principe

L'utilisateur se connecte **lui-même**, dans son propre navigateur, sur le site
de son assureur (MAIF, AXA…). BienCouvert :

- ne voit **jamais** son mot de passe ;
- ne se connecte **jamais** à sa place ;
- ne stocke **aucun identifiant** assureur (ni en clair, ni chiffré) ;
- ne contourne **aucune** protection anti-bot (pas de faux navigateur, pas de
  résolution de captcha) : si le site bloque, le connecteur échoue proprement.

Ce que fait le connecteur :

1. **Guider** : 3 étapes par assureur + lien direct vers la page de
   connexion (`GET /api/connectors/:code`).
2. **Détecter automatiquement** : les PDF que l'utilisateur a téléchargés depuis
   son espace client sont classifiés (assureur, type de contrat, nature du
   document, n° de contrat, formule, dates, prime) sans appel LLM.
3. **Dédupliquer** :
   - une **CG déjà présente dans la base centrale** (`central_cg`, même
     assureur + type + empreinte du contenu) n'est **pas ré-ingérée** : le
     contrat est rattaché à la CG existante (`policies.central_cg_id`) ;
   - un **document personnel déjà importé** par cet utilisateur (même
     assureur, type, nature, n° de contrat) n'est pas importé une seconde
     fois : il est rattaché au contrat existant.
4. **Charger** : les nouveaux documents rejoignent le pipeline d'ingestion
   existant (`user_cg` → extraction → embeddings → Vision → faits → formules).
5. **Créer le contrat dans le portefeuille** : pour chaque document, le
   contrat correspondant est créé (ou retrouvé) dans `policies` avec le
   `user_id` de l'utilisateur connecté (JWT) — jamais un autre utilisateur.
   Limite de 10 contrats respectée (comme `POST /api/policies`). L'utilisateur
   n'a plus à ajouter ses contrats à la main.
6. **Tracer la connexion** (sans identifiant) : table `insurer_connections`
   (migration 016) — affichage + révocation par l'utilisateur. La table est
   créée automatiquement au premier import si elle n'existe pas encore.
7. **Consentement explicite** : l'import exige la case à cocher dans
   l'interface (champ `consent=true`) — sans elle, l'API répond
   `400 CONSENT_REQUIRED`.

## 2. Architecture

```
FrontEnd/components/ConnectInsurerPage.tsx   — parcours guidé (choix, étapes,
                                                dépôt PDF, résultats, révocation)
FrontEnd/services/connectorService.ts        — client API /api/connectors
BackEnd/src/routes/connectors.ts             — API REST (flag, auth JWT, CSRF, consentement)
BackEnd/src/connectors/
  types.ts        — types communs + ConnectorError
  registry.ts     — registre + feature flag CONNECTORS_ENABLED (défaut false)
  maif.ts         — config MAIF (MAI01) + parsers HTML « Mes contrats/documents »
  axa.ts          — config AXA (AXA01) + parsers
  html.ts         — aides de parsing HTML (ancres, blocs, dates)
  productTypes.ts — table libellé → code type (AUT01, HAB01…)
  documentClassifier.ts — classification d'un PDF déposé (texte → signaux)
  sessionImport.ts — orchestration import → déduplication → user_cg + pipeline
                      + création du contrat (policies) + connexion
  index.ts        — exports
BackEnd/src/services/dbInitService.ts — initInsurerConnectionsTable (migration 016)
```

### Endpoints (`/api/connectors`, auth JWT + CSRF, flag requis)

| Méthode | Route | Rôle |
|---|---|---|
| GET | `/` | Liste des connecteurs |
| GET | `/:code` | Fiche connecteur (étapes, URLs, documents) |
| POST | `/:code/import` | Import PDF (multipart `files`, max 10, 4 Mo) + `consent=true` → 202 |
| POST | `/:code/parse-contracts` | Parse le HTML « Mes contrats » fourni → contrats |
| POST | `/:code/parse-documents` | Parse le HTML « Mes documents » fourni → documents |
| GET | `/:code/connections` | Connexions de l'utilisateur |
| DELETE | `/:code/connections/:id` | Révoquer une connexion |

Sans le flag : toutes les routes répondent `403 CONNECTORS_DISABLED`.
Sans consentement : l'import répond `400 CONSENT_REQUIRED`.

### Parsers HTML — socle d'automatisation future

`parseContractsPage` / `parseDocumentsPage` sont des fonctions pures (aucun
accès réseau, aucun identifiant) : elles transforment le HTML des pages de
l'espace client en contrats/documents structurés. Aujourd'hui, le HTML est
fourni par l'utilisateur (page copiée) ; demain, une extension navigateur
pourra le fournir directement. Les parsers sont « best-effort » et versionnés
(`parserVersion: 1`) : la structure des pages change sans prévenir et doit
être re-validée à chaque pilote avec un vrai compte.

## 3. Assureurs

### MAIF (MAI01) — pilote
- Connexion : maif.fr → « Mon compte » / « Espace personnel ». Identifiant :
  e-mail OU n° de sociétaire (7 chiffres + 1 lettre). Mot de passe / « code
  personnel ». FAQ : https://www.maif.fr/annexes/questions-reponses-technique/espace-personnel
- 2FA : « code personnel » + « appareils de confiance » — pas de 2FA SMS
  systématique documentée → `twoFactor: 'unknown'`, à confirmer au pilote.
- Documents : attestations par contrat (carte verte, habitation, scolaire),
  « Mes documents » (relevé d'informations auto).

### AXA (AXA01)
- Connexion : https://espaceclient.axa.fr/ (ou axa.fr → « Espace client »).
  Identifiant : e-mail ou n° de client ; mot de passe (clavier virtuel possible).
- 2FA : **code à usage unique par SMS/e-mail après le mot de passe** —
  indispensable, il doit être saisi par l'utilisateur au moment de la
  connexion. Une session automatisée ne peut pas s'ouvrir sans lui.
- Documents : « Mes documents » (attestations, CP, avis d'échéance) ; relevé
  de situation auto dans « Mon assurance auto » → « Mes documents ».

## 4. Sécurité — ce qui est garanti, ce qui ne l'est pas

Garanti par construction :
- Aucun champ « mot de passe assureur » dans l'API (ni dans l'UI) ; rien à
  stocker, rien à fuiter, rien à journaliser.
- Consentement explicite exigé avant tout import (case à cocher + `400
  CONSENT_REQUIRED` sans elle).
- Les documents importés et les contrats créés sont isolés par utilisateur
  (`owner` = e-mail JWT pour `user_cg`, `user_id` du JWT pour `policies` —
  mêmes contrôles que `/api/cg/user/upload` et `POST /api/policies`).
- Les PDF sont validés (MIME + extension, 4 Mo max) ; la classification est
  locale (pdf-parse, 0 token Gemini).
- Un document détecté comme un autre assureur (confiance ≥ 0,5) est refusé
  pour le connecteur courant.
- La déduplication ne peut pas rattacher un document à un autre utilisateur :
  la CG centrale est partagée (lecture seule), le document personnel est
  cherché uniquement parmi les `user_cg` du même e-mail, le contrat uniquement
  parmi les `policies` du même `user_id`.
- La connexion est révocable par l'utilisateur (DELETE).

Non garanti / limites connues :
- Les parsers HTML n'ont été testés que sur des fixtures (pas de vrai compte)
  : leur fiabilité réelle est inconnue avant le pilote.
- La classification est heuristique (mots-clés) : confiance < 0,5 = l'UI
  invite l'utilisateur à vérifier (et le contrat créé est marqué
  `needs_review` dans ses métadonnées).
- La déduplication des CG repose sur l'empreinte du texte extrait : si
  l'extraction diffère (autre version du PDF, autre extracteur), la CG peut
  être importée une seconde fois dans `user_cg` (sans danger : le contrat
  reste rattaché au bon utilisateur, simplement sans lien central).
- L'upload + pipeline restent soumis aux limites Vercel Hobby (4,5 Mo par
  requête, fonctions ≤ 60 s) comme l'upload manuel existant.

## 5. Questions DPO / juridiques — TOUJOURS OUVERTES (activation décidée sans feu vert)

Rémi a décidé le 26/12/2026 (19:19) d'activer la fonction malgré l'absence de
feu vert, en connaissance de cause. Ces questions restent à trancher :

1. **CGU des assureurs** : l'accès à l'espace client est-il autorisé pour un
   tiers (BienCouvert) quand c'est l'utilisateur lui-même qui se connecte et
   télécharge ses propres documents ? Vérifier les CGU MAIF puis AXA
   (clauses « usage personnel », « extraction automatisée », « revente /
   réutilisation des données »).
2. **Données personnelles** : les documents importés (CP, attestations)
   contiennent des données personnelles (nom, adresse, n° de contrat, primes).
   Base légale (consentement / exécution du contrat), durées de conservation,
   droit à l'effacement : aligner sur la politique déjà en place pour
   l'upload manuel (même pipeline, mêmes tables).
3. **Partage avec un tiers** : l'utilisateur autorise-t-il explicitement
   BienCouvert à traiter les documents de son assureur ? ✅ Case de
   consentement explicite ajoutée dans le parcours avant le dépôt (26/12).
4. **Automatisation future** : si une extension navigateur lit les pages de
   l'espace client, le périmètre change (lecture automatisée de pages
   authentifiées) : nouvelle validation DPO avant de la construire.
5. **AXA 2FA** : aucune donnée de session n'est conservée ; le code SMS reste
   entre l'utilisateur et AXA — à confirmer comme conforme (aucune donnée
   d'authentification ne transite par BienCouvert, même transitoirement).

## 6. Activation du pilote MAIF

1. ~~Appliquer la migration 016 en production (console SQL Neon)~~ — la table
   `insurer_connections` est désormais créée automatiquement au premier import
   par le code (`ensureInsurerConnectionsTable`, best-effort) ; la console SQL
   n'est plus nécessaire. SQL de secours dans `BackEnd/src/services/dbInitService.ts`
   (`initInsurerConnectionsTable`).
2. ~~Obtenir le feu vert DPO (§5, points 1–3)~~ — **non obtenu** : activation
   décidée par Rémi le 26/12/2026 (19:19) en connaissance de cause ; le point 3
   (consentement explicite) est traité par la case à cocher ; les points 1, 2
   et 5 restent ouverts.
3. Définir `CONNECTORS_ENABLED=true` dans Vercel (Production + Preview),
   redéployer l'API. **C'est la dernière étape manuelle** (Vercel non
   connecté à l'agent : à faire dans le dashboard Vercel ou via le navigateur).
4. Pilote : un vrai compte MAIF, parcours complet (connexion → téléchargement
   → dépôt → détection → portefeuille), validation des parsers sur les vraies
   pages, ajustement de `parserVersion` si besoin. Vérifier en production que
   `GET /api/connectors` (authentifié) liste MAIF et AXA, et qu'un import de
   test crée bien le contrat dans le portefeuille.
5. Puis AXA (même protocole), puis les assureurs suivants un par un.

## 7. Tests

`BackEnd/src/__tests__/connectors/` (jest, aucune connexion réelle) :
- `maif.test.ts`, `axa.test.ts` — parsers sur fixtures HTML.
- `documentClassifier.test.ts` — classification de textes représentatifs.
- `registry.test.ts` — flag OFF par défaut, registre, fiche publique.
- `sessionImport.test.ts` — import simulé de bout en bout (détection +
  insertion user_cg + pipeline + garde-fous) + déduplication CG centrale
  (pas de ré-ingestion, contrat rattaché à `central_cg_id`) + doublon
  personnel (pas de second import) + limite de 10 contrats + création
  automatique de la table `insurer_connections`.

## 8. Ce qui reste manuel (et pourquoi)

- **La connexion à l'assureur** : l'utilisateur se connecte lui-même sur
  maif.fr / espaceclient.axa.fr (mot de passe + éventuel code 2FA). Une
  récupération 100 % automatique (l'appli va chercher les documents toute
  seule) est impossible sans les identifiants de l'utilisateur ou une
  extension navigateur — les deux sont exclus : identifiants jamais stockés,
  extension = nouvelle validation DPO.
- **Le téléchargement des PDF** : l'utilisateur télécharge ses conditions
  particulières et attestations depuis son espace client, puis les glisse
  dans BienCouvert. C'est le seul geste manuel du parcours (3 étapes :
  ouvrir → télécharger → déposer).
- **L'activation Vercel** : `CONNECTORS_ENABLED=true` (Production + Preview)
  + redéploiement, à faire dans le dashboard Vercel.

## 9. Extension navigateur (pilote MAIF, v0.1)

Principe intangible : l'utilisateur se connecte **lui-même** dans son propre
navigateur, sur maif.fr. L'extension ne voit jamais son mot de passe, ne se
connecte jamais à sa place, ne stocke aucun identifiant, ne contourne aucune
protection anti-bot. Elle ne lit que les liens de documents et ne transmet
que les PDF que l'utilisateur choisit d'envoyer (clic « Envoyer », v0.1).

### Architecture

```
Extension/                          — Manifest V3, non publiée (mode développeur)
  manifest.json                     — permissions minimales (storage + tabs ; hôtes maif.fr + api.biencouvert.fr)
  content.js                        — détection des liens PDF sur maif.fr, récupération avec la session
  background.js                     — service worker : file d'envoi, appels API, état
  popup.html/.css/.js               — appariement, analyse, envoi, état, dissociation
  selectors-maif-v1.json            — sélecteurs v1 (copie embarquée ; la version API prime)
BackEnd/src/connectors/
  extensionDevices.ts               — codes d'appariement + tokens d'appareil opaques
  extensionSelectors.ts             — sélecteurs versionnés (v1, génériques)
BackEnd/src/routes/extension.ts     — API /api/connectors/extension/*
FrontEnd/services/extensionService.ts + components/ExtensionPairing.tsx
                                    — code d'appariement + appareils (dans ConnectInsurerPage)
```

### Endpoints (`/api/connectors/extension`, flag `CONNECTORS_ENABLED` requis)

| Méthode | Route | Auth | Rôle |
|---|---|---|---|
| POST | `/pairing-code` | cookie + CSRF | Génère un code à 6 chiffres (10 min) |
| POST | `/pair` | code à usage unique | Échange le code contre un token d'appareil opaque (90 jours) |
| POST | `/import` | Bearer token d'appareil | Import PDF (multipart `files`, max 10, 4 Mo) → 202, déduplication par hash |
| GET | `/status` | Bearer token d'appareil | État pour la popup (appareil, compte, derniers imports) |
| GET | `/selectors?insurer=MAI01` | Bearer token d'appareil | Sélecteurs versionnés (v1) |
| GET | `/devices` | cookie | Appareils associés au compte |
| DELETE | `/devices/:id` | cookie + CSRF | Révoque un appareil |
| DELETE | `/devices/me` | Bearer token d'appareil | L'extension révoque son propre appareil |

Montage : `app.use('/api/connectors/extension', extensionRoutes)` **avant**
`/api/connectors` dans `BackEnd/src/index.ts`, **sans** `csrfMiddleware` —
l'auth Bearer opaque n'est pas une credential ambiante (même raisonnement
que le bypass Capacitor). Seules les routes cookie (`/pairing-code`,
`/devices/:id`) valident le CSRF (instance `doubleCsrf` locale, même secret).

### Token d'appareil

- Opaque, aléatoire (256 bits), stocké **hashé** (SHA-256) en base, jamais en
  clair. Pas un JWT : il n'est accepté que par `extensionAuthMiddleware`
  (les autres routes le rejetteraient via `jwt.verify`).
- Validité 90 jours, révocable immédiatement (table `extension_devices`,
  migration 017). `last_used_at` mis à jour en best-effort.
- Code d'appariement : 6 chiffres, TTL 10 min, usage unique, stocké hashé
  (table `extension_pairing_codes`, migration 017). Force brute bornée par
  le rate limiting général (100 req / 15 min / IP).

### Déduplication

`importConnectorDocuments` calcule le SHA-256 de chaque PDF et refuse ceux
dont le hash existe déjà pour l'utilisateur (`user_cg.metadata->>'sha256'`) :
raison « Doublon », jamais ré-ingéré. La provenance est tracée dans les
métadonnées (`source: "extension:mai01"`). Le même mécanisme sert l'import
manuel des connecteurs.

### Limites v0.1 (honnêtes)

- Sélecteurs **génériques** (liens PDF + mots-clés du titre), non validés sur
  les vraies pages MAIF — le pilote avec un vrai compte fixera la v2.
- Envoi par clic uniquement (pas de détection en arrière-plan — v2).
- Documents générés à la demande (lien non-PDF direct) : signalés, à déposer
  manuellement.
- Session MAIF expirée → l'extension demande une reconnexion, ne se
  reconnecte jamais seule.

### Points DPO / juridiques toujours ouverts (avant publication Store)

- Consentement explicite (case à cocher) à ajouter ; le clic « Envoyer »
  vaut consentement par envoi en v0.1 — à confirmer avec le DPO.
- CGU MAIF : extraction automatisée interdite dans certains documents du
  groupe ; position défendable (l'utilisateur agit dans son propre
  navigateur, sur ses propres données) à confirmer par le DPO + position
  écrite de MAIF si possible.
- Données de santé potentielles (mutuelle) : consentement explicite requis.
- Publication Chrome Web Store : politique de confidentialité, déclaration
  des pratiques, compte développeur (5 $) — étape 4 du plan.
