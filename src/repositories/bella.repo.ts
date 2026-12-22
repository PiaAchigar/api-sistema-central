import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { bellaConfig, bellaDrafts, contacts, conversations, messages } from "../db/schema";
import type { ReservaPropuesta } from "../lib/turnos-de-bella";

/** Fila fija de `users` (1.74.0). No tiene auth_id: no puede iniciar sesión. */
export const BELLA_USER_ID = "be11a000-0000-4000-8000-000000000001";

/** Pasado este tiempo en `generating`, el Worker murió en el medio. */
const GENERANDO_MAX_MS = 60_000;

export async function getBellaConfig(db: Db) {
  const [row] = await db.select().from(bellaConfig).where(eq(bellaConfig.id, 1)).limit(1);
  return row ?? null;
}

export type BellaConfigPatch = {
  isEnabled?: boolean;
  afterHoursEnabled?: boolean;
  afterHoursText?: string;
};

/** Al apagarla, los borradores abiertos de todas las conversaciones vencen. */
export async function updateBellaConfig(db: Db, patch: BellaConfigPatch) {
  const [row] = await db
    .update(bellaConfig)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(bellaConfig.id, 1))
    .returning();
  if (patch.isEnabled === false) await vencerBorradores(db);
  return row ?? null;
}

const ABIERTOS = ["generating", "pending", "failed"];

/** Vence los borradores sin resolver: de una conversación, o de todas. */
export async function vencerBorradores(db: Pick<Db, "update">, conversationId?: string) {
  await db
    .update(bellaDrafts)
    .set({ status: "expired", updatedAt: new Date() })
    .where(
      and(
        inArray(bellaDrafts.status, ABIERTOS),
        conversationId ? eq(bellaDrafts.conversationId, conversationId) : undefined,
      ),
    );
}

/**
 * Abre el borrador de un mensaje y vence los anteriores. Devuelve null si ese
 * mensaje ya tenía uno; con `deNuevo`, uno vencido, fallado o descartado se
 * vuelve a escribir. La fila en `generating` es el candado: quien la venza
 * hace que `completarBorrador` no escriba.
 */
export async function abrirBorrador(
  db: Db,
  conversationId: string,
  triggerMessageId: string,
  { deNuevo = false }: { deNuevo?: boolean } = {},
): Promise<string | null> {
  return db.transaction(async (tx) => {
    // Serializa dos mensajes que entran juntos en la misma conversación.
    await tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .for("update");
    const [yaEsta] = await tx
      .select({ id: bellaDrafts.id, status: bellaDrafts.status })
      .from(bellaDrafts)
      .where(eq(bellaDrafts.triggerMessageId, triggerMessageId));
    if (yaEsta) {
      if (!deNuevo || !["expired", "failed", "discarded"].includes(yaEsta.status)) return null;
      await vencerBorradores(tx, conversationId);
      const ahora = new Date();
      await tx
        .update(bellaDrafts)
        .set({
          status: "generating", content: null, needsHuman: false, missingInfo: false, reason: null, warnings: [],
          reservation: null, appointmentId: null,
          resolvedBy: null, resolvedAt: null, createdAt: ahora, updatedAt: ahora,
        })
        .where(eq(bellaDrafts.id, yaEsta.id));
      return yaEsta.id;
    }
    await vencerBorradores(tx, conversationId);
    const [row] = await tx
      .insert(bellaDrafts)
      .values({ conversationId, triggerMessageId, status: "generating" })
      .returning({ id: bellaDrafts.id });
    return row!.id;
  });
}

export async function getBorrador(db: Db, id: string) {
  const [row] = await db.select().from(bellaDrafts).where(eq(bellaDrafts.id, id)).limit(1);
  return row ?? null;
}

export type ResultadoDeBorrador = {
  status: "pending" | "failed" | "expired";
  content?: string | null;
  needsHuman?: boolean;
  missingInfo?: boolean;
  reason?: string | null;
  /** La reserva que se crea al enviar (1.77.0). */
  reservation?: ReservaPropuesta | null;
  warnings?: string[];
  sources?: unknown;
  model?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
};

/** Guarda lo que escribió Bella, sólo si nadie venció el borrador mientras tanto. */
export async function completarBorrador(db: Db, id: string, r: ResultadoDeBorrador) {
  const rows = await db
    .update(bellaDrafts)
    .set({ ...r, updatedAt: new Date() })
    .where(and(eq(bellaDrafts.id, id), eq(bellaDrafts.status, "generating")))
    .returning({ id: bellaDrafts.id });
  return rows.length > 0;
}

/** Lo que se muestra en el hilo: el último borrador sin resolver, o null. */
export async function borradorVigente(db: Db, conversationId: string) {
  await db
    .update(bellaDrafts)
    .set({ status: "failed", reason: "Tardó demasiado", updatedAt: new Date() })
    .where(
      and(
        eq(bellaDrafts.conversationId, conversationId),
        eq(bellaDrafts.status, "generating"),
        lt(bellaDrafts.updatedAt, new Date(Date.now() - GENERANDO_MAX_MS)),
      ),
    );
  const [row] = await db
    .select({
      id: bellaDrafts.id,
      status: bellaDrafts.status,
      content: bellaDrafts.content,
      needsHuman: bellaDrafts.needsHuman,
      reason: bellaDrafts.reason,
      warnings: bellaDrafts.warnings,
      reservation: bellaDrafts.reservation,
    })
    .from(bellaDrafts)
    .where(
      and(eq(bellaDrafts.conversationId, conversationId), inArray(bellaDrafts.status, ABIERTOS)),
    )
    .orderBy(desc(bellaDrafts.createdAt))
    .limit(1);
  return row ?? null;
}

