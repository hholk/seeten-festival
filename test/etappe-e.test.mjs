import test from "node:test";
import assert from "node:assert/strict";
import { createApiClient } from "../public/api-client.js";
import { computeTodoKeyboardMove } from "../public/admin/todo-keyboard.js";
import { etagMatches } from "../src/http.mjs";
import { getPublicRevision } from "../src/store-runtime.mjs";
import { openSqliteD1 } from "../src/sqlite-d1.mjs";
import { createVerifier, makeHarness, request } from "./helpers.mjs";

test("E: createApiClient kapselt JSON, HTTP-Fehler und Netzwerkfehler einheitlich", async () => {
  const okApi = createApiClient({
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, value: 1 }), { status: 200 }),
  });
  assert.deepEqual(await okApi("/x"), { ok: true, value: 1 });

  const httpError = createApiClient({
    fetchImpl: async () => new Response(JSON.stringify({ error: "Kaputt" }), { status: 409 }),
  });
  await assert.rejects(httpError("/x"), (error) => error.status === 409 && error.message === "Kaputt");

  const network = createApiClient({
    fetchImpl: async () => {
      throw new TypeError("fetch failed");
    },
  });
  await assert.rejects(
    network("/x"),
    (error) => error.status === 0 && error.message.includes("Netzwerkfehler"),
  );
});

test("E: computeTodoKeyboardMove deckt Grenzen, Listenwechsel und Reorder ab", () => {
  const lists = [{ id: "open" }, { id: "doing" }];
  const todos = [
    { id: "a", status: "open", position: 0 },
    { id: "b", status: "open", position: 1 },
    { id: "c", status: "doing", position: 0 },
  ];
  assert.deepEqual(computeTodoKeyboardMove({ lists, todos, todo: todos[0], key: "ArrowRight" }), {
    ok: true,
    targetListId: "doing",
    targetPosition: 0,
  });
  assert.deepEqual(computeTodoKeyboardMove({ lists, todos, todo: todos[0], key: "ArrowLeft" }), {
    ok: false,
    message: "Keine Liste links vorhanden.",
  });
  assert.deepEqual(computeTodoKeyboardMove({ lists, todos, todo: todos[0], key: "ArrowDown" }), {
    ok: true,
    targetListId: "open",
    targetPosition: 1,
  });
  assert.equal(computeTodoKeyboardMove({ lists, todos, todo: todos[1], key: "ArrowDown" }).ok, false);
  assert.equal(computeTodoKeyboardMove({ lists, todos, todo: todos[0], key: "ArrowUp" }).ok, false);
  // Position wird beim Listenwechsel auf vorhandene Zielkarten begrenzt.
  assert.deepEqual(
    computeTodoKeyboardMove({
      lists,
      todos: [
        { id: "x", status: "open", position: 5 },
        { id: "y", status: "doing", position: 0 },
      ],
      todo: { id: "x", status: "open", position: 5 },
      key: "ArrowRight",
    }),
    { ok: true, targetListId: "doing", targetPosition: 1 },
  );
});

test("E: etagMatches behandelt Listen, Wildcard und schwache Validatoren", () => {
  const make = (value) => ({ headers: { get: (name) => (name === "if-none-match" ? value : null) } });
  assert.equal(etagMatches(make('"abc"'), '"abc"'), true);
  assert.equal(etagMatches(make('"x", "abc"'), '"abc"'), true);
  assert.equal(etagMatches(make("W/\"abc\""), '"abc"'), true);
  assert.equal(etagMatches(make("*"), '"abc"'), true);
  assert.equal(etagMatches(make('"other"'), '"abc"'), false);
  assert.equal(etagMatches(make(null), '"abc"'), false);
});

test("E: getPublicRevision fail-closed direkt im extrahierten Runtime-Modul", async () => {
  const db = openSqliteD1(":memory:");
  try {
    assert.equal(await getPublicRevision(db), "0");
    db.sqlite.prepare("DELETE FROM public_revision").run();
    assert.equal(await getPublicRevision(db), null);
    db.sqlite.prepare("INSERT INTO public_revision (id, revision) VALUES (1, 'x')").run();
    assert.equal(await getPublicRevision(db), null);
  } finally {
    db.close();
  }
});

test("E: API-Snapshot – öffentliche/private Verträge und Termin unverändert", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const pub = await request(h.base, "/api/public", { origin: null });
    assert.equal(pub.status, 200);
    assert.deepEqual(Object.keys(pub.data).sort(), ["content", "event", "mailReady", "photoAlbum"]);
    assert.deepEqual(Object.keys(pub.data.event).sort(), [
      "claim",
      "dates",
      "description",
      "hasContact",
      "invitationOnly",
      "location",
      "locationDetail",
      "name",
      "publicNote",
      "registrationOpen",
    ]);
    assert.match(pub.data.event.dates, /30\. Juli.*1\. August 2027/);

    const event = await request(h.base, "/api/event", { origin: null });
    assert.deepEqual(Object.keys(event.data).sort(), ["event", "mailReady"]);
    const content = await request(h.base, "/api/content", { origin: null });
    assert.deepEqual(Object.keys(content.data).sort(), ["content", "photoAlbum"]);
    const health = await request(h.base, "/api/health", { origin: null });
    assert.deepEqual(Object.keys(health.data).sort(), ["mailProvider", "ok"]);

    // Private Verträge: no-store, kein ETag, unauthentifiziert 401.
    const me = await request(h.base, "/api/me", { origin: null });
    assert.equal(me.status, 401);
    assert.deepEqual(me.data, { authenticated: false });
    assert.match(me.headers.get("cache-control"), /no-store/);
    assert.equal(me.headers.get("etag"), null);
    const admin = await request(h.base, "/admin/api/overview", { headers: { "cf-access-jwt-assertion": "x" } });
    assert.equal(admin.status, 403);
    assert.match(admin.headers.get("cache-control"), /no-store/);
  } finally {
    await h.close();
  }
});
