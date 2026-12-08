-- Comprobante que modifica una nota de crédito o débito de compras (campos 28 a 32 del RCE).
-- Se guarda como JSONB: { docType, series, correlative, issueDate, damCode? }.
ALTER TABLE private.purchase_documents
  ADD COLUMN IF NOT EXISTS modified_document JSONB;