/**
 * Toma el borrador para enviarlo. El `WHERE status = 'pending'` es lo que evita
 * que salga dos veces: de dos pedidos juntos, uno solo recibe la fila.
 */
export async function tomarBorrador(
  db: Db,
  p: { id: string; conversationId: string; texto: string; quien: string | null },
) {
  const [row] = await db
    .update(bellaDrafts)
    .set({
      status: sql`CASE WHEN btrim(COALESCE(${bellaDrafts.content}, '')) = ${p.texto.trim()} THEN 'sent' ELSE 'edited' END`,
      resolvedBy: p.quien,
      resolvedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(bellaDrafts.id, p.id),
        eq(bellaDrafts.conversationId, p.conversationId),
        eq(bellaDrafts.status, "pending"),
      ),
    )
    .returning({
      id: bellaDrafts.id,
      reservation: bellaDrafts.reservation,
      triggerMessageId: bellaDrafts.triggerMessageId,
    });
  return row ?? null;
}

/** El mensaje no se pudo guardar: el borrador vuelve a estar para enviar. */
export async function devolverBorrador(db: Db, id: string) {
  await db
    .update(bellaDrafts)
    .set({ status: "pending", resolvedBy: null, resolvedAt: null, updatedAt: new Date() })
    .where(eq(bellaDrafts.id, id));
}

export async function anotarMensajeEnviado(db: Db, id: string, sentMessageId: string) {
  await db.update(bellaDrafts).set({ sentMessageId }).where(eq(bellaDrafts.id, id));
}

export async function descartarBorrador(
  db: Db,
  p: { id: string; conversationId: string; quien: string | null },
) {
  const rows = await db
    .update(bellaDrafts)
    .set({ status: "discarded", resolvedBy: p.quien, resolvedAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(bellaDrafts.id, p.id),
        eq(bellaDrafts.conversationId, p.conversationId),
        inArray(bellaDrafts.status, ["pending", "failed"]),
      ),
    )
    .returning({ id: bellaDrafts.id });
  return rows.length > 0;
}

export async function nombreDelContacto(db: Db, conversationId: string): Promise<string | null> {
  const [row] = await db
    .select({ nombre: contacts.name })
    .from(conversations)
    .innerJoin(contacts, eq(contacts.id, conversations.contactId))
    .where(eq(conversations.id, conversationId))
    .limit(1);
  return row?.nombre ?? null;
}

/** La conversación del borrador, con su contacto: `proponer_reserva` la necesita. */
export async function conversacionDeBella(db: Db, conversationId: string) {
  const [row] = await db
    .select({ id: conversations.id, contactId: conversations.contactId })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);
  return row ?? null;
}

/** Los últimos mensajes, del más viejo al más nuevo. */
export async function ultimosMensajes(db: Db, conversationId: string, limite: number) {
  const rows = await db
    .select({
      id: messages.id,
      senderType: messages.senderType,
      content: messages.content,
      origin: messages.origin,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(limite);
  return rows.reverse();
}

/**
 * Marca el aviso de fuera de horario, si no se mandó desde que cerró el local.
 * El UPDATE condicional hace que dos mensajes juntos disparen uno solo.
 */
export async function tomarAvisoFueraDeHorario(
  db: Db,
  conversationId: string,
  cerroEl: Date,
  ahora: Date,
) {
  const rows = await db
    .update(conversations)
    .set({ afterHoursSentAt: ahora })
    .where(
      and(
        eq(conversations.id, conversationId),
        sql`(${conversations.afterHoursSentAt} IS NULL OR ${conversations.afterHoursSentAt} < ${cerroEl.toISOString()})`,
      ),
    )
    .returning({ id: conversations.id });
  return rows.length > 0;
}

/** Si alguien del equipo escribió desde `desde`. Los automáticos no cuentan. */
export async function escribioUnaPersona(db: Db, conversationId: string, desde: Date) {
  const rows = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        eq(messages.senderType, "agent"),
        sql`COALESCE(${messages.origin}, 'persona') IN ('persona', 'bella')`,
        sql`${messages.createdAt} >= ${desde.toISOString()}`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** Cómo le fue a Bella en los últimos 30 días: sirve para decidir la etapa 2. */
export async function conteoDeBorradores(db: Db) {
  const rows = await db.execute<{ status: string; n: number }>(sql`
    SELECT status, count(*)::int AS n FROM bella_drafts
    WHERE status IN ('sent','edited','discarded') AND created_at > now() - interval '30 days'
    GROUP BY status`);
  const de = (s: string) => Number(rows.find((r) => r.status === s)?.n ?? 0);
  return { enviados: de("sent"), editados: de("edited"), descartados: de("discarded") };
}
