import type { Db } from "../db/client";
import type { DatosConsultados } from "../lib/bella-controles";
import { calcularDuracionTurno } from "../lib/depilation-pricing";
import type { Sexo, ZonaParaCotizar } from "../lib/depilation-pricing";
import { nombreDePila } from "../lib/saludo";
import { isValidDateString, timeToMinutes, todayLocal, utcToLocalMinutes } from "../lib/time";
import { armarBloque, claveDeZona, enFranja, marcaDeTurnos, nombreDelDia, type DiaLibre, type Preferencia } from "../lib/turnos-de-bella";
import { anclaDeDepilacionOpcional } from "../repositories/ancla-de-depilacion.repo";
import { leerConfig, listarZonasPublicas, obtenerZonasActivasPorId } from "../repositories/depilacion.repo";
import { getAgreementsForServiceInRange } from "../repositories/providers.repo";
import { getServiceById } from "../repositories/services.repo";
import { fuenteDelMes, getAvailability } from "./availability.service";
import { normalize } from "./automation.match";
import type { Herramienta } from "./bella-modelo";

/** Hasta cuántos días para adelante se busca. */
const DIAS_DE_BUSQUEDA = 30;
/** Lo más lejos que se puede pedir. */
const HORIZONTE = 90;
/** Un turno para dentro de media hora no llega a confirmarse por chat. */
export const ANTICIPACION_MIN = 120;

/** Lo que se va juntando en una respuesta. `bloques[0]` reemplaza a {turnos}. */
export type TurnosParaBella = { bloques: string[]; avisos: string[] };

