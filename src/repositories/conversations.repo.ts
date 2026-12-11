import { and, asc, desc, eq, gt, ilike, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { contacts, conversations, messages } from "../db/schema";
import { decodeMessageCursor, encodeMessageCursor } from "../lib/message-cursor";

export const MESSAGES_PAGE_SIZE = 50;

const messageColumns = {
  id: messages.id,
  senderType: messages.senderType,
  content: messages.content,
  mediaUrl: messages.mediaUrl,
  createdAt: messages.createdAt,
};

type MessageRow = {
  id: string;
  senderType: string | null;
  content: string | null;
  mediaUrl: string | null;
  createdAt: Date | null;
};

function cursorOf(row: MessageRow): string {
  return encodeMessageCursor({ createdAt: row.createdAt!, id: row.id });
}

export type ConversationFilters = {
  channel?: string;
  status?: string;
  assignedAgentId?: string; // uuid | "unassigned"
  q?: string;
};

// Columnas del "item" de conversación (bandeja + detalle), con nombre de contacto.
const listItemColumns = {
  id: conversations.id,
  contactId: conversations.contactId,
  contactName: contacts.name,
  // Para responder por fuera del Inbox lo que no llegó por WhatsApp (canal web).
  contactPhone: contacts.phone,
  contactEmail: contacts.email,
  channel: conversations.channel,
  status: conversations.status,
  assignedAgentId: conversations.assignedAgentId,
  messageCount: conversations.messageCount,
  lastMessageAt: conversations.lastMessageAt,
  createdAt: conversations.createdAt,
  needsContactReview: conversations.needsContactReview,
};

async function selectListItemById(db: Db, id: string) {
  const rows = await db
    .select(listItemColumns)
    .from(conversations)
    .leftJoin(contacts, eq(contacts.id, conversations.contactId))
    .where(eq(conversations.id, id))
    .limit(1);
  return rows[0] ?? null;
}

/** Bandeja: conversaciones con nombre de contacto + preview del último mensaje
 *  (truncado a 120 chars), ordenadas por COALESCE(last_message_at, created_at) desc. */
export async function listConversations(db: Db, filters: ConversationFilters) {
  const conds = [];
  if (filters.channel) conds.push(eq(conversations.channel, filters.channel));
  if (filters.status) conds.push(eq(conversations.status, filters.status));
  if (filters.assignedAgentId === "unassigned") {
    conds.push(isNull(conversations.assignedAgentId));
  } else if (filters.assignedAgentId) {
    conds.push(eq(conversations.assignedAgentId, filters.assignedAgentId));
  }
  if (filters.q) conds.push(ilike(contacts.name, `%${filters.q}%`));

  const lastMessagePreview = sql<string | null>`(
    SELECT LEFT(m.content, 120) FROM messages m
    WHERE m.conversation_id = ${conversations.id}
    ORDER BY m.created_at DESC LIMIT 1
  )`;

  // Qué dejó Bella en la conversación, para la marca de la bandeja.
  const bella = sql<"borrador" | "persona" | null>`(
    SELECT CASE WHEN d.needs_human THEN 'persona' ELSE 'borrador' END FROM bella_drafts d
    WHERE d.conversation_id = ${conversations.id} AND d.status = 'pending'
    ORDER BY d.created_at DESC LIMIT 1
  )`;

  return db
    .select({ ...listItemColumns, lastMessagePreview, bella })
    .from(conversations)
    .leftJoin(contacts, eq(contacts.id, conversations.contactId))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(
      desc(sql`COALESCE(${conversations.lastMessageAt}, ${conversations.createdAt})`),
    );
}

/** Existencia liviana (para validar antes de insertar un mensaje). */
export async function getConversationById(db: Db, id: string) {
  const rows = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.id, id))
    .limit(1);
  return rows[0] ?? null;
}

/** Detalle: la conversación (con nombre de contacto) + su última tanda de
 *  mensajes (los más recientes), en orden cronológico ascendente. */
