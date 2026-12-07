/**
 * Identifiants et connexion : forme canonique du courriel (NFKC, minuscules, ASCII, aucun séparateur de
 * destinataires), limites par adresse IP, lien de connexion, code d'installation, changement de mot de
 * passe, mot de passe en NFC. TS et PHP d'accord.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { pbkdf2Sync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { AdminDeps } from "../src/admin.ts";
import { handleAuth } from "../src/auth-http.ts";
import { hashPassword, normalizeEmail, verifyPassword } from "../src/auth.ts";
import { defaultConfig } from "../src/config.ts";
import { openSqliteMemory } from "../src/sqlite.ts";
import { codeDepuisMagasin } from "./code-installation.ts";
import { REPO, skipPhp } from "./extensions-outils.ts";

const JSON_HEADERS = { "content-type": "application/json" };
const PASSWORD = "phrase-de-passe-solide";

// [saisie, forme canonique attendue ou null si refusée]
const COURRIELS: Array<[string, string | null]> = [
  ["Ada@Journal.TEST", "ada@journal.test"],
  ["  ada@journal.test  ", "ada@journal.test"],
  ["o'brien+presse@cegep.exemple.ca", "o'brien+presse@cegep.exemple.ca"],
  ["prenom.nom@sous.domaine.exemple.ca", "prenom.nom@sous.domaine.exemple.ca"],
  ["аda@journal.test", null], // « а » cyrillique
  ["ada@jоurnal.test", null], // « о » cyrillique dans le domaine
  ["adα@journal.test", null], // alpha grec
  ["ada\u200b@journal.test", null], // espace de largeur nulle
  ["ada@journal.test\u200b", null],
  ["ad\u2060a@journal.test", null],
  ["ada\u202e@journal.test", null],
  ["ada@journal.test\u0301", null], // marque combinante
  ["ada@jour\u00adnal.test", null], // trait d’union conditionnel
  ["ada@journal.test,pirate@exemple.ca", null],
  ["ada@journal.test;pirate@exemple.ca", null],
  ["<ada@journal.test>", null],
  ["ada@journal.test>", null],
  ["\"ada\"@journal.test", null],
  ["ada(commentaire)@journal.test", null],
  ["ada@[127.0.0.1]", null],
  ["ada\n@journal.test", null],
  ["ada@journal.test\r\nRCPT TO:<x@y.ca>", null],
  ["ada\u0000@journal.test", null],
  ["ada@@journal.test", null],
  ["ada@journal", null],
  ["éloïse@journal.test", null],
  [`${"a".repeat(190)}@journal.test`, null],
];

test("courriel : forme canonique stricte, ni invisible, ni séparateur de destinataires, ni homoglyphe", () => {
  for (const [saisi, attendu] of COURRIELS) {
    assert.equal(normalizeEmail(saisi), attendu, JSON.stringify(saisi));
  }
  assert.equal(normalizeEmail(42), null);
  assert.equal(normalizeEmail("a".repeat(5000)), null);
});

test("courriel : pleine chasse, signe Kelvin et ligatures se replient sur la lettre de base (Node)", () => {
  assert.equal(normalizeEmail("ＡＤＡ＠journal.test"), "ada@journal.test");
  assert.equal(normalizeEmail("\u212Aate@journal.test"), "kate@journal.test");
  assert.equal(normalizeEmail("ﬁlip@journal.test"), "filip@journal.test");
  assert.equal(normalizeEmail("ada@journal.test\u00a0"), "ada@journal.test");
});

test("courriel : PHP applique la même règle (sans intl, le non-ASCII est refusé tel quel)", { skip: skipPhp }, () => {
  const php = `require ${JSON.stringify(join(REPO, "php/src/lib.php"))}; require_once ${JSON.stringify(join(REPO, "php/src/auth.php"))};
$cas = json_decode(stream_get_contents(STDIN), true); $out = [];
foreach ($cas as $c) $out[] = socle_normalize_email($c);
echo json_encode($out);`;
  const run = spawnSync("php", ["-r", php], { input: JSON.stringify(COURRIELS.map((c) => c[0])), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), COURRIELS.map((c) => c[1]));
});

async function setup(mode: "motdepasse" | "magic" = "motdepasse") {
  const store = openSqliteMemory();
  await store.migrate(["auth"]);
  const config = defaultConfig();
  config.modules.auth = true;
  const at = { current: new Date("2026-11-18T15:00:00.000Z") };
  const sent: Array<{ to: string }> = [];
  const deps: AdminDeps = {
    store,
    now: () => at.current,
    backupDir: mkdtempSync(join(tmpdir(), "socle-ident-")),
    release: () => null,
    version: () => "0.0.0",
    setVersion: async () => {},
    auth: {
      mode,
      mailer: async (to) => { sent.push({ to }); },
      smtpConfigured: async () => true,
    },
  };
  const call = (method: string, path: string, body?: unknown, cookie?: string, ip?: string) =>
    handleAuth(method, path, config, deps, new TextEncoder().encode(body === undefined ? "" : JSON.stringify(body)), { ...JSON_HEADERS, cookie }, { ip });
  return { store, call, at, sent };
}

function cookieOf(headers: Record<string, string>): string {
  return String(headers["set-cookie"] ?? "").split(";")[0];
}

async function installer(env: Awaited<ReturnType<typeof setup>>, email = "admin@journal.test") {
  await env.call("GET", "/v1/auth/etat");
  const code = await codeDepuisMagasin(env.store);
  const resultat = await env.call("POST", "/v1/auth/installation", { email, password: PASSWORD, code });
  assert.equal(resultat.status, 204);
  return cookieOf(resultat.headers);
}

test("connexion : au plus 30 refus par adresse IP, même avec des courriels tirés au hasard ; le bon mot de passe ne passe plus", async () => {
  const env = await setup();
  await installer(env);
  for (let i = 0; i < 30; i += 1) {
    const refus = await env.call("POST", "/v1/auth/motdepasse", { email: `inconnu${i}@journal.test`, password: "mauvais-mot-de-passe" }, undefined, "203.0.113.7");
    assert.equal(refus.status, 401, `essai ${i}`);
  }
  const bloque = await env.call("POST", "/v1/auth/motdepasse", { email: "admin@journal.test", password: PASSWORD }, undefined, "203.0.113.7");
  assert.equal(bloque.status, 429);
  // Une autre adresse n’est pas touchée.
  const autre = await env.call("POST", "/v1/auth/motdepasse", { email: "admin@journal.test", password: PASSWORD }, undefined, "203.0.113.8");
  assert.equal(autre.status, 204);
  // Le quart d’heure passé, l’adresse est libérée.
  env.at.current = new Date(env.at.current.getTime() + 16 * 60 * 1000);
  const libre = await env.call("POST", "/v1/auth/motdepasse", { email: "admin@journal.test", password: PASSWORD }, undefined, "203.0.113.7");
  assert.equal(libre.status, 204);
});

test("connexion : l’adresse du mandataire local n’est jamais comptée (elle serait commune à tous)", async () => {
  const env = await setup();
  await installer(env);
  for (const ip of ["127.0.0.1", "::1", "::ffff:127.0.0.1", undefined]) {
    for (let i = 0; i < 35; i += 1) {
      const refus = await env.call("POST", "/v1/auth/motdepasse", { email: `x${i}@journal.test`, password: "mauvais-mot-de-passe" }, undefined, ip);
      assert.equal(refus.status, 401);
    }
  }
  const bon = await env.call("POST", "/v1/auth/motdepasse", { email: "admin@journal.test", password: PASSWORD }, undefined, "127.0.0.1");
  assert.equal(bon.status, 204);
});

test("lien de connexion : 5 envois par courriel et 20 par adresse IP, pareil pour un compte connu ou inconnu", async () => {
  const env = await setup("magic");
  const statuts: number[] = [];
  for (let i = 0; i < 6; i += 1) {
    statuts.push((await env.call("POST", "/v1/auth/lien", { email: "Ada@journal.test" }, undefined, "203.0.113.9")).status);
  }
  assert.deepEqual(statuts, [202, 202, 202, 202, 202, 429]);
  assert.equal(env.sent.length, 5);
  // La même adresse de courriel écrite autrement est le même compte : pas de contournement.
  assert.equal((await env.call("POST", "/v1/auth/lien", { email: "ＡＤＡ@journal.test" }, undefined, "203.0.113.10")).status, 429);

  const parIp: number[] = [];
  for (let i = 0; i < 21; i += 1) {
    parIp.push((await env.call("POST", "/v1/auth/lien", { email: `membre${i}@journal.test` }, undefined, "203.0.113.20")).status);
  }
  assert.deepEqual(parIp.slice(0, 20), Array(20).fill(202));
  assert.equal(parIp[20], 429);
  // Le local n’est pas limité par adresse (mais l’est par courriel).
  for (let i = 0; i < 25; i += 1) {
    assert.equal((await env.call("POST", "/v1/auth/lien", { email: `local${i}@journal.test` }, undefined, "127.0.0.1")).status, 202);
  }
  // Le quart d’heure passé, tout repart.
  env.at.current = new Date(env.at.current.getTime() + 16 * 60 * 1000);
  assert.equal((await env.call("POST", "/v1/auth/lien", { email: "ada@journal.test" }, undefined, "203.0.113.9")).status, 202);
});

test("installation : 10 codes manqués bloquent les essais, même avec le bon code, jusqu’à la fin du quart d’heure", async () => {
  const env = await setup();
  await env.call("GET", "/v1/auth/etat");
  const code = await codeDepuisMagasin(env.store);
  for (let i = 0; i < 10; i += 1) {
    const refus = await env.call("POST", "/v1/auth/installation", { email: "admin@journal.test", password: PASSWORD, code: `AAAA-${String(1000 + i)}` });
    assert.equal(refus.status, 400, `essai ${i}`);
  }
  const bloque = await env.call("POST", "/v1/auth/installation", { email: "admin@journal.test", password: PASSWORD, code });
  assert.equal(bloque.status, 429);
  assert.equal(JSON.parse((await env.call("GET", "/v1/auth/etat")).body).installed, false);
  env.at.current = new Date(env.at.current.getTime() + 16 * 60 * 1000);
  const ok = await env.call("POST", "/v1/auth/installation", { email: "admin@journal.test", password: PASSWORD, code });
  assert.equal(ok.status, 204);
});

test("changement de mot de passe : une session volée ne devine pas le mot de passe actuel sans limite", async () => {
  const env = await setup();
  const cookie = await installer(env);
  for (let i = 0; i < 10; i += 1) {
    const refus = await env.call("POST", "/v1/auth/profil/motdepasse", { actuel: `faux-mot-de-passe-${i}`, nouveau: "nouveau-mot-de-passe-solide" }, cookie);
    assert.equal(refus.status, 401, `essai ${i}`);
  }
  const bloque = await env.call("POST", "/v1/auth/profil/motdepasse", { actuel: PASSWORD, nouveau: "nouveau-mot-de-passe-solide" }, cookie);
  assert.equal(bloque.status, 429);
  env.at.current = new Date(env.at.current.getTime() + 16 * 60 * 1000);
  const ok = await env.call("POST", "/v1/auth/profil/motdepasse", { actuel: PASSWORD, nouveau: "nouveau-mot-de-passe-solide" }, cookie);
  assert.equal(ok.status, 204);
});

test("mot de passe : « é » en un caractère ou en deux ouvre le même compte ; les anciennes empreintes restent valables", async () => {
  const compose = "café-de-l’été-2026";
  const decompose = "cafe\u0301-de-l’e\u0301te\u0301-2026";
  assert.notEqual(compose, decompose);
  const stocke = hashPassword(decompose);
  assert.equal(verifyPassword(compose, stocke), true);
  assert.equal(verifyPassword(decompose, stocke), true);
  assert.equal(verifyPassword("cafe-de-l’ete-2026", stocke), false);

  // Empreinte d’avant la règle : faite sur la saisie telle quelle (ici en deux caractères).
  const sel = Buffer.alloc(16, 7);
  const ancien = `pbkdf2-sha256$210000$${sel.toString("base64url")}$${pbkdf2Sync(decompose, sel, 210000, 32, "sha256").toString("base64url")}`;
  assert.equal(verifyPassword(decompose, ancien), true, "ancien mot de passe, même saisie");
  assert.equal(verifyPassword(compose, ancien), false, "NFC seul ne retrouve pas l’ancienne empreinte de la saisie décomposée");
  // L’ASCII n’est pas touché : même empreinte qu’avant.
  const salAscii = Buffer.alloc(16, 9);
  const asciiAncien = `pbkdf2-sha256$210000$${salAscii.toString("base64url")}$${pbkdf2Sync("phrase-ascii-10", salAscii, 210000, 32, "sha256").toString("base64url")}`;
  assert.equal(verifyPassword("phrase-ascii-10", asciiAncien), true);
});

test("mot de passe : une empreinte PHP et une empreinte Node se vérifient l’une l’autre (ASCII et accents)", { skip: skipPhp }, () => {
  const php = `require ${JSON.stringify(join(REPO, "php/src/lib.php"))}; require_once ${JSON.stringify(join(REPO, "php/src/auth.php"))};
$in = json_decode(stream_get_contents(STDIN), true);
echo json_encode(['intl' => class_exists('Normalizer'), 'hash' => socle_hash_password($in['mot']), 'ok' => socle_verify_password($in['mot'], $in['stocke']), 'okCompose' => socle_verify_password($in['compose'], $in['stocke'])]);`;
  const compose = "café-de-l’été-2026";
  const decompose = "cafe\u0301-de-l’e\u0301te\u0301-2026";
  const stocke = hashPassword(decompose);
  const run = spawnSync("php", ["-r", php], { input: JSON.stringify({ mot: decompose, stocke, compose }), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const sortie = JSON.parse(run.stdout) as { intl: boolean; hash: string; ok: boolean; okCompose: boolean };
  // Une saisie déjà en NFC (ou en ASCII) passe toujours. Une saisie en deux caractères ne se compose que
  // si PHP a l’extension intl ; sans elle, PHP garde l’ancien comportement (empreinte de la saisie telle quelle).
  assert.equal(sortie.okCompose, true);
  assert.equal(sortie.ok, sortie.intl);
  // Node vérifie l’empreinte faite par PHP, avec ou sans intl : il essaie la forme NFC puis la saisie telle quelle.
  assert.equal(verifyPassword(decompose, sortie.hash), true);
  assert.equal(verifyPassword(compose, sortie.hash), sortie.intl);
  assert.equal(verifyPassword("phrase-ascii-10", sortie.hash), false);
});
