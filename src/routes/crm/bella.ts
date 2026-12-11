// Configuración de Bella IA. Lectura para todo el CRM (el Inbox avisa si está
// apagada); cambios sólo con `crm-config`.
import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { createDb } from "../../db/client";
import { notFound } from "../../lib/errors";
import { estadoDeAtencion } from "../../lib/horario-de-atencion";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { conteoDeBorradores, getBellaConfig, updateBellaConfig } from "../../repositories/bella.repo";
import { listOpenHours } from "../../repositories/company-config.repo";
import type { Db } from "../../db/client";
import type { AppBindings, Variables } from "../../env";

const bellaRouter = new Hono<{ Bindings: AppBindings; Variables: Variables }>();

async function respuesta(db: Db) {
  const [config, horas, conteo] = await Promise.all([
    getBellaConfig(db),
    listOpenHours(db),
    conteoDeBorradores(db),
  ]);
  if (!config) throw notFound("Configuración de Bella");
  const estado = estadoDeAtencion(horas, new Date());
  return {
    isEnabled: config.isEnabled,
    afterHoursEnabled: config.afterHoursEnabled,
    afterHoursText: config.afterHoursText,
    /** Cuándo abre, para la vista previa. null = abierto ahora o sin horarios. */
    proximaApertura: estado && !estado.abierto ? estado.cuando : null,
    hayHorarios: estado !== null,
    conteo,
  };
}

bellaRouter.get("/", requireAuth, requirePermission("crm", "view"), async (c) =>
  c.json(await respuesta(createDb(c.env))),
);

export const bellaConfigBody = z
  .object({
    isEnabled: z.boolean(),
    afterHoursEnabled: z.boolean(),
    afterHoursText: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .refine((t) => t.includes("{cuándo}"), { message: "El texto tiene que incluir {cuándo}" }),
  })
  .partial()
  .strict();

bellaRouter.patch(
  "/",
  requireAuth,
  requirePermission("crm-config", "manage"),
  zValidator("json", bellaConfigBody),
  async (c) => {
    const db = createDb(c.env);
    await updateBellaConfig(db, c.req.valid("json"));
    return c.json(await respuesta(db));
  },
);

export { bellaRouter };