export async function getConversationWithMessages(db: Db, id: string) {
  const conversation = await selectListItemById(db, id);
  if (!conversation) return null;

  const rows = await db
    .select(messageColumns)
    .from(messages)
    .where(eq(messages.conversationId, id))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(MESSAGES_PAGE_SIZE + 1);

  const hasMoreOlder = rows.length > MESSAGES_PAGE_SIZE;
  const page = rows.slice(0, MESSAGES_PAGE_SIZE).reverse();

  return {
    conversation,
    messages: page,
    oldestCursor: page.length > 0 ? cursorOf(page[0]!) : null,
    newestCursor: page.length > 0 ? cursorOf(page[page.length - 1]!) : null,
    hasMoreOlder,
  };
}

/** Tanda de mensajes anteriores al cursor (para "cargar anteriores"), en
 *  orden cronológico ascendente. */
export async function listMessagesBefore(
  db: Db,
  conversationId: string,
  cursor: string,
  limit = MESSAGES_PAGE_SIZE,
) {
  const { createdAt, id } = decodeMessageCursor(cursor);
  // .toISOString(): el driver postgres-js no sabe bindear un Date crudo
  // dentro de un sql`` raw (solo lo hace vía las columnas tipadas de Drizzle).
  const rows = await db
    .select(messageColumns)
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        sql`(${messages.createdAt}, ${messages.id}) < (${createdAt.toISOString()}, ${id})`,
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(limit + 1);

  const hasMoreOlder = rows.length > limit;
  const page = rows.slice(0, limit).reverse();

  return {
    messages: page,
    oldestCursor: page.length > 0 ? cursorOf(page[0]!) : null,
    hasMoreOlder,
  };
}

/** Mensajes nuevos desde el cursor (para el polling del hilo abierto), en
 *  orden cronológico ascendente. `cursor` null = todavía no hay ningún
 *  mensaje conocido por el cliente (conversación recién creada). */
export async function listMessagesAfter(
  db: Db,
  conversationId: string,
  cursor: string | null,
  limit = MESSAGES_PAGE_SIZE,
) {
  const conds = [eq(messages.conversationId, conversationId)];
  if (cursor !== null) {
    const { createdAt, id } = decodeMessageCursor(cursor);
    conds.push(sql`(${messages.createdAt}, ${messages.id}) > (${createdAt.toISOString()}, ${id})`);
  }

  const rows = await db
    .select(messageColumns)
    .from(messages)
    .where(and(...conds))
    .orderBy(asc(messages.createdAt), asc(messages.id))
    .limit(limit);

  return {
    messages: rows,
    newestCursor: rows.length > 0 ? cursorOf(rows[rows.length - 1]!) : null,
  };
}

/** Crea o reusa el hilo de (contactId, channel). El índice único garantiza uno solo. */
export async function upsertConversation(
  db: Db,
  data: { contactId: string; channel: string },
) {
  const inserted = await db
    .insert(conversations)
    .values({
      contactId: data.contactId,
      channel: data.channel,
      status: "open",
      messageCount: 0,
    })
    .onConflictDoNothing({ target: [conversations.contactId, conversations.channel] })
    .returning({ id: conversations.id });

  let id = inserted[0]?.id;
  if (!id) {
    const existing = await db
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          eq(conversations.contactId, data.contactId),
          eq(conversations.channel, data.channel),
        ),
      )
      .limit(1);
    id = existing[0]!.id;
  }
  return (await selectListItemById(db, id))!;
}

/** Quién escribió un mensaje saliente (`messages.origin`, 1.74.0). */
export type OrigenDeMensaje = "persona" | "regla" | "bella" | "fuera_de_horario";

