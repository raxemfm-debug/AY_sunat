-- ============================================================================
-- MIGRACIÓN: CREDENCIALES CIFRADAS POR EMPRESA (CERTIFICADO DIGITAL Y CLAVE SOL)
-- - Solo se guarda texto cifrado (AES-256-GCM con clave por registro envuelta por la
--   clave maestra CREDENTIALS_MASTER_KEY, que vive solo en el servidor).
-- - metadata guarda datos no sensibles (titular, vencimiento, huella, pista del usuario SOL).
-- - Historial inmutable de altas, reemplazos, bajas y rotaciones (sin secretos).
-- - Las columnas antiguas de companies (sol_user_encrypted, sol_pass_encrypted, cert_alias)
--   quedan en desuso: la API ya no las lee ni las escribe para credenciales.
-- ============================================================================

CREATE TABLE IF NOT EXISTS private.company_credentials (
    company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
    kind VARCHAR(20) NOT NULL CHECK (kind IN ('CERTIFICATE', 'SOL')),
    key_id VARCHAR(32) NOT NULL CHECK (key_id ~ '^[A-Za-z0-9_-]{1,32}$'),
    ciphertext TEXT NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_by UUID REFERENCES private.app_users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (company_id, kind),
    CONSTRAINT chk_company_credentials_format CHECK (ciphertext LIKE 'aysv1:%'),
    CONSTRAINT chk_company_credentials_metadata CHECK (jsonb_typeof(metadata) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_company_credentials_key_id ON private.company_credentials (key_id);

CREATE TABLE IF NOT EXISTS private.company_credential_events (
    id BIGSERIAL PRIMARY KEY,
    company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
    kind VARCHAR(20) NOT NULL CHECK (kind IN ('CERTIFICATE', 'SOL')),
    action VARCHAR(30) NOT NULL CHECK (action IN ('CERTIFICATE_SET', 'CERTIFICATE_DELETED', 'SOL_SET', 'SOL_DELETED', 'KEY_ROTATED')),
    actor_user_id UUID,
    detail JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_company_credential_events_company ON private.company_credential_events (company_id, id DESC);

-- El historial no se edita ni se borra (salvo en cascada al eliminar la empresa).
CREATE OR REPLACE FUNCTION private.prevent_credential_event_changes()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'El historial de credenciales es inmutable.';
END;
$$;

DROP TRIGGER IF EXISTS trg_company_credential_events_immutable ON private.company_credential_events;
CREATE TRIGGER trg_company_credential_events_immutable
    BEFORE UPDATE ON private.company_credential_events
    FOR EACH ROW EXECUTE FUNCTION private.prevent_credential_event_changes();

ALTER TABLE private.company_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.company_credential_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.company_credentials FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE private.company_credential_events FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON SEQUENCE private.company_credential_events_id_seq FROM PUBLIC, anon, authenticated, service_role;
