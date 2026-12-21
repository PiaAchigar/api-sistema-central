// Bella sugiere FAQs (1.76.0): Laura las agrega a FAQs o las descarta.
import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { createDb } from "../../db/client";
import { conflict } from "../../lib/errors";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { agregarSugerencia, descartarSugerencia, listarSugerencias } from "../../repositories/faq-sugeridas.repo";
import type { AppBindings, Variables } from "../../env";

const faqSuggestionsRouter = new Hono<{ Bindings: AppBindings; Variables: Variables }>();

faqSuggestionsRouter.get("/", requireAuth, requirePermission("crm", "view"), async (c) =>
  c.json(await listarSugerencias(createDb(c.env))),
);

faqSuggestionsRouter.post(
  "/:id/agregar",
  requireAuth,
  requirePermission("crm-config", "manage"),
  zValidator("json", z.object({
    question: z.string().trim().min(1).max(255),
    answer: z.string().trim().min(1),
    keywords: z.array(z.string().trim().min(1)).default([]),
  })),
  async (c) => {
    const faq = await agregarSugerencia(createDb(c.env), c.req.param("id"), c.req.valid("json"));
    if (!faq) throw conflict("Esta sugerencia ya se agregó o se descartó");
    return c.json(faq, 201);
  },
);

faqSuggestionsRouter.post("/:id/descartar", requireAuth, requirePermission("crm-config", "manage"), async (c) => {
  if (!(await descartarSugerencia(createDb(c.env), c.req.param("id")))) {
    throw conflict("Esta sugerencia ya se agregó o se descartó");
  }
  return c.json({ ok: true });
});

export { faqSuggestionsRouter };
