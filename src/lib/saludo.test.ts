import { describe, expect, it } from "vitest";
import { conSaludo, hayQueSaludar, nombreDePila } from "./saludo";

describe("nombreDePila", () => {
  it.each([
    ["Gonzalez Maria Laura", "Maria"],
    ["Pía Achigar(PruebaVieja)", "Pía"],
    ["RODRIGUEZ SOFÍA", "Sofía"],
    ["De la Cruz Micaela", "Micaela"],
    ["Franco Carolina", "Carolina"],
    ["Perez Martin", "Martin"],
    ["✨Flor✨", "Flor"],
  ])("%s → %s", (completo, esperado) => expect(nombreDePila(completo)).toBe(esperado));
  it.each(["Gonzalez", "+54 9 11 5849-9585", "", null, "Estética Z"])("%s → sin nombre", (n) =>
    expect(nombreDePila(n)).toBeNull(),
  );
});

describe("hayQueSaludar", () => {
  const AHORA = new Date("2026-12-11T15:00:00Z");
  const m = (senderType: string, origin: string | null, createdAt: string) => ({ senderType, origin, createdAt: new Date(createdAt) });
  it("primer mensaje, o la última charla fue otro día", () => {
    expect(hayQueSaludar([m("contact", null, "2026-12-11T14:59:00Z")], AHORA)).toBe(true);
    expect(hayQueSaludar([m("agent", null, "2026-12-10T15:00:00Z")], AHORA)).toBe(true);
  });
  it("si hoy ya le escribió una persona o Bella, no", () => {
    for (const o of ["persona", "bella", null]) expect(hayQueSaludar([m("agent", o, "2026-12-11T14:00:00Z")], AHORA)).toBe(false);
  });
  it("una respuesta automática no es un saludo", () => {
    for (const o of ["regla", "fuera_de_horario"]) expect(hayQueSaludar([m("agent", o, "2026-12-11T14:00:00Z")], AHORA)).toBe(true);
  });
  it("el día es el de Argentina", () => {
    // 01:00 UTC del 11 es la noche del 10.
    expect(hayQueSaludar([m("agent", null, "2026-12-11T01:00:00Z")], AHORA)).toBe(true);
  });
});

describe("conSaludo", () => {
  it("pone el nombre, o saluda sin él", () => {
    expect(conSaludo("El bozo sale $14.000.", "Pía")).toBe("¡Hola Pía! ¿Cómo estás?\nEl bozo sale $14.000.");
    expect(conSaludo("El bozo sale $14.000.", null)).toBe("¡Hola! ¿Cómo estás?\nEl bozo sale $14.000.");
  });
  it("no saluda dos veces si la IA igual saludó", () => {
    for (const t of ["¡Hola! El bozo sale $1.", "Hola, el bozo sale $1.", "¡Buenas tardes! ¿Cómo estás? El bozo sale $1."])
      expect(conSaludo(t, "Ana")).toBe("¡Hola Ana! ¿Cómo estás?\nEl bozo sale $1.");
  });
  it("no se come una frase que no es saludo", () => {
    expect(conSaludo("Buenas noticias: hay promo.", null)).toContain("Buenas noticias: hay promo.");
  });
});
