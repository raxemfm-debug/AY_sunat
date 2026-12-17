-- ============================================================================
-- Cierre de permisos de PUBLIC en las tablas contables
-- ============================================================================
-- 20261124000200_accounting_ledger.sql revocó los permisos de anon, authenticated y
-- service_role, pero no los de PUBLIC. PostgreSQL no concede tablas a PUBLIC por defecto
-- y el esquema private ya no es accesible para PUBLIC; esto cierra el hueco igualmente,
-- como hacen las demás tablas de private. No modifica datos y puede reejecutarse.

REVOKE ALL ON TABLE private.accounting_fiscal_years,
    private.accounting_periods,
    private.accounting_journal_entries,
    private.accounting_journal_entry_lines,
    private.accounting_annual_closes
FROM PUBLIC, anon, authenticated, service_role;
