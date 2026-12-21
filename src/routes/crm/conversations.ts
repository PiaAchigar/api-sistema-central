// api-sistema-central/src/routes/crm/conversations.ts
import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { createDb } from "../../db/client";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { requireAuth, requirePermission } from "../../middleware/auth";
import {
  addContactMessage,
  getConversationById,
  getConversationCore,
  getConversationWithMessages,
  listAvisosDesde,
  listConversations,
  listMessagesAfter,
  listMessagesBefore,
  updateConversation,
  upsertConversation,
} from "../../repositories/conversations.repo";
import { resolverConversacion } from "../../repositories/contact-links.repo";
import { decodeMessageCursor } from "../../lib/message-cursor";
import { checkRateLimit } from "../../services/rate-limiter.service";
import { generarBorrador } from "../../services/bella.service";
import { sugerirFaq, sugerirFaqDeBorrador } from "../../services/faq-sugeridas.service";
import { candidataDeRespuestaManual } from "../../repositories/faq-sugeridas.repo";
import { pedirBorrador, procesarMensajeEntrante } from "../../services/mensaje-entrante.service";
import {
  anotarMensajeEnviado,
  BELLA_USER_ID,
  borradorVigente,
  descartarBorrador,
  devolverBorrador,
  tomarBorrador,
  vencerBorradores,
} from "../../repositories/bella.repo";
import { sendAgentReply } from "../../services/messaging.service";
import {
  avisosQuery,
  createConversationBody,
  listConversationsQuery,
  listMessagesQuery,
  patchConversationBody,
  resolverContactoBody,
  sendMessageBody,
} from "./conversations.schema";
import type { AppBindings, Variables } from "../../env";

const conversationsRouter = new Hono<{ Bindings: AppBindings; Variables: Variables }>();

conversationsRouter.get(
  "/",
  requireAuth,
  requirePermission("crm", "view"),
  zValidator("query", listConversationsQuery),
  async (c) => {
    const db = createDb(c.env);
    return c.json(await listConversations(db, c.req.valid("query")));
  },
);

// Va ANTES de "/:id": si no, "avisos" se leería como un id.
conversationsRouter.get(
  "/avisos",
  requireAuth,
  requirePermission("crm", "view"),
  zValidator("query", avisosQuery),
  async (c) => {
    const { desde } = c.req.valid("query");
    if (!desde) return c.json({ mensajes: [], hasta: new Date().toISOString() });
    const db = createDb(c.env);
    const mensajes = await listAvisosDesde(db, new Date(desde));
    const hasta = mensajes.length ? mensajes[mensajes.length - 1]!.createdAt : desde;
    return c.json({ mensajes, hasta });
  },
);

conversationsRouter.get("/:id", requireAuth, requirePermission("crm", "view"), async (c) => {
  const db = createDb(c.env);
  const result = await getConversationWithMessages(db, c.req.param("id"));
  if (!result) throw notFound("Conversation");
  return c.json(result);
});

conversationsRouter.post(
  "/",
  requireAuth,
  requirePermission("crm", "edit"),
  zValidator("json", createConversationBody),
  async (c) => {
    const db = createDb(c.env);
    const conv = await upsertConversation(db, c.req.valid("json"));
    return c.json(conv, 201);
  },
);

conversationsRouter.post(
  "/:id/messages",
  requireAuth,
  requirePermission("crm", "edit"),
  zValidator("json", sendMessageBody),
  async (c) => {
    const db = createDb(c.env);
    const id = c.req.param("id");

    // Task 4 — confiabilidad WhatsApp: 50 msgs/min por usuario para envíos
    // manuales (ver rate-limiter.service.ts). `requireAuth` ya garantiza que
    // `userId` no es null acá. Se chequea antes de tocar la conversación para
    // no gastar una query si el usuario ya está limitado.
    const userId = c.get("userId")!;
    const rateLimitCheck = await checkRateLimit(db, userId, "manual");
    if (!rateLimitCheck.allowed) {
      return c.json(
        {
          error: "Rate limit exceeded",
          remaining: rateLimitCheck.remaining,
          resetAt: rateLimitCheck.resetAt,
        },
        429,
      );
    }

    if (!(await getConversationById(db, id))) throw notFound("Conversation");
    const { content, draftId } = c.req.valid("json");
    if (!draftId) {
      // Contestó una persona por su cuenta: lo que Bella tenía escrito ya no va.
      // Si Bella lo había derivado por no tener el dato, la pregunta se anota
      // como FAQ sugerida con lo que contestó la persona.
      const pregunta = await candidataDeRespuestaManual(db, id);
      await vencerBorradores(db, id);
      const enviado = await sendAgentReply(db, c.env, id, content);
      if (pregunta) c.executionCtx.waitUntil(sugerirFaq(db, c.env, { pregunta, respuesta: content }));
      return c.json(enviado, 201);
    }
    const quien = c.get("userEmail");
    if (!(await tomarBorrador(db, { id: draftId, conversationId: id, texto: content, quien }))) {
      throw conflict("Este borrador ya se envió o ya no está vigente");
    }
    let msg;
    try {
      msg = await sendAgentReply(db, c.env, id, content, "bella");
    } catch (err) {
      await devolverBorrador(db, draftId);
      throw err;
    }
    await anotarMensajeEnviado(db, draftId, msg.id);
    c.executionCtx.waitUntil(sugerirFaqDeBorrador(db, c.env, draftId));
    return c.json(msg, 201);
  },
);

