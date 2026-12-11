/** WhatsApp manda audios, fotos, etc. El CRM todavía no los muestra, pero
 *  tienen que verse en el hilo: si no, parece que la clienta no escribió. */
const AVISOS: Record<string, string> = {
  audio: "🎤 Mandó un audio",
  image: "📷 Mandó una foto",
  video: "🎬 Mandó un video",
  document: "📄 Mandó un archivo",
  sticker: "🙂 Mandó un sticker",
  location: "📍 Mandó una ubicación",
  contacts: "👤 Mandó un contacto",
};
const COLA = " (el CRM todavía no lo puede mostrar)";

/** Texto para guardar en el hilo, o null si ese tipo no es un adjunto
 *  (reacciones, avisos del sistema, etc.). */
export function avisoDeAdjunto(tipo: string, epigrafe?: string): string | null {
  const aviso = AVISOS[tipo];
  if (!aviso) return null;
  return `${aviso}${COLA}${epigrafe?.trim() ? `: ${epigrafe.trim()}` : ""}`;
}

export function esAdjunto(contenido: string): boolean {
  return Object.values(AVISOS).some((a) => contenido.startsWith(a + COLA));
}
