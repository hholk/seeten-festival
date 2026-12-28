import test from "node:test";
import assert from "node:assert/strict";
import { adminToken, createVerifier, makeHarness, request } from "./helpers.mjs";
import { openSqliteD1 } from "../src/sqlite-d1.mjs";
import { createTodo, updateTodo, findTodoById } from "../src/d1-store.mjs";

function ownerHeaders(pair, email = "owner@example.test") {
  return { "cf-access-jwt-assertion": adminToken({ pair, email }) };
}

async function seedInvitations(h, owner, emails) {
  const out = [];
  for (const email of emails) {
    const res = await request(h.base, "/admin/api/invitations", {
      method: "POST",
      headers: owner,
      body: { email, name: email.split("@")[0] },
    });
    assert.equal(res.status, 201);
    out.push(res.data.invitation);
  }
  return out;
}

test("Newsletter B1: Snapshot bleibt stabil – Opt-out/Revoke und neue Empfänger zwischen Batches", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = ownerHeaders(pair);
    const [a, b, c] = await seedInvitations(h, owner, [
      "a@example.com",
      "b@example.com",
      "c@example.com",
    ]);
    const first = await request(h.base, "/admin/api/newsletter/send", {
      method: "POST",
      headers: owner,
      body: {
        subject: "Festival",
        text: "Hallo",
        audience: "all",
        campaignId: "camp-snapshot",
        idempotencyKey: "camp-snapshot:start",
        limit: 1,
      },
    });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal(first.data.sent, 1);
    assert.equal(first.data.total, 3);
    assert.equal(first.data.done, false);
    assert.deepEqual(h.sentEmails.map((m) => m.to), ["a@example.com"]);

    // B bestellt ab, C wird widerrufen, D kommt neu hinzu – alles zwischen den Batches.
    await request(h.base, `/admin/api/subscribers/${b.id}`, { method: "DELETE", headers: owner });
    await request(h.base, `/admin/api/invitations/${c.id}/revoke`, { method: "POST", headers: owner, body: {} });
    await request(h.base, "/admin/api/subscribers", {
      method: "POST",
      headers: owner,
      body: { email: "d@example.com", name: "D" },
    });

    const second = await request(h.base, "/admin/api/newsletter/continue", {
      method: "POST",
      headers: owner,
      body: { campaignId: "camp-snapshot", idempotencyKey: "camp-snapshot:1", limit: 10 },
    });
    assert.equal(second.status, 200, JSON.stringify(second.data));
    assert.equal(second.data.sent, 0);
    assert.equal(second.data.skipped, 2);
    assert.equal(second.data.done, true);
    assert.equal(second.data.total, 3);
    assert.equal(second.data.counts.sent, 1);
    assert.equal(second.data.counts.skipped, 2);
    assert.equal(second.data.counts.pending, 0);
    assert.deepEqual(h.sentEmails.map((m) => m.to), ["a@example.com"]);

    const state = await request(h.base, "/admin/api/newsletter/campaigns/camp-snapshot", { headers: owner });
    assert.equal(state.status, 200);
    assert.equal(state.data.campaign.done, true);
    assert.equal(state.data.campaign.counts.skipped, 2);
    assert.equal(state.data.campaign.counts.sent, 1);
  } finally {
    await h.close();
  }
});

test("Newsletter B1: Idempotency-Key verhindert Doppelversand bei parallelem Start/Continue und Replay", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = ownerHeaders(pair);
    await seedInvitations(h, owner, ["1@example.com", "2@example.com", "3@example.com"]);
    const body = {
      subject: "Idem",
      text: "Text",
      audience: "all",
      campaignId: "camp-idem",
      idempotencyKey: "camp-idem:start",
      limit: 1,
    };
    const starts = await Promise.all([
      request(h.base, "/admin/api/newsletter/send", { method: "POST", headers: owner, body }),
      request(h.base, "/admin/api/newsletter/send", { method: "POST", headers: owner, body }),
    ]);
    const okStarts = starts.filter((r) => r.status === 200);
    const conflictStarts = starts.filter((r) => r.status === 409);
    assert.equal(okStarts.length + conflictStarts.length, 2);
    assert.ok(okStarts.length >= 1);
    assert.equal(h.sentEmails.length, 1, "nur ein Empfänger darf versendet werden");

    const replay = await request(h.base, "/admin/api/newsletter/send", { method: "POST", headers: owner, body });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.replayed, true);
    assert.equal(replay.data.sent, 1);
    assert.equal(h.sentEmails.length, 1);

    const otherKey = await request(h.base, "/admin/api/newsletter/send", {
      method: "POST",
      headers: owner,
      body: { ...body, idempotencyKey: "anderer-key" },
    });
    assert.equal(otherKey.status, 409);

    const continueBody = { campaignId: "camp-idem", idempotencyKey: "camp-idem:1", limit: 1 };
    const continues = await Promise.all([
      request(h.base, "/admin/api/newsletter/continue", { method: "POST", headers: owner, body: continueBody }),
      request(h.base, "/admin/api/newsletter/continue", { method: "POST", headers: owner, body: continueBody }),
    ]);
    assert.ok(continues.some((r) => r.status === 200));
    assert.ok(continues.every((r) => r.status === 200 || r.status === 409));
    assert.equal(h.sentEmails.length, 2, "Continue darf nur einen weiteren Empfänger senden");
  } finally {
    await h.close();
  }
});

