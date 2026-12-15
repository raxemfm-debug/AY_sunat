-- ============================================================================
-- Logo y datos comerciales de la representación impresa (PDF A4 y ticket), por empresa
-- ============================================================================
-- settings: { primaryColor, accentColor, slogan, commercialAddress, phone, whatsapp, email, website,
--             socialMedia, commercialFooter, bankAccounts: [{ bank, currency, accountType, accountNumber, cci }] }
-- La API valida cada campo antes de guardar. El logo (PNG o JPEG, máx. 300 KB) va en logo_data.

CREATE TABLE IF NOT EXISTS private.company_branding (
    company_id UUID PRIMARY KEY REFERENCES public.companies(id) ON DELETE CASCADE,
    settings JSONB NOT NULL DEFAULT '{"bankAccounts": []}'::jsonb,
    logo_data BYTEA,
    logo_mime VARCHAR(20),
    logo_width INTEGER,
    logo_height INTEGER,
    logo_size INTEGER,
    logo_sha256 CHAR(64),
    logo_updated_at TIMESTAMPTZ,
    updated_by UUID REFERENCES private.app_users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_company_branding_settings CHECK (
        jsonb_typeof(settings) = 'object'
        AND jsonb_typeof(COALESCE(settings -> 'bankAccounts', '[]'::jsonb)) = 'array'
        AND jsonb_array_length(COALESCE(settings -> 'bankAccounts', '[]'::jsonb)) <= 4
    ),
    CONSTRAINT chk_company_branding_logo CHECK (
        (logo_data IS NULL AND logo_mime IS NULL AND logo_sha256 IS NULL)
        OR (
            logo_data IS NOT NULL
            AND logo_mime IN ('image/png', 'image/jpeg')
            AND octet_length(logo_data) BETWEEN 1 AND 307200
            AND logo_size = octet_length(logo_data)
            AND logo_width BETWEEN 32 AND 2000
            AND logo_height BETWEEN 32 AND 2000
            AND logo_sha256 ~ '^[0-9a-f]{64}$'
        )
    )
);

ALTER TABLE private.company_branding ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.company_branding FROM PUBLIC, anon, authenticated, service_role;
