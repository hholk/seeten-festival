import test from "node:test";
import assert from "node:assert/strict";
import { adminToken, createVerifier, makeHarness, request } from "./helpers.mjs";

test("A1: Listen archivieren und wiederherstellen, Karten bleiben erhalten", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    const createdList = await request(h.base, "/admin/api/todo-lists", {
      method: "POST",
      headers: owner,
      body: { title: "Bühne" },
    });
    assert.equal(createdList.status, 201);
    const list = createdList.data.list;
    const card = await request(h.base, "/admin/api/todos", {
      method: "POST",
      headers: owner,
      body: { title: "Licht hängen", status: list.id },
    });
    assert.equal(card.status, 201);
    const cardId = card.data.todo.id;

    const archived = await request(h.base, `/admin/api/todo-lists/${list.id}`, {
      method: "PATCH",
      headers: owner,
      body: { archived: true, expectedRevision: list.revision },
    });
    assert.equal(archived.status, 200);
    assert.ok(archived.data.list.archived_at);

    let board = await request(h.base, "/admin/api/todos", { headers: owner });
    assert.equal(board.data.lists.some((item) => item.id === list.id), false);
    assert.equal(board.data.archivedLists.length, 1);
    assert.equal(board.data.archivedLists[0].cardCount, 1);
    assert.equal(board.data.todos.some((item) => item.id === cardId), false);

    // Keine neuen Karten und keine verschobenen Karten in archivierte Listen.
    const intoArchived = await request(h.base, "/admin/api/todos", {
      method: "POST",
      headers: owner,
      body: { title: "Geist", status: list.id },
    });
    assert.equal(intoArchived.status, 400);
    const moveIntoArchived = await request(h.base, `/admin/api/todos/${cardId}`, {
      method: "PATCH",
      headers: owner,
      body: { status: list.id, position: 0 },
    });
    assert.equal(moveIntoArchived.status, 400);

    const restored = await request(h.base, `/admin/api/todo-lists/${list.id}`, {
      method: "PATCH",
      headers: owner,
      body: { archived: false, expectedRevision: archived.data.list.revision },
    });
    assert.equal(restored.status, 200);
    assert.equal(restored.data.list.archived_at, null);
    board = await request(h.base, "/admin/api/todos", { headers: owner });
    assert.equal(board.data.lists.some((item) => item.id === list.id), true);
    assert.equal(board.data.archivedLists.length, 0);
    assert.equal(board.data.todos.some((item) => item.id === cardId), true);
    assert.equal(board.data.lists.at(-1).id, list.id, "Wiederherstellen behält die ursprüngliche Listenposition");

    const audit = await request(h.base, "/admin/api/audit", { headers: owner });
    const actions = audit.data.audit.map((entry) => entry.action);
    assert.ok(actions.includes("todo_list_archived"));
    assert.ok(actions.includes("todo_list_restored"));
  } finally {
    await h.close();
  }
});

test("A1: letzte aktive Liste kann nicht archiviert oder gelöscht werden", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    let board = await request(h.base, "/admin/api/todos", { headers: owner });
    const archiveIds = board.data.lists.slice(1).map((list) => list.id);
    for (const listId of archiveIds) {
      board = await request(h.base, "/admin/api/todos", { headers: owner });
      const list = board.data.lists.find((item) => item.id === listId);
      const archived = await request(h.base, `/admin/api/todo-lists/${list.id}`, {
        method: "PATCH",
        headers: owner,
        body: { archived: true, expectedRevision: list.revision },
      });
      assert.equal(archived.status, 200, `Liste ${list.id} archivierbar`);
    }
    board = await request(h.base, "/admin/api/todos", { headers: owner });
    assert.equal(board.data.lists.length, 1);
    const last = board.data.lists[0];
    const archiveLast = await request(h.base, `/admin/api/todo-lists/${last.id}`, {
      method: "PATCH",
      headers: owner,
      body: { archived: true, expectedRevision: last.revision },
    });
    assert.equal(archiveLast.status, 400);
    const deleteLast = await request(h.base, `/admin/api/todo-lists/${last.id}`, { method: "DELETE", headers: owner });
    assert.equal(deleteLast.status, 400);
  } finally {
    await h.close();
  }
});

test("A1: veraltete Revision liefert 409 mit aktuellem Stand, Reihenfolge bleibt konsistent", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    const created = [];
    for (const title of ["A", "B", "C"]) {
      created.push((await request(h.base, "/admin/api/todos", { method: "POST", headers: owner, body: { title } })).data.todo);
    }
    const touched = await request(h.base, `/admin/api/todos/${created[1].id}`, {
      method: "PATCH",
      headers: owner,
      body: { position: 0, expectedRevision: created[1].revision },
    });
    assert.equal(touched.status, 200);
    assert.equal(touched.data.todo.revision, created[1].revision + 1);
    // Doppelter Request mit alter Revision darf nichts erneut verschieben.
    const duplicate = await request(h.base, `/admin/api/todos/${created[1].id}`, {
      method: "PATCH",
      headers: owner,
      body: { position: 0, expectedRevision: created[1].revision },
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.data.conflict, true);
    assert.equal(duplicate.data.todo.position, 0);
    const board = await request(h.base, "/admin/api/todos", { headers: owner });
    assert.deepEqual(
      board.data.todos.filter((todo) => todo.status === "open").map((todo) => todo.title),
      ["B", "A", "C"],
    );
  } finally {
    await h.close();
  }
});

test("A1: Admin-Todo-API verweigert anonymen Zugriff", async () => {
  const { verifier } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const anonymous = await request(h.base, "/admin/api/todos", { headers: {} });
    assert.ok([401, 403].includes(anonymous.status), `unerwarteter Status ${anonymous.status}`);
    const write = await request(h.base, "/admin/api/todos", {
      method: "POST",
      headers: {},
      body: { title: "Ohne Anmeldung" },
    });
    assert.ok([401, 403].includes(write.status));
  } finally {
    await h.close();
  }
});
