import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { eq, inArray, like } from "drizzle-orm";
import * as schema from "../db/schema";
import {
  appointments, contacts, conversations, customers, openHours, service, serviceProviderAvailability,
  serviceProviders, serviceProviderService,
} from "../db/schema";
import type { Db } from "../db/client";
import type { DatosConsultados } from "../lib/bella-controles";
import type { ReservaPropuesta } from "../lib/turnos-de-bella";
import { dayOfWeek, localDateTimeToUtc, todayLocal } from "../lib/time";
import { anclaDeDepilacionOpcional } from "../repositories/ancla-de-depilacion.repo";
import { herramientaDeReserva } from "./bella-reserva";

const pg = postgres("postgresql://piubella:piubella@localhost:5499/piubella", { max: 2, fetch_types: false, prepare: false });
const db = drizzle(pg, { schema }) as unknown as Db;
const QA = "ZZ_QA_BELLARESERVA";

const mas = (f: string, n: number) => new Date(Date.parse(`${f}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const MARTES = (() => {
  let d = mas(todayLocal(), 7);
  while (dayOfWeek(d) !== 2) d = mas(d, 1);
  return d;
})();

let peeling: string, laura: string, ancla: string | null;
let horarios: (typeof openHours.$inferSelect)[];
/** Conversaciones: con ficha, sin ficha, y de un WhatsApp que usa otra persona. */
const conv = { conFicha: "", sinFicha: "", compartida: "" };
let fichaId = "";

async function limpiar() {
  const ps = await db.select({ id: serviceProviders.id }).from(serviceProviders).where(like(serviceProviders.fullName, `%${QA}%`));
  const ids = ps.map((p) => p.id);
  if (ids.length) {
    await db.delete(appointments).where(inArray(appointments.serviceProviderId, ids));
    await db.delete(serviceProviderService).where(inArray(serviceProviderService.serviceProviderId, ids));
    await db.delete(serviceProviderAvailability).where(inArray(serviceProviderAvailability.serviceProviderId, ids));
    await db.delete(serviceProviders).where(inArray(serviceProviders.id, ids));
  }
  await db.delete(service).where(like(service.name, `${QA}%`));
  const cs = await db.select({ id: contacts.id }).from(contacts).where(like(contacts.name, `${QA}%`));
  const cids = cs.map((c) => c.id);
  if (cids.length) {
    await db.delete(conversations).where(inArray(conversations.contactId, cids));
    await db.delete(customers).where(inArray(customers.contactId, cids));
    await db.update(contacts).set({ holderContactId: null }).where(inArray(contacts.id, cids));
    await db.delete(contacts).where(inArray(contacts.id, cids));
  }
}

beforeAll(async () => {
  await limpiar();
  horarios = await db.select().from(openHours);
  await db.delete(openHours);
  await db.insert(openHours).values(
    [0, 1, 2, 3, 4, 5, 6].map((d) => ({ dayOfWeek: d, openingTime: "08:00", closingTime: "21:00", isOpen: d !== 0 })),
  );
  peeling = (await db.insert(service)
    .values({ name: `${QA}_PEELING`, isActive: true, estimatedDurationMinutes: 60, requiresMachine: false })
    .returning({ id: service.id }))[0]!.id;
  const [p] = await db.insert(serviceProviders).values({ fullName: `Laura ${QA}`, status: "active" }).returning({ id: serviceProviders.id });
  laura = p!.id;
  await db.insert(serviceProviderService).values({ serviceProviderId: laura, serviceId: peeling, paymentType: "fixed_per_service", rate: "1", isActive: true });
  await db.insert(serviceProviderAvailability).values({ serviceProviderId: laura, dayOfWeek: 2, workStartTime: "09:00", workEndTime: "12:00", isActive: true });
  // Ocupado el martes de 9 a 10.
  await db.insert(appointments).values({
    serviceProviderId: laura, serviceId: peeling, status: "scheduled",
    appointmentStart: localDateTimeToUtc(MARTES, 540), appointmentEnd: localDateTimeToUtc(MARTES, 600),
  });

  const contacto = async (n: string) => (await db.insert(contacts).values({ name: `${QA}_${n}` }).returning({ id: contacts.id }))[0]!.id;
  const conversacion = async (contactId: string) =>
    (await db.insert(conversations).values({ contactId, channel: "whatsapp" }).returning({ id: conversations.id }))[0]!.id;
  const a = await contacto("ANA");
  fichaId = (await db.insert(customers).values({ contactId: a }).returning({ id: customers.id }))[0]!.id;
  const b = await contacto("ALIAS");
  const titular = await contacto("TITULAR");
  const hija = await contacto("HIJA");
  await db.update(contacts).set({ holderContactId: titular, relationship: "hija" }).where(eq(contacts.id, hija));
  conv.conFicha = await conversacion(a);
  conv.sinFicha = await conversacion(b);
  conv.compartida = await conversacion(titular);
  ancla = await anclaDeDepilacionOpcional(db);
});

afterAll(async () => {
  await limpiar();
  await db.delete(openHours);
  if (horarios.length) await db.insert(openHours).values(horarios);
  await pg.end();
});

const contactoDe = async (id: string) =>
  (await db.select({ c: conversations.contactId }).from(conversations).where(eq(conversations.id, id)))[0]!.c;

async function proponer(args: Record<string, unknown>, conversacionId = conv.conFicha, ahora?: Date) {
  const consultados: DatosConsultados = {
    importes: [],
    servicios: [peeling, ...(ancla ? [ancla] : [])].map((id) => ({ id, nombre: "x", contraindicaciones: null })),
  };
  const propuesta: { valor: ReservaPropuesta | null } = { valor: null };
  const conversacion = { id: conversacionId, contactId: await contactoDe(conversacionId) };
  const r = (await herramientaDeReserva(db, consultados, conversacion, propuesta, ahora).ejecutar({
    servicio_id: peeling, fecha: MARTES, hora: "10:00", profesional: "Laura",
    nombre_y_apellido: null, para_otra_persona: false, ...args,
  })) as Record<string, unknown>;
  return { r, propuesta: propuesta.valor };
}

describe("proponer_reserva", () => {
  it("propone la reserva de un turno libre", async () => {
    const { r, propuesta } = await proponer({});
    expect(r).toEqual({ reserva: "{reserva}" });
    expect(propuesta).toMatchObject({
      serviceId: peeling,
      providerId: laura,
      providerName: "Laura",
      start: localDateTimeToUtc(MARTES, 600).toISOString(),
      durationMinutes: 60,
      nombreYApellido: null,
    });
    expect(propuesta!.etiqueta).toMatch(/· (Martes) \d+\/\d+ 10:00 · Laura$/);
    expect(propuesta!.frase).toMatch(/el martes \d+\/\d+ a las 10:00 con Laura$/);
  });

  it("sin ficha y sin nombre pide el nombre", async () => {
    const { r, propuesta } = await proponer({}, conv.sinFicha);
    expect(r).toEqual({ pedir_nombre: true });
    expect(propuesta).toBeNull();
  });

  it("sin ficha y con nombre propone con nombreYApellido", async () => {
    const { r, propuesta } = await proponer({ nombre_y_apellido: "  María  Pérez " }, conv.sinFicha);
    expect(r).toEqual({ reserva: "{reserva}" });
    expect(propuesta!.nombreYApellido).toBe("María Pérez");
  });

  it("un nombre larguísimo no alcanza: lo vuelve a pedir", async () => {
    const { r, propuesta } = await proponer({ nombre_y_apellido: `María ${"x".repeat(200)}` }, conv.sinFicha);
    expect(r).toEqual({ pedir_nombre: true });
    expect(propuesta).toBeNull();
  });

  it("si un segundo intento en la misma respuesta falla, no queda propuesto el primero", async () => {
    const consultados: DatosConsultados = { importes: [], servicios: [{ id: peeling, nombre: "x", contraindicaciones: null }] };
    const propuesta: { valor: ReservaPropuesta | null } = { valor: null };
    const conversacion = { id: conv.conFicha, contactId: await contactoDe(conv.conFicha) };
    const h = herramientaDeReserva(db, consultados, conversacion, propuesta);
    const base = { servicio_id: peeling, fecha: MARTES, profesional: "Laura", nombre_y_apellido: null, para_otra_persona: false };
    expect(await h.ejecutar({ ...base, hora: "10:00" })).toEqual({ reserva: "{reserva}" });
    expect(await h.ejecutar({ ...base, hora: "09:00" })).toMatchObject({ derivar: expect.any(String) });
    expect(propuesta.valor).toBeNull();
  });

  it("un nombre de una sola palabra no alcanza", async () => {
    const { r } = await proponer({ nombre_y_apellido: "María" }, conv.sinFicha);
    expect(r).toEqual({ pedir_nombre: true });
  });

  it("deriva si la conversación no tiene contacto", async () => {
    const [sinContacto] = await db.insert(conversations).values({ channel: "whatsapp" }).returning({ id: conversations.id });
    const consultados: DatosConsultados = { importes: [], servicios: [{ id: peeling, nombre: "x", contraindicaciones: null }] };
    const propuesta: { valor: ReservaPropuesta | null } = { valor: null };
    const r = (await herramientaDeReserva(db, consultados, { id: sinContacto!.id, contactId: null }, propuesta).ejecutar({
      servicio_id: peeling, fecha: MARTES, hora: "10:00", profesional: "Laura", nombre_y_apellido: "Ana Pérez", para_otra_persona: false,
    })) as Record<string, unknown>;
    await db.delete(conversations).where(eq(conversations.id, sinContacto!.id));
    expect(r.derivar).toBeTruthy();
  });

  it("deriva si es para otra persona", async () => {
    const { r, propuesta } = await proponer({ para_otra_persona: true });
    expect(r.derivar).toBeTruthy();
    expect(propuesta).toBeNull();
  });

  it("deriva si el contacto es titular compartido", async () => {
    const { r } = await proponer({}, conv.compartida);
    expect(r.derivar).toBeTruthy();
  });

  it("deriva si es depilación", async () => {
    expect(ancla).toBeTruthy();
    const { r } = await proponer({ servicio_id: ancla });
    expect(r.derivar).toBeTruthy();
  });

  it("deriva si ya hay una reserva de Bella vigente, y una cancelada no cuenta", async () => {
    const [ap] = await db.insert(appointments).values({
      customerId: fichaId, serviceProviderId: laura, serviceId: peeling, status: "reserved",
      conversationId: conv.conFicha,
      appointmentStart: localDateTimeToUtc(MARTES, 660), appointmentEnd: localDateTimeToUtc(MARTES, 720),
      reservationExpiresAt: new Date(Date.now() + 3_600_000),
    }).returning({ id: appointments.id });
    expect((await proponer({})).r.derivar).toBeTruthy();
    await db.update(appointments).set({ status: "cancelled" }).where(eq(appointments.id, ap!.id));
    expect((await proponer({})).r).toEqual({ reserva: "{reserva}" });
    await db.delete(appointments).where(eq(appointments.id, ap!.id));
  });

  it("deriva si el horario está ocupado", async () => {
    const { r, propuesta } = await proponer({ hora: "09:00" });
    expect(r.derivar).toMatch(/ya no figura libre/);
    expect(propuesta).toBeNull();
  });

  it("deriva si faltan menos de 2 horas", async () => {
    const { r } = await proponer({}, conv.conFicha, localDateTimeToUtc(MARTES, 540));
    expect(r.derivar).toMatch(/ya no figura libre/);
  });

  it("con un servicio que no buscó devuelve error", async () => {
    const { r } = await proponer({ servicio_id: "00000000-0000-4000-8000-000000000000" });
    expect(r.error).toBeTruthy();
  });

  it("una profesional que no hace el servicio devuelve error", async () => {
    const { r } = await proponer({ profesional: "Gabriela" });
    expect(r.error).toBeTruthy();
  });
});
