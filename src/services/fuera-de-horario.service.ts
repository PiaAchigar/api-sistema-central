import type { Db } from "../db/client";
import type { AppBindings } from "../env";
import { estadoDeAtencion } from "../lib/horario-de-atencion";
import { escribioUnaPersona, getBellaConfig, tomarAvisoFueraDeHorario } from "../repositories/bella.repo";
import { listOpenHours } from "../repositories/company-config.repo";
import { sendAgentReply } from "./messaging.service";

/** Si alguien del equipo está contestando fuera de hora, el aviso sobra. */
const CHARLA_EN_CURSO_MS = 30 * 60_000;

export function armarAviso(plantilla: string, cuando: string): string {
  return plantilla.replaceAll("{cuándo}", cuando);
}

/** Aviso fijo, sin IA: "Te respondemos mañana a partir de las 8". Una sola vez
 *  por cierre en cada conversación de WhatsApp. Devuelve si se mandó. */
export async function avisarFueraDeHorario(
  db: Db,
  env: AppBindings,
  p: { conversationId: string; channel: string | null },
  ahora: Date = new Date(),
): Promise<boolean> {
  if (p.channel !== "whatsapp") return false;
  const config = await getBellaConfig(db);
  if (!config?.afterHoursEnabled) return false;
  const estado = estadoDeAtencion(await listOpenHours(db), ahora);
  if (!estado || estado.abierto) return false;
  const desde = new Date(ahora.getTime() - CHARLA_EN_CURSO_MS);
  if (await escribioUnaPersona(db, p.conversationId, desde)) return false;
  if (!(await tomarAvisoFueraDeHorario(db, p.conversationId, estado.cerroEl, ahora))) return false;
  await sendAgentReply(db, env, p.conversationId, armarAviso(config.afterHoursText, estado.cuando), "fuera_de_horario");
  return true;
}
