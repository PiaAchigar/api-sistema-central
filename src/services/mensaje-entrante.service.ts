import type { Db } from "../db/client";
import type { AppBindings } from "../env";
import { abrirBorrador, BELLA_USER_ID, getBellaConfig, ultimosMensajes } from "../repositories/bella.repo";
import { getConversationCore } from "../repositories/conversations.repo";
import { runAutomations } from "./automation.service";
import { generarBorrador } from "./bella.service";
import { avisarFueraDeHorario } from "./fuera-de-horario.service";

/** Se espera por si la clienta manda la consulta en varios mensajes. */
export const ESPERA_DE_BELLA_MS = 6000;
const esperar = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/** Bella contesta esta conversación: está prendida, es suya y no es del
 *  formulario de la web (que se responde por fuera del Inbox). */
async function leTocaABella(db: Db, conversationId: string): Promise<boolean> {
  const [config, conv] = await Promise.all([getBellaConfig(db), getConversationCore(db, conversationId)]);
  return !!config?.isEnabled && conv?.assignedAgentId === BELLA_USER_ID && conv.channel !== "web";
}

async function sinRomper(que: string, f: () => Promise<unknown>) {
  try {
    await f();
  } catch (err) {
    console.error(`[mensaje entrante] falló: ${que}`, err);
  }
}

/**
 * Todo lo que pasa después de guardar un mensaje de la clienta, en segundo
 * plano: reglas de Automatización → aviso de fuera de horario → Bella.
 *
 * Conviven a propósito (Pia, 2026-12-11): las reglas activas contestan primero
 * y Bella, que ve esa respuesta en el historial, completa lo que falte.
 */
export async function procesarMensajeEntrante(
  db: Db,
  env: AppBindings,
  m: {
    conversationId: string;
    contactId: string | null;
    channel: string | null;
    messageId: string;
    text: string;
    esAdjunto?: boolean;
  },
  esperaMs = ESPERA_DE_BELLA_MS,
): Promise<void> {
  const inicio = Date.now();
  // El borrador se abre ya: así vence el anterior y el Inbox muestra que está escribiendo.
  let borradorId: string | null = null;
  const abrir = async () => {
    if (!borradorId && (await leTocaABella(db, m.conversationId))) {
      borradorId = await abrirBorrador(db, m.conversationId, m.messageId);
    }
  };
  await sinRomper("abrir borrador", abrir);

  if (!m.esAdjunto) {
    await runAutomations(db, env, {
      type: "incoming_message",
      conversationId: m.conversationId,
      contactId: m.contactId,
      channel: m.channel,
      text: m.text,
    });
    // Una regla pudo haberle asignado la conversación recién ahora.
    await sinRomper("abrir borrador", abrir);
  }
  await sinRomper("fuera de horario", () => avisarFueraDeHorario(db, env, m));

  if (!borradorId) return;
  await esperar(esperaMs - (Date.now() - inicio));
  await generarBorrador(db, env, borradorId);
}

/** Al asignarle una conversación, o al pedirle un borrador a mano: si la
 *  clienta quedó esperando a una persona, lo abre. Devuelve su id para
 *  generarlo en segundo plano. Las respuestas automáticas no cuentan. */
export async function pedirBorrador(db: Db, conversationId: string): Promise<string | null> {
  if (!(await leTocaABella(db, conversationId))) return null;
  const ultimo = (await ultimosMensajes(db, conversationId, 12))
    .reverse()
    .find((m) => m.senderType === "contact" || !m.origin || ["persona", "bella"].includes(m.origin));
  if (ultimo?.senderType !== "contact") return null;
  return abrirBorrador(db, conversationId, ultimo.id, { deNuevo: true });
}
