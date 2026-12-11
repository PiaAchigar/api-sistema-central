-- 1.75.0/01 — Alerta de saldo de la cuenta de OpenAI.
--
-- ai_account_status: una sola fila.
-- - blocked_reason / blocked_at: OpenAI rechazó un pedido (sin_credito | clave_invalida).
--   NULL = anda. Lo escribe la API sola.
-- - balance_usd / balance_set_at / balance_expires_on: lo que carga Laura a mano,
--   porque OpenAI no ofrece una forma de consultar el saldo. NULL = sin cargar.
--
-- ORDEN DE DEPLOY: ANTES de deployar la API.
--
-- Una sola sentencia (DO), idempotente.
DO $$
BEGIN
  CREATE TABLE IF NOT EXISTS ai_account_status (
    id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    blocked_reason varchar(20) CHECK (blocked_reason IN ('sin_credito','clave_invalida')),
    blocked_at timestamp,
    balance_usd numeric(10,2) CHECK (balance_usd >= 0),
    balance_set_at timestamp,
    balance_expires_on date,
    updated_at timestamp NOT NULL DEFAULT now()
  );
  INSERT INTO ai_account_status (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

  -- Como el resto de las tablas: sin políticas, sólo entra la API.
  ALTER TABLE ai_account_status ENABLE ROW LEVEL SECURITY;

  RAISE NOTICE '1.75.0/01: estado de la cuenta de IA listo';
END $$;

-- Verificación (correr aparte):
-- SELECT * FROM ai_account_status;