test("Newsletter B1: mutabler Body/Zielgruppe/Actor werden bei Continue abgewiesen", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = ownerHeaders(pair);
    await seedInvitations(h, owner, ["x@example.com", "y@example.com"]);
    await request(h.base, "/admin/api/admins", {
      method: "POST",
      headers: owner,
      body: { email: "admin2@example.test" },
    });
    const start = await request(h.base, "/admin/api/newsletter/send", {
      method: "POST",
      headers: owner,
      body: {
        subject: "Original",
        text: "Inhalt",
        audience: "all",
        campaignId: "camp-immutable",
        idempotencyKey: "camp-immutable:start",
        limit: 1,
      },
    });
    assert.equal(start.status, 200);

    for (const patch of [
      { subject: "Geändert" },
      { audience: "accepted" },
      { text: "Anderer Text" },
      { html: "<p>Anders</p>" },
    ]) {
      const res = await request(h.base, "/admin/api/newsletter/continue", {
        method: "POST",
        headers: owner,
        body: { campaignId: "camp-immutable", idempotencyKey: `k-${Object.keys(patch)[0]}`, ...patch },
      });
      assert.equal(res.status, 409, JSON.stringify(patch));
    }

    const otherAdmin = ownerHeaders(pair, "admin2@example.test");
    const foreign = await request(h.base, "/admin/api/newsletter/continue", {
      method: "POST",
      headers: otherAdmin,
      body: { campaignId: "camp-immutable", idempotencyKey: "foreign-key" },
    });
    assert.equal(foreign.status, 403);
    assert.equal(h.sentEmails.length, 1);
  } finally {
    await h.close();
  }
});

test("Newsletter B1: partieller Fehler und ambiguoser Timeout werden nicht blind wiederholt", async () => {
  const { verifier, pair } = createVerifier();
  const delivered = [];
  const h = await makeHarness({
    cfVerifier: verifier,
    sendMail: async (mail) => {
      if (mail.to === "bad@example.com") {
        const error = new Error("Provider lehnt Empfänger ab");
        error.definitive = true;
        throw error;
      }
      if (mail.to === "timeout@example.com") throw new Error("Request timeout");
      delivered.push(mail);
    },
  });
  try {
    const owner = ownerHeaders(pair);
    await seedInvitations(h, owner, ["good@example.com", "bad@example.com", "timeout@example.com"]);
    const start = await request(h.base, "/admin/api/newsletter/send", {
      method: "POST",
      headers: owner,
      body: {
        subject: "Fehler",
        text: "Text",
        audience: "all",
        campaignId: "camp-errors",
        idempotencyKey: "camp-errors:start",
      },
    });
    assert.equal(start.status, 200, JSON.stringify(start.data));
    assert.equal(start.data.sent, 1);
    assert.equal(start.data.failed, 1);
    assert.equal(start.data.unknown, 1);
    assert.equal(start.data.done, true);
    assert.equal(start.data.counts.failed, 1);
    assert.equal(start.data.counts.unknown, 1);
    assert.deepEqual(delivered.map((m) => m.to), ["good@example.com"]);

    const cont = await request(h.base, "/admin/api/newsletter/continue", {
      method: "POST",
      headers: owner,
      body: { campaignId: "camp-errors", idempotencyKey: "camp-errors:1" },
    });
    assert.equal(cont.status, 200);
    assert.equal(cont.data.sent, 0);
    assert.equal(cont.data.batchTotal, 0);
    assert.equal(cont.data.done, true);
    assert.equal(delivered.length, 1, "weder failed noch unknown dürfen erneut gesendet werden");
  } finally {
    await h.close();
  }
});

test("Newsletter B1: Kampagnen-Indexe werden von EXPLAIN QUERY PLAN genutzt", () => {
  const db = openSqliteD1(":memory:");
  try {
    const plan = db.sqlite
      .prepare(
        "EXPLAIN QUERY PLAN SELECT invitation_id FROM newsletter_campaign_recipients WHERE campaign_id = ? AND status = 'pending' ORDER BY position LIMIT ?",
      )
      .all("c1", 10);
    const text = plan.map((row) => row.detail).join(" | ");
    assert.match(text, /idx_newsletter_recipients_status/);
  } finally {
    db.close();
  }
});

