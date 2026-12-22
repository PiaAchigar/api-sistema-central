import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../db/schema";
import type { Db } from "../db/client";
import type { AppBindings } from "../env";
import { OpenAIError } from "../lib/openai-errors";
import {
  abrirBorrador,
  BELLA_USER_ID,
  borradorVigente,
  completarBorrador,
  descartarBorrador,
  tomarBorrador,
  updateBellaConfig,
} from "../repositories/bella.repo";
import { addAgentMessage, addContactMessage, listConversations } from "../repositories/conversations.repo";
import { fusionarConversacion } from "../repositories/contact-merge.repo";
import type { DatosDeBella } from "./bella-datos";
import type { ModeloDeChat, RespuestaDeBella } from "./bella-modelo";
import { cierreDeBella, generarBorrador, pensarRespuesta, type DependenciasDeBella } from "./bella.service";
import { avisarFueraDeHorario } from "./fuera-de-horario.service";
import { pedirBorrador } from "./mensaje-entrante.service";

const pg = postgres("postgresql://piubella:piubella@localhost:5499/piubella", {
  max: 4, fetch_types: false, prepare: false,
});
const db = drizzle(pg, { schema }) as unknown as Db;
const env = {} as AppBindings;
const QA = "ZZ_QA_BELLA_";
const LIKE = "ZZ\\_QA\\_BELLA\\_%";
let configPrevia: Record<string, unknown>;

async function limpiar() {
  const convs = pg`SELECT id FROM conversations WHERE contact_id IN (SELECT id FROM contacts WHERE name LIKE ${LIKE})`;
  await pg`DELETE FROM delivery_logs WHERE conversation_id IN (${convs})`;
  await pg`DELETE FROM messages WHERE conversation_id IN (${convs})`;
  await pg`DELETE FROM conversations WHERE contact_id IN (SELECT id FROM contacts WHERE name LIKE ${LIKE})`;
  await pg`DELETE FROM contacts WHERE name LIKE ${LIKE}`;
}
beforeAll(async () => {
  configPrevia = (await pg`SELECT * FROM bella_config`)[0]!;
});
beforeEach(async () => {
  await pg`UPDATE bella_config SET is_enabled = true, after_hours_enabled = true, after_hours_text = 'Volvemos {cuándo}.'`;
});
afterEach(limpiar);
afterAll(async () => {
  await pg`UPDATE bella_config SET is_enabled = ${configPrevia.is_enabled as boolean}, after_hours_enabled = ${configPrevia.after_hours_enabled as boolean}, after_hours_text = ${configPrevia.after_hours_text as string}`;
  await pg.end();
});

async function conv(n: string, channel = "whatsapp") {
  const [ct] = await pg`INSERT INTO contacts (id, name, is_archived) VALUES (gen_random_uuid(), ${QA + n}, false) RETURNING id`;
  const [cv] = await pg`
    INSERT INTO conversations (id, contact_id, channel, status, assigned_agent_id)
    VALUES (gen_random_uuid(), ${ct!.id}, ${channel}, 'open', ${BELLA_USER_ID}) RETURNING id`;
  return cv!.id as string;
}
const escribe = async (c: string, t: string) => (await addContactMessage(db, c, t))!.id;

const datos = (): DatosDeBella => ({
  contexto: { texto: "", estado: { abierto: false, cuando: "mañana a partir de las 8", cerroEl: new Date() } },
  herramientas: [],
  consultados: { importes: [14000], servicios: [{ id: "s1", nombre: "Botox", contraindicaciones: null }] },
});
const que = (r: Partial<RespuestaDeBella>) => {
  const modelo = vi.fn<ModeloDeChat>(async () => ({
    respuesta: { accion: "responder", respuesta: "", motivo: "", servicios_citados: [], ...r },
    inputTokens: 10, outputTokens: 5,
  }));
  const deps: DependenciasDeBella = { preparar: async () => datos(), modelo, nombreDelModelo: "prueba" };
  return { modelo, deps };
};

const RESERVA = {
  serviceId: "s1", serviceName: "Botox", providerId: "p1", providerName: "Tamara",
  start: "2027-01-04T12:00:00.000Z", durationMinutes: 60, nombreYApellido: null,
  etiqueta: "Botox · Lunes 4/1 9:00 · Tamara", frase: "botox el lunes 4/1 a las 9:00 con Tamara",
};

