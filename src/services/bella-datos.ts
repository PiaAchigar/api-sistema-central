import type { Db } from "../db/client";
import type { DatosConsultados } from "../lib/bella-controles";
import { importesDe } from "../lib/bella-controles";
import { estadoDeAtencion, textoDeHorarios, type EstadoDeAtencion } from "../lib/horario-de-atencion";
import { listFaqs } from "../repositories/automation-faqs.repo";
import { listPublicCombos } from "../repositories/combos.repo";
import { getConfigRow, listOpenHours } from "../repositories/company-config.repo";
import { listarPacksPublicos, listarZonasPublicas } from "../repositories/depilacion.repo";
import { listActivePromotions } from "../repositories/promotions.repo";
import { searchTreatments } from "../repositories/treatments.repo";
import { dayOfWeek, utcToLocalDateString } from "../lib/time";
import type { Herramienta } from "./bella-modelo";
import { herramientaDeTurnos, type TurnosParaBella } from "./bella-turnos";
import { herramientaDeReserva, type ConversacionDeBella } from "./bella-reserva";
import type { ReservaPropuesta } from "../lib/turnos-de-bella";

/** TODO lo que Bella puede saber sale de acá, y todo es de lectura. No agregar
 *  funciones que escriban: saldos, precios y deudas quedan fuera de su alcance
 *  (`automatizacion.md`, D6). `proponer_reserva` tampoco escribe: la reserva
 *  la crea la ruta cuando una persona envía el borrador. */

const SIN_PRECIO = "sin cargar: derivá a una persona";
const recortar = (s: string | null | undefined, n = 500) =>
  !s ? null : s.length > n ? `${s.slice(0, n)}…` : s;

export type ContextoDeBella = {
  texto: string;
  estado: EstadoDeAtencion | null;
  /** Textos de la base que nombran horas: lo único que Bella puede repetir. */
  horas?: string;
};

export type DatosDeBella = {
  contexto: ContextoDeBella;
  herramientas: Herramienta[];
  /** Se va llenando a medida que el modelo consulta. */
  consultados: DatosConsultados;
  turnos?: TurnosParaBella;
  /** La reserva que dejó lista `proponer_reserva`, si la hubo. */
  reserva?: { valor: ReservaPropuesta | null };
};

const DIAS_CORTOS = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"];

/** Dos semanas con su fecha, para que no tenga que calcular qué día cae "el martes". */
function proximosDias(ahora: Date): string {
  return Array.from({ length: 21 }, (_, i) => {
    const f = utcToLocalDateString(new Date(ahora.getTime() + i * 86_400_000));
    return `${DIAS_CORTOS[dayOfWeek(f)]} ${f}`;
  }).join(", ");
}

