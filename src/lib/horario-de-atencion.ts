import { dayOfWeek, localDateTimeToUtc, timeToMinutes, utcToLocalDateString, utcToLocalMinutes } from "./time";

/** Una fila de `open_hours` (0 = domingo … 6 = sábado). */
export type DiaDeAtencion = {
  dayOfWeek: number | null;
  openingTime: string | null;
  closingTime: string | null;
  isOpen: boolean | null;
};

export type EstadoDeAtencion =
  | { abierto: true }
  | { abierto: false; cuando: string; cerroEl: Date };

const DIAS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];

function turnoDe(horas: DiaDeAtencion[], dow: number): { abre: number; cierra: number } | null {
  const d = horas.find((h) => h.dayOfWeek === dow);
  if (!d?.isOpen || !d.openingTime || !d.closingTime) return null;
  const abre = timeToMinutes(d.openingTime);
  const cierra = timeToMinutes(d.closingTime);
  return cierra > abre ? { abre, cierra } : null;
}

function sumarDias(fecha: string, n: number): string {
  const d = new Date(`${fecha}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 480 → "8", 570 → "9:30". */
function hora(min: number): string {
  const m = min % 60;
  return `${Math.floor(min / 60)}${m ? `:${String(m).padStart(2, "0")}` : ""}`;
}

function aPartirDe(min: number): string {
  return `a partir de ${Math.floor(min / 60) === 1 ? "la" : "las"} ${hora(min)}`;
}

/**
 * Si el local está abierto ahora y, si no, cuándo abre ("mañana a partir de las
 * 8") y cuándo cerró por última vez. null si no hay ningún día abierto cargado:
 * no se promete un horario que no se sabe.
 */
export function estadoDeAtencion(horas: DiaDeAtencion[], ahora: Date): EstadoDeAtencion | null {
  const hoy = utcToLocalDateString(ahora);
  const minutos = utcToLocalMinutes(ahora);
  const dow = dayOfWeek(hoy);
  const turnoHoy = turnoDe(horas, dow);
  if (turnoHoy && minutos >= turnoHoy.abre && minutos < turnoHoy.cierra) return { abierto: true };

  let cuando: string | null = null;
  for (let n = 0; n <= 7 && !cuando; n++) {
    const t = turnoDe(horas, (dow + n) % 7);
    if (!t || (n === 0 && minutos >= t.abre)) continue;
    const dia = n === 0 ? "hoy" : n === 1 ? "mañana" : `el ${DIAS[(dow + n) % 7]}`;
    cuando = `${dia} ${aPartirDe(t.abre)}`;
  }
  if (!cuando) return null;

  for (let n = 0; n <= 7; n++) {
    const t = turnoDe(horas, (dow - n + 7) % 7);
    if (!t || (n === 0 && minutos < t.cierra)) continue;
    return { abierto: false, cuando, cerroEl: localDateTimeToUtc(sumarDias(hoy, -n), t.cierra) };
  }
  return null;
}

/** Los siete días, de lunes a domingo, para pasarle a Bella. */
export function textoDeHorarios(horas: DiaDeAtencion[]): string {
  return [1, 2, 3, 4, 5, 6, 0]
    .map((d) => {
      const t = turnoDe(horas, d);
      return `${DIAS[d]}: ${t ? `${hora(t.abre)} a ${hora(t.cierra)}` : "cerrado"}`;
    })
    .join("\n");
}
