import { describe, expect, it } from "vitest";
import { estadoDeAtencion, textoDeHorarios, type DiaDeAtencion } from "./horario-de-atencion";

const dia = (dayOfWeek: number, a: string | null, c: string | null): DiaDeAtencion => ({
  dayOfWeek, openingTime: a, closingTime: c, isOpen: a !== null,
});
const HORAS = [
  dia(0, null, null),
  ...[1, 2, 3, 4].map((d) => dia(d, "08:00:00", "21:00:00")),
  dia(5, "08:00:00", "13:00:00"),
  dia(6, "09:30:00", "13:00:00"),
];
// 2026-12-07 es lunes. Hora de Argentina.
const ar = (fecha: string, hora: string) => new Date(`${fecha}T${hora}:00-03:00`);
const cuando = (f: string, h: string, horas = HORAS) => {
  const e = estadoDeAtencion(horas, ar(f, h));
  return e === null ? null : e.abierto ? "abierto" : e.cuando;
};

describe("estadoDeAtencion", () => {
  it("abierto dentro del horario, cerrado justo a la hora de cierre", () => {
    expect(cuando("2026-12-07", "08:00")).toBe("abierto");
    expect(cuando("2026-12-07", "20:59")).toBe("abierto");
    expect(cuando("2026-12-07", "21:00")).toBe("mañana a partir de las 8");
  });
  it("madrugada: abre hoy", () => {
    expect(cuando("2026-12-08", "03:00")).toBe("hoy a partir de las 8");
  });
  it("viernes a la tarde: mañana sábado, con minutos", () => {
    expect(cuando("2026-12-11", "18:00")).toBe("mañana a partir de las 9:30");
  });
  it("sábado a la noche: el lunes; domingo: mañana", () => {
    expect(cuando("2026-12-12", "22:00")).toBe("el lunes a partir de las 8");
    expect(cuando("2026-12-13", "11:00")).toBe("mañana a partir de las 8");
  });
  it("abre a la 1: 'a partir de la 1'", () => {
    expect(cuando("2026-12-07", "00:10", [dia(1, "01:00", "02:00")])).toBe("hoy a partir de la 1");
  });
  it("un solo día por semana: el mismo día de la semana que viene", () => {
    expect(cuando("2026-12-07", "22:00", [dia(1, "08:00", "21:00")])).toBe("el lunes a partir de las 8");
  });
  it("sin ningún día abierto o con un día sin horas: no se sabe", () => {
    expect(cuando("2026-12-07", "22:00", [dia(0, null, null)])).toBeNull();
    expect(cuando("2026-12-07", "22:00", [{ dayOfWeek: 1, openingTime: null, closingTime: null, isOpen: true }])).toBeNull();
  });
  it("dice cuándo cerró", () => {
    const de = (f: string, h: string) => {
      const e = estadoDeAtencion(HORAS, ar(f, h));
      return e && !e.abierto ? e.cerroEl.toISOString() : null;
    };
    expect(de("2026-12-07", "23:00")).toBe(ar("2026-12-07", "21:00").toISOString());
    expect(de("2026-12-08", "03:00")).toBe(ar("2026-12-07", "21:00").toISOString());
    expect(de("2026-12-13", "11:00")).toBe(ar("2026-12-12", "13:00").toISOString());
  });
});

it("textoDeHorarios lista los siete días y marca los cerrados", () => {
  const t = textoDeHorarios(HORAS);
  expect(t).toContain("lunes: 8 a 21");
  expect(t).toContain("sábado: 9:30 a 13");
  expect(t).toContain("domingo: cerrado");
});