/** Persiste un mensaje del agente y actualiza contadores en la misma transacción. */
export async function addAgentMessage(
  db: Db,
  conversationId: string,
  content: string,
  origin: OrigenDeMensaje = "persona",
) {
  return db.transaction(async (tx) => {
    const rows = await tx
      .insert(messages)
      .values({ conversationId, senderType: "agent", content, origin })
      .returning({
        id: messages.id,
        senderType: messages.senderType,
        content: messages.content,
        mediaUrl: messages.mediaUrl,
        createdAt: messages.createdAt,
      });
    await tx
      .update(conversations)
      .set({
        messageCount: sql`COALESCE(${conversations.messageCount}, 0) + 1`,
        lastMessageAt: new Date(),
      })
      .where(eq(conversations.id, conversationId));
    return rows[0]!;
  });
}

/** Igual que addAgentMessage pero del lado del contacto (para simular entrantes
 *  / webhooks de Fase 6). Persiste el mensaje y bumpea contadores. Si viene
 *  `externalId` (WAMID) y ya existe (mensaje reintentado por Meta), no hace
 *  nada y devuelve null — el llamador no debe volver a disparar el motor. */
export async function addContactMessage(
  db: Db,
  conversationId: string,
  content: string,
  externalId?: string,
) {
  return db.transaction(async (tx) => {
    const rows = await tx
      .insert(messages)
      .values({ conversationId, senderType: "contact", content, externalId: externalId ?? null })
      .onConflictDoNothing({
        target: messages.externalId,
        where: sql`${messages.externalId} IS NOT NULL`,
      })
      .returning({
        id: messages.id,
        senderType: messages.senderType,
        content: messages.content,
        mediaUrl: messages.mediaUrl,
        createdAt: messages.createdAt,
      });
    if (rows.length === 0) return null;
    await tx
      .update(conversations)
      .set({
        messageCount: sql`COALESCE(${conversations.messageCount}, 0) + 1`,
        lastMessageAt: new Date(),
      })
      .where(eq(conversations.id, conversationId));
    return rows[0]!;
  });
}

/** Campos mínimos de la conversación para armar el evento del motor. */
export async function getConversationCore(db: Db, id: string) {
  const rows = await db
    .select({
      id: conversations.id,
      contactId: conversations.contactId,
      channel: conversations.channel,
      assignedAgentId: conversations.assignedAgentId,
    })
    .from(conversations)
    .where(eq(conversations.id, id))
    .limit(1);
  return rows[0] ?? null;
}

export async function updateConversation(
  db: Db,
  id: string,
  data: { status?: string; assignedAgentId?: string | null; needsContactReview?: boolean },
) {
  const existing = await getConversationById(db, id);
  if (!existing) return null;
  await db
    .update(conversations)
    .set({
      ...(data.status !== undefined ? { status: data.status } : {}),
      ...(data.assignedAgentId !== undefined
        ? { assignedAgentId: data.assignedAgentId }
        : {}),
      ...(data.needsContactReview !== undefined
        ? { needsContactReview: data.needsContactReview }
        : {}),
    })
    .where(eq(conversations.id, id));
  return selectListItemById(db, id);
}

export const AVISOS_LIMITE = 20;
export const AVISOS_LARGO = 80;

/** Hasta AVISOS_LARGO caracteres en total; si se corta, termina en "…". */
function recortarAviso(texto: string): string {
  return texto.length > AVISOS_LARGO ? texto.slice(0, AVISOS_LARGO - 1) + "…" : texto;
}

/** Mensajes de clientas posteriores a `desde`, del más viejo al más nuevo (para el toast del dashboard). */
export async function listAvisosDesde(db: Db, desde: Date) {
  const rows = await db
    .select({
      id: messages.id,
      conversationId: messages.conversationId,
      contactName: contacts.name,
      content: messages.content,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .leftJoin(contacts, eq(contacts.id, conversations.contactId))
    .where(and(eq(messages.senderType, "contact"), gt(messages.createdAt, desde)))
    .orderBy(asc(messages.createdAt), asc(messages.id))
    .limit(AVISOS_LIMITE);
  return rows.map((r) => ({
    id: r.id,
    conversationId: r.conversationId!,
    contactName: r.contactName ?? null,
    content: recortarAviso(r.content ?? ""),
    createdAt: r.createdAt!.toISOString(),
  }));
}
