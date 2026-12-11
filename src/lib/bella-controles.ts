import { normalize } from "../services/automation.match";

/** Controles por código sobre lo que entra y lo que sale de Bella. No dependen
 *  de que el modelo obedezca: ver el diseño de la etapa 1. */

const PIDE_PERSONA = [
  /^\W*(una |un )?(persona|humano|humana|asesora|recepcionista)\W*$/,
  /\b(persona|ser) human[oa]\b/,
  /\bhumano\b/,
  /\b(hablar|comunicar\w*|chatear|contact\w*)\b.{0,20}\b(con )(una persona|alguien|laura|recepcion|una asesora|un asesor)\b/,
  /\b(pasas|pasame|pasarme|derivame|comunicame)\b.{0,15}\bcon (una persona|alguien|laura|recepcion|una asesora|un asesor)\b/,
  /\bme (atienda|responda|conteste)\b.{0,10}\b(una persona|alguien)\b/,
];

/** Pedidos directos de hablar con una persona. Las demás formas las interpreta el modelo. */
export function pideUnaPersona(texto: string): boolean {
  const t = normalize(texto).trim();
  return PIDE_PERSONA.some((r) => r.test(t));
}

/** Tapa correos, teléfonos y DNI antes de mandar el texto a la IA. Los importes
 *  ("$1.250.000") y las fechas no se tocan. */
export function taparDatos(texto: string): string {
  return texto
    .replace(/[^\s@]+@[^\s@]+\.[^\s@,;]+/g, "[correo]")
    .replace(/(?<![\d$/:.,-])(?<!\$ )\+?\d(?:[ .()-]*\d){6,14}(?![\d/:])/g, (m) => {
      const digitos = m.replace(/\D/g, "").length;
      return digitos >= 7 ? "[dato personal]" : m;
    });
}

function aNumero(s: string): number {
  // Formato argentino: punto de miles, coma decimal.
  return Number(s.replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", "."));
}

/** Importes de un texto, como números. Reconoce "$14.000", "14000 pesos",
 *  "14 mil" y "19.000". Horas, sesiones, porcentajes y años no cuentan. */
export function importesDe(texto: string): number[] {
  const out: number[] = [];
  const re =
    /\$\s*(\d[\d.]*(?:,\d+)?)(\s*mil\b)?|(\d[\d.]*(?:,\d+)?)\s*(mil\b|lucas\b|pesos\b|ars\b)|\b(\d{1,3}(?:\.\d{3})+)(?:,\d+)?\b|\b(\d{5,})\b/gi;
  for (const m of texto.matchAll(re)) {
    const crudo = (m[1] ?? m[3] ?? m[5] ?? m[6])!.replace(/\.$/, "");
    const enMiles = m[2] || /^(mil|lucas)$/i.test(m[4] ?? "");
    const n = aNumero(crudo) * (enMiles ? 1000 : 1);
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

export type DatosConsultados = {
  /** Todos los importes que salieron de la base en esta consulta. */
  importes: number[];
  servicios: { id: string; nombre: string; contraindicaciones: string | null }[];
};

export type Revision = { ok: true; avisos: string[] } | { ok: false; motivo: string };

const NIEGA_CONTRAINDICACIONES =
  /\b(no (tiene|tienen|hay|posee|presenta)|sin)\b[^.!?\n]{0,25}\bcontraindicaci/;

/** Última barrera antes de mostrar el borrador. */
export function revisarRespuesta(
  respuesta: string,
  citados: string[],
  datos: DatosConsultados,
): Revision {
  const sinRespaldo = importesDe(respuesta).filter(
    (n) => !datos.importes.some((i) => Math.abs(i - n) < 1),
  );
  if (sinRespaldo.length > 0) {
    return { ok: false, motivo: "Bella escribió un precio sin respaldo en la base" };
  }
  const texto = normalize(respuesta);
  if (NIEGA_CONTRAINDICACIONES.test(texto)) {
    return { ok: false, motivo: "Bella afirmó que no hay contraindicaciones" };
  }
  const avisos = datos.servicios
    .filter((s) => !s.contraindicaciones?.trim())
    .filter((s) => citados.includes(s.id) || texto.includes(normalize(s.nombre)))
    .map((s) => `${s.nombre} no tiene contraindicaciones cargadas`);
  return { ok: true, avisos: [...new Set(avisos)] };
}
