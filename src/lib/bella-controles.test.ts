import { describe, expect, it } from "vitest";
import { importesDe, pideUnaPersona, revisarRespuesta, taparDatos } from "./bella-controles";

describe("pideUnaPersona", () => {
  it.each(["PERSONA", "humano", "Quiero hablar con una persona humana", "me pasás con alguien del equipo?", "prefiero que me atienda una persona"])(
    "sí: %s", (t) => expect(pideUnaPersona(t)).toBe(true),
  );
  it.each(["cuánto sale por persona?", "es para 2 personas", "¿es personalizado?", "hola, precio de botox"])(
    "no: %s", (t) => expect(pideUnaPersona(t)).toBe(false),
  );
});

describe("taparDatos", () => {
  it("tapa correo, teléfono y DNI", () => {
    const t = taparDatos("soy ana@mail.com, mi cel 11 4449-0001 y dni 30.123.456");
    expect(t).not.toMatch(/ana@|4449|30\.123/);
  });
  it.each(["sale $14.000?", "$1.250.000 el pack", "el 12/12/2026 a las 18:30", "depi de 3 zonas"])(
    "no toca importes ni fechas: %s", (t) => expect(taparDatos(t)).toBe(t),
  );
});

describe("importesDe", () => {
  it.each([
    ["sale $14.000", [14000]],
    ["$ 14.000,00 en lista y $12.000 en efectivo", [14000, 12000]],
    ["son 14000 pesos", [14000]],
    ["sale 14 mil", [14000]],
    ["cuesta 19.000", [19000]],
    ["de 8 a 21, 6 sesiones y 10% off", []],
    ["en 2026", []],
    ["$500", [500]],
  ])("%s", (t, n) => expect(importesDe(t)).toEqual(n));
});

describe("revisarRespuesta", () => {
  const base = { importes: [14000, 12000], servicios: [{ id: "a", nombre: "Botox", contraindicaciones: null }, { id: "b", nombre: "Peeling", contraindicaciones: "embarazo" }] };
  it("deja pasar un precio que está en los datos", () => {
    expect(revisarRespuesta("Sale $14.000 💕", ["b"], base)).toEqual({ ok: true, avisos: [] });
  });
  it("frena un precio que no está", () => {
    expect(revisarRespuesta("Sale $15.000", ["b"], base)).toMatchObject({ ok: false, motivo: expect.stringContaining("precio") });
  });
  it("avisa si el servicio no tiene contraindicaciones cargadas, aunque el modelo no lo cite", () => {
    expect(revisarRespuesta("El botox sale $14.000", [], base)).toEqual({ ok: true, avisos: ["Botox no tiene contraindicaciones cargadas"] });
  });
  it.each(["Botox no tiene contraindicaciones", "No hay ninguna contraindicación 😊", "Es un tratamiento sin contraindicaciones"])(
    "frena: %s", (t) => expect(revisarRespuesta(t, ["a"], base).ok).toBe(false),
  );
});
