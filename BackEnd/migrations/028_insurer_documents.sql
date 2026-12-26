-- ============================================================================
-- Migration 028 : Inventaire documentaire (navigateur intégré, POC MAIF)
--
-- Objectif :
--   Conserver, par utilisateur et par assureur, l'inventaire des documents
--   vus dans l'espace assureur — pour ne télécharger que le nouveau ou le
--   modifié, et pour détecter les évolutions d'une synchronisation à l'autre.
--
-- Pourquoi le SHA-256 seul ne suffit pas (recommandation d'architecture
-- du 26/12/2026) : deux versions d'un même document peuvent avoir des
-- contenus légèrement différents (nouvelle date d'émission, régénération).
-- La clé de déduplication est donc l'URL normalisée (url_hash) ; la
-- version est incrémentée quand le contenu change (previous_sha256 garde
-- le hash précédent). Un historique complet (une ligne par version) est
-- une évolution prévue — pour le POC, une ligne par URL suffit.
--
-- Types des clés : users.id, user_cg.id et policies.id sont des INTEGER
-- (voir BackEnd/src/connectors/sessionImport.ts : RETURNING id as number).
-- Si le type réel différait, la création de la table échouerait
-- immédiatement (erreur de FK) — à vérifier au moment du push.
--
-- Idempotent : CREATE TABLE IF NOT EXISTS + CREATE INDEX IF NOT EXISTS.
-- ============================================================================

CREATE TABLE IF NOT EXISTS insurer_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  insurer_code VARCHAR(10) NOT NULL,
  contract_number VARCHAR(64),
  document_url TEXT NOT NULL,
  url_hash CHAR(64) NOT NULL,
  file_name VARCHAR(255),
  document_type VARCHAR(32) NOT NULL DEFAULT 'AUTRE',
  title TEXT,
  issued_date DATE,
  retrieved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sha256 CHAR(64),
  previous_sha256 CHAR(64),
  file_size INTEGER,
  version_no INTEGER NOT NULL DEFAULT 1,
  status VARCHAR(32) NOT NULL DEFAULT 'new',
  source VARCHAR(32) NOT NULL DEFAULT 'inapp:mai01',
  user_cg_id INTEGER REFERENCES user_cg(id) ON DELETE SET NULL,
  policy_id INTEGER REFERENCES policies(id) ON DELETE SET NULL,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_insurer_documents_user_url UNIQUE (user_id, url_hash),
  CONSTRAINT chk_insurer_documents_status
    CHECK (status IN ('new', 'known', 'updated', 'failed'))
);

CREATE INDEX IF NOT EXISTS idx_insurer_documents_user_insurer
  ON insurer_documents (user_id, insurer_code);
CREATE INDEX IF NOT EXISTS idx_insurer_documents_user_seen
  ON insurer_documents (user_id, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_insurer_documents_user_cg
  ON insurer_documents (user_cg_id) WHERE user_cg_id IS NOT NULL;

SELECT 'Migration 028 appliquée : table insurer_documents créée' AS status;
