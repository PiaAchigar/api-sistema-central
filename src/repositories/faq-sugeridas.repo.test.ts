import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { eq, inArray, like } from "drizzle-orm";
import * as schema from "../db/schema";
import { automationFaqs, bellaDrafts, conversations, faqSuggestions, messages } from "../db/schema";
import type { Db } from "../db/client";
import {
  agregarSugerencia,
  anotarSugerencia,
  candidataDeBorradorEnviado,
  candidataDeRespuestaManual,
  claveDePregunta,
  descartarSugerencia,
  listarSugerencias,
} from "./faq-sugeridas.repo";

const pg = postgres("postgresql://piubella:piubella@localhost:5499/piubella", { max: 2, fetch_types: false, prepare: false });
const db = drizzle(pg, { schema }) as unknown as Db;
const QA = "ZZQA";

/** Embedding de juguete: un 1 en la posición del tema. Mismo tema = idénticos. */
const embed = (tema: number) => async () => Array.from({ length: 1536 }, (_, i) => (i === tema ? 1 : 0));
const convs: string[] = [];
/** Fuera del rango de otros tests que listan mensajes (avisos del CRM). */
const VIEJO = new Date("2001-01-01T00:00:00Z");

async function limpiar() {
  await db.delete(faqSuggestions).where(like(faqSuggestions.question, `${QA}%`));
  await db.delete(automationFaqs).where(like(automationFaqs.question, `${QA}%`));
  // Por mensaje y no sólo por lista: así también se van los restos de una corrida cortada.
  const viejos = await db.select({ id: messages.conversationId }).from(messages).where(like(messages.content, `${QA}%`));
  const ids = [...new Set([...convs.splice(0), ...viejos.map((m) => m.id!)])];
  if (ids.length) {
    await db.delete(messages).where(inArray(messages.conversationId, ids));
    await db.delete(conversations).where(inArray(conversations.id, ids));
  }
}

async function charla(pregunta: string, borrador: Partial<typeof bellaDrafts.$inferInsert>, enviado?: string) {
  const [c] = await db.insert(conversations).values({}).returning({ id: conversations.id });
  convs.push(c!.id);
  const [m] = await db.insert(messages).values({ conversationId: c!.id, content: pregunta, senderType: "contact", createdAt: VIEJO }).returning({ id: messages.id });
  let sentMessageId: string | undefined;
  if (enviado) {
    const [s] = await db.insert(messages).values({ conversationId: c!.id, content: enviado, senderType: "agent", createdAt: VIEJO }).returning({ id: messages.id });
    sentMessageId = s!.id;
  }
  const [d] = await db
    .insert(bellaDrafts)
    .values({ conversationId: c!.id, triggerMessageId: m!.id, sentMessageId, ...borrador })
    .returning({ id: bellaDrafts.id });
  return { conversationId: c!.id, draftId: d!.id };
}

describe("FAQs sugeridas por Bella", () => {
  beforeEach(limpiar);
  afterAll(async () => {
    await limpiar();
    await pg.end();
  });

  it("normaliza la pregunta para agrupar sin embedding", () => {
    expect(claveDePregunta("¿Aceptan TARJETA de crédito?")).toBe("aceptan tarjeta de credito");
  });

  it("ignora mensajes muy cortos", async () => {
    expect(await anotarSugerencia(db, { pregunta: `${QA} ok`, respuesta: "👍" })).toBeNull();
  });

  it("agrupa preguntas parecidas, cuenta las veces y se queda con la última respuesta", async () => {
    await anotarSugerencia(db, { pregunta: `${QA} aceptan tarjeta?`, respuesta: "Sí" }, embed(3));
    await anotarSugerencia(db, { pregunta: `${QA} se puede pagar con credito?`, respuesta: "Sí, en 3 cuotas" }, embed(3));
    await anotarSugerencia(db, { pregunta: `${QA} tienen estacionamiento?`, respuesta: "No" }, embed(4));
    const lista = (await listarSugerencias(db)).filter((s) => s.question.startsWith(QA));
    expect(lista).toHaveLength(2);
    expect(lista[0]).toMatchObject({ question: `${QA} aceptan tarjeta?`, timesAsked: 2, answer: "Sí, en 3 cuotas" });
  });

  it("sin embedding agrupa por el texto normalizado", async () => {
    await anotarSugerencia(db, { pregunta: `${QA} Aceptan tarjeta?`, respuesta: "Sí" });
    await anotarSugerencia(db, { pregunta: `${QA} aceptan tarjeta`, respuesta: "Sí" }, async () => {
      throw new Error("sin clave");
    });
    const lista = (await listarSugerencias(db)).filter((s) => s.question.startsWith(QA));
    expect(lista).toHaveLength(1);
    expect(lista[0]!.timesAsked).toBe(2);
  });

  it("una descartada no vuelve a aparecer", async () => {
    const id = (await anotarSugerencia(db, { pregunta: `${QA} hacen tatuajes?`, respuesta: "No" }, embed(5)))!;
    expect(await descartarSugerencia(db, id)).toBe(true);
    await anotarSugerencia(db, { pregunta: `${QA} hacen tattoos?`, respuesta: "No" }, embed(5));
    expect((await listarSugerencias(db)).filter((s) => s.question.startsWith(QA))).toHaveLength(0);
  });

  it("agregar crea la FAQ activa y saca la sugerencia de la lista, una sola vez", async () => {
    const id = (await anotarSugerencia(db, { pregunta: `${QA} aceptan tarjeta?`, respuesta: "Sí" }, embed(3)))!;
    const faq = await agregarSugerencia(db, id, { question: `${QA} ¿Aceptan tarjeta?`, answer: "Sí, todas.", keywords: ["tarjeta"] });
    expect(faq).toMatchObject({ question: `${QA} ¿Aceptan tarjeta?`, answer: "Sí, todas.", keywords: ["tarjeta"], isActive: true });
    const [s] = await db.select().from(faqSuggestions).where(eq(faqSuggestions.id, id));
    expect(s).toMatchObject({ status: "added", faqId: faq!.id });
    expect(await agregarSugerencia(db, id, { question: "x", answer: "y" })).toBeNull();
  });

  it("un borrador corregido es candidato; uno enviado tal cual o con turnos, no", async () => {
    const corregido = await charla(`${QA} aceptan tarjeta?`, { status: "edited", content: "No sé" }, "Sí, todas");
    expect(await candidataDeBorradorEnviado(db, corregido.draftId)).toEqual({ pregunta: `${QA} aceptan tarjeta?`, respuesta: "Sí, todas" });
    const igual = await charla(`${QA} aceptan tarjeta?`, { status: "sent", content: "Sí" }, "Sí");
    expect(await candidataDeBorradorEnviado(db, igual.draftId)).toBeNull();
    const turnos = await charla(`${QA} turnos el lunes?`, {
      status: "edited",
      warnings: ["Ofrece turnos libres según la Agenda: fijate que sigan libres antes de enviar"],
    }, "Tengo el lunes a las 9");
    expect(await candidataDeBorradorEnviado(db, turnos.draftId)).toBeNull();
  });

  it("si contesta una persona un derivado por falta de dato, la pregunta es candidata", async () => {
    const falta = await charla(`${QA} hacen peeling?`, { status: "pending", needsHuman: true, missingInfo: true });
    expect(await candidataDeRespuestaManual(db, falta.conversationId)).toBe(`${QA} hacen peeling?`);
    const salud = await charla(`${QA} estoy embarazada`, { status: "pending", needsHuman: true, missingInfo: false });
    expect(await candidataDeRespuestaManual(db, salud.conversationId)).toBeNull();
  });
});