test("Todo B2: parallele disjunkte Patches verlieren keine Änderung (expliziter Konflikt)", async () => {
  const db = openSqliteD1(":memory:");
  try {
    const created = await createTodo(db, { title: "Original", details: "old", status: "open" }, "a@example.test", 1000);
    const id = created.todo.id;
    assert.equal(created.todo.revision, 1);
    const [r1, r2] = await Promise.all([
      updateTodo(db, id, { title: "new title" }, 2000),
      updateTodo(db, id, { details: "new details" }, 2000),
    ]);
    const results = [r1, r2];
    assert.equal(results.filter((r) => r.ok).length, 1);
    const conflict = results.find((r) => !r.ok);
    assert.equal(conflict.conflict, true);
    const after = await findTodoById(db, id);
    assert.equal(after.revision, 2);
    assert.ok(after.title !== "Original" || after.details !== "old");
    assert.deepEqual(conflict.todo, after);

    // Retry des Konflikts mit frischer Revision erhält beide Änderungen.
    const retry = conflict.todo.title === "new title"
      ? await updateTodo(db, id, { details: "new details", expectedRevision: after.revision }, 3000)
      : await updateTodo(db, id, { title: "new title", expectedRevision: after.revision }, 3000);
    assert.equal(retry.ok, true);
    const final = await findTodoById(db, id);
    assert.equal(final.title, "new title");
    assert.equal(final.details, "new details");
    assert.equal(final.revision, 3);
  } finally {
    db.close();
  }
});

test("Todo B2 API: 409 mit aktuellem Stand bei veralteter Revision", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = ownerHeaders(pair);
    const created = await request(h.base, "/admin/api/todos", {
      method: "POST",
      headers: owner,
      body: { title: "Original", details: "old" },
    });
    const id = created.data.todo.id;
    const revision = created.data.todo.revision;
    const [a, b] = await Promise.all([
      request(h.base, `/admin/api/todos/${id}`, {
        method: "PATCH",
        headers: owner,
        body: { title: "new title", expectedRevision: revision },
      }),
      request(h.base, `/admin/api/todos/${id}`, {
        method: "PATCH",
        headers: owner,
        body: { details: "new details", expectedRevision: revision },
      }),
    ]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [200, 409]);
    const conflict = a.status === 409 ? a : b;
    assert.equal(conflict.data.conflict, true);
    assert.equal(conflict.data.todo.revision, revision + 1);
    const winner = a.status === 200 ? a : b;
    assert.equal(conflict.data.todo.title, winner.data.todo.title);
    assert.equal(conflict.data.todo.details, winner.data.todo.details);
  } finally {
    await h.close();
  }
});

test("Todo B2: parallele Creates/Moves/Deletes liefern eindeutige konsistente Positionen", async () => {
  const db = openSqliteD1(":memory:");
  try {
    const created = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        createTodo(db, { title: `K${i}`, status: "open" }, "a@example.test", 1000 + i),
      ),
    );
    assert.ok(created.every((r) => r.ok));
    let rows = db.sqlite.prepare("SELECT id, position FROM todos WHERE status = 'open' ORDER BY position").all();
    assert.deepEqual(rows.map((r) => Number(r.position)), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);

    const ids = created.map((r) => r.todo.id);
    // Zwei Karten gleichzeitig an den Anfang verschieben – deterministische, lückenlose Reihenfolge.
    const [m1, m2] = await Promise.all([
      updateTodo(db, ids[5], { position: 0, expectedRevision: created[5].todo.revision }, 5000),
      updateTodo(db, ids[6], { position: 0, expectedRevision: created[6].todo.revision }, 5000),
    ]);
    const moves = [m1, m2];
    assert.ok(moves.some((m) => m.ok), "mindestens ein Move muss gewinnen");
    for (const move of moves.filter((m) => !m.ok)) {
      assert.equal(move.conflict, true, "unterlegener Move muss explizit konfliktieren");
      assert.ok(move.todo && Number.isSafeInteger(move.todo.revision));
    }
    // Konflikt-Move mit frischer Revision wiederholen (wie UI nach Reload).
    for (const move of moves) {
      if (move.ok) continue;
      const target = move.todo;
      const retry = await updateTodo(db, target.id, { position: 0, expectedRevision: target.revision }, 5500);
      assert.equal(retry.ok, true, JSON.stringify(retry));
    }
    rows = db.sqlite.prepare("SELECT id, position FROM todos WHERE status = 'open' ORDER BY position, created_at, id").all();
    assert.deepEqual(rows.map((r) => Number(r.position)), Array.from({ length: 10 }, (_, i) => i));
    assert.equal(new Set(rows.map((r) => r.id)).size, 10);

    // Gleichzeitiges Löschen inklusive Checkliste hinterlässt keine Waisen und lückenlose Positionen.
    const withChecklist = await updateTodo(db, ids[0], {
      checklist: [{ text: "Punkt", done: false }],
      expectedRevision: (await findTodoById(db, ids[0])).revision,
    }, 6000);
    assert.equal(withChecklist.ok, true);
    await Promise.all([ids[0], ids[1]].map((id) => db.prepare("DELETE FROM todos WHERE id = ?").bind(id).run()));
    // Regulärer Delete-Pfad:
    const { deleteTodo } = await import("../src/d1-store.mjs");
    const del1 = await deleteTodo(db, ids[2]);
    const del2 = await deleteTodo(db, ids[2]);
    assert.equal(del1.deleted, true);
    assert.equal(del2.deleted, false);
    rows = db.sqlite.prepare("SELECT id, position FROM todos ORDER BY position, created_at, id").all();
    assert.deepEqual(rows.map((r) => Number(r.position)), Array.from({ length: rows.length }, (_, i) => i));
    const orphans = db.sqlite.prepare("SELECT COUNT(*) AS n FROM todo_checklist_items WHERE todo_id NOT IN (SELECT id FROM todos)").get().n;
    assert.equal(Number(orphans), 0);
  } finally {
    db.close();
  }
});