describe("qué contesta Bella", () => {
  const clienta = (texto: string) => [{ de: "clienta" as const, texto }];

  it("responde con un precio que está en la base y avisa si faltan contraindicaciones", async () => {
    const r = await pensarRespuesta(db, clienta("precio botox?"), que({ respuesta: "Sale $14.000 💕", servicios_citados: ["s1"] }).deps);
    expect(r).toMatchObject({ status: "pending", needsHuman: false, content: "Sale $14.000 💕" });
    expect(r.warnings).toEqual(["Botox no tiene contraindicaciones cargadas"]);
  });
  it("un precio inventado no llega al Inbox", async () => {
    const r = await pensarRespuesta(db, clienta("precio?"), que({ respuesta: "Sale $9.999" }).deps);
    expect(r).toMatchObject({ needsHuman: true, content: null, reason: expect.stringContaining("precio") });
  });
  it("pedir una persona deriva sin llamar a la IA, con el día y la hora", async () => {
    const { modelo, deps } = que({});
    const r = await pensarRespuesta(db, clienta("quiero hablar con una persona humana"), deps);
    expect(modelo).not.toHaveBeenCalled();
    expect(r).toMatchObject({ needsHuman: true, content: expect.stringContaining("mañana a partir de las 8") });
  });
  it("marca la derivación por falta de dato sólo cuando la IA lo dice", async () => {
    const falta = await pensarRespuesta(db, clienta("hacen peeling?"), que({ accion: "derivar", respuesta: "Te contesta el equipo", motivo: "No está el servicio", falta_dato: true }).deps);
    expect(falta).toMatchObject({ needsHuman: true, missingInfo: true });
    const salud = await pensarRespuesta(db, clienta("estoy embarazada"), que({ accion: "derivar", respuesta: "Te contesta el equipo", motivo: "Embarazo", falta_dato: false }).deps);
    expect(salud).toMatchObject({ needsHuman: true, missingInfo: false });
    const responde = await pensarRespuesta(db, clienta("hola"), que({ respuesta: "¡Hola!", falta_dato: true }).deps);
    expect(responde).toMatchObject({ needsHuman: false, missingInfo: false });
  });
  it("un audio deriva sin llamar a la IA", async () => {
    const { modelo, deps } = que({});
    const r = await pensarRespuesta(db, clienta("🎤 Mandó un audio (el CRM todavía no lo puede mostrar)"), deps);
    expect(modelo).not.toHaveBeenCalled();
    expect(r).toMatchObject({ needsHuman: true });
  });
  it("si la regla ya contestó todo, no deja borrador", async () => {
    expect(await pensarRespuesta(db, clienta("horario?"), que({ accion: "nada" }).deps)).toMatchObject({ status: "expired" });
  });
  it("los turnos los escribe el sistema donde la IA dejó la marca, y avisa que se revisen", async () => {
    const { deps } = que({ respuesta: "Tengo estos turnos:\n{turnos}\n¿Cuál preferís?" });
    const preparar = async () => ({ ...datos(), turnos: { bloques: ["• Lunes 14/12 con Tamara: 9:00"], avisos: ["Revisá la Agenda"] } });
    const r = await pensarRespuesta(db, clienta("que turnos hay?"), { ...deps, preparar });
    expect(r).toMatchObject({ needsHuman: false, content: "Tengo estos turnos:\n• Lunes 14/12 con Tamara: 9:00\n¿Cuál preferís?" });
    expect(r.warnings).toContain("Revisá la Agenda");
  });
  it("un horario inventado no llega al Inbox", async () => {
    for (const respuesta of ["Tengo lugar el martes a las 11:30", "Tengo {turnos}"]) {
      const r = await pensarRespuesta(db, clienta("turno?"), que({ respuesta }).deps);
      expect(r).toMatchObject({ needsHuman: true, content: null, reason: expect.stringContaining("horario") });
    }
  });
  it("puede repetir la hora que propuso la clienta", async () => {
    const r = await pensarRespuesta(db, clienta("puede ser a las 10?"), que({ accion: "derivar", respuesta: "El equipo te confirma el turno de las 10:00" }).deps);
    expect(r).toMatchObject({ needsHuman: true, content: expect.stringContaining("10:00") });
  });
  it("con {reserva} el borrador trae la reservation y la frase en el texto", async () => {
    const { deps } = que({ respuesta: "¡Listo! Te reservé {reserva}. Se guarda por 24 horas y el equipo te lo confirma por acá 😊" });
    const r = await pensarRespuesta(db, clienta("el lunes a las 9"), { ...deps, preparar: async () => ({ ...datos(), reserva: { valor: RESERVA } }) });
    expect(r).toMatchObject({
      needsHuman: false,
      content: "¡Listo! Te reservé botox el lunes 4/1 a las 9:00 con Tamara. Se guarda por 24 horas y el equipo te lo confirma por acá 😊",
      reservation: RESERVA,
    });
  });
  it("si deriva, un texto con {reserva} no llega al Inbox aunque haya propuesta", async () => {
    const { deps } = que({ accion: "derivar", motivo: "Dudas", respuesta: "Te reservé {reserva}" });
    const r = await pensarRespuesta(db, clienta("el lunes a las 9"), { ...deps, preparar: async () => ({ ...datos(), reserva: { valor: RESERVA } }) });
    expect(r).toMatchObject({ needsHuman: true, content: null, reservation: null });
  });
  it("{reserva} sin propuesta deriva sin texto", async () => {
    const r = await pensarRespuesta(db, clienta("el lunes a las 9"), que({ respuesta: "Te reservé {reserva}" }).deps);
    expect(r).toMatchObject({ needsHuman: true, content: null });
    expect(r.reservation ?? null).toBeNull();
  });
  it("propuesta sin {reserva} no guarda reservation", async () => {
    const { deps } = que({ respuesta: "¿Me confirmás el día?" });
    const r = await pensarRespuesta(db, clienta("el lunes"), { ...deps, preparar: async () => ({ ...datos(), reserva: { valor: RESERVA } }) });
    expect(r).toMatchObject({ needsHuman: false, content: "¿Me confirmás el día?" });
    expect(r.reservation ?? null).toBeNull();
  });
  it("con turnoPerdido escribe la disculpa con el turno perdido, avisa el choque y no deja la reservation", async () => {
    const { modelo, deps } = que({ respuesta: "¡Uy, perdón! El turno de {turno_perdido} se acaba de ocupar. Te paso lo que tengo libre:\n{turnos}\n¿Cuál te queda mejor?" });
    const preparar = async () => ({
      ...datos(),
      turnos: { bloques: ["• Martes 5/1 con Tamara: 10:00"], avisos: ["Revisá la Agenda"] },
      reserva: { valor: RESERVA },
    });
    const r = await pensarRespuesta(db, clienta("el lunes a las 9"), { ...deps, preparar }, { turnoPerdido: RESERVA.frase });
    expect(modelo.mock.calls[0]![0].cierre).toContain("{turno_perdido}");
    expect(r).toMatchObject({
      needsHuman: false,
      content: "¡Uy, perdón! El turno de botox el lunes 4/1 a las 9:00 con Tamara se acaba de ocupar. Te paso lo que tengo libre:\n• Martes 5/1 con Tamara: 10:00\n¿Cuál te queda mejor?",
    });
    expect(r.warnings).toContain("Ese horario se ocupó recién: Bella armó otro borrador con disculpas.");
    expect(r.reservation ?? null).toBeNull();
  });
  it("con turnoPerdido y sin {turno_perdido} deriva", async () => {
    const r = await pensarRespuesta(db, clienta("el lunes a las 9"), que({ respuesta: "Perdón, se ocupó." }).deps, { turnoPerdido: RESERVA.frase });
    expect(r).toMatchObject({ needsHuman: true, content: null });
  });
  it("a la IA no le llegan el teléfono ni el DNI", async () => {
    const { modelo, deps } = que({ respuesta: "ok" });
    await pensarRespuesta(db, clienta("soy ana 1144490001 dni 30123456, precio?"), deps);
    expect(JSON.stringify(modelo.mock.calls[0]![0].mensajes)).not.toMatch(/1144490001|30123456/);
  });
});

