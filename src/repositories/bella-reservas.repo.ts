import { and, eq, gt, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { appointments, contacts, conversations, customers } from "../db/schema";

/** Lo que Bella necesita saber de una conversación antes de proponer una reserva. */
export async function situacionParaReservar(
  db: Pick<Db, "select">,
  conversationId: string,
): Promise<{ contactId: string | null; customerId: string | null; compartido: boolean; reservaVigente: boolean }> {
  const [c] = await db
    .select({ contactId: conversations.contactId, customerId: customers.id })
    .from(conversations)
    .leftJoin(customers, eq(customers.contactId, conversations.contactId))
    .where(eq(conversations.id, conversationId))
    .limit(1);
  const contactId = c?.contactId ?? null;
  const [otro] = contactId
    ? await db.select({ id: contacts.id }).from(contacts).where(eq(contacts.holderContactId, contactId)).limit(1)
    : [];
  const [vigente] = await db
    .select({ id: appointments.id })
    .from(appointments)
    .where(
      and(
        eq(appointments.conversationId, conversationId),
        eq(appointments.status, "reserved"),
        gt(appointments.reservationExpiresAt, sql`now()`),
      ),
    )
    .limit(1);
  return { contactId, customerId: c?.customerId ?? null, compartido: !!otro, reservaVigente: !!vigente };
}