test("Todo B2: Listen-Löschen verschiebt alle Karten atomar ohne Waisen", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = ownerHeaders(pair);
    const list = await request(h.base, "/admin/api/todo-lists", { method: "POST", headers: owner, body: { title: "Extra" } });
    assert.equal(list.status, 201);
    const cards = await Promise.all([
      request(h.base, "/admin/api/todos", { method: "POST", headers: owner, body: { title: "A", status: list.data.list.id } }),
      request(h.base, "/admin/api/todos", { method: "POST", headers: owner, body: { title: "B", status: list.data.list.id } }),
    ]);
    assert.ok(cards.every((c) => c.status === 201));
    const deleted = await request(h.base, `/admin/api/todo-lists/${list.data.list.id}`, { method: "DELETE", headers: owner });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.data.movedCards, 2);
    const all = await request(h.base, "/admin/api/todos", { headers: owner });
    assert.equal(all.data.todos.length, 2);
    assert.ok(all.data.todos.every((t) => t.status === deleted.data.targetListId));
    const positions = all.data.todos.filter((t) => t.status === deleted.data.targetListId).map((t) => t.position).sort((a, b) => a - b);
    assert.deepEqual(positions, [0, 1]);
  } finally {
    await h.close();
  }
});

test("Newsletter B1: Snapshot-Erstellung ist atomar und initializing-Kampagnen sind unsichtbar", async () => {
  const { createNewsletterCampaign, findNewsletterCampaign, listNewsletterCampaigns } = await import("../src/d1-store.mjs");
  const db = openSqliteD1(":memory:");
  try {
    // Fehler beim Empfänger-Insert rollt die gesamte Kampagne zurück.
    let failed = false;
    try {
      await createNewsletterCampaign(db, {
        id: "camp-broken",
        actor: "owner@example.test",
        subject: "S",
        text: "T",
        html: "",
        eventName: "Seeten-Festival",
        audience: "all",
        recipients: [{ invitation_id: null }],
      }, 1000);
    } catch {
      failed = true;
    }
    assert.equal(failed, true);
    assert.equal(await findNewsletterCampaign(db, "camp-broken"), null);
    assert.equal(Number(db.sqlite.prepare("SELECT COUNT(*) AS n FROM newsletter_campaign_recipients").get().n), 0);

    // Eine initializing-Zeile (z. B. Altlast) gilt nicht als sichtbare/fortsetzbare Kampagne.
    db.sqlite.prepare(
      `INSERT INTO newsletter_campaigns
        (id, actor, subject, body_text, body_html, event_name, audience, total, state, created_at, updated_at)
       VALUES ('camp-init', 'owner@example.test', 'S', 'T', '', 'E', 'all', 5, 'initializing', '2026-01-01', '2026-01-01')`,
    ).run();
    assert.equal(await findNewsletterCampaign(db, "camp-init"), null);
    assert.equal((await listNewsletterCampaigns(db, "owner@example.test")).some((c) => c.id === "camp-init"), false);
  } finally {
    db.close();
  }
});

test("Newsletter B1: Idempotency-Key ist an Actor und kanonischen Inhalt gebunden", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = ownerHeaders(pair);
    await request(h.base, "/admin/api/admins", { method: "POST", headers: owner, body: { email: "admin2@example.test" } });
    await seedInvitations(h, owner, ["key1@example.com", "key2@example.com"]);
    const body = {
      subject: "Geheimer Betreff",
      text: "Geheimer Text",
      audience: "all",
      campaignId: "camp-keybind",
      idempotencyKey: "keybind:start",
      limit: 1,
    };
    const first = await request(h.base, "/admin/api/newsletter/send", { method: "POST", headers: owner, body });
    assert.equal(first.status, 200);

    // Fremder Admin mit identischem Key/Kampagne/Kind/Body darf die gespeicherte Antwort nicht sehen.
    const foreign = await request(h.base, "/admin/api/newsletter/send", {
      method: "POST",
      headers: ownerHeaders(pair, "admin2@example.test"),
      body,
    });
    assert.equal(foreign.status, 409);
    assert.doesNotMatch(JSON.stringify(foreign.data), /Geheimer/);

    // Gleicher Actor, gleicher Key, aber geänderter Inhalt: kein Replay.
    const changed = await request(h.base, "/admin/api/newsletter/send", {
      method: "POST",
      headers: owner,
      body: { ...body, subject: "Anderer Betreff" },
    });
    assert.equal(changed.status, 409);
    assert.doesNotMatch(JSON.stringify(changed.data), /Geheimer/);

    // Gleicher Key für andere Kampagne: kein Replay.
    const otherCampaign = await request(h.base, "/admin/api/newsletter/send", {
      method: "POST",
      headers: owner,
      body: { ...body, campaignId: "camp-other" },
    });
    assert.equal(otherCampaign.status, 409);
    assert.equal(h.sentEmails.length, 1);
  } finally {
    await h.close();
  }
});

