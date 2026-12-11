import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
// @ts-ignore -- el proyecto no incluye @types/node; vitest corre en Node
import { execSync } from "node:child_process";

/** Migración 1.74.0: usuaria Bella, configuración y borradores. */
const sql = postgres("postgresql://piubella:piubella@localhost:5499/piubella", {
  max: 1,
  fetch_types: false,
  prepare: false,
});
const TAG = `ZZ_QA_BELLA_MIG_${Date.now()}`;
const BELLA = "be11a000-0000-4000-8000-000000000001";

const aplicar = () =>
  execSync(
    `DOCKER_CONTEXT=default docker exec -i piubella-db psql -U piubella -d piubella -v ON_ERROR_STOP=1 < "src/db/migrations/1.74.0/01-bella.sql"`,
    { stdio: "pipe" },
  );

describe("migración 1.74.0 — Bella", () => {
  let conv: string;
  let msg: string;
  beforeAll(async () => {
    aplicar();
    aplicar(); // idempotente
    const [ct] = await sql`INSERT INTO contacts (id, name) VALUES (gen_random_uuid(), ${TAG}) RETURNING id`;
    const [cv] = await sql`INSERT INTO conversations (id, contact_id, channel) VALUES (gen_random_uuid(), ${ct!.id}, 'whatsapp') RETURNING id`;
    conv = cv!.id;
    const [m] = await sql`INSERT INTO messages (id, conversation_id, sender_type, content) VALUES (gen_random_uuid(), ${conv}, 'contact', 'hola') RETURNING id`;
    msg = m!.id;
  });
  afterAll(async () => {
    await sql`DELETE FROM messages WHERE conversation_id = ${conv}`;
    await sql`DELETE FROM conversations WHERE id = ${conv}`;
    await sql`DELETE FROM contacts WHERE name = ${TAG}`;
    await sql.end();
  });

  it("Bella existe y no puede iniciar sesión", async () => {
    const r = await sql`SELECT full_name, auth_id FROM users WHERE id = ${BELLA}`;
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ full_name: "Bella IA", auth_id: null });
  });

  it("hay una sola configuración", async () => {
    await expect(sql`INSERT INTO bella_config (id) VALUES (2)`).rejects.toThrow();
    const [d] = await sql`
      SELECT column_default FROM information_schema.columns
      WHERE table_name = 'bella_config' AND column_name = 'is_enabled'`;
    expect(d!.column_default).toBe("false");
  });

  it("un borrador por mensaje, y se borra con la conversación", async () => {
    await sql`INSERT INTO bella_drafts (conversation_id, trigger_message_id) VALUES (${conv}, ${msg})`;
    await expect(
      sql`INSERT INTO bella_drafts (conversation_id, trigger_message_id) VALUES (${conv}, ${msg})`,
    ).rejects.toThrow();
    await sql`DELETE FROM messages WHERE id = ${msg}`;
    expect(await sql`SELECT 1 FROM bella_drafts WHERE conversation_id = ${conv}`).toHaveLength(0);
  });
});
