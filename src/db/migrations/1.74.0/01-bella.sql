-- 1.74.0/01 — Bella IA, etapa 1: borradores en el Inbox.
--
-- - users: fila "Bella IA" con id fijo y SIN auth_id (no puede iniciar sesión).
-- - bella_config: una sola fila. Todo arranca APAGADO.
-- - bella_drafts: un borrador por mensaje de la clienta.
-- - messages.origin: persona | regla | bella | fuera_de_horario. NULL = mensaje viejo.
-- - conversations.after_hours_sent_at: para mandar el aviso una sola vez por cierre.
--
-- ORDEN DE DEPLOY: ANTES de deployar la API (el Worker nuevo lee las columnas).
--
-- Una sola sentencia (DO), idempotente.
DO $$
BEGIN
  INSERT INTO users (id, full_name, role, is_active, created_at, updated_at)
  VALUES ('be11a000-0000-4000-8000-000000000001', 'Bella IA', 'bot', true, now(), now())
  ON CONFLICT (id) DO NOTHING;

  ALTER TABLE messages ADD COLUMN IF NOT EXISTS origin varchar(20);
  ALTER TABLE conversations ADD COLUMN IF NOT EXISTS after_hours_sent_at timestamp;

  CREATE TABLE IF NOT EXISTS bella_config (
    id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    is_enabled boolean NOT NULL DEFAULT false,
    model varchar(100) NOT NULL DEFAULT 'gpt-6-luna',
    after_hours_enabled boolean NOT NULL DEFAULT false,
    after_hours_text text NOT NULL DEFAULT '¡Gracias por escribirnos! 💕 Te respondemos {cuándo}.',
    updated_at timestamp NOT NULL DEFAULT now()
  );
  INSERT INTO bella_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

  CREATE TABLE IF NOT EXISTS bella_drafts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    trigger_message_id uuid NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
    status varchar(20) NOT NULL DEFAULT 'generating'
      CHECK (status IN ('generating','pending','sent','edited','discarded','expired','failed')),
    content text,
    needs_human boolean NOT NULL DEFAULT false,
    reason text,
    warnings text[] NOT NULL DEFAULT '{}',
    sources jsonb,
    model varchar(100),
    input_tokens integer,
    output_tokens integer,
    sent_message_id uuid REFERENCES messages(id) ON DELETE SET NULL,
    resolved_by varchar(255),
    resolved_at timestamp,
    created_at timestamp NOT NULL DEFAULT now(),
    updated_at timestamp NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_bella_drafts_conversacion
    ON bella_drafts (conversation_id, created_at DESC);

  -- Como el resto de las tablas: sin políticas, sólo entra la API.
  ALTER TABLE bella_config ENABLE ROW LEVEL SECURITY;
  ALTER TABLE bella_drafts ENABLE ROW LEVEL SECURITY;

  RAISE NOTICE '1.74.0/01: Bella lista (apagada)';
END $$;

-- Verificación (correr aparte):
-- SELECT u.full_name, u.auth_id, c.is_enabled, c.after_hours_enabled, c.model
--   FROM users u, bella_config c WHERE u.id = 'be11a000-0000-4000-8000-000000000001';