describe("el borrador en la base", () => {
  it("se genera, se ve en el hilo y marca la bandeja", async () => {
    const c = await conv("A");
    const b = await abrirBorrador(db, c, await escribe(c, "precio?"));
    await generarBorrador(db, env, b!, que({ respuesta: "Sale $14.000" }).deps);
    expect(await borradorVigente(db, c)).toMatchObject({ id: b, status: "pending", content: "¡Hola! ¿Cómo estás?\nSale $14.000" });
    expect((await listConversations(db, {})).find((x) => x.id === c)?.bella).toBe("borrador");
  });
  it("guarda la reserva propuesta, le pasa la conversación a Bella, y al rehacerlo se limpia", async () => {
    const c = await conv("R");
    const msg = await escribe(c, "el lunes a las 9");
    const b = await abrirBorrador(db, c, msg);
    const { deps } = que({ respuesta: "Te reservé {reserva}" });
    const preparar = vi.fn<DependenciasDeBella["preparar"]>(async () => ({ ...datos(), reserva: { valor: RESERVA } }));
    await generarBorrador(db, env, b!, { ...deps, preparar });
    expect(preparar.mock.calls[0]![1]).toMatchObject({ id: c, contactId: expect.any(String) });
    expect(await borradorVigente(db, c)).toMatchObject({ id: b, reservation: RESERVA });
    await descartarBorrador(db, { id: b!, conversationId: c, quien: null });
    expect(await abrirBorrador(db, c, msg, { deNuevo: true })).toBe(b);
    const [fila] = await pg`SELECT reservation, appointment_id FROM bella_drafts WHERE id = ${b!}`;
    expect(fila).toEqual({ reservation: null, appointment_id: null });
  });
  it("saluda por el nombre la primera vez, no repite, y el nombre no viaja a la IA", async () => {
    const c = await conv("Gonzalez Laura");
    const { modelo, deps } = que({ respuesta: "Sale $14.000" });
    const b1 = await abrirBorrador(db, c, await escribe(c, "precio?"));
    await generarBorrador(db, env, b1!, deps);
    expect((await borradorVigente(db, c))!.content).toBe("¡Hola Laura! ¿Cómo estás?\nSale $14.000");
    await addAgentMessage(db, c, "Sale $14.000", "bella");
    const b2 = await abrirBorrador(db, c, await escribe(c, "y en efectivo?"));
    await generarBorrador(db, env, b2!, deps);
    expect((await borradorVigente(db, c))!.content).toBe("Sale $14.000");
    expect(JSON.stringify(modelo.mock.calls)).not.toMatch(/Laura|Gonzalez/);
  });
  it("Meta reenvía el mismo mensaje: un solo borrador", async () => {
    const c = await conv("B");
    const m = await escribe(c, "hola");
    expect(await abrirBorrador(db, c, m)).toBeTruthy();
    expect(await abrirBorrador(db, c, m)).toBeNull();
  });
  it("llega otro mensaje mientras escribe: el viejo no aparece", async () => {
    const c = await conv("C");
    const viejo = await abrirBorrador(db, c, await escribe(c, "hola"));
    const nuevo = await abrirBorrador(db, c, await escribe(c, "precio de botox?"));
    expect(await completarBorrador(db, viejo!, { status: "pending", content: "viejo" })).toBe(false);
    expect(await borradorVigente(db, c)).toMatchObject({ id: nuevo, status: "generating" });
  });
  it("dos personas envían a la vez: sale una sola", async () => {
    const c = await conv("D");
    const b = (await abrirBorrador(db, c, await escribe(c, "hola")))!;
    await completarBorrador(db, b, { status: "pending", content: "Hola" });
    const p = { id: b, conversationId: c, texto: "Hola", quien: "qa" };
    const r = await Promise.all([tomarBorrador(db, p), tomarBorrador(db, p)]);
    expect(r.filter(Boolean)).toHaveLength(1);
  });
  it("distingue enviado de editado, y no acepta otra conversación", async () => {
    for (const [texto, estado] of [["Hola ", "sent"], ["Hola Ana", "edited"]] as const) {
      const c = await conv(estado);
      const b = (await abrirBorrador(db, c, await escribe(c, "hola")))!;
      await completarBorrador(db, b, { status: "pending", content: "Hola" });
      expect(await tomarBorrador(db, { id: b, conversationId: crypto.randomUUID(), texto, quien: null })).toBeNull();
      await tomarBorrador(db, { id: b, conversationId: c, texto, quien: null });
      expect((await pg`SELECT status FROM bella_drafts WHERE id = ${b}`)[0]!.status).toBe(estado);
    }
  });
  it("si la IA falla queda para reintentar, y se puede pedir de nuevo", async () => {
    const c = await conv("E");
    const b = (await abrirBorrador(db, c, await escribe(c, "hola")))!;
    await generarBorrador(db, env, b, { ...que({}).deps, modelo: async () => { throw new Error("sin crédito"); } });
    expect(await borradorVigente(db, c)).toMatchObject({ status: "failed", reason: "sin crédito" });
    expect(await pedirBorrador(db, c)).toBe(b);
    expect(await borradorVigente(db, c)).toMatchObject({ status: "generating" });
  });
  it("uno trabado hace más de un minuto se ve como fallado", async () => {
    const c = await conv("F");
    const b = await abrirBorrador(db, c, await escribe(c, "hola"));
    await pg`UPDATE bella_drafts SET updated_at = updated_at - interval '2 minutes' WHERE id = ${b}`;
    expect(await borradorVigente(db, c)).toMatchObject({ status: "failed" });
  });
  it("descartar y apagar a Bella lo sacan del hilo", async () => {
    for (const modo of ["descartar", "apagar"]) {
      const c = await conv(modo);
      const b = (await abrirBorrador(db, c, await escribe(c, "hola")))!;
      await completarBorrador(db, b, { status: "pending", content: "Hola" });
      if (modo === "descartar") await descartarBorrador(db, { id: b, conversationId: c, quien: null });
      else await updateBellaConfig(db, { isEnabled: false });
      expect(await borradorVigente(db, c)).toBeNull();
    }
  });
  it("no se pide si ya contestó una persona, si Bella está apagada o si es del formulario web", async () => {
    const c = await conv("G");
    await escribe(c, "hola");
    await addAgentMessage(db, c, "Hola!", "regla");
    expect(await pedirBorrador(db, c)).toBeTruthy(); // una regla no cuenta
    await addAgentMessage(db, c, "Soy Laura");
    expect(await pedirBorrador(db, c)).toBeNull();
    const web = await conv("H", "web");
    await escribe(web, "hola");
    expect(await pedirBorrador(db, web)).toBeNull();
    const off = await conv("I");
    await escribe(off, "hola");
    await updateBellaConfig(db, { isEnabled: false });
    expect(await pedirBorrador(db, off)).toBeNull();
  });
  it("fusionar dos conversaciones conserva los borradores", async () => {
    const a = await conv("J");
    const b = await conv("K");
    const br = await abrirBorrador(db, a, await escribe(a, "hola"));
    await db.transaction((tx) => fusionarConversacion(tx as never, a, b));
    expect((await pg`SELECT conversation_id FROM bella_drafts WHERE id = ${br}`)[0]!.conversation_id).toBe(b);
  });
});

