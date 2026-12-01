-- ============================================================================
-- MIGRACIÓN: CONTEO COMPARTIDO DE INICIOS DE SESIÓN FALLIDOS
-- Todas las instancias de la API leen y suman en la misma fila, así el freno de
-- fuerza bruta no se evade repartiendo intentos entre instancias.
-- No se guarda el correo ni la IP: solo el SHA-256 de la clave ("email:..." / "ip:...").
-- ============================================================================

CREATE TABLE IF NOT EXISTS private.login_attempts (
    key_hash CHAR(64) PRIMARY KEY,
    failures INTEGER NOT NULL,
    window_started_at TIMESTAMPTZ NOT NULL,
    CONSTRAINT chk_login_attempts_key_hash CHECK (key_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT chk_login_attempts_failures CHECK (failures > 0)
);

CREATE INDEX IF NOT EXISTS idx_login_attempts_window ON private.login_attempts (window_started_at);

ALTER TABLE private.login_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.login_attempts FROM PUBLIC, anon, authenticated, service_role;
