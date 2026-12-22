import { dayOfWeek, minutesToTime } from "./time";

/** Los turnos que ofrece Bella. La lista la escribe el código y la IA sólo
 *  pone una marca ({turnos}) donde va: así no puede inventar un día, una hora
 *  ni una profesional. */

/** La reserva que Bella propone y se crea al enviar el borrador (1.77.0). */
export type ReservaPropuesta = {
  serviceId: string;
  serviceName: string;
  providerId: string;
  providerName: string;
  /** ISO, UTC. */
  start: string;
  durationMinutes: number;
  /** Para crear la ficha si quien escribe no tiene. */
  nombreYApellido: string | null;
  /** "Consulta de Cosmetología · Lunes 14/12 13:00 · Tamara" */
  etiqueta: string;
  /** "consulta de cosmetología el lunes 14/12 a las 13:00 con Tamara" */
  frase: string;
};

/** Inicios libres, en minutos desde medianoche. */
export type DiaLibre = { fecha: string; profesionales: { nombre: string; inicios: number[] }[] };
export type Preferencia = { franja?: "mañana" | "tarde" | null; hora?: number | null };

const POR_LINEA = 3;
const MAX_DIAS = 3;
const MAX_LINEAS = 4;
const MEDIODIA = 13 * 60;
const DIAS = ["Domingo", "Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"];

export function enFranja(min: number, franja: Preferencia["franja"]): boolean {
  return franja === "mañana" ? min < MEDIODIA : franja === "tarde" ? min >= MEDIODIA : true;
}

export function elegirHorarios(inicios: number[], { franja, hora }: Preferencia): number[] {
  const libres = inicios.filter((m) => enFranja(m, franja));
  const redondos = libres.filter((m) => m % 30 === 0 || m === hora);
  const de = redondos.length > 0 ? redondos : libres;
  if (hora != null) {
    return [...de]
      .sort((a, b) => Math.abs(a - hora) - Math.abs(b - hora) || a - b)
      .slice(0, POR_LINEA)
      .sort((a, b) => a - b);
  }
  if (de.length <= POR_LINEA) return de;
  return Array.from({ length: POR_LINEA }, (_, i) => de[Math.round((i * (de.length - 1)) / (POR_LINEA - 1))]!);
}

/** "Axilas" y "axila", "Piernas enteras" y "Pierna entera" son la misma zona. */
export const claveDeZona = (s: string) =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().match(/[a-z0-9]+/g)?.map((p) => p.replace(/s$/, "")).join(" ") ?? "";

/** "Lunes 14/12" */
export function nombreDelDia(fecha: string): string {
  const [, m, d] = fecha.split("-").map(Number);
  return `${DIAS[dayOfWeek(fecha)]} ${d}/${m}`;
}

const hora = (min: number) => minutesToTime(min).replace(/^0/, "");
const lista = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} o ${xs.at(-1)}`);

export function armarBloque(dias: DiaLibre[], pref: Preferencia): string {
  const elegidos = dias.slice(0, MAX_DIAS);
  // Un renglón por día antes de repetir día: así se ven más fechas.
  const lugares = elegidos.map(() => 0);
  let quedan = MAX_LINEAS;
  for (let vuelta = 0; quedan > 0 && vuelta < MAX_LINEAS; vuelta++) {
    elegidos.forEach((d, i) => {
      if (quedan > 0 && d.profesionales.length > vuelta) {
        lugares[i]!++;
        quedan--;
      }
    });
  }
  return elegidos
    .flatMap((d, i) =>
      d.profesionales
        .slice(0, lugares[i])
        .map((p) => `• ${nombreDelDia(d.fecha)} con ${p.nombre}: ${lista(elegirHorarios(p.inicios, pref).map(hora))}`),
    )
    .join("\n");
}

export const marcaDeTurnos = (i: number) => (i === 0 ? "{turnos}" : `{turnos_${i + 1}}`);

/** Pone cada lista donde está su marca. null si hay una marca sin lista. */
export function completarTurnos(texto: string, bloques: string[]): string | null {
  let falta = false;
  const out = texto.replace(/[ \t]*\n?[ \t]*\{\s*turnos(?:_(\d+))?\s*\}[ \t]*\n?[ \t]*/gi, (_m, n?: string) => {
    const bloque = bloques[n ? Number(n) - 1 : 0];
    if (!bloque) falta = true;
    return `\n${bloque ?? ""}\n`;
  });
  return falta ? null : out.trim();
}

/** Pone `valor` donde la IA dejó {marca}. null si está la marca y no hay valor. */
export function completarMarca(texto: string, marca: "reserva" | "turno_perdido", valor: string | null): string | null {
  const re = new RegExp(`\\{\\s*${marca}\\s*\\}`, "gi");
  if (!re.test(texto)) return texto;
  return valor === null ? null : texto.replace(re, valor);
}

export const tieneMarca = (texto: string, marca: "reserva" | "turno_perdido") =>
  new RegExp(`\\{\\s*${marca}\\s*\\}`, "i").test(texto);

/** Horas escritas como hora: "11:30", "a las 11", "desde las 9". */
const HORA_ESCRITA = /\b([01]?\d|2[0-3]):([0-5]\d)\b|\blas? ([01]?\d|2[0-3])\b(?![:/.]\d)/gi;

/** "a las 4" es a las 16: nadie pide turno de madrugada. */
const enMinutos = (h: number, m: number) => (h >= 1 && h < 8 ? h + 12 : h) * 60 + m;

/** Horas de la respuesta que no están en `respaldo` (horarios del local, FAQs y
 *  la conversación). */
export function horasSinRespaldo(respuesta: string, respaldo: string): string[] {
  const conocidas = new Set<number>();
  for (const m of respaldo.matchAll(/(?<![\d$./])(\d{1,2})(?::([0-5]\d))?(?![\d./]*\d)/g)) {
    const h = Number(m[1]);
    if (h > 23) continue;
    conocidas.add(enMinutos(h, Number(m[2] ?? 0)));
  }
  const out = new Set<string>();
  for (const m of respuesta.matchAll(HORA_ESCRITA)) {
    const min = enMinutos(Number(m[1] ?? m[3]), Number(m[2] ?? 0));
    if (!conocidas.has(min)) out.add(minutesToTime(min));
  }
  return [...out];
}
