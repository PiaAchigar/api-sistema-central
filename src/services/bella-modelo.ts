import { mapearErrorOpenAI, OpenAIError } from "../lib/openai-errors";

/** Lo único que Bella sabe del proveedor de IA. Cambiarlo es escribir otra
 *  función con esta firma. */
export type Herramienta = {
  nombre: string;
  descripcion: string;
  /** JSON Schema estricto de los argumentos. */
  parametros: Record<string, unknown>;
  ejecutar: (args: Record<string, unknown>) => Promise<unknown>;
};

export type MensajeDeChat = { de: "clienta" | "equipo"; texto: string };

export type RespuestaDeBella = {
  accion: "responder" | "derivar" | "nada";
  respuesta: string;
  motivo: string;
  servicios_citados: string[];
  /** Derivó porque no tenía el dato: cuenta para sugerir FAQs. */
  falta_dato?: boolean;
};

export type PedidoAlModelo = {
  instrucciones: string;
  mensajes: MensajeDeChat[];
  /** Última indicación, después del historial. */
  cierre: string;
  herramientas: Herramienta[];
  signal: AbortSignal;
};

export type ResultadoDelModelo = {
  respuesta: RespuestaDeBella;
  inputTokens: number;
  outputTokens: number;
};

export type ModeloDeChat = (pedido: PedidoAlModelo) => Promise<ResultadoDelModelo>;

const ESQUEMA = {
  type: "object",
  additionalProperties: false,
  required: ["accion", "respuesta", "motivo", "servicios_citados", "falta_dato"],
  properties: {
    accion: { type: "string", enum: ["responder", "derivar", "nada"] },
    respuesta: { type: "string", description: "El mensaje para la clienta. Vacío si no hay." },
    motivo: { type: "string", description: "Si derivás, por qué, en una frase corta para el equipo. Si no, vacío." },
    servicios_citados: { type: "array", items: { type: "string" }, description: "id de los servicios que nombrás" },
    falta_dato: { type: "boolean", description: "true sólo si derivás porque no tenés el dato o no encontrás el servicio. false por salud, quejas, pagos, turnos o si pide una persona." },
  },
};

/** Buscar el servicio, ver los turnos y corregir un dato si hizo falta. */
const RONDAS_DE_CONSULTA = 3;

type Item = { type: string; name?: string; arguments?: string; call_id?: string; content?: { type: string; text?: string }[] };
type RespuestaHttp = {
  status?: string;
  output?: Item[];
  usage?: { input_tokens?: number; output_tokens?: number };
};

/** OpenAI, Responses API. `store: false`: no guarda la conversación. */
export function modeloOpenAI(apiKey: string, model: string): ModeloDeChat {
  return async ({ instrucciones, mensajes, cierre, herramientas, signal }) => {
    const input: unknown[] = [
      ...mensajes.map((m) => ({ role: m.de === "clienta" ? "user" : "assistant", content: m.texto })),
      { role: "developer", content: cierre },
    ];
    let inputTokens = 0;
    let outputTokens = 0;

    for (let ronda = 0; ; ronda++) {
      const res = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        signal,
        body: JSON.stringify({
          model,
          instructions: instrucciones,
          input,
          store: false,
          include: ["reasoning.encrypted_content"],
          reasoning: { effort: "low" },
          max_output_tokens: 2000,
          text: { format: { type: "json_schema", name: "respuesta_de_bella", strict: true, schema: ESQUEMA } },
          tools: herramientas.map((h) => ({
            type: "function",
            name: h.nombre,
            description: h.descripcion,
            parameters: h.parametros,
            strict: true,
          })),
          // En la última vuelta ya no puede consultar: tiene que contestar.
          tool_choice: ronda >= RONDAS_DE_CONSULTA ? "none" : "auto",
        }),
      });
      if (!res.ok) {
        const info = mapearErrorOpenAI(res.status, await res.json().catch(() => null));
        throw new OpenAIError(info.mensaje, info.codigo);
      }
      const data = (await res.json()) as RespuestaHttp;
      inputTokens += data.usage?.input_tokens ?? 0;
      outputTokens += data.usage?.output_tokens ?? 0;

      const salida = data.output ?? [];
      const llamadas = salida.filter((i) => i.type === "function_call");
      if (llamadas.length === 0) {
        const texto = salida
          .filter((i) => i.type === "message")
          .flatMap((i) => i.content ?? [])
          .filter((c) => c.type === "output_text")
          .map((c) => c.text ?? "")
          .join("");
        if (data.status !== "completed" || !texto) throw new Error("La IA no completó la respuesta");
        return { respuesta: JSON.parse(texto) as RespuestaDeBella, inputTokens, outputTokens };
      }

      input.push(...salida);
      for (const ll of llamadas) {
        const h = herramientas.find((x) => x.nombre === ll.name);
        const resultado = h
          ? await h.ejecutar(JSON.parse(ll.arguments || "{}") as Record<string, unknown>)
          : { error: "No existe esa función" };
        input.push({ type: "function_call_output", call_id: ll.call_id, output: JSON.stringify(resultado) });
      }
    }
  };
}
