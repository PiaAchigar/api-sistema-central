import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { eq, inArray, like } from "drizzle-orm";
import * as schema from "../db/schema";
import {
  appointments, bellaDrafts, contacts, conversations, customers, messages, openHours, service,
  serviceProviderAvailability, serviceProviders, serviceProviderService,
} from "../db/schema";
import type { Db } from "../db/client";
import type { AppBindings } from "../env";
import type { ReservaPropuesta } from "../lib/turnos-de-bella";
import { dayOfWeek, localDateTimeToUtc, localDayRangeUtc, todayLocal } from "../lib/time";
import { BELLA_USER_ID, descartarBorrador } from "../repositories/bella.repo";
import { listAppointmentsByRange } from "../repositories/appointments.repo";
import { addAgentMessage } from "../repositories/conversations.repo";
import { prepararDatos } from "./bella-datos";
import type { ModeloDeChat } from "./bella-modelo";
import { AVISO_DE_CHOQUE, generarBorrador } from "./bella.service";
import { enviarBorrador } from "./reserva-de-bella.service";

const pg = postgres("postgresql://piubella:piubella@localhost:5499/piubella", { max: 4, fetch_types: false, prepare: false });
const db = drizzle(pg, { schema }) as unknown as Db;
const env = {} as AppBindings;
const QA = "ZZ_QA_BELLAENVIO";
const VIEJO = new Date("2001-01-01T00:00:00Z");