conversationsRouter.get(
  "/:id/messages",
  requireAuth,
  requirePermission("crm", "view"),
  zValidator("query", listMessagesQuery),
  async (c) => {
    const db = createDb(c.env);
    const id = c.req.param("id");
    if (!(await getConversationById(db, id))) throw notFound("Conversation");
    const { before, after, limit } = c.req.valid("query");
    // Se valida el formato del cursor acá, aparte, para no envolver la
    // llamada al repositorio en el mismo try/catch — si no, un error real
    // de base de datos quedaría enmascarado como "Cursor inválido" (400)
    // en vez de propagarse como el 500 que realmente es.
    if (before !== undefined) {
      try {
        decodeMessageCursor(before);
      } catch {
        throw badRequest("Cursor inválido");
      }
      return c.json(await listMessagesBefore(db, id, before, limit));
    }
    // El refine de listMessagesQuery garantiza que acá `after` está
    // definido (antes vino undefined). Puede venir vacío ("") para "sin
    // cursor todavía" — se trata como null.
    const afterCursor = after ?? "";
    if (afterCursor !== "") {
      try {
        decodeMessageCursor(afterCursor);
      } catch {
        throw badRequest("Cursor inválido");
      }
    }
    return c.json(await listMessagesAfter(db, id, afterCursor === "" ? null : afterCursor, limit));
  },
);

conversationsRouter.patch(
  "/:id",
  requireAuth,
  requirePermission("crm", "edit"),
  zValidator("json", patchConversationBody),
  async (c) => {
    const db = createDb(c.env);
    const id = c.req.param("id");
    const cambios = c.req.valid("json");
    const updated = await updateConversation(db, id, cambios);
    if (!updated) throw notFound("Conversation");
    if (cambios.assignedAgentId === BELLA_USER_ID) {
      const borradorId = await pedirBorrador(db, id);
      if (borradorId) c.executionCtx.waitUntil(generarBorrador(db, c.env, borradorId));
    } else if (cambios.assignedAgentId !== undefined || cambios.status === "closed") {
      await vencerBorradores(db, id);
    }
    return c.json(updated);
  },
);

// Borrador de Bella: el que está sin resolver, o null.
conversationsRouter.get("/:id/borrador", requireAuth, requirePermission("crm", "view"), async (c) =>
  c.json({ borrador: await borradorVigente(createDb(c.env), c.req.param("id")) }),
);

conversationsRouter.post(
  "/:id/borrador/:borradorId/descartar",
  requireAuth,
  requirePermission("crm", "edit"),
  async (c) => {
    const ok = await descartarBorrador(createDb(c.env), {
      id: c.req.param("borradorId"),
      conversationId: c.req.param("id"),
      quien: c.get("userEmail"),
    });
    if (!ok) throw conflict("Este borrador ya no está vigente");
    return c.json({ ok: true });
  },
);

// Pedirlo a mano, o reintentar uno que falló.
conversationsRouter.post("/:id/borrador", requireAuth, requirePermission("crm", "edit"), async (c) => {
  const db = createDb(c.env);
  const borradorId = await pedirBorrador(db, c.req.param("id"));
  if (!borradorId) throw conflict("Bella está apagada o no hay nada para contestar");
  c.executionCtx.waitUntil(generarBorrador(db, c.env, borradorId));
  return c.json({ ok: true }, 202);
});

conversationsRouter.post(
  "/:id/resolver-contacto",
  requireAuth,
  requirePermission("crm", "edit"),
  zValidator("json", resolverContactoBody),
  async (c) => {
    return c.json(await resolverConversacion(createDb(c.env), c.req.param("id"), c.req.valid("json")));
  },
);

// Herramienta de prueba (y en Fase 6 lo hace el webhook): simula un mensaje
// entrante del contacto y dispara el motor de automatización.
conversationsRouter.post(
  "/:id/simulate-inbound",
  requireAuth,
  requirePermission("crm-config", "manage"),
  zValidator("json", z.object({ content: z.string().min(1) })),
  async (c) => {
    const db = createDb(c.env);
    const id = c.req.param("id");
    const conv = await getConversationCore(db, id);
    if (!conv) throw notFound("Conversation");
    const msg = await addContactMessage(db, id, c.req.valid("json").content);
    if (!msg) throw conflict("Mensaje duplicado");
    await procesarMensajeEntrante(db, c.env, {
      conversationId: id,
      contactId: conv.contactId,
      channel: conv.channel,
      messageId: msg.id,
      text: c.req.valid("json").content,
    });
    return c.json(msg, 201);
  },
);

export { conversationsRouter };