test("Newsletter B1: Opt-out während des Batches stoppt spätere Empfänger vor dem Provider-Aufruf", async () => {
  const { verifier, pair } = createVerifier();
  const delivered = [];
  let h;
  h = await makeHarness({
    cfVerifier: verifier,
    sendMail: async (mail) => {
      delivered.push(mail);
      if (mail.to === "first@example.com") {
        const owner = ownerHeaders(pair);
        const list = await request(h.base, "/admin/api/invitations", { headers: owner });
        const second = list.data.invitations.find((i) => i.email === "second@example.com");
        await request(h.base, `/admin/api/subscribers/${second.id}`, { method: "DELETE", headers: owner });
      }
    },
  });
  try {
    const owner = ownerHeaders(pair);
    await seedInvitations(h, owner, ["first@example.com", "second@example.com", "third@example.com"]);
    const res = await request(h.base, "/admin/api/newsletter/send", {
      method: "POST",
      headers: owner,
      body: {
        subject: "Consent",
        text: "Text",
        audience: "all",
        campaignId: "camp-consent",
        idempotencyKey: "camp-consent:start",
      },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.sent, 2);
    assert.equal(res.data.skipped, 1);
    assert.deepEqual(delivered.map((m) => m.to), ["first@example.com", "third@example.com"]);
    assert.equal(res.data.counts.sent, 2);
    assert.equal(res.data.counts.skipped, 1);
    assert.equal(res.data.done, true);
  } finally {
    await h.close();
  }
});

test("Newsletter B1: gelöschte Einladung bleibt als skipped im Snapshot nachvollziehbar", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = ownerHeaders(pair);
    const [a, b] = await seedInvitations(h, owner, ["keep@example.com", "deleted@example.com"]);
    const start = await request(h.base, "/admin/api/newsletter/send", {
      method: "POST",
      headers: owner,
      body: {
        subject: "Delete",
        text: "Text",
        audience: "all",
        campaignId: "camp-delete",
        idempotencyKey: "camp-delete:start",
        limit: 1,
      },
    });
    assert.equal(start.status, 200);
    const del = await request(h.base, `/admin/api/invitations/${b.id}`, { method: "DELETE", headers: owner, body: {} });
    assert.equal(del.status, 200);
    const cont = await request(h.base, "/admin/api/newsletter/continue", {
      method: "POST",
      headers: owner,
      body: { campaignId: "camp-delete", idempotencyKey: "camp-delete:1" },
    });
    assert.equal(cont.status, 200, JSON.stringify(cont.data));
    assert.equal(cont.data.total, 2);
    assert.equal(cont.data.sent, 0);
    assert.equal(cont.data.skipped, 0);
    assert.equal(cont.data.counts.skipped, 1);
    assert.equal(cont.data.counts.pending, 0);
    assert.equal(cont.data.done, true);
    assert.equal(h.sentEmails.length, 1);
    assert.equal(h.sentEmails[0].to, a.email);
  } finally {
    await h.close();
  }
});

test("Newsletter B1: paralleler Continue während Start liefert nie 500 oder doppelten Versand", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = ownerHeaders(pair);
    await seedInvitations(h, owner, ["race1@example.com", "race2@example.com"]);
    const [start, cont] = await Promise.all([
      request(h.base, "/admin/api/newsletter/send", {
        method: "POST",
        headers: owner,
        body: {
          subject: "Race",
          text: "Text",
          audience: "all",
          campaignId: "camp-start-race",
          idempotencyKey: "camp-start-race:start",
          limit: 1,
        },
      }),
      request(h.base, "/admin/api/newsletter/continue", {
        method: "POST",
        headers: owner,
        body: { campaignId: "camp-start-race", idempotencyKey: "camp-start-race:early" },
      }),
    ]);
    assert.equal(start.status, 200);
    assert.ok([200, 404].includes(cont.status), `Unerwarteter Continue-Status ${cont.status}`);
    assert.equal(new Set(h.sentEmails.map((m) => m.to)).size, h.sentEmails.length, "keine Doppelzustellung");
    assert.ok(h.sentEmails.length >= 1 && h.sentEmails.length <= 2);
  } finally {
    await h.close();
  }
});

test("Todo B2: Checklisten-Fehler rollt CAS vollständig zurück (ein atomarer Batch)", async () => {
  const db = openSqliteD1(":memory:");
  try {
    const created = await createTodo(db, { title: "Original", details: "old", status: "open" }, "a@example.test", 1000);
    const id = created.todo.id;
    db.sqlite.exec(
      "CREATE TRIGGER fail_checklist BEFORE INSERT ON todo_checklist_items BEGIN SELECT RAISE(ABORT, 'synthetic checklist fault'); END;",
    );
    await assert.rejects(
      updateTodo(db, id, { title: "Changed", expectedRevision: 1, checklist: [{ text: "Point", done: false }] }, 2000),
    );
    const after = await findTodoById(db, id);
    assert.equal(after.title, "Original");
    assert.equal(after.revision, 1);
    assert.equal(after.checklist.length, 0);
    assert.equal(after.position, 0);
  } finally {
    db.close();
  }
});

