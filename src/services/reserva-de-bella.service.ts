import { eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { appointments, bellaDrafts, contacts, customers } from "../db/schema";
import type { AppBindings } from "../env";
import { AppError, conflict, unprocessable } from "../lib/errors";
import type { ReservaPropuesta } from "../lib/turnos-de-bella";
import {
  abrirBorrador,
  anotarMensajeEnviado,
  BELLA_USER_ID,
  conversacionDeBella,
  devolverBorrador,
  tomarBorrador,
} from "../repositories/bella.repo";
import { createAppointment } from "./appointments.service";
import { ANTICIPACION_MIN } from "./bella-turnos";
import { AVISO_DE_CHOQUE, generarBorrador } from "./bella.service";
import { sugerirFaqDeBorrador } from "./faq-sugeridas.service";
import { sendAgentReply } from "./messaging.service";

/** Lo que hace falta para deshacer una reserva de Bella. */
export type ReservaCreada = {
  appointmentId: string;
  customerId: string;
  customerCreated: boolean;
  /** El nombre que tenía el contacto antes de la ficha nueva (casi siempre el alias de WhatsApp). */
  nombreAnterior: string | null;
  contactId: string;
};

/**
 * Las faltas de datos son 422, no 400/409: no son un choque de horario y no
 * tienen que disparar la disculpa.
 *
 * Crea la reserva de 24 h del borrador: la ficha si quien escribe no tiene, y
 * el turno `reserved` con `createAppointment`, que valida horario, profesional
 * y que nadie haya tomado el lugar. Si el turno falla, la ficha nueva se borra.
 */
export async function crearReservaDeBella(
  db: Db,
  p: { draftId: string; conversationId: string; reserva: ReservaPropuesta },
  ahora = new Date(),
): Promise<ReservaCreada> {
  // Un borrador puede esperar horas: la anticipación se vuelve a mirar al enviar.
  if (Date.parse(p.reserva.start) < ahora.getTime() + ANTICIPACION_MIN * 60_000) {
    throw conflict("Faltan menos de 2 horas para ese turno");
  }
  const conv = await conversacionDeBella(db, p.conversationId);
  if (!conv?.contactId) throw unprocessable("La conversación no tiene contacto: la reserva la hace una persona");
  const contactId = conv.contactId;
  const [existente] = await db.select({ id: customers.id }).from(customers).where(eq(customers.contactId, contactId)).limit(1);

  let customerId = existente?.id;
  let nombreAnterior: string | null = null;
  if (!customerId) {
    const nombre = p.reserva.nombreYApellido;
    if (!nombre) throw unprocessable("Falta el nombre y apellido para crear la ficha: la reserva la hace una persona");
    ({ customerId, nombreAnterior } = await db.transaction(async (tx) => {
      const [c] = await tx.select({ name: contacts.name }).from(contacts).where(eq(contacts.id, contactId));
      await tx.update(contacts).set({ name: nombre, updatedAt: new Date() }).where(eq(contacts.id, contactId));
      const [f] = await tx.insert(customers).values({ contactId }).returning({ id: customers.id });
      return { customerId: f!.id, nombreAnterior: c?.name ?? null };
    }));
  }
  const customerCreated = !existente;

  let appointmentId: string;
  try {
    const turno = await createAppointment(db, {
      customerId,
      serviceId: p.reserva.serviceId,
      providerId: p.reserva.providerId,
      start: p.reserva.start,
      status: "reserved",
      expiryMinutes: 1440,
      notes: "Reservó Bella IA por WhatsApp",
      origen: { createdByUserId: BELLA_USER_ID, conversationId: p.conversationId, customerCreatedByBella: customerCreated },
    });
    appointmentId = turno.id;
  } catch (err) {
    if (customerCreated) await borrarFicha(db, customerId, contactId, nombreAnterior);
    throw err;
  }
  const creada = { appointmentId, customerId, customerCreated, nombreAnterior, contactId };
  try {
    await db.update(bellaDrafts).set({ appointmentId }).where(eq(bellaDrafts.id, p.draftId));
  } catch (err) {
    await deshacerReservaDeBella(db, creada);
    throw err;
  }
  return creada;
}

async function borrarFicha(db: Db, customerId: string, contactId: string, nombreAnterior: string | null) {
  await db.transaction(async (tx) => {
    await tx.delete(customers).where(eq(customers.id, customerId));
    await tx.update(contacts).set({ name: nombreAnterior, updatedAt: new Date() }).where(eq(contacts.id, contactId));
  });
}

/** El mensaje no salió: la reserva (y la ficha que creó Bella) se borran. */
export async function deshacerReservaDeBella(db: Db, r: ReservaCreada) {
  await db.update(bellaDrafts).set({ appointmentId: null }).where(eq(bellaDrafts.appointmentId, r.appointmentId));
  await db.delete(appointments).where(eq(appointments.id, r.appointmentId));
  if (r.customerCreated) await borrarFicha(db, r.customerId, r.contactId, r.nombreAnterior);
}

export type OpcionesDeEnvio = {
  segundoPlano: (p: Promise<unknown>) => void;
  enviar?: typeof sendAgentReply;
  generar?: typeof generarBorrador;
  /** Para los tests. */
  ahora?: Date;
};

/**
 * Envía un borrador de Bella. Si propone una reserva, la crea antes de mandar
 * el mensaje: si el lugar ya no está, no sale nada y Bella rehace el borrador
 * con una disculpa (spec 2026-12-21, "Cómo se ve").
 */
export async function enviarBorrador(
  db: Db,
  env: AppBindings,
  p: { conversationId: string; draftId: string; texto: string; quien: string | null },
  { segundoPlano, enviar = sendAgentReply, generar = generarBorrador, ahora }: OpcionesDeEnvio,
) {
  // El candado: de dos envíos juntos, uno solo recibe la fila.
  const tomado = await tomarBorrador(db, { id: p.draftId, conversationId: p.conversationId, texto: p.texto, quien: p.quien });
  if (!tomado) throw conflict("Este borrador ya se envió o ya no está vigente");

  let reserva: ReservaCreada | null = null;
  if (tomado.reservation) {
    try {
      reserva = await crearReservaDeBella(db, { draftId: p.draftId, conversationId: p.conversationId, reserva: tomado.reservation }, ahora);
    } catch (err) {
      if (err instanceof AppError && (err.status === 409 || err.status === 400)) {
        await db.update(bellaDrafts).set({ status: "discarded", updatedAt: new Date() }).where(eq(bellaDrafts.id, p.draftId));
        const nuevo = await abrirBorrador(db, p.conversationId, tomado.triggerMessageId, { deNuevo: true });
        if (nuevo) segundoPlano(generar(db, env, nuevo, undefined, { turnoPerdido: tomado.reservation.frase }));
        throw conflict(AVISO_DE_CHOQUE);
      }
      await devolverBorrador(db, p.draftId);
      throw err;
    }
  }

  let msg;
  try {
    msg = await enviar(db, env, p.conversationId, p.texto, "bella");
  } catch (err) {
    if (reserva) await deshacerReservaDeBella(db, reserva);
    await devolverBorrador(db, p.draftId);
    throw err;
  }
  await anotarMensajeEnviado(db, p.draftId, msg.id);
  segundoPlano(sugerirFaqDeBorrador(db, env, p.draftId));
  return msg;
}
