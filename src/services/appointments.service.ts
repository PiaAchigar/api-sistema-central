import { eq, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { appointmentBodyZone, customerPurchaseService } from "../db/schema";
import { AppError, badRequest, conflict, notFound, type ErrorStatus } from "../lib/errors";
import { subtractAll, type Interval } from "../lib/intervals";
import type { Sexo } from "../lib/depilation-pricing";
import { minutosElegidos, regalosElegidos } from "../lib/menu-de-zonas";
import {
  filaDeReagendado,
  huboMovimiento,
  type QuienYPorQue,
} from "../lib/reagendado";
import { localDayRangeUtc, utcToLocalDateString, utcToLocalMinutes } from "../lib/time";
import {
  getAppointmentById,
  getOverlappingAppointments,
  insertAppointment,
  listAppointmentsByRange,
  updateAppointment,
} from "../repositories/appointments.repo";
import { recordReschedule } from "../repositories/appointment-reschedule.repo";
import { anclaDeDepilacionOpcional } from "../repositories/ancla-de-depilacion.repo";
import { creditCustomer, getCustomerById } from "../repositories/customers.repo";
import { cancelDeal, getDealByAppointmentId } from "../repositories/deals.repo";
import { getActiveAgreement } from "../repositories/providers.repo";
import { getServiceById } from "../repositories/services.repo";
import { datosParaAgendar, puertaDeLaReserva } from "../repositories/turno-de-depilacion.repo";
import { gananciaDelTurno } from "./pago-de-promo";
import { loadAvailabilityContext } from "./availability.service";
import { consumirInsumos } from "./consumo.service";
import {
  consumirServicioDelTurno,
  tomarLineaDeDepilacion,
  tomarServicio,
} from "../repositories/consumo.repo";
import { registerDeposit, type DepositInput } from "./deposits.service";
import type { ArcaConfig } from "../arca/factory";

export type CreateAppointmentInput = {
  customerId: string;
  serviceId: string;
  providerId: string;
  machineId?: string;
  start: string; // ISO datetime
  priceMode?: "list" | "cash";
  notes?: string;
  status?: "scheduled" | "reserved";
  expiryMinutes?: number; // solo para status='reserved'; default 60
  /** Seña cobrada al reservar: se factura a ARCA y queda a favor del cliente. */
  deposit?: DepositInput;
  /**
   * El servicio comprado (sin fecha todavía) que este turno descuenta (V3b).
   *
   * Ausente = el turno no descuenta nada y se cobra aparte, que es el caso más
   * común. La pantalla lo completa sola cuando la clienta tiene UNA sola compra
   * con servicios libres para este servicio; con varias, lo elige Laura
   * (reglas §3.8). Al confirmarse el turno, ese servicio comprado pasa a ser
   * una sesión — recién ahí tiene fecha y hora.
   */
  customerPurchaseServiceId?: string;
  /**
   * Las zonas que se hacen en este turno de depilación (1.56.0).
   *
   * Sólo tiene sentido con `serviceId` = el servicio ancla. La duración del
   * turno sale de acá y NO del presupuesto del pack: si la clienta se hace 39
   * de sus 60 minutos, la agenda bloquea 39 y los otros 21 quedan libres para
   * otra persona. El sobrante no se guarda a favor: la sesión se gastó.
   */
  zonas?: string[];
  /**
   * Con qué sexo se presupuestó esta sesión de depilación (1.56.0, §3.3a).
   *
   * Ausente = el de la ficha de la clienta (`sexoDeLaClienta`; NULL ⇒ mujer),
   * que es el caso normal. La pantalla lo manda cuando Laura pisó el selector
   * —"esta clienta es un hombre aunque la ficha no lo diga"— y el servidor NO
   * le cree el resultado: recalcula todo, pero con el MISMO sexo. Sin esto,
   * la pantalla mostraba 15 min y la base guardaba 12.
   */
  sexo?: Sexo;
  /** Quién lo creó y de qué conversación salió (1.77.0). Sólo lo usa Bella. */
  origen?: { createdByUserId: string; conversationId: string; customerCreatedByBella: boolean };
};

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Todo lo que `guardarTurno` necesita, ya validado. `prepararTurno` lo arma
 * leyendo la base; `guardarTurno` sólo escribe.
 */
export type TurnoPreparado = {
  input: CreateAppointmentInput;
  arca: ArcaConfig | null;
  customer: NonNullable<Awaited<ReturnType<typeof getCustomerById>>>;
  serviceName: string | null;
  startDate: Date;
  endDate: Date;
  durationMinutes: number;
  machineId: string | null;
  servicePrice: string | null;
  esDepilacion: boolean;
  zonasParaGuardar: { bodyZoneId: string; minutos: number }[];
};

/**
 * Un turno nuevo: `prepararTurno` (validaciones, sin escribir) y después
 * `guardarTurno` dentro de una transacción.
 */
export async function createAppointment(
  db: Db,
  input: CreateAppointmentInput,
  arca?: ArcaConfig,
) {
  const preparado = await prepararTurno(db, input, arca ?? null);
  // Re-chequeo de solapamiento dentro de la transacción para mitigar carreras
  return db.transaction((tx) => guardarTurno(tx, preparado));
}

/**
 * Todas las validaciones de un turno nuevo, SIN escribir nada.
 *
 * `tomadasAntesEnLaCompra`: sólo lo usa el lote. Cuántas líneas de la MISMA
 * compra ya tomaron los turnos anteriores del lote — todavía no están en la
 * base, así que la puerta de pago las descuenta de las libres para que la
 * última sesión del pack pida el 100% aunque se agenden todas juntas.
 */
export async function prepararTurno(
  db: Db,
  input: CreateAppointmentInput,
  arca: ArcaConfig | null,
  opts?: { tomadasAntesEnLaCompra?: number },
): Promise<TurnoPreparado> {
  if (input.deposit && !arca) throw badRequest("Config ARCA requerida para señas");
  const startDate = new Date(input.start);
  if (Number.isNaN(startDate.getTime())) throw badRequest("Fecha de inicio inválida");
  if (startDate.getTime() < Date.now()) throw badRequest("El turno no puede ser en el pasado");

  // `...Opcional` y no la que tira: si la 1.56.0 todavía no se aplicó, "no
  // hay ancla" significa "ningún turno es de depilación" y el turnero del
  // salón sigue andando. Ver `ancla-de-depilacion.repo.ts`.
  const ancla = await anclaDeDepilacionOpcional(db);
  const esDepilacion = ancla != null && input.serviceId === ancla;

  if (esDepilacion) {
    if (!input.customerPurchaseServiceId) {
      throw badRequest("Un turno de depilación sale de una sesión comprada: falta cuál");
    }
    if (!input.zonas?.length) {
      throw badRequest("Hay que elegir al menos una zona para el turno");
    }
  } else if (input.zonas?.length) {
    throw badRequest("Sólo un turno de depilación lleva zonas");
  }

  const customer = await getCustomerById(db, input.customerId);
  if (!customer) throw notFound("Customer");

  const localDate = utcToLocalDateString(startDate);
  // El contexto ya valida: proveedora activa con acuerdo vigente, horario del local,
  // disponibilidad del día (semana/sábado), excepciones y turnos existentes.
  const ctx = await loadAvailabilityContext(db, input.serviceId, localDate, input.providerId);
  if (!ctx.open) throw conflict("El local está cerrado ese día");
  if (ctx.providers.length === 0) {
    throw conflict("La proveedora no está disponible para este servicio en esa fecha");
  }

  // Para depilación, la duración sale de las zonas ELEGIDAS y no de
  // `service.estimated_duration_minutes` (que es lo que usa cualquier otro
  // servicio, sin tocar). Se valida contra `datosParaAgendar` — la MISMA
  // cuenta que ya usó la pantalla para armar el menú — para que servidor y
  // pantalla nunca calculen distinto.
  let durationMinutes = ctx.durationMinutes;
  let zonasParaGuardar: { bodyZoneId: string; minutos: number }[] = [];
  if (esDepilacion) {
    const datos = await datosParaAgendar(
      db,
      input.customerPurchaseServiceId!,
      input.sexo,
      opts?.tomadasAntesEnLaCompra ?? 0,
    );
    const menuPorId = new Map(datos.zonas.map((z) => [z.id, z]));
    for (const zonaId of input.zonas!) {
      const zonaMenu = menuPorId.get(zonaId);
      if (!zonaMenu || !zonaMenu.disponible) {
        throw badRequest("Esa zona no está disponible para este pack");
      }
    }
    durationMinutes = minutosElegidos(datos.zonas, input.zonas!);
    if (durationMinutes > datos.presupuestoMinutos) {
      throw badRequest("Las zonas elegidas no entran en el presupuesto del pack");
    }

    // El tope de zonas "a elección" (spec §7.2: **hasta** N). El presupuesto
    // de minutos NO alcanza para contenerlo: "Combo de Esenciales" (2 grandes
    // + 3 chicas + 1 a elección, 30') deja tildar las 2 grandes y 4 chicas de
    // regalo —30 ≤ 30, pasa— y la clienta se lleva 4 zonas de regalo en vez
    // de 1. La pantalla también lo aplica, pero la verdad vive acá.
    const regalos = regalosElegidos(datos.zonas, input.zonas!);
    if (regalos > datos.zonasDeRegalo) {
      throw badRequest(
        datos.zonasDeRegalo === 0
          ? "Este pack no incluye zonas a elección"
          : `Este pack incluye hasta ${datos.zonasDeRegalo} zona${datos.zonasDeRegalo === 1 ? "" : "s"} a elección`,
      );
    }

    // La puerta de pago (Task 13): reservar guarda el lugar sin cobrar nada,
    // pero agendar exige estar al día. Se evalúa de nuevo acá y no se confía
    // en la pantalla: entre que Laura abrió el modal y apretó el botón, otra
    // pestaña pudo haber devuelto plata. `datos` ya salió de una lectura
    // fresca de `datosParaAgendar` para ESTE request, así que no hace falta
    // volver a consultarla.
    if (input.status !== "reserved" && !datos.puerta.puedeAgendar) {
      throw badRequest(`${datos.puerta.motivo} (falta $${datos.puerta.faltaCobrar})`);
    }

    zonasParaGuardar = input.zonas!.map((id) => ({
      bodyZoneId: id,
      // Congelado: si mañana Laura cambia la config, este turno no cambia de
      // duración solo.
      minutos: menuPorId.get(id)!.minutos,
    }));
  }

  const startMin = utcToLocalMinutes(startDate);
  const requested: Interval = { start: startMin, end: startMin + durationMinutes };
  const endDate = new Date(startDate.getTime() + durationMinutes * 60 * 1000);

  const freeWindows = ctx.freeWindowsByProvider.get(input.providerId) ?? [];
  const fitsProvider = freeWindows.some(
    (w) => requested.start >= w.start && requested.end <= w.end,
  );
  if (!fitsProvider) {
    throw conflict("La proveedora no tiene ese horario disponible");
  }

  // Máquina: la pedida debe estar certificada y libre; si no se pidió, se elige
  // automáticamente la primera certificada libre (primaria primero)
  let machineId: string | null = null;
  if (ctx.requiresMachine) {
    const candidates = ctx.machinesByProvider.get(input.providerId) ?? [];
    const isMachineFree = (mid: string) => {
      const free = subtractAll(freeWindows, ctx.busyByMachine.get(mid) ?? []);
      return free.some((w) => requested.start >= w.start && requested.end <= w.end);
    };
    if (input.machineId) {
      if (!candidates.includes(input.machineId)) {
        throw conflict("La proveedora no está certificada en esa máquina");
      }
      if (!isMachineFree(input.machineId)) {
        throw conflict("La máquina está ocupada en ese horario");
      }
      machineId = input.machineId;
    } else {
      machineId = candidates.find(isMachineFree) ?? null;
      if (!machineId) throw conflict("No hay máquina disponible en ese horario");
    }
  }

  const servicePrice =
    input.priceMode === "cash" ? ctx.service.unitPriceCash : ctx.service.unitPriceList;

  return {
    input,
    arca,
    customer,
    serviceName: ctx.service.name ?? null,
    startDate,
    endDate,
    durationMinutes,
    machineId,
    servicePrice,
    esDepilacion,
    zonasParaGuardar,
  };
}

/** Todo lo que escribe un turno nuevo. Va dentro de una transacción. */
export async function guardarTurno(tx: Tx, p: TurnoPreparado) {
  const {
    input, arca, customer, startDate, endDate, durationMinutes, machineId,
    servicePrice, esDepilacion, zonasParaGuardar,
  } = p;
  const providerClash = await getOverlappingAppointments(
    tx,
    { providerId: input.providerId },
    startDate,
    endDate,
  );
  if (providerClash.length > 0) {
    throw conflict("El horario acaba de ser tomado por otro turno");
  }
  if (machineId) {
    const machineClash = await getOverlappingAppointments(
      tx,
      { machineId },
      startDate,
      endDate,
    );
    if (machineClash.length > 0) {
      throw conflict("La máquina acaba de ser tomada por otro turno");
    }
  }

  const apptStatus = input.status ?? "scheduled";
  const reservationExpiresAt =
    apptStatus === "reserved"
      ? new Date(Date.now() + (input.expiryMinutes ?? 60) * 60_000)
      : null;

  const appointment = await insertAppointment(tx, {
    customerId: input.customerId,
    serviceProviderId: input.providerId,
    serviceId: input.serviceId,
    machineId,
    appointmentStart: startDate,
    appointmentEnd: endDate,
    durationMinutes,
    servicePrice,
    status: apptStatus,
    reservationExpiresAt,
    notes: input.notes ?? null,
    ...(input.origen ?? {}),
  });

  // Las zonas elegidas, para el detalle del recibo y la trazabilidad de qué
  // se depiló. Sólo existe con el servicio ancla (validado arriba).
  if (esDepilacion) {
    await tx.insert(appointmentBodyZone).values(
      zonasParaGuardar.map((z) => ({
        appointmentId: appointment.id,
        bodyZoneId: z.bodyZoneId,
        minutos: z.minutos,
      })),
    );
  }

  // Descontar el servicio comprado, si el turno viene atado a una compra.
  //
  // Va DENTRO de la transacción y con su propia guarda: entre que la pantalla
  // preguntó qué había disponible y el momento de guardar, otra persona pudo
  // haber agendado ese mismo servicio comprado. Sin el chequeo, la segunda
  // pisaría a la primera y el pack quedaría con una sesión de más.
  if (input.customerPurchaseServiceId) {
    if (esDepilacion) {
      // No usa `tomarServicio`: esa guarda busca por `service_id`, y una
      // línea de depilación lo tiene en NULL (su identidad vive en
      // `depilation_combo_id`, ver `consumo.repo.ts`). Comparte con
      // `tomarServicio` la misma guarda atómica ante carreras
      // (`tomarFilaSiLibre`, privada de `consumo.repo.ts`) — sólo cambia de
      // dónde sale la lista de "libres" para el error temprano.
      await tomarLineaDeDepilacion(tx, input.customerPurchaseServiceId, {
        appointmentId: appointment.id,
        customerId: input.customerId,
        ahora: new Date(),
      });
    } else {
      await tomarServicio(tx, input.customerPurchaseServiceId, {
        appointmentId: appointment.id,
        customerId: input.customerId,
        serviceId: input.serviceId,
        ahora: new Date(),
      });
    }
  }

  if (input.deposit && arca) {
    await registerDeposit(tx, arca, {
      appointmentId: appointment.id,
      customerId: input.customerId,
      contactId: customer.contactId ?? null,
      customerName: customer.name ?? null,
      serviceId: input.serviceId,
      serviceName: p.serviceName,
      servicePrice: Number(servicePrice ?? 0),
      deposit: input.deposit,
    });
  }

  return appointment;
}

/**
 * Varios turnos de una vez, todos o ninguno. Sin seña (el lote sale de una
 * compra ya hecha). Cualquier error se relanza con el índice del turno que
 * lo causó, conservando su status.
 */
export class ErrorDeLote extends AppError {
  constructor(
    readonly original: AppError,
    readonly indice: number,
  ) {
    super(original.status as ErrorStatus, original.message, original);
    this.name = "ErrorDeLote";
  }
}

async function compraDeLaLinea(db: Db, purchaseServiceId: string) {
  const [fila] = await db
    .select({ id: customerPurchaseService.customerPurchaseId })
    .from(customerPurchaseService)
    .where(eq(customerPurchaseService.id, purchaseServiceId))
    .limit(1);
  return fila?.id ?? null;
}

const conIndice = (e: unknown, indice: number) =>
  e instanceof AppError ? new ErrorDeLote(e, indice) : e;

export async function crearTurnosEnLote(db: Db, inputs: CreateAppointmentInput[]) {
  const preparados: TurnoPreparado[] = [];
  const tomadasPorLinea = new Map<string, number>(); // por compra
  for (const [i, input] of inputs.entries()) {
    try {
      const compra = input.customerPurchaseServiceId
        ? await compraDeLaLinea(db, input.customerPurchaseServiceId)
        : null;
      const tomadas = compra ? (tomadasPorLinea.get(compra) ?? 0) : 0;
      const preparado = await prepararTurno(db, input, null, { tomadasAntesEnLaCompra: tomadas });
      preparados.push(preparado);
      // Sólo las de depilación se descuentan de las libres de la puerta de
      // pago (que cuenta únicamente líneas de depilación): en una promo mixta
      // un servicio común del lote no gasta ninguna.
      if (compra && preparado.esDepilacion) tomadasPorLinea.set(compra, tomadas + 1);
    } catch (e) {
      throw conIndice(e, i);
    }
  }

  let indice = 0;
  try {
    return await db.transaction(async (tx) => {
      const creados = [];
      for (indice = 0; indice < preparados.length; indice++) {
        creados.push(await guardarTurno(tx, preparados[indice]!));
      }
      return creados;
    });
  } catch (e) {
    throw conIndice(e, indice);
  }
}

export async function listAppointmentsByDay(
  db: Db,
  date: string,
  filters: { providerId?: string; status?: string },
) {
  return listAppointmentsByDays(db, date, date, filters);
}

/** Turnos de los días `from`..`to` (ambos inclusive, hora local). */
export async function listAppointmentsByDays(
  db: Db,
  from: string,
  to: string,
  filters: { providerId?: string; status?: string },
) {
  return listAppointmentsByRange(
    db,
    { start: localDayRangeUtc(from).start, end: localDayRangeUtc(to).end },
    filters,
  );
}

const VALID_STATUSES = ["reserved", "scheduled", "completed", "cancelled", "no_show"];

export async function updateAppointmentStatus(
  db: Db,
  id: string,
  changes: { status?: string; notes?: string },
) {
  const appt = await getAppointmentById(db, id);
  if (!appt) throw notFound("Appointment");

  const values: Record<string, unknown> = {};
  if (changes.notes !== undefined) values.notes = changes.notes;

  /** Seña a devolver como saldo a favor al cancelar (null = no hay nada que acreditar). */
  let dealToCancel: { id: string; amount: number; customerId: string } | null = null;

  /** Sólo la TRANSICIÓN descuenta insumos. Volver a mandar 'completed' sobre un
   *  turno ya completado no descuenta de nuevo. */
  const completando = changes.status === "completed" && appt.status !== "completed";

  if (changes.status) {
    if (!VALID_STATUSES.includes(changes.status)) throw badRequest("Estado inválido");
    if (appt.status === "completed" && changes.status !== "completed") {
      throw conflict("Un turno completado no puede cambiar de estado");
    }
    // Un turno de clase (actividad o encuentro) cancelado NO se restaura por acá:
    // reactivarlo ocuparía un lugar sin pasar por el lock ni el conteo de cupo de
    // anotar (y podría chocar con el índice único si la reanotaron). Se vuelve a
    // anotar con Anotar.
    if (
      appt.status === "cancelled" &&
      changes.status !== "cancelled" &&
      (appt.activityId || appt.trainingSessionId)
    ) {
      throw badRequest("Ese turno de clase está cancelado: para volver a anotarla usá Anotar");
    }

    // La puerta de pago (Task 13) también aplica acá. `createAppointment`
    // sólo la evalúa al CREAR el turno, pero un turno de depilación puede
    // volverse turno real por varios caminos que no pasan por ahí:
    // "Confirmar reserva" (reserved → scheduled), "Realizado" apretado
    // directo sobre una reserva (reserved → completed, salteándose
    // scheduled) y "Restaurar" sobre un turno cancelado o ausente
    // (cancelled/no_show → scheduled). Son todos la misma puerta de entrada
    // que `createAppointment` — si sólo se cierra una, la otra la reemplaza
    // sin que nadie note que hay varias.
    //
    // **La condición mira el estado DESTINO, no el de partida** (ronda 3).
    // La versión vieja colgaba de `appt.status === "reserved"`, así que
    // bastaba con que la reserva pasara antes por `cancelled` —a mano o por
    // el `pg_cron` que expira reservas— o por `no_show` para que "Restaurar"
    // la agendara sin cobrar nada. La pregunta correcta no es de dónde
    // viene el turno sino si QUEDA comprometiendo la agenda.
    //
    // Cancelar y "Ausente" NO pasan por acá a propósito: bloquear una
    // cancelación por falta de pago le sacaría a Laura la única herramienta
    // para liberar un turno que no se va a cobrar.
    //
    // `scheduled → completed` no se re-evalúa: ese turno YA pasó la puerta
    // (al crearse, o al confirmarse desde acá mismo) — repetir la cuenta acá
    // no cambia nada salvo el costo de la consulta.
    const quedaComprometido =
      changes.status === "scheduled" || changes.status === "completed";
    const yaEstabaComprometido = appt.status === "scheduled" || appt.status === "completed";
    const dejaLaReserva = quedaComprometido && !yaEstabaComprometido;
    if (dejaLaReserva) {
      const ancla = await anclaDeDepilacionOpcional(db);
      if (ancla != null && appt.serviceId === ancla) {
        // `puertaDeLaReserva` y no `datosParaAgendar`: a esta altura la línea
        // ya está tomada por ESTE turno, así que `lineasDeDepilacionLibres`
        // ya no la ve libre — `datosParaAgendar` la busca ahí y tira
        // "Servicio de depilación not found" si se la llama con una línea ya
        // tomada. `puertaDeLaReserva` lee la línea directo por
        // `appointmentId` y comparte la MISMA cuenta (`puertaDeLaLinea`
        // dentro de `turno-de-depilacion.repo.ts`) — no hay una segunda
        // fórmula de la puerta, sólo una forma distinta de encontrar la
        // línea. `null` = sin línea comprada asociada (no debería pasar; si
        // pasa, no es esta guarda la que decide).
        const puerta = await puertaDeLaReserva(db, id);
        if (puerta && !puerta.puedeAgendar) {
          throw badRequest(`${puerta.motivo} (falta $${puerta.faltaCobrar})`);
        }
      }
    }

    values.status = changes.status;

    // Al confirmar una reserva → limpiar la fecha de expiración
    if (changes.status === "scheduled" && appt.status === "reserved") {
      values.reservationExpiresAt = null;
    }

    // Al completar se congela el snapshot de pago a la proveedora
    if (completando) {
      const snapshot = await computeProviderEarning(db, appt);
      Object.assign(values, snapshot);
    }


    // Al cancelar: si había una seña paga, se cancela el deal y se acredita
    // el saldo al cliente (no se pierde la plata — reglas_negocio §6.2).
    //
    // Solo se acredita si se cancela ANTES del horario del turno: avisar con
    // tiempo devuelve la seña, no presentarse la pierde. Cancelar un turno que
    // ya pasó es equivalente a un "Ausente" (que tampoco acredita), y sin este
    // corte se regalaba saldo con solo ir cancelando turnos viejos.
    //
    // Solo se RESUELVE acá; los tres writes (cancelar deal, acreditar saldo y
    // marcar el turno cancelado) se hacen abajo en una única transacción.
    if (changes.status === "cancelled" && appt.status !== "cancelled") {
      const beforeStart = !appt.appointmentStart || appt.appointmentStart > new Date();
      const deal = await getDealByAppointmentId(db, id);
      if (beforeStart && deal?.seniaPaid && deal.seniaAmount && appt.customerId) {
        dealToCancel = {
          id: deal.id,
          amount: Number(deal.seniaAmount),
          customerId: appt.customerId,
        };
      }
    }
  }

  // Al completar, el turno, el descuento de insumos y el consumo de la sesión
  // pasan JUNTOS o no pasa ninguno: si el turno quedara completado y el
  // descuento fallara, el stock mentiría para siempre y nadie se enteraría, y
  // si fallara el consumo la clienta se quedaría con una sesión que ya usó.
  // `consumo` viaja al front para avisar si algún insumo quedó en negativo —
  // no frena nada.
  //
  // El AUSENTE no escribe nada acá, y es a propósito: `estadoDeSesion()` ya lo
  // deriva como "perdida" mirando el estado del turno (reglas §3.8). Así, si
  // Laura marcó ausente por error y lo corrige, la sesión vuelve sola a estar
  // disponible; con una columna escrita habría que acordarse de deshacerla.
  if (completando) {
    return db.transaction(async (tx) => {
      const updated = await updateAppointment(tx, id, values);
      const consumo = await consumirInsumos(tx, id, appt.serviceId);
      await consumirServicioDelTurno(tx, id, new Date());
      return { ...updated, consumo };
    });
  }

  if (!dealToCancel) return updateAppointment(db, id, values);

  // Atómico: o se cancela el deal + se acredita el saldo + se cancela el turno,
  // o no pasa nada. Si esto se partiera en dos transacciones podría quedar el
  // saldo acreditado con el turno todavía activo (o al revés).
  const pending = dealToCancel;
  return db.transaction(async (tx) => {
    const cancelled = await cancelDeal(tx, pending.id, { cancelReason: "Turno cancelado" });
    if (cancelled) {
      await creditCustomer(tx, pending.customerId, pending.amount, {
        reason: "appointment_cancelled",
        appointmentId: id,
        notes: "Seña de un turno cancelado antes de su horario",
      });
    }
    return updateAppointment(tx, id, values);
  });
}

/**
 * Mueve un turno y deja constancia.
 *
 * `quien` trae el usuario del JWT y el motivo opcional que escribió quien lo
 * movió. Es opcional para no romper a nadie que llame a esto sin contexto de
 * request, pero el endpoint siempre lo manda.
 */
export async function rescheduleAppointment(
  db: Db,
  id: string,
  newStart: string,
  quien: QuienYPorQue = {},
  nuevaProveedoraId?: string,
) {
  const startDate = new Date(newStart);
  if (Number.isNaN(startDate.getTime())) throw badRequest("Fecha de inicio inválida");

  const appt = await getAppointmentById(db, id);
  if (!appt) throw notFound("Appointment");
  if (appt.status === "completed") throw conflict("Un turno completado no puede reagendarse");
  if (!appt.serviceId || !appt.serviceProviderId) throw badRequest("Turno sin servicio o proveedora");

  // Cambiar de proveedora al reagendar NO aplica a depilación: esa rama tiene
  // reglas de línea comprada y puerta de pago (más abajo) que nunca previeron
  // un cambio de proveedora. Se decide ANTES de mirar disponibilidad para que
  // el rechazo sea siempre el mismo y no lo tape un "no está disponible".
  const proveedoraId = nuevaProveedoraId ?? appt.serviceProviderId;
  const cambiaProveedora = proveedoraId !== appt.serviceProviderId;
  const ancla = await anclaDeDepilacionOpcional(db);
  const esDepilacion = ancla != null && appt.serviceId === ancla;
  if (cambiaProveedora && esDepilacion) {
    throw badRequest("No se puede cambiar de proveedora en un turno de depilación al reagendar");
  }

  const localDate = utcToLocalDateString(startDate);
  // El quinto argumento saca a este mismo turno del cálculo de ocupación: si no,
  // se bloquea a sí mismo y no se lo puede correr media hora. La proveedora es la
  // pedida (o la de siempre): una que no ofrece el servicio queda fuera de
  // `ctx.providers` y cae en "no está disponible ese día".
  const ctx = await loadAvailabilityContext(db, appt.serviceId, localDate, proveedoraId, id);
  if (!ctx.open) throw conflict("El local está cerrado ese día");
  if (ctx.providers.length === 0) throw conflict("La proveedora no está disponible ese día");

  // Reagendar mueve el CUÁNDO, no el QUÉ: para depilación, `ctx.durationMinutes`
  // sale de `service.estimated_duration_minutes` del ancla, que es un valor de
  // relleno (30, migración 1.56.0) sin relación con las zonas elegidas. La
  // duración real del turno es la que ya tiene guardada — la que salió de
  // `minutosElegidos` al crearlo — y esa no cambia porque cambie la hora. Un
  // sólo `durationMinutes` de acá en adelante: el intervalo pedido, el
  // `endDate`, la franja del historial y el UPDATE final tienen que ver el
  // mismo número, o se valida disponibilidad contra una duración y se guarda
  // otra.
  const durationMinutes = esDepilacion ? appt.durationMinutes ?? ctx.durationMinutes : ctx.durationMinutes;

  // ── En qué estado QUEDA el turno reagendado ────────────────────────────
  //
  // Dos invariantes, y se aseguran mirando el estado en el que queda y no de
  // dónde viene. Razonar por estado de origen falló dos veces (primero la
  // guarda era `reserved` sola, después `reserved|cancelled`, y las dos veces
  // quedó un estado afuera):
  //
  //   1. Ningún camino puede dejar un turno de depilación en `scheduled` sin
  //      que la puerta de pago lo haya autorizado.
  //   2. Ningún camino puede dejarlo en `reserved` con un vencimiento que ya
  //      pasó.
  //
  // Una reserva VIGENTE se mueve de horario y sigue siendo la misma reserva,
  // con su mismo vencimiento: eso es legítimo —la clienta avisó que no puede a
  // esa hora— y no pide un peso. Reagendar mueve el CUÁNDO, no la categoría;
  // para convertirla en turno real está "Confirmar reserva", que sí cobra.
  const ahora = new Date();
  const reservaVigente =
    appt.status === "reserved" &&
    // NULL = no vence (no debería pasar en una reserva creada por
    // `createAppointment`, pero si pasa no es este camino el que la condena).
    (appt.reservationExpiresAt == null || appt.reservationExpiresAt > ahora);

  // Todo lo demás que no sea ya `scheduled` —una reserva VENCIDA, un turno
  // `cancelled`, un `no_show`— HOY no está comprometiendo la agenda: la
  // sesión está de vuelta en el pozo, o a punto de estarlo. Reagendarlo la
  // compromete de nuevo, así que es la misma puerta de entrada que
  // "Confirmar reserva" y que "Restaurar".
  //
  // Por qué una reserva vencida se trata como las otras y NO se le da una
  // ventana nueva: el negocio capó la reserva en 24 h una vez. Renovarla en
  // cada reagendado convierte ese tope en "para siempre" —tiempo de máquina y
  // una sesión del pack retenidos gratis sin límite—, que es justo el agujero
  // que esta serie de arreglos viene cerrando. Si la clienta pagó mientras
  // tanto, la puerta pasa y el turno queda agendado de verdad, que es el caso
  // real más común. Si no pagó, el rechazo dice qué hacer (cobrar, o cancelar
  // y reservar de nuevo en el horario nuevo, que es una reserva nueva con su
  // propio plazo honesto). Lo que no puede pasar es lo de antes: quedar
  // `reserved` con vencimiento en el pasado y que el `pg_cron` la cancele
  // sola minutos después, con la pantalla diciéndole a Laura que se movió.
  const vuelveAComprometerLaAgenda =
    esDepilacion && !reservaVigente && appt.status !== "scheduled";
  if (vuelveAComprometerLaAgenda) {
    // `puertaDeLaReserva` y no `datosParaAgendar`: la línea ya está enganchada
    // a ESTE turno, así que `lineasDeDepilacionLibres` no la ve libre. Y ya
    // resuelve sola el doble conteo de un turno `cancelled` (que SÍ liberó su
    // línea): ver `puertaDeLaLinea`.
    const puerta = await puertaDeLaReserva(db, id);
    if (puerta && !puerta.puedeAgendar) {
      const detalle = `${puerta.motivo} (falta $${puerta.faltaCobrar})`;
      throw badRequest(
        appt.status === "reserved"
          ? `La reserva venció, así que moverla es agendarla: ${detalle}. Si no se puede cobrar, cancelala y hacé una reserva nueva en el horario nuevo.`
          : detalle,
      );
    }
  }

  const startMin = utcToLocalMinutes(startDate);
  const requested: Interval = { start: startMin, end: startMin + durationMinutes };
  const endDate = new Date(startDate.getTime() + durationMinutes * 60_000);

  const freeWindows = ctx.freeWindowsByProvider.get(proveedoraId) ?? [];
  const fits = freeWindows.some((w) => requested.start >= w.start && requested.end <= w.end);
  if (!fits) throw conflict("La proveedora no tiene ese horario disponible");

  // La máquina se revisa SIEMPRE que el servicio la pida, cambie o no la
  // proveedora: en el horario nuevo la de antes puede estar tomada por otra
  // clienta. Se queda con la misma si está libre; si no, la primera
  // certificada y libre (primaria primero), igual que al crear un turno. Con
  // otra proveedora casi siempre cambia: cada una está certificada en las suyas.
  let machineId = appt.machineId ?? null;
  if (ctx.requiresMachine) {
    const candidatas = ctx.machinesByProvider.get(proveedoraId) ?? [];
    const estaLibre = (mid: string) => {
      const huecos = subtractAll(freeWindows, ctx.busyByMachine.get(mid) ?? []);
      return huecos.some((w) => requested.start >= w.start && requested.end <= w.end);
    };
    const laMisma =
      machineId && candidatas.includes(machineId) && estaLibre(machineId) ? machineId : null;
    const libre = laMisma ?? candidatas.find(estaLibre);
    if (!libre) throw conflict("No hay máquina disponible en ese horario");
    machineId = libre;
  }

  return db.transaction(async (tx) => {
    const clashes = await getOverlappingAppointments(
      tx,
      { providerId: proveedoraId },
      startDate,
      endDate,
    );
    const realClashes = clashes.filter((c) => c.id !== id);
    if (realClashes.length > 0) throw conflict("El horario acaba de ser tomado por otro turno");

    if (ctx.requiresMachine && machineId) {
      const machineClashes = await getOverlappingAppointments(tx, { machineId }, startDate, endDate);
      if (machineClashes.some((c) => c.id !== id)) {
        throw conflict("La máquina acaba de ser tomada por otro turno");
      }
    }

    // Antes del UPDATE, porque después la fecha vieja ya no existe en ningún
    // lado. Va en la misma transacción: o se mueve y queda registrado, o no
    // pasa ninguna de las dos cosas.
    const franja = { start: startDate, end: endDate, durationMinutes, providerId: proveedoraId };
    if (huboMovimiento(appt, franja)) {
      await recordReschedule(tx, filaDeReagendado(appt, franja, quien));
    }

    // Decidido arriba, antes de la transacción: una reserva de depilación
    // VIGENTE sigue siendo reserva con su mismo vencimiento; cualquier otro
    // camino queda `scheduled` y con la expiración limpia, y si era de
    // depilación ya pasó por la puerta. Para cualquier servicio que no sea
    // depilación esto no cambia nada: reagendar confirma, como siempre.
    const sigueSiendoReserva = esDepilacion && reservaVigente;

    return updateAppointment(tx, id, {
      appointmentStart:      startDate,
      appointmentEnd:        endDate,
      durationMinutes,
      status:                sigueSiendoReserva ? "reserved" : "scheduled",
      reservationExpiresAt:  sigueSiendoReserva ? appt.reservationExpiresAt : null,
      ...(cambiaProveedora ? { serviceProviderId: proveedoraId } : {}),
      ...(ctx.requiresMachine ? { machineId } : {}),
    });
  });
}

export async function computeProviderEarning(
  db: Db,
  appt: NonNullable<Awaited<ReturnType<typeof getAppointmentById>>>,
) {
  if (!appt.serviceProviderId || !appt.serviceId) return {};

  // ¿Este turno sale de una compra hecha con promo, y esa promo le fija un
  // pago a esta proveedora por este servicio? (1.53.0)
  //
  // Se entra por `appointment_id` y no por los campos del turno: así no
  // depende de qué columnas devuelva cada lectura de appointments.
  const [pago] = await db.execute<{ provider_payment: string }>(sql`
    select ps.provider_payment
      from customer_purchase_service cps
      join customer_purchase cp on cp.id = cps.customer_purchase_id
      join promotion_service ps on ps.promotion_id = cp.promotion_id
     where cps.appointment_id = ${appt.id}
       and ps.service_id = ${appt.serviceId}
       and ps.service_provider_id = ${appt.serviceProviderId}
     limit 1
  `);

  const agreement = await getActiveAgreement(db, appt.serviceProviderId, appt.serviceId);
  const svc =
    agreement?.paymentType === "percentage" ? await getServiceById(db, appt.serviceId) : null;

  return gananciaDelTurno(
    pago ? Number(pago.provider_payment) : null,
    agreement?.paymentType && agreement.rate != null
      ? { paymentType: agreement.paymentType, rate: Number(agreement.rate) }
      : null,
    appt.durationMinutes ?? 0,
    Number(svc?.unitPriceCash ?? 0),
  );
}
