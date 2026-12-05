-- ============================================================================
-- MIGRACIÓN: RESUMEN DIARIO (RC) Y COMUNICACIÓN DE BAJA (RA)
-- - Un lote por envío a SUNAT (sendSummary), con su ticket y la CDR de getStatus.
-- - Correlativo por empresa, tipo y fecha de generación: RC-YYYYMMDD-N / RA-YYYYMMDD-N.
-- - Cada línea apunta a un comprobante emitido; un comprobante no puede estar en dos
--   lotes vigentes con la misma acción (informar o dar de baja).
-- ============================================================================

CREATE TABLE IF NOT EXISTS private.sunat_batches (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
    kind VARCHAR(2) NOT NULL CHECK (kind IN ('RC', 'RA')),
    identifier VARCHAR(20) NOT NULL CHECK (identifier ~ '^(RC|RA)-[0-9]{8}-[0-9]{1,5}$'),
    correlative INTEGER NOT NULL CHECK (correlative BETWEEN 1 AND 99999),
    reference_date DATE NOT NULL,
    issue_date DATE NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'GENERADO'
        CHECK (status IN ('GENERADO', 'EN_PROCESO', 'ACEPTADO', 'RECHAZADO', 'ERROR_ENVIO')),
    ticket VARCHAR(40),
    xml_signed TEXT NOT NULL,
    xml_hash VARCHAR(100) NOT NULL,
    sunat_response_code VARCHAR(10),
    sunat_description TEXT,
    cdr_xml TEXT,
    last_error TEXT,
    send_attempts INTEGER NOT NULL DEFAULT 0 CHECK (send_attempts >= 0),
    created_by UUID REFERENCES private.app_users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    sent_at TIMESTAMPTZ,
    resolved_at TIMESTAMPTZ,
    CONSTRAINT uq_sunat_batch_identifier UNIQUE (company_id, identifier),
    CONSTRAINT uq_sunat_batch_correlative UNIQUE (company_id, kind, issue_date, correlative),
    CONSTRAINT chk_sunat_batch_dates CHECK (reference_date <= issue_date),
    CONSTRAINT chk_sunat_batch_ticket CHECK (status NOT IN ('EN_PROCESO', 'ACEPTADO', 'RECHAZADO') OR ticket IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_sunat_batches_company ON private.sunat_batches (company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sunat_batches_pending ON private.sunat_batches (company_id, status) WHERE status IN ('GENERADO', 'EN_PROCESO', 'ERROR_ENVIO');

CREATE TABLE IF NOT EXISTS private.sunat_batch_lines (
    batch_id UUID NOT NULL REFERENCES private.sunat_batches(id) ON DELETE CASCADE,
    line_number INTEGER NOT NULL CHECK (line_number BETWEEN 1 AND 500),
    cpe_id UUID NOT NULL REFERENCES public.cpe_documents(id) ON DELETE RESTRICT,
    cpe_type VARCHAR(2) NOT NULL CHECK (cpe_type IN ('01', '03', '07')),
    full_number VARCHAR(20) NOT NULL,
    action VARCHAR(10) NOT NULL CHECK (action IN ('INFORM', 'VOID')),
    condition_code VARCHAR(1) CHECK (condition_code IN ('1', '2', '3')),
    void_reason VARCHAR(100),
    PRIMARY KEY (batch_id, line_number),
    CONSTRAINT uq_sunat_batch_line_cpe UNIQUE (batch_id, cpe_id),
    CONSTRAINT chk_sunat_batch_line_reason CHECK (action <> 'VOID' OR (void_reason IS NOT NULL AND length(btrim(void_reason)) > 0))
);

CREATE INDEX IF NOT EXISTS idx_sunat_batch_lines_cpe ON private.sunat_batch_lines (cpe_id, action);

ALTER TABLE private.sunat_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.sunat_batch_lines ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.sunat_batches FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE private.sunat_batch_lines FROM PUBLIC, anon, authenticated, service_role;
