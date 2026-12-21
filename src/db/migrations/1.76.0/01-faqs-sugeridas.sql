-- 1.76.0/01 — Bella sugiere FAQs.
--
-- faq_suggestions: preguntas de clientas que Bella no supo contestar o que una
-- persona le corrigió, agrupadas por parecido. Laura las agrega a FAQs o las
-- descarta desde el CRM.
-- - question_key: la pregunta normalizada, para agrupar sin embedding.
-- - embedding: vector de text-embedding-3-small, NULL si no hubo clave de IA.
-- - status: pending | added | dismissed.
-- bella_drafts.missing_info: la IA derivó porque no tenía el dato.
--
-- ORDEN DE DEPLOY: ANTES de deployar la API.
--
-- Una sola sentencia (DO), idempotente.
DO $$
BEGIN
  CREATE TABLE IF NOT EXISTS faq_suggestions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    question text NOT NULL,
    question_key text NOT NULL,
    answer text NOT NULL,
    embedding vector(1536),
    times_asked integer NOT NULL DEFAULT 1,
    last_asked_at timestamp NOT NULL DEFAULT now(),
    status varchar(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','added','dismissed')),
    faq_id uuid REFERENCES automation_faqs(id) ON DELETE SET NULL,
    created_at timestamp NOT NULL DEFAULT now(),
    updated_at timestamp NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS faq_suggestions_status_idx ON faq_suggestions (status);
  CREATE INDEX IF NOT EXISTS faq_suggestions_key_idx ON faq_suggestions (question_key);

  -- Como el resto de las tablas: sin políticas, sólo entra la API.
  ALTER TABLE faq_suggestions ENABLE ROW LEVEL SECURITY;

  ALTER TABLE bella_drafts ADD COLUMN IF NOT EXISTS missing_info boolean NOT NULL DEFAULT false;

  RAISE NOTICE '1.76.0/01: sugerencias de FAQs listas';
END $$;
