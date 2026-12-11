import { describe, expect, it } from "vitest";
import { armarBloque, claveDeZona, completarTurnos, elegirHorarios, horasSinRespaldo, type DiaLibre } from "./turnos-de-bella";

const rango = (a: number, b: number) => Array.from({ length: (b - a) / 15 + 1 }, (_, i) => a + i * 15);

describe("elegirHorarios", () => {
  it("reparte tres en el día y prefiere las horas redondas", () => {
    expect(elegirHorarios(rango(9 * 60, 17 * 60), {})).toEqual([540, 780, 1020]);
  });
  it("si sólo hay uno a y cuarto, lo ofrece igual", () => {
    expect(elegirHorarios([555], {})).toEqual([555]);
  });
  it("a la mañana es antes de las 13, a la tarde desde las 13", () => {
    expect(elegirHorarios(rango(540, 1020), { franja: "mañana" }).every((m) => m < 780)).toBe(true);
    expect(elegirHorarios(rango(540, 1020), { franja: "tarde" }).every((m) => m >= 780)).toBe(true);
  });
  it("con una hora pedida trae las más cercanas, y la exacta si está", () => {
    expect(elegirHorarios(rango(540, 1020), { hora: 615 })).toEqual([600, 615, 630]);
    expect(elegirHorarios([540, 900, 960, 1020], { hora: 600 })).toEqual([540, 900, 960]);
  });
});

describe("armarBloque", () => {
  const dia = (fecha: string, ...ps: [string, number[]][]): DiaLibre => ({
    fecha, profesionales: ps.map(([nombre, inicios]) => ({ nombre, inicios })),
  });
  it("una línea por día y profesional", () => {
    expect(armarBloque([dia("2026-12-14", ["Tamara", [540]], ["Adelinda", [540, 600]])], {})).toBe(
      "• Lunes 14/12 con Tamara: 9:00\n• Lunes 14/12 con Adelinda: 9:00 o 10:00",
    );
  });
  it("muestra hasta tres días y cuatro líneas", () => {
    const ps: [string, number[]][] = [["Ana", [540]], ["Eva", [540]], ["Sol", [540]]];
    const b = armarBloque(["14", "15", "16", "17"].map((d) => dia(`2026-12-${d}`, ...ps)), {});
    expect(b.split("\n")).toHaveLength(4);
    expect(new Set(b.match(/\d+\/12/g))).toEqual(new Set(["14/12", "15/12", "16/12"]));
  });
});

describe("completarTurnos", () => {
  it("cambia la marca por la lista, en su propio renglón", () => {
    expect(completarTurnos("Tengo: {turnos} ¿Cuál te queda?", ["• A"])).toBe("Tengo:\n• A\n¿Cuál te queda?");
    expect(completarTurnos("Uno:\n{turnos}\nOtro:\n{turnos_2}", ["• A", "• B"])).toBe("Uno:\n• A\nOtro:\n• B");
  });
  it("una marca que no existe no llega a la clienta", () => {
    expect(completarTurnos("Tengo {turnos}", [])).toBeNull();
    expect(completarTurnos("Tengo {turnos_2}", ["• A"])).toBeNull();
  });
  it("sin marca, deja el texto igual", () => expect(completarTurnos("Hola", ["• A"])).toBe("Hola"));
});

describe("horasSinRespaldo", () => {
  it("encuentra una hora que nadie mencionó", () => {
    expect(horasSinRespaldo("Te espero a las 11:30", "abre a las 9")).toEqual(["11:30"]);
    expect(horasSinRespaldo("Tengo a las 16", "lunes: 8 a 21")).toEqual(["16:00"]);
  });
  it("vale si la dijo la clienta o está en los horarios, en cualquier formato", () => {
    expect(horasSinRespaldo("A las 10:00 está ocupado", "puede ser 10hs?")).toEqual([]);
    expect(horasSinRespaldo("A las 4 de la tarde está ocupado", "a las 16 podés?")).toEqual([]);
    expect(horasSinRespaldo("Abrimos a las 8 y cerramos a las 21", "lunes: 8 a 21")).toEqual([]);
  });
  it("que cierren a las 21 no respalda un turno a las 9", () => {
    expect(horasSinRespaldo("Tengo a las 9", "lunes: 10 a 21")).toEqual(["09:00"]);
  });
  it("precios y fechas no son horas", () => {
    expect(horasSinRespaldo("Sale $14.000, el martes 15/12, dura 60 minutos", "")).toEqual([]);
  });
});

it("claveDeZona no distingue plural ni acentos", () => {
  expect(claveDeZona("Axilas")).toBe(claveDeZona("axila"));
  expect(claveDeZona("Piernas Enteras")).toBe(claveDeZona("Pierna entera"));
  expect(claveDeZona("Media pierna")).not.toBe(claveDeZona("Pierna entera"));
});
