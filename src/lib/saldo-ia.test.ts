import { describe, expect, it } from "vitest";
import { costoEnDolares, evaluarCuenta, type CuentaIA } from "./saldo-ia";

const AHORA = new Date("2026-12-11T15:00:00Z");
const cuenta = (over: Partial<CuentaIA> = {}): CuentaIA => ({
  blockedReason: null, balanceUsd: null, balanceExpiresOn: null, ...over,
});

describe("costoEnDolares", () => {
  it("cobra distinto lo que entra y lo que sale", () => {
    expect(costoEnDolares(1_000_000, 1_000_000)).toBeCloseTo(0.6);
    expect(costoEnDolares(0, 0)).toBe(0);
  });
});

describe("evaluarCuenta", () => {
  it("sin saldo cargado no avisa nada", () => {
    expect(evaluarCuenta(cuenta(), 3, AHORA)).toEqual({ alerta: null, saldoEstimado: null, diasParaVencer: null });
  });
  it("con saldo de sobra no avisa", () => {
    expect(evaluarCuenta(cuenta({ balanceUsd: "5.00" }), 1, AHORA)).toMatchObject({ alerta: null, saldoEstimado: 4 });
  });
  it("avisa al llegar a un dólar, no antes", () => {
    expect(evaluarCuenta(cuenta({ balanceUsd: "5.00" }), 3.99, AHORA).alerta).toBeNull();
    expect(evaluarCuenta(cuenta({ balanceUsd: "5.00" }), 4, AHORA).alerta).toBe("queda_poco");
  });
  it("la cuenta nunca da negativa", () => {
    expect(evaluarCuenta(cuenta({ balanceUsd: "5.00" }), 9, AHORA).saldoEstimado).toBe(0);
  });
  it("avisa 15 días antes del vencimiento, y también si ya pasó", () => {
    const con = (d: string) => evaluarCuenta(cuenta({ balanceUsd: "5.00", balanceExpiresOn: d }), 0, AHORA);
    expect(con("2026-12-27")).toMatchObject({ alerta: null, diasParaVencer: 16 });
    expect(con("2026-12-26")).toMatchObject({ alerta: "por_vencer", diasParaVencer: 15 });
    expect(con("2026-12-01").alerta).toBe("por_vencer");
  });
  it("el día se cuenta en hora argentina", () => {
    // 01:00 UTC del 12 todavía es 11 en Buenos Aires.
    expect(evaluarCuenta(cuenta({ balanceUsd: "5", balanceExpiresOn: "2026-12-12" }), 0, new Date("2026-12-12T01:00:00Z")).diasParaVencer).toBe(1);
  });
  it("el corte real le gana a cualquier cálculo", () => {
    expect(evaluarCuenta(cuenta({ blockedReason: "sin_credito", balanceUsd: "5.00" }), 0, AHORA).alerta).toBe("sin_credito");
    expect(evaluarCuenta(cuenta({ blockedReason: "clave_invalida" }), 0, AHORA).alerta).toBe("clave_invalida");
  });
});
