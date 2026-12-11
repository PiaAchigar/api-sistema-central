// Estado de la cuenta de OpenAI: se corta sola si se queda sin saldo, y con
// ella Bella y el buscador de la web. Ver lib/saldo-ia.ts.
import { eq, gte, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { aiAccountStatus, bellaDrafts } from "../db/schema";
import type { AppBindings } from "../env";
import { generateEmbedding, getActiveCredential } from "../lib/embedding";
import { costoEnDolares, evaluarCuenta, motivoDeBloqueo, type MotivoDeBloqueo } from "../lib/saldo-ia";

const escribir = (db: Db, cambios: Partial<typeof aiAccountStatus.$inferInsert>) =>
  db.update(aiAccountStatus).set({ ...cambios, updatedAt: new Date() }).where(eq(aiAccountStatus.id, 1));

/** Si el error es de cuenta, lo deja anotado para la alerta. Nunca tira. */
export async function anotarFalla(db: Db, err: unknown): Promise<MotivoDeBloqueo | null> {
  const motivo = motivoDeBloqueo(err);
  if (motivo) {
    await escribir(db, { blockedReason: motivo, blockedAt: sql`coalesce(blocked_at, now())` as never }).catch((e) =>
      console.error("[cuenta-ia] no se pudo anotar la falla", e),
    );
  }
  return motivo;
}

export async function quitarBloqueo(db: Db): Promise<void> {
  await escribir(db, { blockedReason: null, blockedAt: null });
}

/** Le hace a OpenAI el pedido más barato que hay, para saber si responde.
 *  Corre cada hora: entera a Laura antes de que lo note una clienta. */
export async function revisarCuenta(
  db: Db,
  env: Pick<AppBindings, "CREDENTIALS_ENCRYPTION_KEY">,
  probar: (apiKey: string) => Promise<unknown> = (k) => generateEmbedding("hola", k),
): Promise<"anda" | "bloqueada" | "sin_clave" | "no_se_sabe"> {
  const cred = await getActiveCredential(db, env.CREDENTIALS_ENCRYPTION_KEY, "openai");
  if (!cred) return "sin_clave";
  try {
    await probar(cred.apiKey);
  } catch (err) {
    // Un corte de red o un límite momentáneo no dice nada del saldo.
    if (await anotarFalla(db, err)) return "bloqueada";
    console.error("[cuenta-ia] la revisión falló", err);
    return "no_se_sabe";
  }
  await quitarBloqueo(db);
  return "anda";
}

export async function estadoDeLaCuenta(db: Db, ahora: Date = new Date()) {
  const [fila] = await db.select().from(aiAccountStatus).where(eq(aiAccountStatus.id, 1)).limit(1);
  const cuenta = {
    blockedReason: fila?.blockedReason ?? null,
    balanceUsd: fila?.balanceUsd ?? null,
    balanceExpiresOn: fila?.balanceExpiresOn ?? null,
  };
  let gastado = 0;
  if (fila?.balanceUsd != null && fila.balanceSetAt) {
    const [uso] = await db
      .select({
        entrada: sql<string>`coalesce(sum(${bellaDrafts.inputTokens}), 0)`,
        salida: sql<string>`coalesce(sum(${bellaDrafts.outputTokens}), 0)`,
      })
      .from(bellaDrafts)
      .where(gte(bellaDrafts.createdAt, fila.balanceSetAt));
    gastado = costoEnDolares(Number(uso!.entrada), Number(uso!.salida));
  }
  return {
    ...evaluarCuenta(cuenta, gastado, ahora),
    desde: fila?.blockedAt?.toISOString() ?? null,
    saldoCargado: cuenta.balanceUsd === null ? null : Number(cuenta.balanceUsd),
    saldoCargadoEl: fila?.balanceSetAt?.toISOString() ?? null,
    vence: cuenta.balanceExpiresOn,
  };
}

/** `saldo: null` apaga los avisos de saldo (p. ej. con recarga automática). */
export async function anotarSaldo(db: Db, saldo: number | null, vence: string | null): Promise<void> {
  await escribir(db, {
    balanceUsd: saldo === null ? null : saldo.toFixed(2),
    balanceSetAt: saldo === null ? null : new Date(),
    balanceExpiresOn: saldo === null ? null : vence,
  });
}