describe("aviso fuera de horario", () => {
  // Horarios propios del test: no depende de los que carga Laura.
  let previos: Record<string, unknown>[];
  beforeAll(async () => {
    previos = await pg`SELECT * FROM open_hours`;
    await pg`DELETE FROM open_hours`;
    for (let d = 0; d < 7; d++) {
      await pg`INSERT INTO open_hours (id, day_of_week, opening_time, closing_time, is_open) VALUES (gen_random_uuid(), ${d}, '08:00', '20:00', true)`;
    }
  });
  afterAll(async () => {
    await pg`DELETE FROM open_hours`;
    for (const h of previos) await pg`INSERT INTO open_hours ${pg(h as never)}`;
  });
  const cerrado = () => {
    const d = new Date();
    d.setUTCHours(4, 0, 0, 0); // 01:00 en Argentina
    d.setUTCDate(d.getUTCDate() + 1);
    return d;
  };
  const avisos = async (c: string) =>
    pg`SELECT content FROM messages WHERE conversation_id = ${c} AND origin = 'fuera_de_horario'`;

  it("sale una sola vez aunque entren dos mensajes juntos", async () => {
    const c = await conv("L");
    const p = { conversationId: c, channel: "whatsapp" };
    await Promise.all([avisarFueraDeHorario(db, env, p, cerrado()), avisarFueraDeHorario(db, env, p, cerrado())]);
    expect(await avisos(c)).toEqual([{ content: "Volvemos hoy a partir de las 8." }]);
  });
  it("no sale de día, ni apagado, ni por el formulario web, ni si hay alguien contestando", async () => {
    const c = await conv("M");
    const p = { conversationId: c, channel: "whatsapp" };
    const dia = cerrado();
    dia.setUTCHours(15);
    expect(await avisarFueraDeHorario(db, env, p, dia)).toBe(false);
    expect(await avisarFueraDeHorario(db, env, { ...p, channel: "web" }, cerrado())).toBe(false);
    await addAgentMessage(db, c, "acá estoy");
    const hace10 = new Date(cerrado().getTime() - 10 * 60_000).toISOString();
    await pg`UPDATE messages SET created_at = ${hace10} WHERE conversation_id = ${c}`;
    expect(await avisarFueraDeHorario(db, env, p, cerrado())).toBe(false);
    await pg`UPDATE messages SET origin = 'regla' WHERE conversation_id = ${c}`;
    expect(await avisarFueraDeHorario(db, env, p, cerrado())).toBe(true); // una regla no es una persona
    await pg`UPDATE conversations SET after_hours_sent_at = NULL WHERE id = ${c}`;
    await updateBellaConfig(db, { afterHoursEnabled: false });
    expect(await avisarFueraDeHorario(db, env, p, cerrado())).toBe(false);
  });
});

