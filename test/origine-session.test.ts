/**
 * Écriture avec la session depuis une autre origine : refusée (TS et PHP).
 * SameSite=Lax laisse passer le cookie entre sous-domaines du même site.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";

import { defaultConfig } from "../src/config.ts";
import { sessionHorsOrigine } from "../src/origine.ts";
import { createSocleServer } from "../src/server.ts";
import { REPO, skipPhp } from "./extensions-outils.ts";

const COOKIE = "socle_session=abc";
const CAS: Array<[string, string, Record<string, string>, string | undefined, boolean]> = [
  ["GET sans risque", "GET", { cookie: COOKIE, "sec-fetch-site": "cross-site" }, undefined, false],
  ["POST sans session", "POST", { "sec-fetch-site": "cross-site" }, undefined, false],
  ["POST même origine", "POST", { cookie: COOKIE, "sec-fetch-site": "same-origin" }, undefined, false],
  ["POST saisi à la main", "POST", { cookie: COOKIE, "sec-fetch-site": "none" }, undefined, false],
  ["POST autre site", "POST", { cookie: COOKIE, "sec-fetch-site": "cross-site" }, undefined, true],
  ["POST sous-domaine", "POST", { cookie: COOKIE, "sec-fetch-site": "same-site" }, undefined, true],
  ["vieux navigateur, Origin = Host", "POST", { cookie: COOKIE, origin: "https://socle.exemple.ca", host: "socle.exemple.ca" }, undefined, false],
  ["vieux navigateur, Origin étrangère", "POST", { cookie: COOKIE, origin: "https://kiosque.exemple.ca", host: "socle.exemple.ca" }, undefined, true],
  ["derrière un mandataire, origine publique", "POST", { cookie: COOKIE, origin: "https://socle.exemple.ca", host: "127.0.0.1:8787" }, "https://socle.exemple.ca", false],
  ["Origin null", "POST", { cookie: COOKIE, origin: "null", host: "socle.exemple.ca" }, undefined, true],
  ["sans Origin ni Sec-Fetch-Site (outil en ligne de commande)", "DELETE", { cookie: COOKIE, host: "socle.exemple.ca" }, undefined, false],
];

test("sessionHorsOrigine : règle", () => {
  for (const [nom, method, headers, publicOrigin, attendu] of CAS) {
    assert.equal(sessionHorsOrigine(method, headers, publicOrigin), attendu, nom);
  }
});

test("serveur Node : 403 avant toute autre logique", async () => {
  const server = createSocleServer(defaultConfig());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  try {
    const refus = await fetch(`http://127.0.0.1:${port}/v1/auth/deconnexion`, {
      method: "POST", headers: { cookie: COOKIE, origin: "https://ailleurs.example", "sec-fetch-site": "cross-site" },
    });
    assert.equal(refus.status, 403);
    assert.equal(await refus.text(), "origine refusée");
    const ok = await fetch(`http://127.0.0.1:${port}/v1/auth/deconnexion`, {
      method: "POST", headers: { cookie: COOKIE, "sec-fetch-site": "same-origin" },
    });
    assert.notEqual(ok.status, 403);
  } finally {
    server.close();
  }
});

test("PHP : même règle que TS", { skip: skipPhp }, () => {
  const php = `require ${JSON.stringify(join(REPO, "php/src/lib.php"))}; require_once ${JSON.stringify(join(REPO, "php/src/auth.php"))};
$cas = json_decode(stream_get_contents(STDIN), true); $out = [];
foreach ($cas as $c) {
  if ($c[3] !== null) putenv('SOCLE_PUBLIC_ORIGIN=' . $c[3]); else putenv('SOCLE_PUBLIC_ORIGIN');
  $server = [];
  foreach ($c[2] as $k => $v) $server['HTTP_' . strtoupper(str_replace('-', '_', $k))] = $v;
  $out[] = socle_session_hors_origine($c[1], $server);
}
echo json_encode($out);`;
  const run = spawnSync("php", ["-r", php], { input: JSON.stringify(CAS.map((c) => [c[0], c[1], c[2], c[3] ?? null])), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), CAS.map((c) => c[4]));
});