test("Todo B2: CAS-Loser verändert weder Checkliste noch Positionen; Geschwister-Revision steigt", async () => {
  const db = openSqliteD1(":memory:");
  try {
    const a = await createTodo(db, { title: "A", status: "open" }, "a@example.test", 1000);
    const b = await createTodo(db, { title: "B", status: "open" }, "a@example.test", 1001);
    const win = await updateTodo(db, a.todo.id, { title: "A neu", expectedRevision: 1 }, 2000);
    assert.equal(win.ok, true);
    const loser = await updateTodo(
      db,
      a.todo.id,
      { position: 1, expectedRevision: 1, checklist: [{ text: "darf nicht ankommen", done: false }] },
      2000,
    );
    assert.equal(loser.ok, false);
    assert.equal(loser.conflict, true);
    const freshA = await findTodoById(db, a.todo.id);
    assert.equal(freshA.title, "A neu");
    assert.equal(freshA.checklist.length, 0);
    assert.equal(freshA.revision, 2);
    assert.equal(freshA.position, 0);

    // B wird durch den Move von A nach unten verschoben → Revision muss steigen.
    const moved = await updateTodo(db, a.todo.id, { position: 1, expectedRevision: 2 }, 3000);
    assert.equal(moved.ok, true);
    const freshB = await findTodoById(db, b.todo.id);
    assert.equal(freshB.position, 0);
    assert.ok(freshB.revision > 1, "verschobene Karte braucht neue Revision");
    const staleB = await updateTodo(db, b.todo.id, { title: "B stale", expectedRevision: 1 }, 4000);
    assert.equal(staleB.ok, false);
    assert.equal(staleB.conflict, true);
  } finally {
    db.close();
  }
});

