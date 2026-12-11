// Cuándo avisar que la cuenta de OpenAI se queda sin saldo. Funciones puras.
//
// OpenAI no ofrece una forma de consultar el saldo. Lo único seguro es que
// rechace un pedido (`blockedReason`); lo demás se estima: el saldo que anotó
// Laura menos lo que gastó Bella desde entonces.

export type MotivoDeBloqueo = "sin_credito" | "clave_invalida";
export type AlertaDeCuenta = MotivoDeBloqueo | "queda_poco" | "por_vencer";

export type CuentaIA = {
  blockedReason: MotivoDeBloqueo | null;
  balanceUsd: string | null;
  /** YYYY-MM-DD */
  balanceExpiresOn: string | null;
};

const AVISAR_DESDE_USD = 1;
const AVISAR_DIAS_ANTES = 15;

/** US$ por millón de tokens de gpt-6-luna. Si cambia el modelo de Bella, cambia
 *  acá. Las búsquedas no se cuentan: cuestan una fracción de eso. */
const PRECIO = { entrada: 0.1, salida: 0.5 };

export function costoEnDolares(inputTokens: number, outputTokens: number): number {
  return (inputTokens * PRECIO.entrada + outputTokens * PRECIO.salida) / 1_000_000;
}

export function evaluarCuenta(cuenta: CuentaIA, gastado: number, ahora: Date) {
  const saldoEstimado =
    cuenta.balanceUsd === null
      ? null
      : Math.max(0, Math.round((Number(cuenta.balanceUsd) - gastado) * 100) / 100);

  const hoy = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(ahora);
  const diasParaVencer = cuenta.balanceExpiresOn
    ? Math.round((Date.parse(cuenta.balanceExpiresOn) - Date.parse(hoy)) / 86_400_000)
    : null;

  const alerta: AlertaDeCuenta | null =
    cuenta.blockedReason ??
    (saldoEstimado !== null && saldoEstimado <= AVISAR_DESDE_USD
      ? "queda_poco"
      : diasParaVencer !== null && diasParaVencer <= AVISAR_DIAS_ANTES
        ? "por_vencer"
        : null);
  return { alerta, saldoEstimado, diasParaVencer };
}

const MOTIVO_POR_CODIGO: Record<string, MotivoDeBloqueo> = {
  insufficient_quota: "sin_credito",
  invalid_api_key: "clave_invalida",
};

/** Si el error corta todo lo que usa IA, por qué. Los demás son pasajeros. */
export function motivoDeBloqueo(err: unknown): MotivoDeBloqueo | null {
  const codigo = (err as { codigo?: unknown } | null)?.codigo;
  return typeof codigo === "string" ? (MOTIVO_POR_CODIGO[codigo] ?? null) : null;
}