const mas = (f: string, n: number) => new Date(Date.parse(`${f}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const MARTES = (() => {
  let d = mas(todayLocal(), 7);
  while (dayOfWeek(d) !== 2) d = mas(d, 1);
  return d;
})();

let peeling: string, laura: string;
let horarios: (typeof openHours.$inferSelect)[];

async function limpiarTurnosYCharlas() {
  const ps = await db.select({ id: serviceProviders.id }).from(serviceProviders).where(like(serviceProviders.fullName, `%${QA}%`));
  if (ps.length) await db.delete(appointments).where(inArray(appointments.serviceProviderId, ps.map((p) => p.id)));
  const cs = await db.select({ id: contacts.id }).from(contacts).where(like(contacts.name, `${QA}%`));
  const cids = cs.map((c) => c.id);
  // Las fichas que crea Bella cambian el nombre del contacto: se marcan por teléfono.
  const otros = await db.select({ id: contacts.id }).from(contacts).where(eq(contacts.phone, QA));
  const todos = [...new Set([...cids, ...otros.map((o) => o.id)])];
  if (todos.length) {
    const convs = await db.select({ id: conversations.id }).from(conversations).where(inArray(conversations.contactId, todos));
    const ids = convs.map((c) => c.id);
    if (ids.length) {
      await db.delete(bellaDrafts).where(inArray(bellaDrafts.conversationId, ids));
      await db.delete(messages).where(inArray(messages.conversationId, ids));
      await db.delete(conversations).where(inArray(conversations.id, ids));
    }
    await db.delete(customers).where(inArray(customers.contactId, todos));
    await db.delete(contacts).where(inArray(contacts.id, todos));
  }
}

async function limpiar() {
  await limpiarTurnosYCharlas();
  const ps = await db.select({ id: serviceProviders.id }).from(serviceProviders).where(like(serviceProviders.fullName, `%${QA}%`));
  const ids = ps.map((p) => p.id);
  if (ids.length) {
    await db.delete(serviceProviderService).where(inArray(serviceProviderService.serviceProviderId, ids));
    await db.delete(serviceProviderAvailability).where(inArray(serviceProviderAvailability.serviceProviderId, ids));
    await db.delete(serviceProviders).where(inArray(serviceProviders.id, ids));
  }
  await db.delete(service).where(like(service.name, `${QA}%`));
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
  laura = (await db.insert(serviceProviders).values({ fullName: `Laura ${QA}`, status: "active" }).returning({ id: serviceProviders.id }))[0]!.id;
  await db.insert(serviceProviderService).values({ serviceProviderId: laura, serviceId: peeling, paymentType: "fixed_per_service", rate: "1", isActive: true });
  await db.insert(serviceProviderAvailability).values({ serviceProviderId: laura, dayOfWeek: 2, workStartTime: "09:00", workEndTime: "12:00", isActive: true });
});
beforeEach(limpiarTurnosYCharlas);
afterAll(async () => {
  await limpiar();
  await db.delete(openHours);
  if (horarios.length) await db.insert(openHours).values(horarios);
  await pg.end();
});

const reserva = (nombreYApellido: string | null = null): ReservaPropuesta => ({
  serviceId: peeling, serviceName: "Peeling", providerId: laura, providerName: "Laura",
  start: localDateTimeToUtc(MARTES, 600).toISOString(), durationMinutes: 60, nombreYApellido,
  etiqueta: "Peeling · Martes 10:00 · Laura", frase: "peeling el martes a las 10:00 con Laura",
});

/** Una charla con un borrador pendiente que propone la reserva. */
async function charla({ conFicha = true, nombre = null as string | null } = {}) {
  const [ct] = await db.insert(contacts).values({ name: `${QA}_ALIAS`, phone: QA }).returning({ id: contacts.id });
  if (conFicha) await db.insert(customers).values({ contactId: ct!.id });
  const [cv] = await db.insert(conversations).values({ contactId: ct!.id, channel: "whatsapp" }).returning({ id: conversations.id });
  const [m] = await db.insert(messages)
    .values({ conversationId: cv!.id, senderType: "contact", content: "el martes a las 10", createdAt: VIEJO })
    .returning({ id: messages.id });
  const [d] = await db.insert(bellaDrafts).values({
    conversationId: cv!.id, triggerMessageId: m!.id, status: "pending",
    content: "¡Listo! Te reservé peeling el martes a las 10:00 con Laura.", reservation: reserva(nombre),
  }).returning({ id: bellaDrafts.id });
  return { contactId: ct!.id, conversationId: cv!.id, draftId: d!.id };
}

const enviarReal = vi.fn(async (d: Db, _e: AppBindings, conversationId: string, texto: string) =>
  (await addAgentMessage(d, conversationId, texto))!);

async function enviar(c: { conversationId: string; draftId: string }, texto = "¡Listo! Te reservé peeling el martes a las 10:00 con Laura.", opciones: Partial<Parameters<typeof enviarBorrador>[3]> = {}) {
  const pendientes: Promise<unknown>[] = [];
  const r = enviarBorrador(db, env, { conversationId: c.conversationId, draftId: c.draftId, texto, quien: "qa" }, {
    enviar: enviarReal,
    segundoPlano: (p) => pendientes.push(p),
    ...opciones,
  });
  return { r, pendientes };
}

const turnosDe = (conversationId: string) =>
  db.select().from(appointments).where(eq(appointments.conversationId, conversationId));
const borrador = async (id: string) => (await db.select().from(bellaDrafts).where(eq(bellaDrafts.id, id)))[0]!;

describe("enviar un borrador con reserva", () => {
  it("crea el turno reserved de 24 h con origen Bella", async () => {
    const c = await charla();
    const antes = Date.now();
    await (await enviar(c)).r;
    const [t] = await turnosDe(c.conversationId);
    expect(t).toMatchObject({
      status: "reserved", serviceId: peeling, serviceProviderId: laura,
      createdByUserId: BELLA_USER_ID, customerCreatedByBella: false, notes: "Reservó Bella IA por WhatsApp",
    });
    expect(t!.appointmentStart!.toISOString()).toBe(reserva().start);
    const vence = t!.reservationExpiresAt!.getTime() - antes;
    expect(vence).toBeGreaterThan(1439 * 60_000);
    expect(vence).toBeLessThan(1441 * 60_000);
    expect(await borrador(c.draftId)).toMatchObject({ status: "sent", appointmentId: t!.id });
  });

  it("sin ficha crea la ficha con el nombre y marca customerCreatedByBella", async () => {
    const c = await charla({ conFicha: false, nombre: "María Pérez" });
    await (await enviar(c)).r;
    const [t] = await turnosDe(c.conversationId);
    expect(t!.customerCreatedByBella).toBe(true);
    const [f] = await db.select().from(customers).where(eq(customers.id, t!.customerId!));
    expect(f!.contactId).toBe(c.contactId);
    const [ct] = await db.select({ name: contacts.name }).from(contacts).where(eq(contacts.id, c.contactId));
    expect(ct!.name).toBe("María Pérez");
  });

  it("prueba del choque: no manda nada, no reserva, y rehace el borrador con la disculpa y la lista nueva", async () => {
    const c = await charla();
    // Otra reserva le gana el martes a las 10.
    await db.insert(appointments).values({
      serviceProviderId: laura, serviceId: peeling, status: "scheduled",
      appointmentStart: localDateTimeToUtc(MARTES, 600), appointmentEnd: localDateTimeToUtc(MARTES, 660),
    });
    enviarReal.mockClear();
    const modelo = vi.fn<ModeloDeChat>(async (pedido) => {
      const turnos = pedido.herramientas.find((h) => h.nombre === "turnos_disponibles")!;
      await turnos.ejecutar({ servicio_id: peeling, zonas: [], sexo: null, desde: MARTES, hasta: MARTES, franja: null, hora: null, profesional: null });
      return {
        respuesta: {
          accion: "responder", motivo: "", servicios_citados: [], falta_dato: false,
          respuesta: "¡Uy, perdón! El turno de {turno_perdido} se acaba de ocupar. Te paso lo que tengo libre:\n{turnos}\n¿Cuál te queda mejor?",
        },
        inputTokens: 1, outputTokens: 1,
      };
    });
    const preparar = async (d: Db, conv?: { id: string; contactId: string | null } | null) => {
      const datos = await prepararDatos(d, async () => [], new Date(), conv ?? null);
      datos.consultados.servicios.push({ id: peeling, nombre: "Peeling", contraindicaciones: "ninguna" });
      return datos;
    };
    const { r, pendientes } = await enviar(c, undefined, {
      generar: (d, e, id, _deps, op) => generarBorrador(d, e, id, { preparar, modelo, nombreDelModelo: "prueba" }, op),
    });
    await expect(r).rejects.toMatchObject({ status: 409, message: AVISO_DE_CHOQUE });
    expect(enviarReal).not.toHaveBeenCalled();
    expect(await turnosDe(c.conversationId)).toEqual([]);
    expect((await borrador(c.draftId)).status).toBe("generating");
    await Promise.all(pendientes);
    const nuevo = await borrador(c.draftId);
    expect(nuevo).toMatchObject({ status: "pending", needsHuman: false, reservation: null });
    expect(nuevo.content).toContain("El turno de peeling el martes a las 10:00 con Laura se acaba de ocupar");
    const lista = nuevo.content!.split("\n").filter((l) => l.startsWith("• "));
    expect(lista).toHaveLength(1);
    expect(lista[0]).toContain("con Laura");
    expect(lista[0]).not.toContain("10:00");
    expect(nuevo.warnings).toContain(AVISO_DE_CHOQUE);
  });

  it("si falta el nombre para la ficha no lo trata como choque: devuelve el borrador y no rehace nada", async () => {
    const c = await charla({ conFicha: false, nombre: null });
    const generar = vi.fn();
    const { r } = await enviar(c, undefined, { generar });
    await expect(r).rejects.toMatchObject({ status: 422 });
    expect(generar).not.toHaveBeenCalled();
    expect(await borrador(c.draftId)).toMatchObject({ status: "pending" });
    expect(await turnosDe(c.conversationId)).toEqual([]);
  });

  it("si falla el envío se borra la reserva y la ficha nueva", async () => {
    const c = await charla({ conFicha: false, nombre: "María Pérez" });
    const { r } = await enviar(c, undefined, { enviar: async () => { throw new Error("Meta no respondió"); } });
    await expect(r).rejects.toThrow("Meta no respondió");
    expect(await turnosDe(c.conversationId)).toEqual([]);
    expect(await db.select().from(customers).where(eq(customers.contactId, c.contactId))).toEqual([]);
    const [ct] = await db.select({ name: contacts.name }).from(contacts).where(eq(contacts.id, c.contactId));
    expect(ct!.name).toBe(`${QA}_ALIAS`);
    expect(await borrador(c.draftId)).toMatchObject({ status: "pending", appointmentId: null });
  });

  it("si al enviar ya faltan menos de 2 horas lo trata como choque: no reserva y Bella se disculpa", async () => {
    const c = await charla();
    const generar = vi.fn(async () => {});
    // El turno es el martes a las 10 y está libre; "ahora" es ese martes a las 9:30.
    const { r } = await enviar(c, undefined, { generar, ahora: localDateTimeToUtc(MARTES, 570) });
    await expect(r).rejects.toMatchObject({ status: 409, message: AVISO_DE_CHOQUE });
    expect(await turnosDe(c.conversationId)).toEqual([]);
    expect(generar).toHaveBeenCalledOnce();
  });

  it("si no se puede anotar el turno en el borrador, el turno y la ficha nueva se borran", async () => {
    const c = await charla({ conFicha: false, nombre: "María Pérez" });
    const original = db.update.bind(db);
    const espia = vi.spyOn(db, "update").mockImplementation(((t: Parameters<typeof db.update>[0]) => {
      const b = original(t);
      if (t !== bellaDrafts) return b;
      const set = b.set.bind(b);
      b.set = ((v: Record<string, unknown>) => {
        if (v.appointmentId) throw new Error("se cortó la base");
        return set(v as never);
      }) as typeof b.set;
      return b;
    }) as typeof db.update);
    try {
      await expect((await enviar(c)).r).rejects.toThrow("se cortó la base");
    } finally {
      espia.mockRestore();
    }
    expect(await turnosDe(c.conversationId)).toEqual([]);
    expect(await db.select().from(customers).where(eq(customers.contactId, c.contactId))).toEqual([]);
    expect((await borrador(c.draftId)).status).toBe("pending");
  });

  it("editado y enviado igual reserva", async () => {
    const c = await charla();
    await (await enviar(c, "Te reservé el martes a las 10 con Laura, cualquier cosa avisame")).r;
    expect(await turnosDe(c.conversationId)).toHaveLength(1);
    expect((await borrador(c.draftId)).status).toBe("edited");
  });

  it("dos envíos juntos crean una sola reserva", async () => {
    const c = await charla();
    const [a, b] = await Promise.allSettled([(await enviar(c)).r, (await enviar(c)).r]);
    expect([a.status, b.status].sort()).toEqual(["fulfilled", "rejected"]);
    expect(await turnosDe(c.conversationId)).toHaveLength(1);
  });

  it("descartar no reserva", async () => {
    const c = await charla();
    await descartarBorrador(db, { id: c.draftId, conversationId: c.conversationId, quien: "qa" });
    await expect((await enviar(c)).r).rejects.toMatchObject({ status: 409 });
    expect(await turnosDe(c.conversationId)).toEqual([]);
  });

  it("el listado de la Agenda trae createdByBella, conversationId y customerCreatedByBella", async () => {
    const c = await charla({ conFicha: false, nombre: "María Pérez" });
    await (await enviar(c)).r;
    const filas = await listAppointmentsByRange(db, localDayRangeUtc(MARTES), { providerId: laura });
    expect(filas.find((f) => f.conversationId === c.conversationId)).toMatchObject({
      createdByBella: true, conversationId: c.conversationId, customerCreatedByBella: true,
    });
  });
});
