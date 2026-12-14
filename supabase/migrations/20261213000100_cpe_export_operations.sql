-- ============================================================================
-- Exportación (afectación 40, tributo 9995 EXP): valor de venta propio
-- ============================================================================

-- Hasta ahora la afectación 40 no generaba XML; el valor de venta de exportación va en su propia
-- columna (campo 14 del RVIE y casilla 106 del 621), separado de las operaciones inafectas.
ALTER TABLE cpe_documents
  ADD COLUMN IF NOT EXISTS operaciones_exportacion NUMERIC(14, 2) NOT NULL DEFAULT 0.00;

-- Comprobantes ya calculados con todas sus líneas 40 (sin XML aceptado): su importe estaba en inafectas.
UPDATE cpe_documents d
   SET operaciones_exportacion = d.operaciones_inafectas,
       operaciones_inafectas = 0.00
 WHERE d.operaciones_exportacion = 0.00
   AND d.operaciones_inafectas > 0.00
   AND EXISTS (SELECT 1 FROM cpe_items i WHERE i.cpe_id = d.id)
   AND NOT EXISTS (SELECT 1 FROM cpe_items i WHERE i.cpe_id = d.id AND i.affectation_type <> '40');
