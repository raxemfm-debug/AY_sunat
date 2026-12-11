-- ============================================================================
-- Código de establecimiento anexo por empresa y cuotas de facturas al crédito
-- ============================================================================

-- Código de establecimiento anexo registrado en SUNAT (cbc:AddressTypeCode).
-- '0000' = domicilio fiscal. Las empresas existentes quedan con '0000', que es lo que ya se enviaba.
ALTER TABLE companies
  ADD COLUMN IF NOT EXISTS establishment_code VARCHAR(4) NOT NULL DEFAULT '0000';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_companies_establishment_code') THEN
    ALTER TABLE companies
      ADD CONSTRAINT chk_companies_establishment_code CHECK (establishment_code ~ '^[0-9]{4}$');
  END IF;
END $$;

-- Factura al crédito (RS 193-2020/SUNAT): monto neto pendiente de pago y cuotas.
-- installments: [{ "number": 1, "amount": "118.00", "dueDate": "2027-01-08" }, ...]
ALTER TABLE cpe_documents
  ADD COLUMN IF NOT EXISTS pending_amount NUMERIC(14, 2),
  ADD COLUMN IF NOT EXISTS installments JSONB;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_cpe_installments_array') THEN
    ALTER TABLE cpe_documents
      ADD CONSTRAINT chk_cpe_installments_array CHECK (installments IS NULL OR jsonb_typeof(installments) = 'array');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_cpe_pending_amount') THEN
    ALTER TABLE cpe_documents
      ADD CONSTRAINT chk_cpe_pending_amount CHECK (pending_amount IS NULL OR pending_amount > 0);
  END IF;
END $$;
