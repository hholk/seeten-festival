import test from "node:test";
import assert from "node:assert/strict";
import {
  createPersonalId,
  filterProgram,
  getCategories,
  getDays,
  normalizeText,
  parseImport,
  parsePersonalItems,
  parseStoredList,
  validateDraft,
} from "../public/app.js";
import { program } from "../public/program.js";

test("normalisiert Suche inklusive Umlauten", () => {
  assert.equal(normalizeText("  ÜBER dem Sëe "), "uber dem see");
});

test("erzeugt stabile, eindeutige IDs für eigene Punkte", () => {
  assert.equal(createPersonalId("Frühstück am See!"), "eigenes-fruehstueck-am-see");
  assert.equal(
    createPersonalId("Musik", ["eigenes-musik"]),
    "eigenes-musik-2",
  );
  assert.equal(createPersonalId("Übung & Öl"), "eigenes-uebung-oel");
});

test("validiert Pflichtfelder und kürzt überlange Eingaben", () => {
  assert.deepEqual(validateDraft({ title: " ", category: "Musik" }), {
    ok: false,
    error: "Bitte gib einen Titel mit mindestens zwei Zeichen ein.",
  });
  assert.deepEqual(validateDraft({ title: "Ab", category: "" }), {
    ok: false,
    error: "Bitte gib eine Kategorie ein.",
  });
  const result = validateDraft({
    title: "T".repeat(100),
    category: "C".repeat(60),
    description: "x".repeat(300),
  });
  assert.equal(result.ok, true);
  assert.equal(result.item.title.length, 80);
  assert.equal(result.item.category.length, 40);
  assert.equal(result.item.description.length, 240);
  assert.equal(result.item.personal, true);
});

test("filtert nach Suche, Kategorie und Tag", () => {
  assert.equal(filterProgram(program).length, 5);
  assert.equal(filterProgram(program, { query: "ufer" }).length, 2);
  assert.equal(filterProgram(program, { category: "Musik" }).length, 2);
  assert.equal(filterProgram(program, { category: "Musik", day: "Tag 2" }).length, 1);
  assert.equal(filterProgram(program, { query: "nicht vorhanden" }).length, 0);
});

test("liefert sortierte Kategorien und die Reihenfolge der Tage", () => {
  const sample = [
    { category: "Musik", day: "Tag 2" },
    { category: "Auftakt", day: "Tag 1" },
    { category: "Musik", day: "Tag 2" },
  ];
  assert.deepEqual(getCategories(sample), ["Auftakt", "Musik"]);
  assert.deepEqual(getDays(sample), ["Tag 2", "Tag 1"]);
});

test("toleriert kaputte oder unpassende gespeicherte Daten", () => {
  assert.deepEqual(parseStoredList("{kaputt"), []);
  assert.deepEqual(parseStoredList('["a", 3, null, "b"]'), ["a", "b"]);
  assert.deepEqual(parsePersonalItems('{"id":"x"}'), []);
  assert.equal(parsePersonalItems('[{"id":"x","title":"Idee","category":"Eigenes"}]').length, 1);
});

test("importiert nur bekannte IDs und lehnt ungültige Dateien ab", () => {
  const allowed = ["willkommen", "musik-am-see"];
  assert.deepEqual(parseImport('{"saved":[{"id":"willkommen"},"musik-am-see","weg"]}', allowed), {
    ok: true,
    ids: ["willkommen", "musik-am-see"],
  });
  assert.deepEqual(parseImport("[]", allowed), { ok: true, ids: [] });
  assert.equal(parseImport("defekt", allowed).ok, false);
  assert.equal(parseImport('{"saved":["weg"]}', allowed).ok, false);
  assert.equal(parseImport('{"saved":"willkommen"}', allowed).ok, false);
});
