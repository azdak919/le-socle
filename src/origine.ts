/**
 * Requête d'écriture qui porte la session mais vient d'une autre origine.
 *
 * Le cookie de session est en SameSite=Lax : un autre *site* ne l'envoie pas,
 * mais un sous-domaine du même site (kiosque.exemple.ca → socle.exemple.ca)
 * l'envoie. Aucune page légitime n'écrit dans le Socle depuis une autre
 * origine avec la session : on refuse.
 */
const SURES = new Set(["GET", "HEAD", "OPTIONS"]);

function publicHost(origin: string | undefined): string | undefined {
  if (!origin) return undefined;
  try { return new URL(origin).host; } catch { return undefined; }
}

export function sessionHorsOrigine(
  method: string,
  headers: Record<string, string | undefined>,
  publicOrigin: string | undefined = process.env.SOCLE_PUBLIC_ORIGIN,
): boolean {
  if (SURES.has(method.toUpperCase())) return false;
  if (!/(?:^|;\s*)socle_session=[^;]/.test(headers.cookie ?? "")) return false;
  // Les navigateurs récents disent eux-mêmes d'où vient la requête.
  const site = (headers["sec-fetch-site"] ?? "").toLowerCase();
  if (site) return site === "cross-site" || site === "same-site";
  // Sinon : l'en-tête Origin doit être l'hôte servi ou l'origine publique.
  const origin = headers.origin;
  if (!origin) return false;
  if (origin === "null") return true;
  let host: string;
  try { host = new URL(origin).host.toLowerCase(); } catch { return true; }
  const permis = [headers["x-forwarded-host"], headers.host, publicHost(publicOrigin)]
    .map((v) => (v ?? "").split(",")[0].trim().toLowerCase())
    .filter(Boolean);
  return permis.length > 0 && !permis.includes(host);
}
