-- ============================================================================
-- MIGRACIÓN: COLA DE ENVÍO A SUNAT
-- - private.cpe_artifacts: XML firmado de cada comprobante (para reenviarlo sin
--   volver a firmar) y la CDR recibida.
-- - private.sunat_jobs: trabajos de envío (sendBill / sendSummary) y de consulta de
--   ticket (getStatus), con reintentos y reserva por trabajador.
--   Varios trabajadores pueden correr a la vez: cada uno toma trabajos con
--   FOR UPDATE SKIP LOCKED y una reserva (locked_until) que caduca si se cae.
-- ============================================================================

CREATE TABLE IF NOT EXISTS private.cpe_artifacts (
    cpe_id UUID PRIMARY KEY REFERENCES public.cpe_documents(id) ON DELETE CASCADE,
    company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
    zip_file_name VARCHAR(60) NOT NULL,
    xml_signed TEXT NOT NULL,
    cdr_xml TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cpe_artifacts_company ON private.cpe_artifacts (company_id);

CREATE TABLE IF NOT EXISTS private.sunat_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
    kind VARCHAR(12) NOT NULL CHECK (kind IN ('SEND_CPE', 'SEND_BATCH', 'POLL_BATCH')),
    target_id UUID NOT NULL,
    status VARCHAR(10) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'RUNNING', 'DONE', 'FAILED')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    max_attempts INTEGER NOT NULL CHECK (max_attempts BETWEEN 1 AND 100),
    run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    locked_by VARCHAR(100),
    locked_until TIMESTAMPTZ,
    last_error_code VARCHAR(40),
    last_error TEXT,
    result TEXT,
    created_by UUID REFERENCES private.app_users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ,
    CONSTRAINT chk_sunat_jobs_lock CHECK (status <> 'RUNNING' OR (locked_by IS NOT NULL AND locked_until IS NOT NULL))
);

-- Un solo trabajo pendiente o en curso por destino: encolar dos veces no duplica envíos.
CREATE UNIQUE INDEX IF NOT EXISTS uq_sunat_jobs_active
    ON private.sunat_jobs (kind, target_id) WHERE status IN ('PENDING', 'RUNNING');
CREATE INDEX IF NOT EXISTS idx_sunat_jobs_due ON private.sunat_jobs (run_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_sunat_jobs_running ON private.sunat_jobs (locked_until) WHERE status = 'RUNNING';
CREATE INDEX IF NOT EXISTS idx_sunat_jobs_company ON private.sunat_jobs (company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sunat_jobs_target ON private.sunat_jobs (kind, target_id);

ALTER TABLE private.cpe_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.sunat_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.cpe_artifacts FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE private.sunat_jobs FROM PUBLIC, anon, authenticated, service_role;
