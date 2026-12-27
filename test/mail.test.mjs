import test from "node:test";
import assert from "node:assert/strict";
import { buildLoginCodeEmail, getMailProvider, sendLoginCodeEmail } from "../src/mailer.mjs";

const stalwart = { STALWART_URL: "https://mail.test", STALWART_USER: "einladung@fest.test", STALWART_PASSWORD: "x" };

test("eigener Mailserver hat Vorrang und setzt die Message-ID der Absenderdomain", async (t) => {
  assert.equal(getMailProvider({ ...stalwart, RESEND_API_KEY: "re_test" }), "stalwart");
  const replies = [
    { primaryAccounts: { "urn:ietf:params:jmap:submission": "a" } },
    { methodResponses: [
      ["Mailbox/get", { list: [{ id: "d", role: "drafts" }] }],
      ["Identity/get", { list: [{ id: "i", email: "einladung@fest.test" }] }],
    ] },
    { methodResponses: [["EmailSubmission/set", { created: { sub1: {} } }]] },
  ];
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    bodies.push(options.body);
    return Response.json(replies.shift());
  });
  const result = await sendLoginCodeEmail(
    { ...stalwart, MAIL_FROM: "Fest <einladung@fest.test>" },
    { to: "gast@example.com", code: "123456" },
  );
  assert.equal(result.ok, true);
  const draft = JSON.parse(bodies[2]).methodCalls[0][1].create.draft1;
  assert.match(draft.messageId[0], /^[0-9a-f-]{36}@fest\.test$/);
});

test("Magic Link trägt Daten nur im Fragment; Einladungen nennen keine 15 Minuten", () => {
  const otp = buildLoginCodeEmail({ code: "123456", email: "a+b@example.com", appOrigin: "https://fest.test" });
  assert.match(otp.text, /https:\/\/fest\.test\/anmeldung#email=a%2Bb%40example\.com&code=123456/);
  const invite = buildLoginCodeEmail({ code: "ABCD-EFGH-JKLM", email: "a@example.com", kind: "invite" });
  assert.doesNotMatch(invite.text + invite.html, /15 Minuten/);
});
