import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
// @ts-ignore -- el proyecto no incluye @types/node; vitest corre en Node
import { execSync } from "node:child_process";
import * as schema from "../db/schema";
import type { Db } from "../db/client";
import { OpenAIError } from "../lib/openai-errors";
import { saldoSchema } from "../routes/ai-config.schema";
import { createAICredential } from "../repositories/ai-credentials.repo";
import { encrypt } from "./crypto.service";
import { anotarFalla, anotarSaldo, estadoDeLaCuenta, revisarCuenta } from "./cuenta-ia.service";

const pg = postgres("postgresql://piubella:piubella@localhost:5499/piubella", {
  max: 2, fetch_types: false, prepare: false,
});
const real = drizzle(pg, { schema }) as unknown as Db;
const CLAVE = btoa("x".repeat(32));
const env = { CREDENTIALS_ENCRYPTION_KEY: CLAVE } as never;
const sinSaldo = new OpenAIError("sin crédito", "insufficient_quota");

/** Cada caso corre en una transacción que se deshace: no toca lo que haya en local. */
class Deshacer extends Error {}
const enPrueba = (fn: (db: Db) => Promise<void>) => async () => {
  await (real as unknown as { transaction: (f: (tx: Db) => Promise<void>) => Promise<void> })
    .transaction(async (tx) => {
      await fn(tx);
      throw new Deshacer();
    })
    .catch((e) => {
      if (!(e instanceof Deshacer)) throw e;
    });
};

const aplicar = () =>
  execSync(
    `DOCKER_CONTEXT=default docker exec -i piubella-db psql -U piubella -d piubella -v ON_ERROR_STOP=1 < "src/db/migrations/1.75.0/01-estado-cuenta-ia.sql"`,
    { stdio: "pipe" },
  );
let previa: Record<string, unknown>;
beforeAll(async () => {
  aplicar();
  aplicar(); // idempotente
  previa = (await pg`SELECT * FROM ai_account_status`)[0]!;
});
beforeEach(async () => {
  await pg`UPDATE ai_account_status SET blocked_reason = NULL, blocked_at = NULL, balance_usd = NULL, balance_set_at = NULL, balance_expires_on = NULL`;
});
afterAll(async () => {
  await pg`UPDATE ai_account_status SET ${pg(previa)}`;
  await pg.end();
});

describe("alerta de la cuenta de OpenAI", () => {
  it("sin saldo: queda anotado, y una segunda falla no cambia desde cuándo", enPrueba(async (db) => {
    expect(await anotarFalla(db, sinSaldo)).toBe("sin_credito");
    const uno = await estadoDeLaCuenta(db);
    expect(uno.alerta).toBe("sin_credito");
    expect(uno.desde).not.toBeNull();
    await anotarFalla(db, sinSaldo);
    expect((await estadoDeLaCuenta(db)).desde).toBe(uno.desde);
  }));

  it("un error pasajero no prende la alerta", enPrueba(async (db) => {
    expect(await anotarFalla(db, new OpenAIError("esperá", "rate_limit_exceeded"))).toBeNull();
    expect(await anotarFalla(db, new Error("red"))).toBeNull();
    expect((await estadoDeLaCuenta(db)).alerta).toBeNull();
  }));

  it("la revisión prende la alerta, no la saca por un corte de red, y la saca cuando anda", enPrueba(async (db) => {
    await createAICredential(db, { provider: "openai", encryptedApiKey: await encrypt("sk-qa", CLAVE), model: "text-embedding-3-small" });
    const falla = (e: Error) => () => Promise.reject(e);
    expect(await revisarCuenta(db, env, falla(sinSaldo))).toBe("bloqueada");
    expect((await estadoDeLaCuenta(db)).alerta).toBe("sin_credito");
    expect(await revisarCuenta(db, env, falla(new Error("red")))).toBe("no_se_sabe");
    expect((await estadoDeLaCuenta(db)).alerta).toBe("sin_credito");
    expect(await revisarCuenta(db, env, async (k) => expect(k).toBe("sk-qa"))).toBe("anda");
    expect(await estadoDeLaCuenta(db)).toMatchObject({ alerta: null, desde: null });
  }));

  it("sin clave cargada no dice que anda", enPrueba(async (db) => {
    await db.delete(schema.aiProviderCredentials);
    expect(await revisarCuenta(db, env, async () => {})).toBe("sin_clave");
  }));

  it("descuenta sólo lo que gastó Bella después de anotar el saldo", enPrueba(async (db) => {
    const [ct] = await db.insert(schema.contacts).values({ name: "ZZ_QA_CUENTA_IA" } as never).returning();
    const [cv] = await db.insert(schema.conversations).values({ contactId: ct!.id, channel: "whatsapp" } as never).returning();
    const gasto = async (createdAt: Date) => {
      const [m] = await db.insert(schema.messages).values({ conversationId: cv!.id, senderType: "contact", content: "hola" } as never).returning();
      await db.insert(schema.bellaDrafts).values({
        conversationId: cv!.id, triggerMessageId: m!.id, status: "sent", inputTokens: 10_000_000, outputTokens: 0, createdAt,
      } as never);
    };
    await gasto(new Date(Date.now() - 3_600_000));
    await anotarSaldo(db, 1.5, null);
    expect(await estadoDeLaCuenta(db)).toMatchObject({ alerta: null, saldoEstimado: 1.5 });
    await gasto(new Date(Date.now() + 1000));
    expect(await estadoDeLaCuenta(db)).toMatchObject({ alerta: "queda_poco", saldoEstimado: 0.5, saldoCargado: 1.5 });
    await anotarSaldo(db, null, "2026-12-31");
    expect(await estadoDeLaCuenta(db)).toMatchObject({ alerta: null, saldoEstimado: null, vence: null });
  }));

  it("el saldo se valida", () => {
    expect(saldoSchema.safeParse({ saldo: 9.71, vence: "2027-03-31" }).success).toBe(true);
    expect(saldoSchema.safeParse({ saldo: null, vence: null }).success).toBe(true);
    expect(saldoSchema.safeParse({ saldo: -1, vence: null }).success).toBe(false);
    expect(saldoSchema.safeParse({ saldo: 5, vence: "31/03/2027" }).success).toBe(false);
  });
});
