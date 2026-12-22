-- 1.77.0/01 — Bella reserva turnos.
--
-- appointments.created_by_user_id: quién creó el turno. Bella usa su fila fija
--   de users (be11a000-…-000000000001). NULL en los turnos viejos y en los del equipo.
-- appointments.conversation_id: la conversación de WhatsApp de la que salió la reserva.
-- appointments.customer_created_by_bella: Bella creó la ficha para esta reserva
--   (la Agenda avisa que se revise que no esté repetida).
-- bella_drafts.reservation: la reserva que se crea al enviar el borrador.
-- bella_drafts.appointment_id: la reserva que se creó.
--
-- ORDEN DE DEPLOY: ANTES de deployar la API.
--
-- Una sola sentencia (DO), idempotente.
DO $$
BEGIN
  ALTER TABLE appointments ADD COLUMN IF NOT EXISTS created_by_user_id uuid;
  ALTER TABLE appointments ADD COLUMN IF NOT EXISTS conversation_id uuid;
  ALTER TABLE appointments ADD COLUMN IF NOT EXISTS customer_created_by_bella boolean NOT NULL DEFAULT false;
  ALTER TABLE bella_drafts ADD COLUMN IF NOT EXISTS reservation jsonb;
  ALTER TABLE bella_drafts ADD COLUMN IF NOT EXISTS appointment_id uuid;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_appointments_created_by_user') THEN
    ALTER TABLE appointments ADD CONSTRAINT fk_appointments_created_by_user
      FOREIGN KEY (created_by_user_id) REFERENCES users(id) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_appointments_conversation') THEN
    ALTER TABLE appointments ADD CONSTRAINT fk_appointments_conversation
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_bella_drafts_appointment') THEN
    ALTER TABLE bella_drafts ADD CONSTRAINT fk_bella_drafts_appointment
      FOREIGN KEY (appointment_id) REFERENCES appointments(id) ON DELETE SET NULL;
  END IF;

  CREATE INDEX IF NOT EXISTS idx_appointments_conversation
    ON appointments (conversation_id) WHERE conversation_id IS NOT NULL;
END $$;

-- Verificación (correr aparte):
-- SELECT column_name FROM information_schema.columns
--  WHERE (table_name = 'appointments' AND column_name IN ('created_by_user_id','conversation_id','customer_created_by_bella'))
--     OR (table_name = 'bella_drafts' AND column_name IN ('reservation','appointment_id'));
