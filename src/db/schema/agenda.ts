import {
  boolean,
  date,
  decimal,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  time,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";


// Las tablas se crearon sin DEFAULTs en Postgres (ver migrations/1.0.0/init.sql),
// por eso id/created_at/updated_at se generan en runtime con $defaultFn.
const id = () => uuid("id").primaryKey().$defaultFn(() => crypto.randomUUID());
const createdAt = () => timestamp("created_at").$defaultFn(() => new Date());
const updatedAt = () =>
  timestamp("updated_at")
    .$defaultFn(() => new Date())
    .$onUpdate(() => new Date());

// `kind` dice a cuál de las cuatro preguntas responde esta categoría, porque
// las cuatro venían mezcladas en la misma tabla (migración 1.37.0):
//   area     → las pestañas de Administración
//   tecnica  → agrupa dentro de una pestaña (Botox, Mesoterapia, ...)
//   objetivo → lo consume el buscador de la web
//   maquina  → nombre de aparato; duplica `service_machine`, que quedó sin usar
// El default es 'tecnica' — es el eje más poblado, así que marcar los otros
// tres es la excepción.
export const categories = pgTable("categories", {
  id: id(),
  parentCategoryId: uuid("parent_category_id"),
  name: varchar("name", { length: 255 }),
  description: text("description"),
  /** El texto debajo del título en la web (1.68.0). `description` es una nota interna. */
  webDescription: text("web_description"),
  displayOrder: integer("display_order"),
  isActive: boolean("is_active"),
  kind: varchar("kind", { length: 12 }).notNull().default("tecnica"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const serviceCategory = pgTable("service_category", {
  serviceId: uuid("service_id"),
  categoryId: uuid("category_id"),
  createdAt: createdAt(),
});

export const service = pgTable("service", {
  id: id(),
  name: varchar("name", { length: 255 }),
  description: text("description"),
  code: varchar("code", { length: 50 }),
  unitPriceList: decimal("unit_price_list", { precision: 10, scale: 2 }),
  unitPriceCash: decimal("unit_price_cash", { precision: 10, scale: 2 }),
  unitType: varchar("unit_type", { length: 50 }),
  taxCategory: varchar("tax_category", { length: 50 }),
  requiresOperator: boolean("requires_operator"),
  requiresMachine: boolean("requires_machine"),
  estimatedDurationMinutes: integer("estimated_duration_minutes"),
  isActive: boolean("is_active"),
  isVisible: boolean("is_visible"),
  isFeatured: boolean("is_featured"),
  webImageR2Path: varchar("web_image_r2_path", { length: 500 }),
  webSortOrder: integer("web_sort_order"),
  benefits: text("benefits"),
  contraindications: text("contraindications"),
  specialAttentionNotes: text("special_attention_notes"),
  /** 1.56.0 — No se ofrece en ningún catálogo de venta. El servicio ancla de
   *  depilación es la única fila con `true`. Distinto de `isVisible`, que
   *  habla de la web. */
  noVendible: boolean("no_vendible"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const training = pgTable("training", {
  id: id(),
  name: varchar("name", { length: 255 }),
  description: text("description"),
  modality: varchar("modality", { length: 50 }), // in_person, online, hybrid
  location: varchar("location", { length: 255 }),
  totalSessions: integer("total_sessions"),
  durationPerSessionMinutes: integer("duration_per_session_minutes"),
  prerequisitesText: text("prerequisites_text"),
  maxParticipants: integer("max_participants"),
  includesCertification: boolean("includes_certification"),
  certificationTitle: varchar("certification_title", { length: 255 }),
  listPrice: decimal("list_price", { precision: 10, scale: 2 }),
  cashPrice: decimal("cash_price", { precision: 10, scale: 2 }),
  taxCategory: varchar("tax_category", { length: 50 }),
  isActive: boolean("is_active"),
  isVisible: boolean("is_visible"),
  isFeatured: boolean("is_featured"),
  webImageR2Path: varchar("web_image_r2_path", { length: 500 }),
  webSortOrder: integer("web_sort_order"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// Inscripciones de un cliente a una capacitación (TRAINING, profesionales).
// La tabla existe desde migrations/1.0.0/init.sql; se mapea acá porque el
// impacto de borrado de un cliente necesita contarlas — son historial de
// negocio y bloquean el hard-delete.
export const trainingEnrollments = pgTable("training_enrollments", {
  id: id(),
  trainingId: uuid("training_id"),
  customerId: uuid("customer_id"),
  enrolledDate: timestamp("enrolled_date"),
  status: varchar("status", { length: 50 }),
  completionDate: timestamp("completion_date"),
  amountPaid: decimal("amount_paid", { precision: 10, scale: 2 }),
  invoiceLineItemId: uuid("invoice_line_item_id"),
  notes: text("notes"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const serviceProviders = pgTable("service_providers", {
  id: id(),
  userId: uuid("user_id"),
  fullName: varchar("full_name", { length: 255 }),
  email: varchar("email", { length: 255 }),
  phone: varchar("phone", { length: 50 }),
  dni: varchar("dni", { length: 50 }),
  cuit: varchar("cuit", { length: 50 }),
  birthdate: date("birthdate"),
  address: varchar("address", { length: 255 }),
  postalCode: varchar("postal_code", { length: 20 }),
  specialties: text("specialties"),
  hireDate: date("hire_date"),
  endDate: date("end_date"),
  status: varchar("status", { length: 50 }),
  hourlyRate: decimal("hourly_rate", { precision: 10, scale: 2 }),
  cvUrl: text("cv_url"),
  notes: text("notes"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const serviceProviderService = pgTable("service_provider_service", {
  id: id(),
  serviceProviderId: uuid("service_provider_id"),
  serviceId: uuid("service_id"),
  paymentType: varchar("payment_type", { length: 50 }), // per_hour | percentage | fixed_per_service
  rate: decimal("rate", { precision: 10, scale: 2 }),
  validFrom: date("valid_from"),
  validUntil: date("valid_until"),
  isActive: boolean("is_active"),
  notes: text("notes"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const serviceProviderAvailability = pgTable(
  "service_provider_availability",
  {
    id: id(),
    serviceProviderId: uuid("service_provider_id"),
    dayOfWeek: integer("day_of_week"), // 0=domingo ... 6=sábado
    workStartTime: time("work_start_time"),
    workEndTime: time("work_end_time"),
    validFrom: date("valid_from"),
    validUntil: date("valid_until"),
    isActive: boolean("is_active"),
    notes: text("notes"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
);

export const providerSaturdaySchedule = pgTable("provider_saturday_schedule", {
  id: id(),
  serviceProviderId: uuid("service_provider_id"),
  saturdayDate: date("saturday_date"),
  isWorking: boolean("is_working"),
  workStartTime: time("work_start_time"),
  workEndTime: time("work_end_time"),
  notes: text("notes"),
  createdAt: createdAt(),
});

export const providerAvailabilityExceptions = pgTable(
  "provider_availability_exceptions",
  {
    id: id(),
    serviceProviderId: uuid("service_provider_id"),
    dateException: date("date_exception"),
    dateStart: date("date_start"),
    dateEnd: date("date_end"),
    timeOverrideStart: time("time_override_start"),
    timeOverrideEnd: time("time_override_end"),
    exceptionType: varchar("exception_type", { length: 50 }),
    reason: text("reason"),
    isWorking: boolean("is_working"),
    createdByUserId: uuid("created_by_user_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
);

// Tabla creada desde el día uno en migrations/1.0.0/init.sql (junto con sus FKs
// fk_provaudit_provider/fk_provaudit_user) pero nunca expuesta acá — nadie la
// escribía. reglas_negocio.md §3.4 exige auditar todo cambio de disponibilidad;
// esta pieza es la primera en escribirle. Tipos y nombres calcan init.sql
// exactamente (no se toca la columna real, no hace falta migración nueva).
export const providerAvailabilityAudit = pgTable("provider_availability_audit", {
  id: id(),
  serviceProviderId: uuid("service_provider_id"),
  changeType: varchar("change_type", { length: 50 }), // created | updated | deleted
  tableAffected: varchar("table_affected", { length: 100 }),
  recordIdChanged: uuid("record_id_changed"),
  oldValues: jsonb("old_values"),
  newValues: jsonb("new_values"),
  changedByUserId: uuid("changed_by_user_id"),
  changeReason: text("change_reason"),
  createdAt: createdAt(),
});

export const machines = pgTable("machines", {
  id: id(),
  name: varchar("name", { length: 255 }),
  description: text("description"),
  equipmentType: varchar("equipment_type", { length: 100 }),
  requiresOperator: boolean("requires_operator"),
  hourlyCost: decimal("hourly_cost", { precision: 10, scale: 2 }),
  status: varchar("status", { length: 50 }), // active | inactive | maintenance
  purchaseDate: date("purchase_date"),
  weightKg: decimal("weight_kg", { precision: 10, scale: 2 }),
  dimensions: varchar("dimensions", { length: 100 }),
  quantity: integer("quantity"),
  maintenanceCount: integer("maintenance_count"),
  lastMaintenanceAt: timestamp("last_maintenance_at"),
  maintenanceNotes: text("maintenance_notes"),
  supplierInfo: text("supplier_info"),
  warrantyCost: decimal("warranty_cost", { precision: 10, scale: 2 }),
  warrantyExpiry: timestamp("warranty_expiry"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const machineMaintenanceLogs = pgTable("machine_maintenance_logs", {
  id: id(),
  machineId: uuid("machine_id"),
  maintenanceDate: date("maintenance_date"),
  maintenanceType: varchar("maintenance_type", { length: 50 }), // preventive | corrective | repair
  description: text("description"),
  cost: decimal("cost", { precision: 10, scale: 2 }),
  performedBy: varchar("performed_by", { length: 255 }),
  notes: text("notes"),
  createdAt: createdAt(),
});

export const serviceMachine = pgTable("service_machine", {
  id: id(),
  serviceId: uuid("service_id"),
  machineId: uuid("machine_id"),
  notes: text("notes"),
  isPrimaryMachine: boolean("is_primary_machine"),
  createdAt: createdAt(),
});

/**
 * La receta de un servicio (1.43.0): qué insumos consume y cuánto de cada uno.
 *
 * `quantity` es decimal, no entero: media ampolla es media ampolla, y un insumo
 * medido en ml casi nunca se consume entero. Único por (service_id,
 * product_id) — dos filas del mismo par serían dos verdades sobre lo mismo.
 */
export const serviceProduct = pgTable("service_product", {
  id: id(),
  serviceId: uuid("service_id"),
  productId: uuid("product_id"),
  quantity: decimal("quantity", { precision: 10, scale: 3 }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const serviceProviderMachine = pgTable("service_provider_machine", {
  id: id(),
  serviceProviderId: uuid("service_provider_id"),
  machineId: uuid("machine_id"),
  certifiedDate: date("certified_date"),
  proficiencyLevel: varchar("proficiency_level", { length: 50 }),
  notes: text("notes"),
  createdAt: createdAt(),
});

export const appointments = pgTable("appointments", {
  id: id(),
  customerId: uuid("customer_id"),
  serviceProviderId: uuid("service_provider_id"),
  machineId: uuid("machine_id"),
  serviceId: uuid("service_id"),
  dealId: uuid("deal_id"),
  activityId: uuid("activity_id"), // For activity-based bookings (Pilates, Thermo Bike)
  trainingSessionId: uuid("training_session_id"), // Inscripción a un encuentro de capacitación (1.24.0)
  isTrial: boolean("is_trial").notNull().default(false), // Clase de prueba: no cuenta como cuota (1.59.0)
  appointmentStart: timestamp("appointment_start"),
  appointmentEnd: timestamp("appointment_end"),
  durationMinutes: integer("duration_minutes"),
  servicePrice: decimal("service_price", { precision: 10, scale: 2 }),
  status: varchar("status", { length: 50 }), // reserved | scheduled | completed | cancelled | no_show
  reservationExpiresAt: timestamp("reservation_expires_at"), // solo relevante en status='reserved'
  // Snapshots congelados al completar el turno (no se recalculan si cambia el acuerdo)
  providerPaymentType: varchar("provider_payment_type", { length: 50 }),
  providerRate: decimal("provider_rate", { precision: 10, scale: 2 }),
  providerEarning: decimal("provider_earning", { precision: 10, scale: 2 }),
  notes: text("notes"),
  /** 1.77.0 — Quién creó el turno. Bella usa BELLA_USER_ID; NULL en los demás. */
  createdByUserId: uuid("created_by_user_id"),
  /** 1.77.0 — La conversación de la que salió la reserva de Bella. */
  conversationId: uuid("conversation_id"),
  /** 1.77.0 — Bella creó la ficha para esta reserva. */
  customerCreatedByBella: boolean("customer_created_by_bella").notNull().default(false),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/**
 * Historial de reagendamientos (1.40.0). Append-only: una fila por movimiento.
 *
 * Antes de esta tabla, mover un turno pisaba `appointment_start` y la fecha
 * anterior se perdía. La fila vigente sigue siendo la de `appointments`; esto
 * es el rastro de cómo llegó ahí.
 */
export const appointmentReschedule = pgTable("appointment_reschedule", {
  id: id(),
  appointmentId: uuid("appointment_id"),
  previousStart: timestamp("previous_start"),
  previousEnd: timestamp("previous_end"),
  previousDurationMinutes: integer("previous_duration_minutes"),
  newStart: timestamp("new_start"),
  newEnd: timestamp("new_end"),
  newDurationMinutes: integer("new_duration_minutes"),
  reason: text("reason"),
  rescheduledByUserId: uuid("rescheduled_by_user_id"),
  previousProviderId: uuid("previous_provider_id"),
  newProviderId: uuid("new_provider_id"),
  createdAt: createdAt(),
});

/**
 * Lo que consumió cada turno (1.44.0).
 *
 * `service_product` dice lo que un servicio DEBERÍA consumir hoy y cambia
 * cuando se edita la receta. Esto dice lo que ese turno consumió, y no cambia
 * nunca. El único por (appointment_id, product_id) es además lo que impide
 * descontar dos veces el mismo turno.
 */
export const appointmentProductConsumption = pgTable("appointment_product_consumption", {
  id: id(),
  appointmentId: uuid("appointment_id"),
  productId: uuid("product_id"),
  quantity: decimal("quantity", { precision: 10, scale: 3 }),
  stockAfter: decimal("stock_after", { precision: 10, scale: 3 }),
  createdAt: createdAt(),
});

export const openHours = pgTable("open_hours", {
  id: id(),
  dayOfWeek: integer("day_of_week"), // 0=domingo ... 6=sábado
  openingTime: time("opening_time"),
  closingTime: time("closing_time"),
  isOpen: boolean("is_open"),
  notes: text("notes"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const promotions = pgTable("promotions", {
  id: id(),
  name: varchar("name", { length: 255 }),
  description: text("description"),
  promotionType: varchar("promotion_type", { length: 50 }),
  discountPercentage: decimal("discount_percentage", { precision: 5, scale: 2 }),
  discountAmount: decimal("discount_amount", { precision: 10, scale: 2 }),
  validFrom: date("valid_from"),
  validUntil: date("valid_until"),
  status: varchar("status", { length: 50 }), // active | inactive | expired
  isFeatured: boolean("is_featured"),
  /** Si la promo se publica en la página de Servicios (1.53.0). Destildada por
   *  defecto: publicar es una decisión, no un accidente. */
  isVisibleWeb: boolean("is_visible_web").notNull().default(false),
  usageLimit: integer("usage_limit"),
  notes: text("notes"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  /** §4.1 — Precio fijo del paquete entero. NULL en las promos de descuento. */
  precioDelPaquete: numeric("precio_del_paquete", { precision: 12, scale: 2 }),
  /** 1.61.0 — Cada cuántos días se sugiere la siguiente sesión. NULL = no cargado. */
  sessionIntervalDays: integer("session_interval_days"),
});

/**
 * Lo que Laura acordó pagarle a cada proveedora mientras el servicio está en
 * promo (1.53.0). Antes de 1.53.0 esta tabla era "los servicios de la promo";
 * ese rol pasó a `promotion_target`.
 */
export const promotionService = pgTable("promotion_service", {
  id: id(),
  promotionId: uuid("promotion_id"),
  serviceId: uuid("service_id").notNull(),
  serviceProviderId: uuid("service_provider_id").notNull(),
  providerPayment: decimal("provider_payment", { precision: 10, scale: 2 }).notNull(),
  notes: text("notes"),
  createdAt: createdAt(),
});

// Suscripciones mensuales a actividades — Migración 1.20.0 + corrección 1.21.2
// Referencia a ACTIVITIES (clases para clientes finales), no a TRAINING (capacitaciones profesionales)
export const trainingSubscriptions = pgTable("training_subscriptions", {
  id: id(),
  activityId: uuid("activity_id"),
  customerId: uuid("customer_id"),
  subscriptionStartDate: date("subscription_start_date"),
  subscriptionEndDate: date("subscription_end_date"),
  status: varchar("status", { length: 20 }), // active, paused, cancelled
  monthlyAmount: decimal("monthly_amount", { precision: 10, scale: 2 }),
  notes: text("notes"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// Historial de pagos mensuales — Auditoría de suscripciones
export const subscriptionBillingCycles = pgTable("subscription_billing_cycles", {
  id: id(),
  subscriptionId: uuid("subscription_id"), // Legacy; NULL para suscripciones a ACTIVITIES (ver training_subscription_id)
  trainingSubscriptionId: uuid("training_subscription_id"), // Migración 1.22.0 — FK a training_subscriptions
  billingMonth: varchar("billing_month", { length: 7 }), // YYYY-MM
  billingPeriodStart: date("billing_period_start"),
  billingPeriodEnd: date("billing_period_end"),
  isPaid: boolean("is_paid").default(false),
  paymentDate: timestamp("payment_date"),
  paymentMethod: varchar("payment_method", { length: 50 }),
  amountPaid: decimal("amount_paid", { precision: 10, scale: 2 }),
  /** Lo que se debe cobrar ese mes: monthly_amount × horarios elegidos (1.59.0).
   *  Los ciclos anteriores quedaron con amount_due = amount_paid. */
  amountDue: decimal("amount_due", { precision: 10, scale: 2 }),
  isOverdue: boolean("is_overdue").default(false),
  paymentReminderSentAt: timestamp("payment_reminder_sent_at"),
  invoiceLineItemId: uuid("invoice_line_item_id"),
  notes: text("notes"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// Horarios semanales que la alumna eligió para un mes (1.59.0). Se borran con el ciclo.
export const subscriptionMonthSchedules = pgTable(
  "subscription_month_schedules",
  {
    billingCycleId: uuid("billing_cycle_id").notNull(),
    activityScheduleId: uuid("activity_schedule_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.billingCycleId, t.activityScheduleId] })],
);

// Actividades recurrentes ofrecidas a clientes finales — Migración 1.21.0
// Diferenciadas de TRAINING (capacitaciones profesionales)
// activity_type: 'class' (Pilates) o 'machine' (Thermo Bike)
export const activities = pgTable("activities", {
  id: id(),
  name: varchar("name", { length: 255 }),
  description: text("description"),
  activityType: varchar("activity_type", { length: 50 }), // 'class' | 'machine'
  serviceProviderId: uuid("service_provider_id"), // Nullable for machine-based
  classesPerMonth: integer("classes_per_month").default(0), // Hard limit; 0 for machines
  monthlyBasePrice: decimal("monthly_base_price", { precision: 10, scale: 2 }),
  isActive: boolean("is_active").default(true),
  // Check "Publicar en la web" (1.64.0). Archivar (`isActive`) la saca también
  // de la agenda; esto sólo la saca de la web.
  isVisibleWeb: boolean("is_visible_web").notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// Horarios disponibles para actividades — Migración 1.21.0
// Soporta schedules recurrentes semanales con asignación opcional de máquina
export const activitySchedules = pgTable("activity_schedules", {
  id: id(),
  activityId: uuid("activity_id"),
  machineId: uuid("machine_id"), // Nullable; solo para machine-based activities
  dayOfWeek: integer("day_of_week"), // 0=Domingo, ..., 6=Sábado
  startTime: time("start_time"), // Hora LOCAL del negocio (ART) — ver src/lib/time.ts
  endTime: time("end_time"),
  validFrom: date("valid_from"),
  validUntil: date("valid_until"),
  // Cupo de ESTE horario (1.24.0). NULL = sin límite declarado.
  capacity: integer("capacity"),
  // Proveedora de ESTE horario (1.60.0). Reemplaza a activities.service_provider_id.
  serviceProviderId: uuid("service_provider_id"),
  isActive: boolean("is_active").default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// Sesiones fechadas de una capacitación — Migración 1.24.0
// TRAINING sabía cuántos encuentros tiene una capacitación (total_sessions) pero
// no CUÁNDO se dictan. A diferencia de activitySchedules (patrón semanal
// recurrente), acá cada fila es una fecha concreta: una capacitación es un
// evento fechado, no un patrón que se repite todas las semanas.
export const trainingSessions = pgTable("training_sessions", {
  id: id(),
  trainingId: uuid("training_id"),
  serviceProviderId: uuid("service_provider_id"),
  sessionNumber: integer("session_number").default(1),
  sessionDate: date("session_date"),
  startTime: time("start_time"), // Hora LOCAL del negocio (ART)
  endTime: time("end_time"),
  location: varchar("location", { length: 255 }),
  // NULL = se cae al training.max_participants del catálogo
  capacity: integer("capacity"),
  notes: text("notes"),
  isActive: boolean("is_active").default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// Asistencia a clases — Migración 1.21.0
// Registra cuáles clases asistió el cliente y decrementa cuota mensual
export const activityAttendance = pgTable("activity_attendance", {
  id: id(),
  subscriptionId: uuid("subscription_id"),
  activityId: uuid("activity_id"),
  classDate: date("class_date"),
  attended: boolean("attended").default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// ── Combos (Migración 1.30.0) ───────────────────────────────────────────────
// Paquete de sesiones que la clienta compra y consume. NO es una promo: la
// promo caduca, el combo se consume. La compra y el consumo son fases 2 y 3.
export const combos = pgTable("combos", {
  id: id(),
  name: varchar("name", { length: 200 }),
  description: text("description"),
  priceType: varchar("price_type", { length: 20 }), // 'fixed' | 'percentage'
  fixedPrice: decimal("fixed_price", { precision: 10, scale: 2 }),
  discountPercentage: decimal("discount_percentage", { precision: 5, scale: 2 }),
  /** 1.66.0 — Vigencia en semanas. CHECK > 0. */
  validityWeeks: integer("validity_weeks"),
  /** 1.73.0 — La última sesión del pack es un retoque y no se cobra. Sólo packs (CHECK). */
  lastSessionIsTouchup: boolean("last_session_is_touchup").notNull().default(false),
  /** 1.66.0 — Precio fijo en efectivo. NULL = no cargado. */
  fixedPriceCash: decimal("fixed_price_cash", { precision: 10, scale: 2 }),
  /** 1.61.0 — Cada cuántos días se sugiere la siguiente sesión. NULL = no cargado. */
  sessionIntervalDays: integer("session_interval_days"),
  isActive: boolean("is_active"),
  isVisibleWeb: boolean("is_visible_web"),
  displayOrder: integer("display_order"),
  // ── Área, tipo y repetición (migración 1.50.0) ──────────────────────────
  // El área se ELIGE al crear, no se deduce de los servicios: un combo vive en
  // una sola, y combinar entre áreas es trabajo de PROMOS.
  areaCategoryId: uuid("area_category_id"),
  // 'combo' (varios servicios, una sesión de cada uno) | 'pack' (repetición).
  kind: varchar("kind", { length: 10 }),
  // Un pack que repite un COMBO apunta acá; uno que repite un SERVICIO suelto
  // lo deja en NULL y lleva su único renglón en `combo_service`.
  packOfComboId: uuid("pack_of_combo_id"),
  // Cuántas veces se repite. Obligatorio si kind='pack', prohibido si 'combo'.
  packSessions: integer("pack_sessions"),
  // Descuento propio del pack. Van de a DOS o ninguno: NULL = "usá la política
  // del área" (`area_pack_policy`), igual que hace `depilation_combo` con
  // `depilation_pricing_config`.
  packDiscountPercentage: integer("pack_discount_percentage"),
  packRoundingBase: integer("pack_rounding_base"),
  // true = los servicios se hacen en la MISMA visita (mismo día, no
  // necesariamente pegados). Default false por decisión de Pia: si quien carga
  // el combo se olvida del check, que quede la opción MÁS libre de agendar.
  // Sólo tiene sentido en kind='combo'; un pack lo hereda del combo que apunta.
  servicesTogether: boolean("services_together"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/**
 * El tarifario de packs de cada área (migración 1.50.0).
 *
 * Mismo trío que `depilation_pricing_config`, una fila por área. Es la política
 * por defecto: un pack que no la siga lleva su propio descuento en `combos`.
 * `politicaDePack()` de `pack-pricing.ts` consume esta forma tal cual.
 *
 * Depilación no tiene fila acá: usa su propia config.
 */
export const areaPackPolicy = pgTable("area_pack_policy", {
  id: id(),
  areaCategoryId: uuid("area_category_id"),
  packSessions: integer("pack_sessions"),
  packDiscountPercentage: integer("pack_discount_percentage"),
  packRoundingBase: integer("pack_rounding_base"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const comboService = pgTable("combo_service", {
  id: id(),
  comboId: uuid("combo_id"),
  serviceId: uuid("service_id"),
  sessionsIncluded: integer("sessions_included"),
  // Congelado al guardar desde service.unit_price_list. Si se leyera el precio
  // vivo, subirle el precio a un servicio cambiaría retroactivamente lo que
  // muestran todos los combos que lo incluyen.
  servicePrice: decimal("service_price", { precision: 10, scale: 2 }),
  /** 1.66.0 — Efectivo del renglón, congelado igual que `servicePrice`. */
  servicePriceCash: decimal("service_price_cash", { precision: 10, scale: 2 }),
  createdAt: createdAt(),
});

// ── Ajuste de precios en bloque (migración 1.65.0) ──────────────────────────
// Una fila por ajuste aplicado + una por servicio tocado, con antes/después.
// `category_id` sin FK a propósito: si se borra la categoría, el historial queda.
export const priceAdjustments = pgTable("price_adjustments", {
  id: uuid("id").primaryKey().defaultRandom(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  userId: text("user_id"),
  userEmail: text("user_email"),
  categoryId: uuid("category_id"),
  direction: varchar("direction", { length: 10 }),
  mode: varchar("mode", { length: 12 }).notNull(),
  value: numeric("value", { precision: 12, scale: 2 }),
  rounding: integer("rounding"),
  servicesCount: integer("services_count").notNull(),
});

export const priceAdjustmentItems = pgTable("price_adjustment_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  adjustmentId: uuid("adjustment_id")
    .notNull()
    .references(() => priceAdjustments.id, { onDelete: "cascade" }),
  serviceId: uuid("service_id").notNull(),
  listBefore: numeric("list_before", { precision: 10, scale: 2 }),
  listAfter: numeric("list_after", { precision: 10, scale: 2 }),
  cashBefore: numeric("cash_before", { precision: 10, scale: 2 }),
  cashAfter: numeric("cash_after", { precision: 10, scale: 2 }),
});