test("Newsletter B1: geänderte E-Mail zwischen Claim und Send wird konservativ übersprungen", async () => {
  const { verifier, pair } = createVerifier();
  const delivered = [];
  let h;
  h = await makeHarness({
    cfVerifier: verifier,
    sendMail: async (mail) => {
      delivered.push(mail);
      if (mail.to === "first@example.com") {
        h.server.appDb
          .prepare("UPDATE invitations SET email = ? WHERE email = ?")
          .bind("changed-second@example.com", "second@example.com")
          .run();
      }
    },
  });
  try {
    const owner = ownerHeaders(pair);
    await seedInvitations(h, owner, ["first@example.com", "second@example.com"]);
    const res = await request(h.base, "/admin/api/newsletter/send", {
      method: "POST",
      headers: owner,
      body: {
        subject: "Frische Adresse",
        text: "Text",
        audience: "all",
        campaignId: "camp-fresh",
        idempotencyKey: "camp-fresh:start",
      },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.deepEqual(delivered.map((m) => m.to), ["first@example.com"]);
    assert.equal(res.data.sent, 1);
    assert.equal(res.data.skipped, 1);
    assert.equal(res.data.counts.sent, 1);
    assert.equal(res.data.counts.skipped, 1);
    assert.equal(res.data.done, true);
  } finally {
    await h.close();
  }
});

test("Newsletter B1: DB-Fehler bei Eligibility ist transient/unknown, keine falsche Abmeldung", async () => {
  const { verifier, pair } = createVerifier();
  const delivered = [];
  const h = await makeHarness({
    cfVerifier: verifier,
    sendMail: async (mail) => delivered.push(mail),
  });
  try {
    const owner = ownerHeaders(pair);
    await seedInvitations(h, owner, ["only@example.com"]);
    const originalPrepare = h.server.appDb.prepare.bind(h.server.appDb);
    let failAuthOnce = true;
    h.server.appDb.prepare = (sql) => {
      const stmt = originalPrepare(sql);
      if (!sql.includes("campaign_state")) return stmt;
      return {
        bind: (...params) => {
          const bound = stmt.bind(...params);
          return {
            first: async () => {
              if (failAuthOnce) {
                failAuthOnce = false;
                throw new Error("synthetic eligibility db fault");
              }
              return bound.first();
            },
          };
        },
      };
    };
    const res = await request(h.base, "/admin/api/newsletter/send", {
      method: "POST",
      headers: owner,
      body: {
        subject: "Transient",
        text: "Text",
        audience: "all",
        campaignId: "camp-transient",
        idempotencyKey: "camp-transient:start",
      },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(delivered.length, 0);
    assert.equal(res.data.sent, 0);
    assert.equal(res.data.unknown, 1);
    assert.equal(res.data.skipped, 0);
    assert.equal(res.data.counts.unknown, 1);
    assert.equal(res.data.counts.skipped, 0);
  } finally {
    await h.close();
  }
});

test("Newsletter B1: abgelaufener/entzogener Claim führt nicht zu falschem sent oder Doppelversand", async () => {
  const { verifier, pair } = createVerifier();
  const delivered = [];
  let h;
  h = await makeHarness({
    cfVerifier: verifier,
    sendMail: async (mail) => {
      delivered.push(mail);
      if (mail.to === "first@example.com") {
        h.server.appDb
          .prepare(
            "UPDATE newsletter_campaign_recipients SET status = 'unknown', claim_id = NULL, error = 'claim_expired' WHERE invitation_id = (SELECT id FROM invitations WHERE email = ?)",
          )
          .bind("second@example.com")
          .run();
      }
    },
  });
  try {
    const owner = ownerHeaders(pair);
    await seedInvitations(h, owner, ["first@example.com", "second@example.com"]);
    const res = await request(h.base, "/admin/api/newsletter/send", {
      method: "POST",
      headers: owner,
      body: {
        subject: "Claim",
        text: "Text",
        audience: "all",
        campaignId: "camp-claim",
        idempotencyKey: "camp-claim:start",
      },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.deepEqual(delivered.map((m) => m.to), ["first@example.com"]);
    assert.equal(res.data.sent, 1);
    assert.equal(res.data.unknown, 1);
    assert.equal(res.data.counts.sent, 1);
    assert.equal(res.data.counts.unknown, 1);
    assert.equal(res.data.done, true);
  } finally {
    await h.close();
  }
});

test("Todo B2: paralleles Löschen derselben Liste ist deterministisch ohne Waisen", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = ownerHeaders(pair);
    const list = await request(h.base, "/admin/api/todo-lists", { method: "POST", headers: owner, body: { title: "Doppelt" } });
    await request(h.base, "/admin/api/todos", { method: "POST", headers: owner, body: { title: "Karte", status: list.data.list.id } });
    const [d1, d2] = await Promise.all([
      request(h.base, `/admin/api/todo-lists/${list.data.list.id}`, { method: "DELETE", headers: owner }),
      request(h.base, `/admin/api/todo-lists/${list.data.list.id}`, { method: "DELETE", headers: owner }),
    ]);
    const statuses = [d1.status, d2.status].sort();
    assert.deepEqual(statuses, [200, 404]);
    const todos = await request(h.base, "/admin/api/todos", { headers: owner });
    assert.equal(todos.data.todos.length, 1);
    assert.notEqual(todos.data.todos[0].status, list.data.list.id);
    const lists = await request(h.base, "/admin/api/todos", { headers: owner });
    assert.equal(lists.data.lists.some((l) => l.id === list.data.list.id), false);
  } finally {
    await h.close();
  }
});

test("Todo B2: paralleles Löschen verschiedener Listen hinterlässt keine Waisen und mindestens eine Liste", async () => {
  const { deleteTodoList, listTodos, listTodoLists } = await import("../src/d1-store.mjs");
  const db = openSqliteD1(":memory:");
  try {
    // done löschen, dann je eine Karte in open/doing anlegen.
    const delDone = await deleteTodoList(db, "done", 1000);
    assert.equal(delDone.ok, true);
    await createTodo(db, { title: "A", status: "open" }, "a@example.test", 1001);
    await createTodo(db, { title: "B", status: "doing" }, "a@example.test", 1002);

    const [d1, d2] = await Promise.all([
      deleteTodoList(db, "open", 2000),
      deleteTodoList(db, "doing", 2000),
    ]);
    const outcomes = [d1, d2];
    assert.equal(outcomes.filter((r) => r.ok).length, 1, "genau ein Delete darf die letzte Liste schützen");
    assert.equal(outcomes.filter((r) => !r.ok && r.error.includes("Mindestens eine Liste")).length, 1);
    const lists = await listTodoLists(db);
    assert.equal(lists.length, 1, "genau eine Liste muss übrig bleiben");
    const todos = await listTodos(db);
    assert.equal(todos.length, 2);
    for (const todo of todos) {
      assert.ok(lists.some((l) => l.id === todo.status), `Waise ${todo.id} in ${todo.status}`);
    }
    const orphans = db.sqlite
      .prepare("SELECT COUNT(*) AS n FROM todos WHERE status NOT IN (SELECT id FROM todo_lists)")
      .get().n;
    assert.equal(Number(orphans), 0);
  } finally {
    db.close();
  }
});

test("Todo B2: paralleles Löschen der letzten zwei Listen lässt genau eine bestehen (400)", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = ownerHeaders(pair);
    // Nur noch zwei Listen: doing + done löschen, open bleibt.
    assert.equal((await request(h.base, "/admin/api/todo-lists/open", { method: "DELETE", headers: owner })).status, 200);
    const [d1, d2] = await Promise.all([
      request(h.base, "/admin/api/todo-lists/doing", { method: "DELETE", headers: owner }),
      request(h.base, "/admin/api/todo-lists/done", { method: "DELETE", headers: owner }),
    ]);
    const statuses = [d1.status, d2.status].sort();
    assert.deepEqual(statuses, [200, 400]);
    const list = await request(h.base, "/admin/api/todos", { headers: owner });
    assert.equal(list.data.lists.length, 1);
    const orphans = h.server.appDb.sqlite
      .prepare("SELECT COUNT(*) AS n FROM todos WHERE status NOT IN (SELECT id FROM todo_lists)")
      .get().n;
    assert.equal(Number(orphans), 0);
  } finally {
    await h.close();
  }
});

test("Todo B2: Create/Move in eine parallel gelöschte Liste wird atomar abgelehnt", async () => {
  const { deleteTodoList, createTodo, updateTodo, listTodos, listTodoLists } = await import("../src/d1-store.mjs");
  const db = openSqliteD1(":memory:");
  try {
    const created = await createTodo(db, { title: "Bleibt", status: "open" }, "a@example.test", 1000);
    const card = await createTodo(db, { title: "Wandert", status: "doing" }, "a@example.test", 1001);
    // "doing" löschen; gleichzeitig Karte nach "doing" verschieben und neue Karte anlegen.
    const results = await Promise.all([
      deleteTodoList(db, "doing", 2000),
      createTodo(db, { title: "Neu", status: "doing" }, "a@example.test", 2000),
      updateTodo(db, created.todo.id, { status: "doing" }, 2000),
    ]);
    const afterLists = await listTodoLists(db);
    const afterTodos = await listTodos(db);
    for (const todo of afterTodos) {
      assert.ok(afterLists.some((l) => l.id === todo.status), `Waise ${todo.title} in ${todo.status}`);
    }
    // Mindestens einer der Schreibversuche muss sauber abgelehnt worden sein.
    assert.ok(results.slice(1).some((r) => !r.ok), "Create/Move in gelöschte Liste darf nicht still erfolgreich sein");
    const orphans = db.sqlite
      .prepare("SELECT COUNT(*) AS n FROM todos WHERE status NOT IN (SELECT id FROM todo_lists)")
      .get().n;
    assert.equal(Number(orphans), 0);
    assert.ok(card.todo.id);
  } finally {
    db.close();
  }
});

test("Newsletter B1: frische Uhrzeit pro Empfänger beendet Lease auch ohne parallelen Cleanup", async () => {
  const { verifier, pair } = createVerifier();
  const delivered = [];
  let currentMs = 1_800_000_000_000;
  let h;
  h = await makeHarness({
    cfVerifier: verifier,
    now: () => currentMs,
    sendMail: async (mail) => {
      delivered.push(mail);
      if (mail.to === "first@example.com") currentMs += 11 * 60 * 1000;
    },
  });
  try {
    const owner = ownerHeaders(pair);
    await seedInvitations(h, owner, ["first@example.com", "second@example.com"]);
    const res = await request(h.base, "/admin/api/newsletter/send", {
      method: "POST",
      headers: owner,
      body: {
        subject: "Lease",
        text: "Text",
        audience: "all",
        campaignId: "camp-lease",
        idempotencyKey: "camp-lease:start",
      },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.deepEqual(delivered.map((m) => m.to), ["first@example.com"]);
    assert.equal(res.data.sent, 1);
    assert.equal(res.data.unknown, 1);
    assert.equal(res.data.counts.sent, 1);
    assert.equal(res.data.counts.unknown, 1);
    assert.equal(res.data.done, true);
  } finally {
    await h.close();
  }
});

test("Newsletter B1: Claimverlust während Provider-Rückgabe ergibt konservativ unknown statt falschem sent/Resend", async () => {
  const { verifier, pair } = createVerifier();
  const delivered = [];
  let h;
  h = await makeHarness({
    cfVerifier: verifier,
    sendMail: async (mail) => {
      delivered.push(mail);
      h.server.appDb
        .prepare(
          "UPDATE newsletter_campaign_recipients SET status = 'unknown', claim_id = NULL, error = 'claim_expired' WHERE invitation_id = (SELECT id FROM invitations WHERE email = ?)",
        )
        .bind(mail.to)
        .run();
    },
  });
  try {
    const owner = ownerHeaders(pair);
    await seedInvitations(h, owner, ["lost@example.com"]);
    const res = await request(h.base, "/admin/api/newsletter/send", {
      method: "POST",
      headers: owner,
      body: {
        subject: "Claimverlust",
        text: "Text",
        audience: "all",
        campaignId: "camp-lost",
        idempotencyKey: "camp-lost:start",
      },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(delivered.length, 1);
    assert.equal(res.data.sent, 0);
    assert.equal(res.data.unknown, 1);
    assert.equal(res.data.counts.sent, 0);
    assert.equal(res.data.counts.unknown, 1);
    assert.equal(res.data.done, true);
    const audit = await request(h.base, "/admin/api/audit", { headers: owner });
    const entry = audit.data.audit.find((a) => String(a.target || "").startsWith("camp-lost:"));
    assert.equal(entry.action, "newsletter_sent_with_errors");
    const cont = await request(h.base, "/admin/api/newsletter/continue", {
      method: "POST",
      headers: owner,
      body: { campaignId: "camp-lost", idempotencyKey: "camp-lost:1" },
    });
    assert.equal(cont.status, 200);
    assert.equal(cont.data.batchTotal, 0);
    assert.equal(delivered.length, 1, "unknown darf nie blind erneut gesendet werden");
  } finally {
    await h.close();
  }
});
