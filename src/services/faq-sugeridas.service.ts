// Bella sugiere FAQs: anota la pregunta con su embedding. Nunca tira: corre en
// waitUntil después de enviar y un error sólo va al log.
import type { Db } from "../db/client";
import type { AppBindings } from "../env";
import { DEFAULT_OPENAI_MODEL, generateEmbedding, getActiveCredential } from "../lib/embedding";
import { anotarSugerencia, candidataDeBorradorEnviado } from "../repositories/faq-sugeridas.repo";

export async function sugerirFaq(db: Db, env: AppBindings, p: { pregunta: string; respuesta: string }) {
  try {
    const cred = await getActiveCredential(db, env.CREDENTIALS_ENCRYPTION_KEY, "openai").catch(() => null);
    const embed = cred
      ? (t: string) => generateEmbedding(t, cred.apiKey, "openai", cred.model || DEFAULT_OPENAI_MODEL)
      : undefined;
    await anotarSugerencia(db, p, embed);
  } catch (err) {
    console.error("[faq-sugeridas] no se pudo anotar la pregunta", err);
  }
}

/** Después de enviar un borrador: si una persona lo corrigió, la pregunta cuenta. */
export async function sugerirFaqDeBorrador(db: Db, env: AppBindings, draftId: string) {
  try {
    const candidata = await candidataDeBorradorEnviado(db, draftId);
    if (candidata) await sugerirFaq(db, env, candidata);
  } catch (err) {
    console.error("[faq-sugeridas] no se pudo revisar el borrador", err);
  }
}
