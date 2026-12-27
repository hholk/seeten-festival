import test from "node:test";
import assert from "node:assert/strict";
import { buildLoginCodeEmail, getMailProvider, sendLoginCodeEmail } from "../src/mailer.mjs";

// Fake Gmail: answers each client command with the next scripted reply.
function fakeSmtp(replies) {
  const written = [];
  let controller;
  const push = () => controller.enqueue(new TextEncoder().encode(replies.shift()));
  const connect = () => ({
    readable: new ReadableStream({ start(c) { controller = c; push(); } }),
    writable: new WritableStream({
      write(chunk) {
        written.push(new TextDecoder().decode(chunk));
        if (replies.length) push();
      },
    }),
    close: async () => {},
  });
  return { connect, written };
}

const env = { GMAIL_USER: "sender@gmail.test", GMAIL_APP_PASSWORD: "abcd efgh ijkl mnop" };
const ok = ["220 hi\r\n", "250-a\r\n250 b\r\n", "235 ok\r\n", "250 ok\r\n", "250 ok\r\n", "354 go\r\n", "250 queued\r\n"];

test("Gmail hat Vorrang und verschickt Magic Link samt Code per SMTP", async () => {
  assert.equal(getMailProvider({ ...env, STALWART_URL: "x", STALWART_USER: "x", STALWART_PASSWORD: "x" }), "gmail");
  const smtp = fakeSmtp([...ok]);
  const result = await sendLoginCodeEmail(
    { ...env, smtpConnect: smtp.connect },
    { to: "gast@example.com", code: "123456", appOrigin: "https://fest.test" },
  );
  assert.deepEqual(result, { ok: true, provider: "gmail" });
  assert.equal(Buffer.from(smtp.written[1].split(" ")[2], "base64").toString(), "\0sender@gmail.test\0abcdefghijklmnop");
  assert.equal(smtp.written[3], "RCPT TO:<gast@example.com>\r\n");
  assert.match(smtp.written[5], /Subject: =\?UTF-8\?B\?/);
  assert.match(smtp.written[5], /\r\n\.\r\n$/);
});

test("Resend hat Vorrang vor dem eigenen Mailserver", () => {
  const stalwart = { STALWART_URL: "x", STALWART_USER: "x", STALWART_PASSWORD: "x" };
  assert.equal(getMailProvider({ ...stalwart, RESEND_API_KEY: "re_test" }), "resend");
});

test("Abgelehntes Gmail-Passwort wird als Fehler gemeldet", async () => {
  const smtp = fakeSmtp(["220 hi\r\n", "250 ok\r\n", "535 bad credentials\r\n"]);
  const result = await sendLoginCodeEmail({ ...env, smtpConnect: smtp.connect }, { to: "gast@example.com", code: "1" });
  assert.equal(result.ok, false);
  assert.match(result.error, /auth: 535/);
});

test("Magic Link trägt Daten nur im Fragment; Einladungen nennen keine 15 Minuten", () => {
  const otp = buildLoginCodeEmail({ code: "123456", email: "a+b@example.com", appOrigin: "https://fest.test" });
  assert.match(otp.text, /https:\/\/fest\.test\/anmeldung#email=a%2Bb%40example\.com&code=123456/);
  const invite = buildLoginCodeEmail({ code: "ABCD-EFGH-JKLM", email: "a@example.com", kind: "invite" });
  assert.doesNotMatch(invite.text + invite.html, /15 Minuten/);
});
