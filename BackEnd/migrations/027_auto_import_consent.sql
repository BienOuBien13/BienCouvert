-- ============================================================================
-- Migration 027 : Consentement permanent à l'import automatique des documents
-- partagés (partage mobile PWA + appli Android)
--
-- Objectif :
--   Permettre à l'utilisateur de régler UNE fois, dans Profil → Imports
--   automatiques, l'autorisation d'importer les PDF qu'il partage depuis une
--   autre appli (MAIF, Fichiers, Gmail…). La route POST /api/share/import
--   accepte alors l'import sans case à cocher à chaque fois ; sans ce flag
--   (et sans case unique), elle répond 400 CONSENT_REQUIRED.
--   Le flag est horodaté à l'activation et effacé à la révocation.
--
-- Idempotent : ADD COLUMN ... IF NOT EXISTS.
-- Application : console Neon (comme la migration 017), ou :
--   node run-migration-027.js   (variables POSTGRES_* de .env.production)
-- ============================================================================

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS auto_import_consent BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS auto_import_consent_at TIMESTAMPTZ;

COMMENT ON COLUMN users.auto_import_consent IS
  'Import automatique des documents PDF partagés depuis le mobile (PWA + Android). Réglé dans Profil → Imports automatiques, révocable.';

COMMENT ON COLUMN users.auto_import_consent_at IS
  'Horodatage de l''activation du consentement d''import automatique (NULL si révoqué / jamais activé).';

SELECT 'Migration 027 appliquée : consentement import automatique' AS status;
