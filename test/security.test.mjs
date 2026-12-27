import test from "node:test";
import assert from "node:assert/strict";
import {
  csvCell,
  hashInviteCode,
  hashPassword,
  hashSessionToken,
  isStrongEnoughSecret,
  isValidEmail,
  normalizeCode,
  normalizeEmail,
  parseCookies,
  randomCode,
  serializeCookie,
  toCsv,
  verifyInviteCode,
  verifyPassword,
} from "../src/security.mjs";

test("normalisiert E-Mail und Codes", () => {
  assert.equal(normalizeEmail("  Person@Example.COM "), "person@example.com");
  assert.equal(isValidEmail("person@example.com"), true);
  assert.equal(isValidEmail("keine-mail"), false);
  assert.equal(normalizeCode("ab cd-ef12"), "ABCDEF12");
});

test("erzeugt zufällige Codes und prüft sie ohne Klartextspeicherung", async () => {
  const code = randomCode(12);
  assert.match(code, /^[A-Z2-9]{12}$/);
  const packed = await hashInviteCode(code, "pepper-0123456789abcdef0123456789abcdef");
  assert.match(packed, /^[0-9a-f]{32}:[0-9a-f]{64}$/);
  assert.equal(await verifyInviteCode(code.toLowerCase(), packed, "pepper-0123456789abcdef0123456789abcdef"), true);
  assert.equal(await verifyInviteCode("FALSCHERCODE", packed, "pepper-0123456789abcdef0123456789abcdef"), false);
  assert.equal(await verifyInviteCode(code, packed, "anderer-pepper-0123456789abcdef012345"), false);
});

test("verarbeitet Passwörter mit Salt", async () => {
  const { salt, hash } = await hashPassword("ein langes passwort");
  assert.equal(await verifyPassword("ein langes passwort", `${salt}:${hash}`), true);
  assert.equal(await verifyPassword("falsch", `${salt}:${hash}`), false);
});

test("hasht Sessiontokens, parst Cookies und setzt sichere Attribute", () => {
  assert.equal(hashSessionToken("abc", "secret"), hashSessionToken("abc", "secret"));
  assert.notEqual(hashSessionToken("abc", "secret"), hashSessionToken("abd", "secret"));
  assert.deepEqual(parseCookies("a=1; b=hello%20world"), { a: "1", b: "hello world" });
  const cookie = serializeCookie("__Host-seeten_session", "token", { secure: true, httpOnly: true, sameSite: "Lax", maxAge: 60 });
  assert.match(cookie, /^__Host-seeten_session=token; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=60$/);
});

test("schützt CSV-Zellen vor Formelinjektion", () => {
  assert.equal(csvCell("=SUM(A1)"), '"\'=SUM(A1)"');
  assert.equal(csvCell('a "b"'), '"a ""b"""');
  assert.equal(csvCell("@cmd"), '"\'@cmd"');
  assert.match(toCsv([{ email: "a@example.com", name: "=böse" }]), /'=böse/);
});

test("erkennt starke Secrets", () => {
  assert.equal(isStrongEnoughSecret("x".repeat(32)), true);
  assert.equal(isStrongEnoughSecret("kurz"), false);
});
