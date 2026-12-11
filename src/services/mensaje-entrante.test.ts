import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { Hono } from "hono";
import type { AppBindings, Variables } from "../env";
import { auth } from "../middleware/auth";
import { crm } from "../routes/crm";
import { BELLA_USER_ID } from "../repositories/bella.repo";

/** De punta a punta por HTTP. Sin credencial de OpenAI en la base local, el
 *  borrador termina en `failed`: alcanza para probar el recorrido. */
const URL_DB = "postgresql://piubella:piubella@localhost:5499/piubella";
const pg = postgres(URL_DB, { max: 1, fetch_types: false, prepare: false });
const KEY = "qa-bella-key";
const ENV = { HYPERDRIVE: { connectionString: URL_DB }, API_KEY: KEY } as unknown as AppBindings;
const QA = "ZZ_QA_BELLARUTA_";
const LIKE = "ZZ\\_QA\\_BELLARUTA\\_%";
const app = new Hono<{ Bindings: AppBindings; Variables: Variables }>();
app.onError((e, c) => c.json({ error: e.message }, ((e as { status?: number }).status ?? 500) as 500));
app.use("*", auth);
app.route("/", crm);
const pendientes: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => void pendientes.push(p), passThroughOnException() {} };
const pedir = async (metodo: string, path: string, body?: unknown) => {
  const r = await app.request(
    path,
    { method: metodo, headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined },
    ENV,
    ctx as never,
  );
  return { status: r.status, json: (await r.json()) as any };
};

let previa: Record<string, any>;
async function limpiar() {
  await Promise.all(pendientes.splice(0));
  const convs = pg`SELECT id FROM conversations WHERE contact_id IN (SELECT id FROM contacts WHERE name LIKE ${LIKE})`;
  await pg`DELETE FROM delivery_logs WHERE conversation_id IN (${convs})`;
  await pg`DELETE FROM automation_runs WHERE conversation_id IN (${convs})`;
  await pg`DELETE FROM automation_rules WHERE name LIKE ${LIKE}`;
  await pg`DELETE FROM messages WHERE conversation_id IN (${convs})`;
  await pg`DELETE FROM conversations WHERE contact_id IN (SELECT id FROM contacts WHERE name LIKE ${LIKE})`;
  await pg`DELETE FROM contacts WHERE name LIKE ${LIKE}`;
}
beforeAll(async () => {
  previa = (await pg`SELECT * FROM bella_config`)[0]!;
  await pg`UPDATE bella_config SET is_enabled = true, after_hours_enabled = false`;
});
afterEach(limpiar);
afterAll(async () => {
  await pg`UPDATE bella_config SET is_enabled = ${previa.is_enabled}, after_hours_enabled = ${previa.after_hours_enabled}, after_hours_text = ${previa.after_hours_text}`;
  await pg.end();
});
async function conv(n: string) {
  const [ct] = await pg`INSERT INTO contacts (id, name, is_archived) VALUES (gen_random_uuid(), ${QA + n}, false) RETURNING id`;
  const [cv] = await pg`INSERT INTO conversations (id, contact_id, channel, status) VALUES (gen_random_uuid(), ${ct!.id}, 'whatsapp', 'open') RETURNING id`;
  return cv!.id as string;
}
async function borradorListo(c: string, texto: string) {
  const [m] = await pg`INSERT INTO messages (id, conversation_id, sender_type, content, created_at) VALUES (gen_random_uuid(), ${c}, 'contact', 'hola', now()) RETURNING id`;
  const [b] = await pg`INSERT INTO bella_drafts (conversation_id, trigger_message_id, status, content) VALUES (${c}, ${m!.id}, 'pending', ${texto}) RETURNING id`;
  return b!.id as string;
}

describe("Bella por HTTP", () => {
  it("la regla activa contesta también en una conversación de Bella, y Bella abre su borrador", async () => {
    const c = await conv("CONVIVEN");
    await pedir("PATCH", `/conversations/${c}`, { assignedAgentId: BELLA_USER_ID });
    await pg`
      INSERT INTO automation_rules (id, name, is_active, trigger_type, conditions, action_type, action_config)
      VALUES (gen_random_uuid(), ${QA + "REGLA"}, true, 'incoming_message',
              ${pg.json([{ type: "message_contains", value: "zzhorario" }])}, 'reply_text', ${pg.json({ text: "De 8 a 21" })})`;
    expect((await pedir("POST", `/conversations/${c}/simulate-inbound`, { content: "zzhorario?" })).status).toBe(201);
    const msgs = await pg`SELECT origin FROM messages WHERE conversation_id = ${c} AND sender_type = 'agent'`;
    expect(msgs).toEqual([{ origin: "regla" }]);
    expect(await pg`SELECT 1 FROM bella_drafts WHERE conversation_id = ${c}`).toHaveLength(1);
  }, 20_000);

  it("enviar el borrador: sale una vez y queda como de Bella", async () => {
    const c = await conv("ENVIAR");
    const b = await borradorListo(c, "Hola 💕");
    const r = await pedir("POST", `/conversations/${c}/messages`, { content: "Hola 💕", draftId: b });
    expect(r.status).toBe(201);
    expect((await pedir("POST", `/conversations/${c}/messages`, { content: "Hola 💕", draftId: b })).status).toBe(409);
    expect((await pg`SELECT status, sent_message_id FROM bella_drafts WHERE id = ${b}`)[0]).toEqual({ status: "sent", sent_message_id: r.json.id });
    expect((await pg`SELECT origin FROM messages WHERE id = ${r.json.id}`)[0]!.origin).toBe("bella");
  });

  it("si contesta una persona, o se la saca de la conversación, el borrador vence", async () => {
    for (const accion of ["contesta", "saca"]) {
      const c = await conv(accion);
      await borradorListo(c, "x");
      if (accion === "contesta") await pedir("POST", `/conversations/${c}/messages`, { content: "Soy Laura" });
      else await pedir("PATCH", `/conversations/${c}`, { assignedAgentId: null });
      expect((await pedir("GET", `/conversations/${c}/borrador`)).json).toEqual({ borrador: null });
    }
  });

  it("Bella aparece en el selector sólo si se la pide", async () => {
    const con = (await pedir("GET", "/deals/agents?incluirIA=1")).json as any[];
    expect(con.filter((a) => a.esIA)).toEqual([expect.objectContaining({ id: BELLA_USER_ID, nombreCorto: "🤖 Bella IA" })]);
    expect(((await pedir("GET", "/deals/agents")).json as any[]).some((a) => a.id === BELLA_USER_ID)).toBe(false);
  });

  it("la configuración se cambia por partes y el texto exige {cuándo}", async () => {
    expect((await pedir("PATCH", "/bella", { afterHoursText: "Hola" })).status).toBe(400);
    const r = await pedir("PATCH", "/bella", { afterHoursText: "Volvemos {cuándo}" });
    expect(r.json).toMatchObject({ isEnabled: true, afterHoursText: "Volvemos {cuándo}" });
  });
});