export async function prepararDatos(
  db: Db,
  embed: (texto: string) => Promise<number[]>,
  ahora: Date = new Date(),
  conversacion: ConversacionDeBella | null = null,
): Promise<DatosDeBella> {
  const consultados: DatosConsultados = { importes: [], servicios: [] };
  const precio = (v: unknown): number | string => {
    const n = Number(v ?? 0);
    if (!(n > 0)) return SIN_PRECIO;
    consultados.importes.push(n);
    return n;
  };

  const [horas, empresa, faqs, promos] = await Promise.all([
    listOpenHours(db),
    getConfigRow(db),
    listFaqs(db),
    listActivePromotions(db),
  ]);
  const estado = estadoDeAtencion(horas, ahora);
  const activas = faqs.filter((f) => f.isActive && f.answer);
  // Los importes de una FAQ o de una promo los escribió el equipo: valen.
  for (const t of [...activas.map((f) => f.answer!), ...promos.map((p) => p.description ?? "")]) {
    consultados.importes.push(...importesDe(t));
  }

  const texto = [
    `Ahora: ${new Intl.DateTimeFormat("es-AR", { timeZone: "America/Argentina/Buenos_Aires", dateStyle: "full", timeStyle: "short" }).format(ahora)}.`,
    `Próximos días: ${proximosDias(ahora)}.`,
    estado === null ? "No se sabe si el local está abierto." : estado.abierto ? "El local está abierto." : `El local está cerrado. Abre ${estado.cuando}.`,
    `\nHorarios de atención:\n${textoDeHorarios(horas)}`,
    `\nDirección: ${empresa?.address?.trim() || "sin cargar"}`,
    `\nPreguntas frecuentes:\n${activas.map((f) => `- ${f.question}: ${f.answer}`).join("\n") || "ninguna cargada"}`,
    `\nPromos vigentes:\n${
      promos
        .map((p) => {
          const final = p.precioFinal != null ? `, precio final en efectivo ${precio(p.precioFinal)}` : "";
          const antes = p.sumaDeLasPartes != null ? ` (por separado ${precio(p.sumaDeLasPartes)})` : "";
          const desc = p.discountPercentage ? `, ${p.discountPercentage}% de descuento` : "";
          return `- ${p.name}: ${recortar(p.description) ?? ""}${desc}${final}${antes}. Hasta ${p.validUntil ?? "nuevo aviso"}`;
        })
        .join("\n") || "ninguna"
    }`,
  ].join("\n");

  const consulta = {
    type: "object",
    additionalProperties: false,
    required: ["consulta"],
    properties: { consulta: { type: "string", description: "Qué busca la clienta, con palabras de tratamientos" } },
  };

  const turnos: TurnosParaBella = { bloques: [], avisos: [] };
  const reserva: { valor: ReservaPropuesta | null } = { valor: null };
  const herramientas: Herramienta[] = [
    {
      nombre: "buscar_servicios",
      descripcion:
        "Busca servicios, actividades y capacitaciones por significado. Trae precio de lista, precio en efectivo, descripción y contraindicaciones. NO incluye depilación definitiva.",
      parametros: consulta,
      ejecutar: async (args) => {
        const { treatments } = await searchTreatments(db, await embed(String(args.consulta)), { limit: 8 });
        return treatments.map((t) => {
          if (t.kind === "service") {
            consultados.servicios.push({ id: t.id, nombre: t.name, contraindicaciones: t.contraindications });
          }
          return {
            id: t.id,
            tipo: t.kind === "service" ? "servicio" : t.kind === "activity" ? "actividad" : "capacitación",
            nombre: t.name,
            descripcion: recortar(t.description),
            precio_de_lista: precio(t.price),
            ...(t.unit_price_cash ? { precio_en_efectivo: precio(t.unit_price_cash) } : {}),
            se_cobra: t.price_label,
            ...(t.kind === "service"
              ? {
                  beneficios: recortar(t.benefits, 300),
                  contraindicaciones: t.contraindications?.trim() || "NO CARGADAS: no digas que no tiene",
                  cuidados: recortar(t.special_attention_notes, 300),
                }
              : {}),
          };
        });
      },
    },
    {
      nombre: "precios_depilacion_definitiva",
      descripcion:
        "Precios de depilación definitiva (láser) por zona, para mujer y para hombre, y los packs de zonas. Usala siempre que pregunten por depilación, salvo que digan 'con hilo' o 'con cera'.",
      parametros: { type: "object", additionalProperties: false, required: [], properties: {} },
      ejecutar: async () => {
        const [zonas, packs] = await Promise.all([listarZonasPublicas(db), listarPacksPublicos(db)]);
        return {
          zonas: zonas.map((z) => ({ zona: z.nombre, mujer: precio(z.precioMujer), hombre: precio(z.precioHombre) })),
          aclaracion:
            "Precio por sesión de UNA zona. Si se hace varias zonas juntas el total baja: no lo calcules, decí que el total se lo confirma el equipo.",
          packs: packs.map((p) => ({
            nombre: p.name,
            descripcion: recortar(p.description, 300),
            zonas: p.zonas,
            zonas_a_eleccion: p.choiceZoneCount,
            precio: precio(p.fixedPrice),
          })),
          contraindicaciones: "NO CARGADAS: no digas que no tiene",
        };
      },
    },
    {
      nombre: "buscar_packs",
      descripcion: "Packs (varias sesiones) y combos (varios tratamientos) a la venta, con precio de lista y en efectivo.",
      parametros: { type: "object", additionalProperties: false, required: [], properties: {} },
      ejecutar: async () =>
        (await listPublicCombos(db)).map((c) => {
          const conDatos = c as typeof c & {
            name?: string | null;
            description?: string | null;
            packEffectiveSessions?: number;
          };
          // Un pack sin tarifario trae el precio de UNA sesión: no es el del pack.
          const confiable = c.kind !== "pack" || conDatos.packEffectiveSessions != null;
          return {
            nombre: conDatos.name ?? "",
            tipo: c.kind,
            descripcion: recortar(conDatos.description, 300),
            incluye: c.lines.map((l) => `${l.serviceName} (${l.sessionsIncluded ?? 1} sesión/es)`),
            sesiones: conDatos.packEffectiveSessions ?? null,
            precio_de_lista: confiable ? precio(c.finalAmount) : SIN_PRECIO,
            precio_en_efectivo: confiable ? precio(c.finalAmountCash) : SIN_PRECIO,
            contraindicaciones: "Buscá cada servicio con buscar_servicios",
          };
        }),
    },
    herramientaDeTurnos(db, consultados, turnos),
    herramientaDeReserva(db, consultados, conversacion, reserva),
  ];

  const horasConocidas = [
    textoDeHorarios(horas),
    ...activas.map((f) => `${f.question} ${f.answer}`),
    ...promos.map((p) => p.description ?? ""),
  ].join("\n");
  return { contexto: { texto, estado, horas: horasConocidas }, herramientas, consultados, turnos, reserva };
}
