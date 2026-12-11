// El saludo de Bella. Lo arma el código, no la IA: sale siempre igual y el
// nombre de la clienta no viaja a OpenAI.
//
// En las fichas el nombre viene casi siempre como "Apellido Nombre", pero
// también al revés o con lo que la clienta puso en WhatsApp. Por eso se busca
// un nombre de pila conocido; si no hay, se saluda sin nombre, que es mejor
// que decirle "Hola Gonzalez".

/** Los más comunes entre las clientas, sin acentos. Agregar acá el que falte. */
const NOMBRES = new Set(
  `abelimar abigail abril adelinda adrian adriana agostina agus agustin agustina ailen ailin alan alberto aldana
  alejandra alejandro alexis alfredo alicia alma amanda amelia ana anabel anabella anahi analia andrea
  andres andy angel angela angeles angelica antonela antonella antonia araceli ariana ariel ayelen
  aylen azul barbara bautista beatriz belen benjamin betina bianca blanca brenda brisa cami camila
  candela candelaria carina carla carlos carmen caro carola carolina catalina caty cecilia celeste
  celia celina cesar chiara cintia clara claudia claudio constanza cristian cristina cynthia daiana
  damaris damian dana daniel daniela dario david debora delfina delia denise diana diego dora edith
  eduardo elena eliana elisa elisabet elizabet elizabeth elsa emanuel emilia emma emmanuel enrique
  erica erika estefania estela ester esther euge eugenia eva evangelina evelyn ezequiel fabian fabiana
  facundo fatima federico fernanda fernando fiorella flavia flor florencia francisca francisco gabi
  gabriel gabriela gaby gaston georgina geraldine german gimena gisela gisele gisella giselle giuliana
  gladys gloria gonzalo graciela griselda guadalupe guillermina guillermo gustavo hernan hugo iara
  ignacio ines ingrid irene iris irma isabel isabella itati ivan ivana jacqueline jaqueline javier
  jazmin jennifer jeremias jesica jimena joana joaquin johana johanna jonatan jorge jorgelina jose
  josefina juan juana judith juli julia julian juliana julieta julio karen karina kevin kiara lara lau
  laura lautaro leila leonardo leonel leticia lidia lilian liliana lola lorena lourdes lu luana luca
  lucas lucia luciana lucila ludmila luis luisa luz mabel macarena magali magdalena maia maira majo
  malena malvina manuel manuela mara marcela margarita mari maria mariana marianela mariano maribel
  mariel mariela marina maris marisa marisol marta martina mateo matias mauricio mauro maximiliano
  mayra melanie melany meli melina melisa mercedes mia mica micaela milagros milena miriam mirna mirta
  mirtha monica morena myriam myrian nadia nahir nair nancy natacha natalia nati naty nazarena nelida
  nicolas nicole nilda noelia noemi nora norberto norma olga omar oriana oscar pablo paloma pamela
  paola pato patricia paula pedro perla pia pilar priscila raquel rebeca renata ricardo rita ro
  roberto rocio romi romina rosa rosana rosario roxana sabrina samanta sandra santiago sara sasha
  sebastian selene serena sergio sheyla silvana silvia silvina sofi sofia sol solange sole soledad
  sonia stella susana tamara tania tatiana teresa thiago tomas uma vale valentin valentina valeria
  vanesa vanessa vanina vero veronica victor victoria virginia viviana walter ximena xoana yamila
  yanet yanina yasmin yesica yolanda zahira zoe zulema zulma alejo ariadna brian dalila elba elisabeth jessica joel lila lucrecia luciano marcos melody mirian nahuel paulina stephanie teresita tiziana vicente vilma violeta`.split(/\s+/),
);

/** Sirven sólo si no hay otro: "Franco María" es María. */
const TAMBIEN_APELLIDOS = new Set(
  `martin rodrigo leandro marcelo miguel antonio ruben trinidad ruth dolores lujan haydee franco paz
  luna cruz`.split(/\s+/),
);

const sinAcentos = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

export function nombreDePila(nombreCompleto: string | null | undefined): string | null {
  const palabras = (nombreCompleto ?? "").match(/\p{L}+/gu) ?? [];
  const elegida =
    palabras.find((p) => NOMBRES.has(sinAcentos(p))) ??
    palabras.find((p) => TAMBIEN_APELLIDOS.has(sinAcentos(p)));
  return elegida ? elegida[0]!.toUpperCase() + elegida.slice(1).toLowerCase() : null;
}

const diaEnArgentina = (d: Date) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(d);

/** Se saluda una vez por día: si hoy ya le escribió alguien del equipo, no.
 *  Las respuestas automáticas no cuentan como saludo. */
export function hayQueSaludar(
  mensajes: { senderType: string | null; origin: string | null; createdAt: Date | null }[],
  ahora: Date,
): boolean {
  const hoy = diaEnArgentina(ahora);
  return !mensajes.some(
    (m) =>
      m.senderType !== "contact" &&
      (m.origin ?? "persona") !== "regla" &&
      m.origin !== "fuera_de_horario" &&
      m.createdAt !== null &&
      diaEnArgentina(m.createdAt) === hoy,
  );
}

const SALUDO_DE_LA_IA =
  /^\s*¡?\s*(hola|buenas|buen d[ií]a|buenos d[ií]as|buenas tardes|buenas noches)\s*[!.,]+\s*(¿\s*c[oó]mo est[aá]s\s*\?+\s*)?/iu;

export function conSaludo(texto: string, nombre: string | null): string {
  const resto = texto.replace(SALUDO_DE_LA_IA, "").trim();
  const cuerpo = resto ? resto.replace(/^([¡¿]?)(\p{Ll})/u, (_, s: string, l: string) => s + l.toUpperCase()) : "";
  return `¡Hola${nombre ? ` ${nombre}` : ""}! ¿Cómo estás?${cuerpo ? `\n${cuerpo}` : ""}`;
}
