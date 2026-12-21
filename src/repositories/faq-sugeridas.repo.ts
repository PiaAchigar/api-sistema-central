// Preguntas que Bella no supo contestar o que una persona le corrigió (1.76.0).
// Spec: sistema_central/docs/superpowers/specs/2026-12-21-bella-sugiere-faqs-design.md
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "../db/client";
import { automationFaqs, bellaDrafts, faqSuggestions, messages } from "../db/schema";

/** Similitud mínima (coseno) para contar dos preguntas como la misma. */
const PARECIDO = 0.85;
const LETRAS_MINIMAS = 8;

export function claveDePregunta(texto: string): string {
  return texto
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9ñ ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

type Embed = (texto: string) => Promise<number[]>;

/**
 * Suma la pregunta a una sugerencia parecida, o crea una. Devuelve su id, o
 * null si el mensaje es muy corto. Sin embedding agrupa por texto normalizado.
 */
export async function anotarSugerencia(
  db: Db,
  p: { pregunta: string; respuesta: string },
  embed?: Embed,
): Promise<string | null> {
  const pregunta = p.pregunta.trim();
  if ((pregunta.match(/\p{L}/gu) ?? []).length < LETRAS_MINIMAS) return null;
  const clave = claveDePregunta(pregunta);
  let vector: string | null = null;
  try {
    if (embed) vector = `[${(await embed(pregunta)).join(",")}]`;
  } catch {
    vector = null;
  }

  type Fila = { id: string; status: string };
  let parecida: Fila | undefined;
  if (vector) {
    const filas = await db.execute<Fila>(sql`
      SELECT id, status FROM faq_suggestions
      WHERE embedding IS NOT NULL AND 1 - (embedding <=> ${vector}::vector) >= ${PARECIDO}
      ORDER BY embedding <=> ${vector}::vector LIMIT 1`);
    parecida = Array.from(filas)[0];
  }
  if (!parecida) {
    [parecida] = await db
      .select({ id: faqSuggestions.id, status: faqSuggestions.status })
      .from(faqSuggestions)
      .where(eq(faqSuggestions.questionKey, clave))
      .orderBy(desc(faqSuggestions.lastAskedAt))
      .limit(1);
  }

  if (parecida) {
    await db
      .update(faqSuggestions)
      .set({
        timesAsked: sql`${faqSuggestions.timesAsked} + 1`,
        lastAskedAt: new Date(),
        updatedAt: new Date(),
        // Sólo a las pendientes les sirve la respuesta nueva.
        ...(parecida.status === "pending" ? { answer: p.respuesta.trim() } : {}),
      })
      .where(eq(faqSuggestions.id, parecida.id));
    return parecida.id;
  }
  const filas = await db.execute<{ id: string }>(sql`
    INSERT INTO faq_suggestions (question, question_key, answer, embedding)
    VALUES (${pregunta}, ${clave}, ${p.respuesta.trim()}, ${vector}::vector)
    RETURNING id`);
  return Array.from(filas)[0]!.id;
}

export async function listarSugerencias(db: Db) {
  return db
    .select({
      id: faqSuggestions.id,
      question: faqSuggestions.question,
      answer: faqSuggestions.answer,
      timesAsked: faqSuggestions.timesAsked,
      lastAskedAt: faqSuggestions.lastAskedAt,
    })
    .from(faqSuggestions)
    .where(eq(faqSuggestions.status, "pending"))
    .orderBy(desc(faqSuggestions.timesAsked), desc(faqSuggestions.lastAskedAt));
}

export async function descartarSugerencia(db: Db, id: string): Promise<boolean> {
  const filas = await db
    .update(faqSuggestions)
    .set({ status: "dismissed", updatedAt: new Date() })
    .where(and(eq(faqSuggestions.id, id), eq(faqSuggestions.status, "pending")))
    .returning({ id: faqSuggestions.id });
  return filas.length > 0;
}

/** Crea la FAQ activa y marca la sugerencia. null si ya no estaba pendiente. */
export async function agregarSugerencia(
  db: Db,
  id: string,
  faq: { question: string; answer: string; keywords?: string[] },
) {
  return db.transaction(async (tx) => {
    const [tomada] = await tx
      .update(faqSuggestions)
      .set({ status: "added", updatedAt: new Date() })
      .where(and(eq(faqSuggestions.id, id), eq(faqSuggestions.status, "pending")))
      .returning({ id: faqSuggestions.id });
    if (!tomada) return null;
    const [nueva] = await tx
      .insert(automationFaqs)
      .values({ question: faq.question, answer: faq.answer, keywords: faq.keywords ?? [], isActive: true })
      .returning();
    await tx.update(faqSuggestions).set({ faqId: nueva!.id }).where(eq(faqSuggestions.id, id));
    return nueva!;
  });
}

const enviado = alias(messages, "enviado");

/** Borrador que una persona corrigió antes de enviar, sin derivar ni ofrecer turnos. */
export async function candidataDeBorradorEnviado(db: Db, draftId: string) {
  const [fila] = await db
    .select({ pregunta: messages.content, respuesta: enviado.content, warnings: bellaDrafts.warnings })
    .from(bellaDrafts)
    .innerJoin(messages, eq(messages.id, bellaDrafts.triggerMessageId))
    .innerJoin(enviado, eq(enviado.id, bellaDrafts.sentMessageId))
    .where(and(eq(bellaDrafts.id, draftId), eq(bellaDrafts.status, "edited"), eq(bellaDrafts.needsHuman, false)));
  if (!fila?.pregunta || !fila.respuesta) return null;
  if (fila.warnings.some((w) => /turnos/i.test(w))) return null;
  return { pregunta: fila.pregunta, respuesta: fila.respuesta };
}

/** La pregunta del borrador vigente, si Bella la derivó por no tener el dato. */
export async function candidataDeRespuestaManual(db: Db, conversationId: string): Promise<string | null> {
  const [fila] = await db
    .select({ pregunta: messages.content })
    .from(bellaDrafts)
    .innerJoin(messages, eq(messages.id, bellaDrafts.triggerMessageId))
    .where(
      and(
        eq(bellaDrafts.conversationId, conversationId),
        inArray(bellaDrafts.status, ["pending", "failed"]),
        eq(bellaDrafts.needsHuman, true),
        eq(bellaDrafts.missingInfo, true),
      ),
    )
    .orderBy(desc(bellaDrafts.createdAt))
    .limit(1);
  return fila?.pregunta ?? null;
}
