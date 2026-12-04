/**
 * Vitrine (socle.le-radar.ca, GitHub Pages) : Pages n'envoie aucun en-tête
 * de sécurité, la page porte donc sa CSP. Page statique : aucun script.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

test("vitrine : CSP sans script, ressources locales seulement", () => {
  const html = readFileSync(join(import.meta.dirname, "..", "site", "index.html"), "utf8");
  const csp = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/)?.[1];
  assert.ok(csp, "CSP absente");
  assert.match(csp, /script-src 'none'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /base-uri 'self'/);
  assert.doesNotMatch(html, /<script\b/, "un script ajouté exige de revoir la CSP");
  for (const m of html.matchAll(/(?:src|href)="(https?:[^"]+)"/g)) {
    assert.doesNotMatch(html.slice(Math.max(0, m.index - 80), m.index), /<(?:img|link|script|iframe)\b[^>]*$/, `ressource externe chargée : ${m[1]}`);
  }
});