describe("cierreDeBella", () => {
  it("sin respuesta previa, sólo pide contestar", () => {
    expect(cierreDeBella([{ de: "equipo", texto: "¡Hola!" }, { de: "clienta", texto: "horarios?" }])).not.toContain("ya se le envió");
  });
  it("nombra lo que se mandó después del último mensaje, y sólo eso", () => {
    const c = cierreDeBella([
      { de: "equipo", texto: "viejo" },
      { de: "clienta", texto: "horarios?" },
      { de: "equipo", texto: "De 8 a 21" },
    ]);
    expect(c).toContain("De 8 a 21");
    expect(c).not.toContain("viejo");
  });
});

describe("cuenta de OpenAI sin saldo", () => {
  it("el borrador queda fallado con un motivo claro y se prende la alerta", async () => {
    const [previa] = await pg`SELECT blocked_reason, blocked_at FROM ai_account_status`;
    const [ct] = await pg`INSERT INTO contacts (id, name) VALUES (gen_random_uuid(), ${`${QA}SALDO`}) RETURNING id`;
    const [cv] = await pg`INSERT INTO conversations (id, contact_id, channel) VALUES (gen_random_uuid(), ${ct!.id}, 'whatsapp') RETURNING id`;
    const [m] = await pg`INSERT INTO messages (id, conversation_id, sender_type, content, created_at) VALUES (gen_random_uuid(), ${cv!.id}, 'contact', 'precio?', now()) RETURNING id`;
    const id = (await abrirBorrador(db, cv!.id, m!.id))!;
    await generarBorrador(db, env, id, {
      preparar: async () => ({ contexto: { texto: "", estado: null }, herramientas: [], consultados: { importes: [], servicios: [] } }),
      modelo: () => Promise.reject(new OpenAIError("sin crédito", "insufficient_quota")),
      nombreDelModelo: "x",
    });
    const [b] = await pg`SELECT status, reason FROM bella_drafts WHERE id = ${id}`;
    const [c] = await pg`SELECT blocked_reason FROM ai_account_status`;
    await pg`UPDATE ai_account_status SET ${pg(previa!)}`;
    expect(b).toMatchObject({ status: "failed", reason: "La cuenta de OpenAI se quedó sin saldo" });
    expect(c!.blocked_reason).toBe("sin_credito");
  });
});
