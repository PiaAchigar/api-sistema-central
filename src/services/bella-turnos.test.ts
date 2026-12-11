import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { inArray, like } from "drizzle-orm";
import * as schema from "../db/schema";
import { appointments, openHours, service, serviceProviderAvailability, serviceProviders, serviceProviderService } from "../db/schema";
import type { Db } from "../db/client";
import type { DatosConsultados } from "../lib/bella-controles";
import { nombreDelDia } from "../lib/turnos-de-bella";
import { dayOfWeek, localDateTimeToUtc, todayLocal } from "../lib/time";
import { herramientaDeTurnos, type TurnosParaBella } from "./bella-turnos";

const pg = postgres("postgresql://piubella:piubella@localhost:5499/piubella", { max: 2, fetch_types: false, prepare: false });
const db = drizzle(pg, { schema }) as unknown as Db;
const QA = "ZZ_QA_BELLATURNOS";

const mas = (f: string, n: number) => new Date(Date.parse(`${f}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** El martes de la semana que viene o la otra: siempre en el futuro. */
const MARTES = (() => {
  let d = mas(todayLocal(), 7);
  while (dayOfWeek(d) !== 2) d = mas(d, 1);
  return d;
})();
const JUEVES = mas(MARTES, 2);

let conDuracion: string, sinDuracion: string, sinProfesional: string, laura: string;
let horarios: (typeof openHours.$inferSelect)[];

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
}

beforeAll(async () => {
  await limpiar();
  // Horario propio: no depende del que haya cargado.
  horarios = await db.select().from(openHours);
  await db.delete(openHours);
  await db.insert(openHours).values(
    [0, 1, 2, 3, 4, 5, 6].map((d) => ({ dayOfWeek: d, openingTime: "08:00", closingTime: "21:00", isOpen: d !== 0 })),
  );
  const svc = async (n: string, min: number | null) =>
    (await db.insert(service).values({ name: `${QA}_${n}`, isActive: true, estimatedDurationMinutes: min, requiresMachine: false }).returning({ id: service.id }))[0]!.id;
  conDuracion = await svc("PEELING", 60);
  sinDuracion = await svc("SIN_DURACION", null);
  sinProfesional = await svc("SIN_PROFESIONAL", 30);
  const prov = async (nombre: string, dow: number, de: string, a: string) => {
    const [p] = await db.insert(serviceProviders).values({ fullName: `${nombre} ${QA}`, status: "active" }).returning({ id: serviceProviders.id });
    for (const s of [conDuracion, sinDuracion])
      await db.insert(serviceProviderService).values({ serviceProviderId: p!.id, serviceId: s, paymentType: "fixed_per_service", rate: "1", isActive: true });
    await db.insert(serviceProviderAvailability).values({ serviceProviderId: p!.id, dayOfWeek: dow, workStartTime: de, workEndTime: a, isActive: true });
    return p!.id;
  };
  laura = await prov("Laura", 2, "09:00", "12:00");
  await prov("Gabriela", 4, "15:00", "18:00");
  // Laura tiene ocupado el martes de 9 a 10.
  await db.insert(appointments).values({
    serviceProviderId: laura, serviceId: conDuracion, status: "scheduled",
    appointmentStart: localDateTimeToUtc(MARTES, 540), appointmentEnd: localDateTimeToUtc(MARTES, 600),
  });
});
afterAll(async () => {
  await limpiar();
  await db.delete(openHours);
  if (horarios.length) await db.insert(openHours).values(horarios);
  await pg.end();
});

const pedir = async (args: Record<string, unknown>, previos: TurnosParaBella = { bloques: [], avisos: [] }) => {
  const consultados: DatosConsultados = {
    importes: [],
    servicios: [conDuracion, sinDuracion, sinProfesional].map((id) => ({ id, nombre: id, contraindicaciones: null })),
  };
  const r = (await herramientaDeTurnos(db, consultados, previos).ejecutar({
    servicio_id: conDuracion, zonas: [], sexo: null, desde: null, hasta: null, franja: null, hora: null, profesional: null, ...args,
  })) as Record<string, unknown>;
  return { r, turnos: previos };
};

describe("turnos_disponibles", () => {
  it("ofrece huecos reales, con la profesional y sin pisar lo ocupado", async () => {
    const { r, turnos } = await pedir({ desde: MARTES, hasta: MARTES });
    expect(turnos.bloques).toEqual([`• ${nombreDelDia(MARTES)} con Laura: 10:00, 10:30 o 11:00`]);
    expect(r).toMatchObject({ lista: "{turnos}", es_lo_que_pidio: true });
    // A la IA no le llega ninguna hora: no tiene de dónde copiarla mal.
    expect(JSON.stringify(r)).not.toMatch(/\d:\d\d/);
  });
  it("si la hora pedida está libre lo dice, y con quién", async () => {
    const { r } = await pedir({ desde: MARTES, hasta: MARTES, hora: "10:15" });
    expect(r.hora_pedida).toContain("libre");
    expect(r.hora_pedida).toContain("Laura");
  });
  it("si está ocupada, ofrece las más cercanas", async () => {
    const { r, turnos } = await pedir({ desde: MARTES, hasta: MARTES, hora: "09:00" });
    expect(r.hora_pedida).toMatch(/^no está libre/);
    expect(turnos.bloques[0]).toContain("10:00");
  });
  it("si ese día no hay, ofrece el siguiente y avisa que no es lo pedido", async () => {
    const { r, turnos } = await pedir({ desde: mas(MARTES, 1), hasta: mas(MARTES, 1) });
    expect(r.es_lo_que_pidio).toBe(false);
    expect(turnos.bloques[0]).toMatch(new RegExp(`^• ${nombreDelDia(JUEVES)} con Gabriela`));
  });
  it("filtra por profesional y por mañana o tarde", async () => {
    expect((await pedir({ desde: MARTES, profesional: "gabriela" })).turnos.bloques[0]).not.toContain("Laura");
    expect((await pedir({ desde: MARTES, franja: "mañana" })).turnos.bloques[0]).not.toContain("Gabriela");
    expect((await pedir({ profesional: "Marta" })).r).toMatchObject({ profesionales: ["Gabriela", "Laura"] });
  });
  it("sin duración o sin profesional no ofrece nada: deriva", async () => {
    for (const servicio_id of [sinDuracion, sinProfesional]) {
      const { r, turnos } = await pedir({ servicio_id });
      expect(r.derivar).toBeTruthy();
      expect(turnos.bloques).toEqual([]);
    }
  });
  it("no acepta un servicio que no salió de la búsqueda ni fechas rotas o pasadas", async () => {
    expect((await pedir({ servicio_id: "11111111-1111-4111-8111-111111111111" })).r.error).toBeTruthy();
    expect((await pedir({ desde: "2026-13-45" })).r.error).toBeTruthy();
    const { turnos } = await pedir({ desde: "2020-01-01", hasta: "2020-01-02" });
    expect(turnos.bloques[0]).not.toContain("/2020");
  });
  it("dos consultas en la misma respuesta usan marcas distintas", async () => {
    const t: TurnosParaBella = { bloques: [], avisos: [] };
    await pedir({ desde: MARTES }, t);
    expect((await pedir({ desde: JUEVES }, t)).r.lista).toBe("{turnos_2}");
  });
});