const sumar = (f: string, n: number) =>
  new Date(Date.parse(`${f}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const texto = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Zonas pedidas → duración del turno. Los nombres son los que devuelve
 *  `precios_depilacion_definitiva`. */
async function duracionDeDepilacion(db: Db, pedidas: string[], sexo: Sexo) {
  const zonas = await listarZonasPublicas(db);
  const elegidas = pedidas.map((p) => zonas.find((z) => claveDeZona(z.nombre) === claveDeZona(p)));
  if (elegidas.some((z) => !z)) return { error: "Zona desconocida", zonas_validas: zonas.map((z) => z.nombre) };
  const ids = [...new Set(elegidas.map((z) => z!.id))];
  const [filas, config] = await Promise.all([obtenerZonasActivasPorId(db, ids), leerConfig(db)]);
  const paraCotizar = [...filas.values()].map((z) => ({ id: z.id, nombre: z.name, categoria: z.category }) as ZonaParaCotizar);
  return { minutos: calcularDuracionTurno(paraCotizar, sexo, config) };
}

export type Profesional = { id: string; nombre: string; completo: string };

/** Quiénes hacen el servicio en esas fechas. `nombre` es el de pila, salvo que
 *  dos lo compartan: ahí va completo. */
export async function profesionalesDelServicio(db: Db, servicioId: string, desde: string, hasta: string): Promise<Profesional[]> {
  const acuerdos = await getAgreementsForServiceInRange(db, servicioId, desde, hasta);
  const completos = [...new Map(acuerdos.map((a) => [a.providerId, a.providerName ?? ""])).entries()];
  const dePila = new Map(completos.map(([id, n]) => [id, nombreDePila(n) ?? n]));
  const repetido = (n: string) => [...dePila.values()].filter((x) => x === n).length > 1;
  return completos.map(([id, n]) => ({ id, completo: n, nombre: repetido(dePila.get(id)!) ? n : dePila.get(id)! }));
}

/** Las que coinciden con el nombre que pidió la clienta; todas si no pidió. */
export function elegirProfesionales(ps: Profesional[], pedida: string | null): Profesional[] {
  if (!pedida) return ps;
  const partes = normalize(pedida).split(/\s+/);
  return ps.filter((p) => partes.every((x) => normalize(p.completo).split(/\s+/).includes(x)));
}

/** Sólo lee la agenda. La hora nunca se le pasa a la IA: se le da una marca y
 *  la lista la pone `completarTurnos`. */
export function herramientaDeTurnos(db: Db, consultados: DatosConsultados, turnos: TurnosParaBella): Herramienta {
  const opcional = (type: string, description: string, extra = {}) => ({ type: [type, "null"], description, ...extra });
  return {
    nombre: "turnos_disponibles",
    descripcion:
      "Busca en la agenda los turnos libres de un servicio, con la profesional que atiende. Para depilación definitiva, pasá zonas y sexo y dejá servicio_id en null. Para el resto, el servicio_id que devuelve buscar_servicios.",
    parametros: {
      type: "object",
      additionalProperties: false,
      required: ["servicio_id", "zonas", "sexo", "desde", "hasta", "franja", "hora", "profesional"],
      properties: {
        servicio_id: opcional("string", "id que devolvió buscar_servicios"),
        zonas: { type: "array", items: { type: "string" }, description: "Zonas de depilación definitiva, con el nombre de la lista de precios. Si no es depilación, vacío" },
        sexo: opcional("string", "Sólo para depilación definitiva", { enum: ["mujer", "hombre", null] }),
        desde: opcional("string", "Primer día que pidió, AAAA-MM-DD. null si no dijo"),
        hasta: opcional("string", "Último día que pidió, AAAA-MM-DD. Si pidió un solo día, igual a desde. null si no dijo"),
        franja: opcional("string", "Si pidió a la mañana o a la tarde", { enum: ["mañana", "tarde", null] }),
        hora: opcional("string", "Si pidió una hora exacta, HH:MM en 24 h"),
        profesional: opcional("string", "Si pidió una profesional por su nombre"),
      },
    },
    ejecutar: async (args) => {
      const hoy = todayLocal();
      const pedidoDesde = texto(args.desde);
      const pedidoHasta = texto(args.hasta);
      const hora = texto(args.hora);
      if ([pedidoDesde, pedidoHasta].some((f) => f && !isValidDateString(f)) || (hora && !/^([01]?\d|2[0-3]):[0-5]\d$/.test(hora))) {
        return { error: "Fecha u hora mal escrita" };
      }
      const desde = pedidoDesde && pedidoDesde > hoy ? pedidoDesde : hoy;
      if (desde > sumar(hoy, HORIZONTE)) return { derivar: "Es una fecha muy lejana: la ve una persona" };
      const hasta = pedidoHasta ?? sumar(desde, DIAS_DE_BUSQUEDA);
      const fin = sumar(desde, DIAS_DE_BUSQUEDA);

      // Qué servicio y cuánto dura.
      let servicioId = texto(args.servicio_id);
      let duracion: number;
      const zonas = Array.isArray(args.zonas) ? args.zonas.map(String).filter((z) => z.trim()) : [];
      if (zonas.length > 0) {
        if (args.sexo !== "mujer" && args.sexo !== "hombre") return { error: "Falta saber si es para mujer o para hombre: preguntale" };
        const d = await duracionDeDepilacion(db, zonas, args.sexo);
        if (d.minutos === undefined) return d;
        servicioId = await anclaDeDepilacionOpcional(db);
        duracion = d.minutos;
      } else {
        if (!consultados.servicios.some((s) => s.id === servicioId)) {
          return { error: "Primero buscá el servicio con buscar_servicios y usá su id" };
        }
        const minutos = (await getServiceById(db, servicioId!))?.estimatedDurationMinutes;
        if (!minutos) return { derivar: "El servicio no tiene la duración cargada: los turnos los ve una persona" };
        duracion = minutos;
      }
      if (!servicioId) return { derivar: "Los turnos de depilación los ve una persona" };

      const profesionales = await profesionalesDelServicio(db, servicioId, desde, fin);
      if (profesionales.length === 0) return { derivar: "No hay una profesional asignada a este servicio: lo ve una persona" };
      const nombres = new Map(profesionales.map((p) => [p.id, p.nombre]));
      const elegidas = elegirProfesionales(profesionales, texto(args.profesional)).map((p) => p.id);
      if (elegidas.length === 0) {
        return { error: "Esa profesional no hace este servicio", profesionales: [...nombres.values()].sort() };
      }

      // Los huecos salen del mismo cálculo que usa la agenda.
      const fuente = await fuenteDelMes(db, servicioId, desde, fin);
      const ahora = utcToLocalMinutes(new Date());
      const fechas = Array.from({ length: DIAS_DE_BUSQUEDA + 1 }, (_, i) => sumar(desde, i));
      const libres: DiaLibre[] = (
        await Promise.all(fechas.map((f) => getAvailability(db, servicioId, f, undefined, undefined, duracion, fuente)))
      ).map((r) => ({
        fecha: r.date,
        profesionales: elegidas
          .map((id) => ({
            nombre: nombres.get(id)!,
            inicios: r.slots
              .filter((s) => s.options.some((o) => o.providerId === id))
              .map((s) => timeToMinutes(s.start))
              .filter((m) => r.date !== hoy || m >= ahora + ANTICIPACION_MIN),
          }))
          .filter((p) => p.inicios.length > 0),
      }));

      const pref: Preferencia = {
        franja: args.franja === "mañana" || args.franja === "tarde" ? args.franja : null,
        hora: hora ? timeToMinutes(hora) : null,
      };
      const conFranja = (ds: DiaLibre[], franja: Preferencia["franja"]) =>
        ds
          .map((d) => ({ ...d, profesionales: d.profesionales.filter((p) => p.inicios.some((m) => enFranja(m, franja))) }))
          .filter((d) => d.profesionales.length > 0);
      const enRango = libres.filter((d) => d.fecha <= hasta);

      // Lo pedido; si no hay, lo más parecido.
      let dias = conFranja(enRango, pref.franja);
      const esLoPedido = dias.length > 0;
      let usada = pref;
      if (!esLoPedido) dias = conFranja(libres, pref.franja);
      if (dias.length === 0) {
        usada = { ...pref, franja: null };
        dias = conFranja(libres, null);
      }
      if (dias.length === 0) return { derivar: "No hay turnos libres en los próximos 30 días: lo ve una persona" };

      let horaPedida: string | undefined;
      if (pref.hora != null) {
        const exactos = enRango.flatMap((d) =>
          d.profesionales.filter((p) => p.inicios.includes(pref.hora!)).map((p) => `${nombreDelDia(d.fecha)} con ${p.nombre}`),
        );
        horaPedida = exactos.length > 0 ? `libre: ${exactos.slice(0, 4).join("; ")}` : "no está libre; la lista trae lo más cercano";
        // Si hay días con esa hora exacta, son los que se muestran.
        const con = dias
          .map((d) => ({ ...d, profesionales: d.profesionales.filter((p) => p.inicios.includes(pref.hora!)) }))
          .filter((d) => d.profesionales.length > 0);
        if (exactos.length > 0) dias = con;
      }

      turnos.bloques.push(armarBloque(dias, usada));
      turnos.avisos = ["Ofrece turnos libres según la Agenda: fijate que sigan libres antes de enviar"];
      return {
        lista: marcaDeTurnos(turnos.bloques.length - 1),
        es_lo_que_pidio: esLoPedido,
        dias: dias.slice(0, 3).map((d) => nombreDelDia(d.fecha)),
        ...(horaPedida ? { hora_pedida: horaPedida } : {}),
      };
    },
  };
}
