import { z } from "zod";
import { RELATIONSHIPS } from "../../repositories/contact-links.repo";

export const CHANNELS = ["whatsapp", "instagram", "facebook", "email"] as const;
export const STATUSES = ["open", "closed"] as const;

export const createConversationBody = z.object({
  contactId: z.string().uuid(),
  channel: z.enum(CHANNELS),
});

export const sendMessageBody = z.object({
  content: z.string().min(1),
  /** El borrador de Bella que se está enviando, tal cual o editado. */
  draftId: z.string().uuid().optional(),
});

export const patchConversationBody = z
  .object({
    status: z.enum(STATUSES).optional(),
    assignedAgentId: z.string().uuid().nullable().optional(),
  })
  .refine((d) => d.status !== undefined || d.assignedAgentId !== undefined, {
    message: "Nada para actualizar",
  });

export const listConversationsQuery = z.object({
  channel: z.enum(CHANNELS).optional(),
  status: z.enum(STATUSES).optional(),
  assignedAgentId: z.string().optional(), // uuid | "unassigned"
  q: z.string().optional(),
});

export const listMessagesQuery = z
  .object({
    before: z.string().optional(),
    after: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .refine((d) => (d.before !== undefined) !== (d.after !== undefined), {
    message: "Debe venir exactamente uno de 'before' o 'after'",
  });

/** POST /conversations/:id/resolver-contacto */
export const resolverContactoBody = z.object({
  titularId: z.string().uuid(),
  otros: z
    .array(
      z.object({
        contactId: z.string().uuid(),
        relationship: z.enum(RELATIONSHIPS),
        relationshipOther: z.string().max(60).optional(),
      }),
    )
    .max(20),
});

// `desde` es opcional: sin él es la primera consulta y sólo fija el punto de partida.
export const avisosQuery = z.object({
  desde: z.string().datetime().optional(),
});
