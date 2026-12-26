# Connecteurs assureurs — connexion assistée aux espaces clients

**Statut :** code livré, **feature flag DÉSACTIVÉ par défaut** (`CONNECTORS_ENABLED=false`).
L'activation aux utilisateurs réels attend le feu vert juridique/DPO (voir §5).

## 1. Principe

L'utilisateur se connecte **lui-même**, dans son propre navigateur, sur le site
de son assureur (MAIF, AXA…). BienCouvert :

- ne voit **jamais** son mot de passe ;
- ne se connecte **jamais** à sa place ;
- ne stocke **aucun identifiant** assureur (ni en clair, ni chiffré) ;
- ne contourne **aucune** protection anti-bot (pas de faux navigateur, pas de
  résolution de captcha) : si le site bloque, le connecteur échoue proprement.

Ce que fait le connecteur :

1. **Guider** : étapes exactes par assureur + lien direct vers la page de
   connexion (`GET /api/connectors/:code`).
2. **Détecter automatiquement** : les PDF que l'utilisateur a téléchargés depuis
   son espace client sont classifiés (assureur, type de contrat, nature du
   document, n° de contrat, formule, dates, prime) sans appel LLM.
3. **Charger** : les documents rejoignent le pipeline d'ingestion existant
   (`user_cg` → extraction → embeddings → Vision → faits → formules), puis
   l'utilisateur ajoute chaque contrat détecté au portefeuille via
   `POST /api/policies` (limite 10, vérifications existantes).
4. **Tracer la connexion** (sans identifiant) : table `insurer_connections`
   (migration 016) — affichage + révocation par l'utilisateur.

## 2. Architecture

```
FrontEnd/components/ConnectInsurerPage.tsx   — parcours guidé (choix, étapes,
                                                dépôt PDF, résultats, révocation)
FrontEnd/services/connectorService.ts        — client API /api/connectors
BackEnd/src/routes/connectors.ts             — API REST (flag, auth JWT, CSRF)
BackEnd/src/connectors/
  types.ts        — types communs + ConnectorError
  registry.ts     — registre + feature flag CONNECTORS_ENABLED (défaut false)
  maif.ts         — config MAIF (MAI01) + parsers HTML « Mes contrats/documents »
  axa.ts          — config AXA (AXA01) + parsers HTML
  html.ts         — aides de parsing HTML (ancres, blocs, dates)
  productTypes.ts — table libellé → code type (AUT01, HAB01…)
  documentClassifier.ts — classification d'un PDF déposé (texte → signaux)
  sessionImport.ts — orchestration import → user_cg + pipeline + connexion
  index.ts        — exports
BackEnd/src/services/dbInitService.ts — initInsurerConnectionsTable (migration 016)
```

### Endpoints (`/api/connectors`, auth JWT + CSRF, flag requis)

| Méthode | Route | Rôle |
|---|---|---|
| GET | `/` | Liste des connecteurs |
| GET | `/:code` | Fiche connecteur (étapes, URLs, documents) |
| POST | `/:code/import` | Import PDF (multipart `files`, max 10, 4 Mo) → 202 |
| POST | `/:code/parse-contracts` | Parse le HTML « Mes contrats » fourni → contrats |
| POST | `/:code/parse-documents` | Parse le HTML « Mes documents » fourni → documents |
| GET | `/:code/connections` | Connexions de l'utilisateur |
| DELETE | `/:code/connections/:id` | Révoquer une connexion |

Sans le flag : toutes les routes répondent `403 CONNECTORS_DISABLED`.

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
- Les documents importés sont isolés par utilisateur (`owner` = e-mail JWT,
  mêmes contrôles que `/api/cg/user/upload`).
- Les PDF sont validés (MIME + extension, 4 Mo max) ; la classification est
  locale (pdf-parse, 0 token Gemini).
- Un document détecté comme un autre assureur (confiance ≥ 0,5) est refusé
  pour le connecteur courant.
- La connexion est révocable par l'utilisateur (DELETE).

Non garanti / limites connues :
- Les parsers HTML n'ont été testés que sur des fixtures (pas de vrai compte)
  : leur fiabilité réelle est inconnue avant le pilote.
- La classification est heuristique (mots-clés) : confiance < 0,5 = l'UI
  invite l'utilisateur à vérifier.
- La table `insurer_connections` doit exister en production (migration 016 —
  voir §6) ; en son absence, l'import continue mais la connexion n'est pas
  tracée (avertissement loggé).
- L'upload + pipeline restent soumis aux limites Vercel Hobby (4,5 Mo par
  requête, fonctions ≤ 60 s) comme l'upload manuel existant.

## 5. Questions DPO / juridiques — à trancher avant activation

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
   BienCouvert à traiter les documents de son assureur ? Ajouter une case de
   consentement explicite dans le parcours avant le dépôt (à faire avant
   activation).
4. **Automatisation future** : si une extension navigateur lit les pages de
   l'espace client, le périmètre change (lecture automatisée de pages
   authentifiées) : nouvelle validation DPO avant de la construire.
5. **AXA 2FA** : aucune donnée de session n'est conservée ; le code SMS reste
   entre l'utilisateur et AXA — à confirmer comme conforme (aucune donnée
   d'authentification ne transite par BienCouvert, même transitoirement).

## 6. Activation du pilote MAIF

1. Appliquer la migration 016 en production (console SQL Neon) :
   ```sql
   CREATE TABLE IF NOT EXISTS insurer_connections (
     id            SERIAL PRIMARY KEY,
     user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     insurer_code  VARCHAR(20) NOT NULL,
     status        VARCHAR(20) NOT NULL DEFAULT 'active',
     last_sync_at  TIMESTAMPTZ,
     created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     revoked_at    TIMESTAMPTZ
   );
   CREATE INDEX IF NOT EXISTS idx_insurer_connections_user ON insurer_connections(user_id);
   CREATE UNIQUE INDEX IF NOT EXISTS idx_insurer_connections_active
     ON insurer_connections(user_id, insurer_code) WHERE status = 'active';
   ```
   (La même DDL est exécutée au démarrage hors Vercel par
   `initInsurerConnectionsTable`.)
2. Obtenir le feu vert DPO (§5, points 1–3).
3. Définir `CONNECTORS_ENABLED=true` dans Vercel (Production + Preview),
   redéployer l'API.
4. Pilote : un vrai compte MAIF, parcours complet (connexion → téléchargement
   → dépôt → détection → portefeuille), validation des parsers sur les vraies
   pages, ajustement de `parserVersion` si besoin.
5. Puis AXA (même protocole), puis les assureurs suivants un par un.

## 7. Tests

`BackEnd/src/__tests__/connectors/` (jest, aucune connexion réelle) :
- `maif.test.ts`, `axa.test.ts` — parsers sur fixtures HTML.
- `documentClassifier.test.ts` — classification de textes représentatifs.
- `registry.test.ts` — flag OFF par défaut, registre, fiche publique.
- `sessionImport.test.ts` — import simulé de bout en bout (détection +
  insertion user_cg + pipeline + garde-fous), dépendances mockées.
