import type { Db } from "../db/client";
import type { DatosConsultados } from "../lib/bella-controles";
import { isValidDateString, localDateTimeToUtc, minutesToTime, timeToMinutes } from "../lib/time";
import { nombreDelDia, type ReservaPropuesta } from "../lib/turnos-de-bella";
import { anclaDeDepilacionOpcional } from "../repositories/ancla-de-depilacion.repo";
import { situacionParaReservar } from "../repositories/bella-reservas.repo";
import { getServiceById } from "../repositories/services.repo";
import { getAvailability } from "./availability.service";
import type { Herramienta } from "./bella-modelo";
import { ANTICIPACION_MIN, elegirProfesionales, profesionalesDelServicio } from "./bella-turnos";

/** contacts.name es varchar(255); un nombre y apellido real entra de sobra en 120. */
const MAX_NOMBRE = 120;

export type ConversacionDeBella = { id: string; contactId: string | null };

const OCUPADO = "Ese horario ya no figura libre en la Agenda";
const texto = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().replace(/\s+/g, " ") : null);

/**
 * Deja lista la reserva que se crea cuando una persona envía el borrador. No
 * escribe en la Agenda: sólo vuelve a mirar que el turno siga libre y que se
 * pueda reservar (spec 2026-12-21, "Bella pasa a una persona, sin reservar").
 * El día, la hora y la profesional los escribe el código: la IA pone {reserva}.
 */
export function herramientaDeReserva(
  db: Db,
  consultados: DatosConsultados,
  conversacion: ConversacionDeBella | null,
  propuesta: { valor: ReservaPropuesta | null },
  ahora?: Date,
): Herramienta {
  return {
    nombre: "proponer_reserva",
    descripcion:
      "Cuando la clienta elige uno de los turnos que le ofreciste: vuelve a fijarse que siga libre y deja lista una reserva de 24 horas, que se crea cuando el equipo envía tu respuesta. No sirve para depilación definitiva.",
    parametros: {
      type: "object",
      additionalProperties: false,
      required: ["servicio_id", "fecha", "hora", "profesional", "nombre_y_apellido", "para_otra_persona"],
      properties: {
        servicio_id: { type: "string", description: "id que devolvió buscar_servicios" },
        fecha: { type: "string", description: "Día elegido, AAAA-MM-DD" },
        hora: { type: "string", description: "Hora elegida, HH:MM en 24 h" },
        profesional: { type: "string", description: "La profesional de ese turno" },
        nombre_y_apellido: { type: ["string", "null"], description: "Nombre y apellido que te dio la clienta para la reserva. null si no lo dio" },
        para_otra_persona: { type: "boolean", description: "true si el turno es para otra persona (su hija, una amiga)" },
      },
    },
    ejecutar: async (args) => {
      // Cada intento empieza de cero: si este falla, no queda propuesto uno anterior.
      propuesta.valor = null;
      if (args.para_otra_persona === true) return { derivar: "El turno es para otra persona: lo reserva una persona del equipo" };
      const servicioId = texto(args.servicio_id);
      if (!servicioId || !consultados.servicios.some((s) => s.id === servicioId)) {
        return { error: "Primero buscá el servicio con buscar_servicios y usá su id" };
      }
      const fecha = texto(args.fecha);
      const hora = texto(args.hora);
      if (!fecha || !isValidDateString(fecha) || !hora || !/^([01]?\d|2[0-3]):[0-5]\d$/.test(hora)) {
        return { error: "Fecha u hora mal escrita" };
      }
      if (servicioId === (await anclaDeDepilacionOpcional(db))) {
        return { derivar: "Los turnos de depilación definitiva los agenda una persona" };
      }
      const sit = conversacion
        ? await situacionParaReservar(db, conversacion.id)
        : { customerId: null, compartido: false, reservaVigente: false };
      if (conversacion && !conversacion.contactId) return { derivar: "La conversación no tiene un contacto: la reserva la hace una persona" };
      if (sit.compartido) return { derivar: "Ese WhatsApp lo usan varias personas: la reserva la hace una persona" };
      if (sit.reservaVigente) return { derivar: "Ya tiene una reserva de Bella vigente: cambiarla lo ve una persona" };

      const svc = await getServiceById(db, servicioId);
      const minutos = svc?.estimatedDurationMinutes;
      if (!svc || !minutos) return { derivar: "El servicio no tiene la duración cargada: lo ve una persona" };
      const profesionales = await profesionalesDelServicio(db, servicioId, fecha, fecha);
      if (profesionales.length === 0) return { derivar: "No hay una profesional asignada a este servicio: lo ve una persona" };
      const elegidas = elegirProfesionales(profesionales, texto(args.profesional));
      if (elegidas.length === 0) {
        return { error: "Esa profesional no hace este servicio", profesionales: profesionales.map((p) => p.nombre).sort() };
      }

      const inicio = timeToMinutes(hora);
      const start = localDateTimeToUtc(fecha, inicio);
      if (start.getTime() < (ahora ?? new Date()).getTime() + ANTICIPACION_MIN * 60_000) return { derivar: OCUPADO };
      const { slots } = await getAvailability(db, servicioId, fecha, undefined, undefined, minutos);
      const libre = elegidas.find((p) =>
        slots.some((s) => timeToMinutes(s.start) === inicio && s.options.some((o) => o.providerId === p.id)),
      );
      if (!libre) return { derivar: OCUPADO };

      const nombre = texto(args.nombre_y_apellido);
      if (!sit.customerId && (!nombre || nombre.split(" ").length < 2 || nombre.length > MAX_NOMBRE)) return { pedir_nombre: true };

      const hhmm = minutesToTime(inicio);
      const dia = nombreDelDia(fecha);
      propuesta.valor = {
        serviceId: servicioId,
        serviceName: svc.name ?? "",
        providerId: libre.id,
        providerName: libre.nombre,
        start: start.toISOString(),
        durationMinutes: minutos,
        nombreYApellido: sit.customerId ? null : nombre,
        etiqueta: `${svc.name} · ${dia} ${hhmm} · ${libre.nombre}`,
        frase: `${(svc.name ?? "").toLowerCase()} el ${dia.toLowerCase()} a las ${hhmm} con ${libre.nombre}`,
      };
      return { reserva: "{reserva}" };
    },
  };
}
