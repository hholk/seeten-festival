import test from "node:test";
import assert from "node:assert/strict";
import {
  csvCell,
  hashInviteCode,
  hashSessionToken,
  isStrongEnoughSecret,
  isValidEmail,
  normalizeCode,
  normalizeEmail,
  parseCookies,
  randomCode,
  randomNumericCode,
  serializeCookie,
  toCsv,
  verifyInviteCode,
} from "../src/web-security.mjs";

test("normalisiert E-Mail und Codes", () => {
  assert.equal(normalizeEmail("  Person@Example.COM "), "person@example.com");
  assert.equal(isValidEmail("person@example.com"), true);
  assert.equal(isValidEmail("keine-mail"), false);
  assert.equal(normalizeCode("ab cd-ef12"), "ABCDEF12");
});

test("erzeugt zufällige Codes und prüft sie ohne Klartextspeicherung", async () => {
  const code = randomCode(12);
  assert.match(code, /^[A-Z2-9]{12}$/);
  const otp = randomNumericCode(6);
  assert.match(otp, /^[0-9]{6}$/);
  const packed = await hashInviteCode(code, "pepper-0123456789abcdef0123456789abcdef");
  assert.match(packed, /^pbkdf2:[0-9a-f]{32}:[0-9a-f]{64}$/);
  assert.equal(await verifyInviteCode(code.toLowerCase(), packed, "pepper-0123456789abcdef0123456789abcdef"), true);
  assert.equal(await verifyInviteCode("FALSCHERCODE", packed, "pepper-0123456789abcdef0123456789abcdef"), false);
  assert.equal(await verifyInviteCode(code, packed, "anderer-pepper-0123456789abcdef012345"), false);
});

test("hasht Sessiontokens, parst Cookies und setzt sichere Attribute", async () => {
  assert.equal(await hashSessionToken("abc", "secret"), await hashSessionToken("abc", "secret"));
  assert.notEqual(await hashSessionToken("abc", "secret"), await hashSessionToken("abd", "secret"));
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
