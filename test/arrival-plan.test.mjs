import test from "node:test";
import assert from "node:assert/strict";
import { adminToken, cookieFrom, createVerifier, makeHarness, request } from "./helpers.mjs";
import {
  aggregateArrivalPlan,
  classifyMeal,
  normalizeDays,
  normalizeMealTimes,
  normalizePlanInput,
} from "../public/anmeldung/arrival-plan.js";

const DAYS = ["2027-07-30", "2027-07-31", "2027-08-01"];

test("A2: Tageszeit-Raster und Reihenfolge-Validierung", () => {
  assert.deepEqual(normalizeDays(DAYS), DAYS);
  assert.equal(normalizeDays([...DAYS, "2027-08-02"]), null, "kein vierter Tag");
  assert.equal(normalizeDays(["2027-08-01", "2027-07-30", "2027-07-31"]), null);
  assert.equal(normalizeDays(["2027-07-30", "2027-02-30", "2027-08-01"]), null);
  assert.equal(normalizeDays(["2027-07-30", "2027-07-31", "2027-08-02"]), null, "Tage müssen aufeinander folgen");
  assert.deepEqual(normalizeDays(["2027-12-30", "2027-12-31", "2028-01-01"]), ["2027-12-30", "2027-12-31", "2028-01-01"]);
  assert.deepEqual(normalizeMealTimes({ breakfast: "08:15", lunch: "13:00", dinner: "19:30" }), {
    breakfast: "08:15",
    lunch: "13:00",
    dinner: "19:30",
  });
  assert.equal(normalizeMealTimes({ breakfast: "25:00", lunch: "13:00", dinner: "19:00" }), null);

  const ok = normalizePlanInput(
    { arrivalDay: "2027-07-30", arrivalSlot: "morning", departureDay: "2027-08-01", departureSlot: "afternoon" },
    DAYS,
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.plan.arrival_day, "2027-07-30");

  // Beide leer = noch offen.
  assert.equal(normalizePlanInput({}, DAYS).ok, true);
  // Teilweise Angaben sind ungültig, kein stilles Raten.
  assert.equal(normalizePlanInput({ arrivalDay: "2027-07-30" }, DAYS).ok, false);
  assert.equal(normalizePlanInput({ arrivalSlot: "morning" }, DAYS).ok, false);
  assert.equal(normalizePlanInput({ arrivalDay: "2027-07-29", arrivalSlot: "morning" }, DAYS).ok, false);
  assert.equal(normalizePlanInput({ arrivalDay: "2027-07-30", arrivalSlot: "dawn" }, DAYS).ok, false);
  // Rückwärts am selben Tag.
  assert.equal(
    normalizePlanInput(
      { arrivalDay: "2027-07-31", arrivalSlot: "night", departureDay: "2027-07-31", departureSlot: "afternoon" },
      DAYS,
    ).ok,
    false,
  );
  assert.equal(
    normalizePlanInput(
      { arrivalDay: "2027-07-31", arrivalSlot: "afternoon", departureDay: "2027-07-30", departureSlot: "night" },
      DAYS,
    ).ok,
    false,
  );
  // Gleicher Tag aufsteigend und Nacht über Mitternacht sind gültig.
  assert.equal(
    normalizePlanInput(
      { arrivalDay: "2027-07-31", arrivalSlot: "afternoon", departureDay: "2027-07-31", departureSlot: "night" },
      DAYS,
    ).ok,
    true,
  );
  assert.equal(
    normalizePlanInput(
      { arrivalDay: "2027-07-31", arrivalSlot: "night", departureDay: "2027-07-31", departureSlot: "night" },
      DAYS,
    ).ok,
    true,
  );
});

test("A2: konservative Mahlzeiten-Regel (sicher vs. möglich, Nacht über Mitternacht)", () => {
  const plan = {
    arrival_day: "2027-07-30",
    arrival_slot: "morning",
    departure_day: "2027-08-01",
    departure_slot: "afternoon",
  };
  // Freitag 09:00 Frühstück: Anreise könnte erst um 12 kommen -> nur möglich.
  assert.deepEqual(classifyMeal(plan, 9 * 60, DAYS), { certain: false, possible: true });
  // Freitag 13:00 Mittagessen: nach spätestens Ankunft (12) und vor frühester Abreise (So 12) -> sicher.
  assert.deepEqual(classifyMeal(plan, 13 * 60, DAYS), { certain: true, possible: false });
  // Sonntag 13:00 Mittagessen: Abreise Sonntag nachmittags beginnt um 12 -> nicht sicher, aber möglich.
  assert.deepEqual(classifyMeal(plan, 2 * 1440 + 13 * 60, DAYS), { certain: false, possible: true });
  // Sonntag 19:00 Abendessen: späteste Abreise 18 Uhr -> nicht anwesend.
  assert.deepEqual(classifyMeal(plan, 2 * 1440 + 19 * 60, DAYS), { certain: false, possible: false });

  // Nacht über Mitternacht: Anreise Sa Nacht (frühestens 18:00, spätestens So 06:00),
  // Abreise So Nacht (frühestens 18:00, spätestens Mo 06:00).
  const night = {
    arrival_day: "2027-07-31",
    arrival_slot: "night",
    departure_day: "2027-08-01",
    departure_slot: "night",
  };
  // Sonntag Frühstück 09:00: Ankunft spätestens So 06:00, Abreise frühestens So 18:00 -> sicher.
  assert.deepEqual(classifyMeal(night, 2 * 1440 + 9 * 60, DAYS), { certain: true, possible: false });
  // Sonntag Abendessen 19:00: Abreise beginnt 18:00 -> nur möglich.
  assert.deepEqual(classifyMeal(night, 2 * 1440 + 19 * 60, DAYS), { certain: false, possible: true });
});

test("A2: Aggregation trennt Zugesagte, Ungeklärte, Parteigrößen und Mahlzeiten", () => {
  const rows = [
    {
      attendance: "zugesagt",
      adults: 2,
      children: 1,
      guests_count: 3,
      arrival_day: "2027-07-30",
      arrival_slot: "morning",
      departure_day: "2027-08-01",
      departure_slot: "afternoon",
    },
    {
      attendance: "zugesagt",
      adults: 2,
      children: 0,
      guests_count: 2,
      arrival_day: "",
      arrival_slot: "",
      departure_day: "",
      departure_slot: "",
      arrival: "irgendwann Samstag",
    },
    { attendance: "noch_offen", adults: 4, children: 0, guests_count: 4 },
    { attendance: "abgesagt", adults: 3, children: 0, guests_count: 3 },
  ];
  const result = aggregateArrivalPlan(rows, {
    days: DAYS,
    mealTimes: { breakfast: "09:00", lunch: "13:00", dinner: "19:00" },
  });
  assert.deepEqual(result.totals, {
    totalGuests: 12,
    totalAttendees: 5,
    plannedAttendees: 3,
    fullyPlannedAttendees: 3,
    partialAttendees: 0,
    unresolvedAttendees: 2,
    timingUnknownAttendees: 2,
  });
  assert.equal(result.arrivals["2027-07-30"].morning, 3);
  assert.equal(result.departures["2027-08-01"].afternoon, 3);
  // Freitag Mittagessen: sicher 3, Abendessen: sicher 3.
  assert.equal(result.mealsByDay["2027-07-30"].lunch.certain, 3);
  assert.equal(result.mealsByDay["2027-07-30"].dinner.certain, 3);
  // Freitag Frühstück: nur möglich; Sonntag Mittag: nur möglich; Sonntag Abend: 0.
  assert.deepEqual(result.mealsByDay["2027-07-30"].breakfast, { certain: 0, possible: 3, unknown: 2 });
  assert.deepEqual(result.mealsByDay["2027-08-01"].lunch, { certain: 0, possible: 3, unknown: 2 });
  assert.deepEqual(result.mealsByDay["2027-08-01"].dinner, { certain: 0, possible: 0, unknown: 2 });
  // Ungeklärte Partei (2 Personen) wird nicht in sichere Zahlen gemischt.
  const lunchTotal = result.mealTotals.find((meal) => meal.key === "lunch");
  assert.equal(lunchTotal.certain, 6, "Fr + Sa Mittag sicher (je 3 Personen)");
  assert.equal(lunchTotal.possible, 3, "So Mittag nur möglich");
  assert.equal(lunchTotal.max, 9);
  assert.equal(lunchTotal.unknownPerDay, 2, "Ungeklärte Personen separat, nicht im Maximum");
  assert.equal(result.mealsByDay["2027-07-30"].lunch.unknown, 2);
});

test("A2: Spark-Oracle – vollständig, teilweise und ungeklärt getrennt", () => {
  const rows = [
    {
      attendance: "zugesagt",
      adults: 2,
      children: 1,
      guests_count: 3,
      arrival_day: "2027-07-30",
      arrival_slot: "afternoon",
      departure_day: "2027-08-01",
      departure_slot: "morning",
    },
    { attendance: "zugesagt", adults: 2, children: 0, guests_count: 2, arrival: "Samstag?", departure: "Sonntag?" },
    {
      attendance: "zugesagt",
      adults: 1,
      children: 0,
      guests_count: 1,
      arrival_day: "2027-07-31",
      arrival_slot: "morning",
    },
    { attendance: "abgesagt", adults: 3, children: 0, guests_count: 3, arrival_day: "2027-07-30", arrival_slot: "morning", departure_day: "2027-08-01", departure_slot: "night" },
  ];
  const result = aggregateArrivalPlan(rows, {
    days: DAYS,
    mealTimes: { breakfast: "09:00", lunch: "13:00", dinner: "19:00" },
  });
  assert.equal(result.totals.totalAttendees, 6);
  assert.equal(result.totals.fullyPlannedAttendees, 3);
  assert.equal(result.totals.partialAttendees, 1);
  assert.equal(result.totals.unresolvedAttendees, 2);
  assert.equal(result.totals.timingUnknownAttendees, 3);
  assert.equal(result.totals.plannedAttendees, 4);
  // Bekannter Endpunkt der Teilangabe wird gezählt, der fehlende nicht geraten.
  assert.equal(result.arrivals["2027-07-30"].afternoon, 3);
  assert.equal(result.arrivals["2027-07-31"].morning, 1);
  assert.equal(result.departures["2027-08-01"].morning, 3);
  assert.equal(Object.values(result.departures["2027-08-01"]).reduce((a, b) => a + b, 0), 3);
  // Abgesagte Person (3) taucht nirgends auf.
  assert.equal(result.arrivals["2027-07-30"].morning, 0);
  // Exaktes Mahlzeiten-Oracle für die 3er-Party (Freitag nachmittags -> Sonntag vormittags).
  assert.deepEqual(result.mealsByDay["2027-07-30"].lunch, { certain: 0, possible: 3, unknown: 3 });
  assert.deepEqual(result.mealsByDay["2027-07-30"].dinner, { certain: 3, possible: 0, unknown: 3 });
  for (const meal of ["breakfast", "lunch", "dinner"]) {
    assert.deepEqual(result.mealsByDay["2027-07-31"][meal], { certain: 3, possible: 0, unknown: 3 });
  }
  assert.deepEqual(result.mealsByDay["2027-08-01"].breakfast, { certain: 0, possible: 3, unknown: 3 });
  assert.deepEqual(result.mealsByDay["2027-08-01"].lunch, { certain: 0, possible: 0, unknown: 3 });
  // Teilangabe und Alt-Freitext werden nicht in sichere/mögliche Zahlen gemischt.
  const lunchTotal = result.mealTotals.find((meal) => meal.key === "lunch");
  assert.equal(lunchTotal.certain, 3);
  assert.equal(lunchTotal.possible, 3);
  assert.equal(lunchTotal.max, 6);
  assert.equal(lunchTotal.unknownPerDay, 3);
});

test("A2: Gast-API validiert Planung, Revision, Legacy-Erhalt und Admin-Auswertung", async () => {
  const { verifier, pair } = createVerifier();
  const h = await makeHarness({ cfVerifier: verifier });
  try {
    const owner = { "cf-access-jwt-assertion": adminToken({ pair }) };
    await request(h.base, "/api/auth/request-code", { method: "POST", body: { email: "gast@example.test" } });
    const login = await request(h.base, "/api/auth/login", {
      method: "POST",
      body: { email: "gast@example.test", code: h.sentEmails[0].code },
    });
    const cookie = cookieFrom(login.response);

    // Alt-Freitext bleibt erhalten, strukturierte Felder bleiben leer (kein Raten).
    const legacy = await request(h.base, "/api/me/registration", {
      method: "PUT",
      cookie,
      body: {
        displayName: "Gast",
        adults: 2,
        children: 1,
        attendance: "zugesagt",
        arrival: "Freitagabend",
        departure: "Sonntagmittag",
        privacyAccepted: true,
      },
    });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.data.registration.arrival, "Freitagabend");
    assert.equal(legacy.data.registration.arrival_day, "");
    assert.equal(legacy.data.registration.revision, 2);
    let plan = await request(h.base, "/admin/api/plan", { headers: owner });
    assert.equal(plan.status, 200);
    assert.equal(plan.data.plan.totals.unresolvedAttendees, 3);
    assert.equal(plan.data.plan.totals.partialAttendees, 0);
    assert.equal(plan.data.plan.totals.plannedAttendees, 0);
    assert.equal(plan.data.plan.mealTotals[0].certain, 0);
    assert.equal(plan.data.plan.mealTotals[0].unknownPerDay, 3);

    const before = legacy.data.registration.revision;
    const structured = await request(h.base, "/api/me/registration", {
      method: "PUT",
      cookie,
      body: {
        displayName: "Gast",
        adults: 2,
        children: 1,
        attendance: "zugesagt",
        arrival: legacy.data.registration.arrival,
        departure: legacy.data.registration.departure,
        arrivalDay: "2027-07-30",
        arrivalSlot: "morning",
        departureDay: "2027-08-01",
        departureSlot: "afternoon",
        expectedRevision: before,
      },
    });
    assert.equal(structured.status, 200);
    assert.equal(structured.data.registration.arrival_day, "2027-07-30");
    assert.equal(structured.data.registration.arrival_slot, "morning");
    assert.equal(structured.data.registration.departure_day, "2027-08-01");
    assert.equal(structured.data.registration.departure_slot, "afternoon");
    assert.equal(structured.data.registration.revision, before + 1);
    assert.equal(structured.data.registration.arrival, "Freitagabend", "Legacy-Text bleibt erhalten");

    // Veraltete Revision -> 409, kein Überschreiben.
    const stale = await request(h.base, "/api/me/registration", {
      method: "PUT",
      cookie,
      body: {
        displayName: "Gast",
        adults: 2,
        children: 1,
        attendance: "zugesagt",
        arrivalDay: "2027-07-31",
        arrivalSlot: "morning",
        departureDay: "2027-08-01",
        departureSlot: "afternoon",
        expectedRevision: before,
      },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.conflict, true);
    assert.equal(stale.data.registration.arrival_day, "2027-07-30");

    // Rückwärts/teilweise/unbekannt -> 400.
    for (const invalid of [
      { arrivalDay: "2027-07-31", arrivalSlot: "night", departureDay: "2027-07-31", departureSlot: "morning" },
      { arrivalDay: "2027-07-31", arrivalSlot: "morning", departureDay: "2027-08-01" },
      { arrivalDay: "2027-07-29", arrivalSlot: "morning" },
      { arrivalDay: "2027-07-31", arrivalSlot: "mittags" },
    ]) {
      const res = await request(h.base, "/api/me/registration", {
        method: "PUT",
        cookie,
        body: { displayName: "Gast", attendance: "zugesagt", ...invalid },
      });
      assert.equal(res.status, 400, JSON.stringify(invalid));
    }

    const adminTokenHeader = owner;
    plan = await request(h.base, "/admin/api/plan", { headers: adminTokenHeader });
    const p = plan.data.plan;
    assert.equal(p.totals.totalAttendees, 3);
    assert.equal(p.totals.plannedAttendees, 3);
    assert.equal(p.totals.fullyPlannedAttendees, 3);
    assert.equal(p.totals.partialAttendees, 0);
    assert.equal(p.totals.unresolvedAttendees, 0);
    assert.equal(p.totals.timingUnknownAttendees, 0);
    assert.equal(p.arrivals["2027-07-30"].morning, 3);
    assert.equal(p.departures["2027-08-01"].afternoon, 3);
    assert.equal(p.mealsByDay["2027-07-30"].lunch.certain, 3);
    assert.equal(p.mealsByDay["2027-07-30"].breakfast.possible, 3);
    assert.equal(p.mealsByDay["2027-08-01"].lunch.possible, 3);
    assert.equal(p.mealsByDay["2027-08-01"].dinner.certain, 0);

    // Teilangabe (nur Anreise) ist erlaubt, zählt aber nicht als vollständig geplant.
    const partial = await request(h.base, "/api/me/registration", {
      method: "PUT",
      cookie,
      body: {
        displayName: "Gast",
        adults: 2,
        children: 1,
        attendance: "zugesagt",
        arrival: "Freitagabend",
        departure: "Sonntagmittag",
        arrivalDay: "2027-07-30",
        arrivalSlot: "morning",
        departureDay: "",
        departureSlot: "",
      },
    });
    assert.equal(partial.status, 200);
    plan = await request(h.base, "/admin/api/plan", { headers: owner });
    assert.equal(plan.data.plan.totals.fullyPlannedAttendees, 0);
    assert.equal(plan.data.plan.totals.partialAttendees, 3);
    assert.equal(plan.data.plan.totals.unresolvedAttendees, 0);
    assert.equal(plan.data.plan.totals.timingUnknownAttendees, 3);
    assert.equal(plan.data.plan.mealTotals[0].unknownPerDay, 3);
    assert.equal(plan.data.plan.mealTotals[0].certain, 0);
    assert.equal(plan.data.plan.mealTotals[0].possible, 0);
    assert.equal(plan.data.plan.arrivals["2027-07-30"].morning, 3);
    assert.equal(Object.values(plan.data.plan.departures["2027-08-01"]).reduce((a, b) => a + b, 0), 0);

    // Admin-API nur für Admins, nicht für Gäste.
    const guestPlan = await request(h.base, "/admin/api/plan", { cookie });
    assert.ok([401, 403].includes(guestPlan.status));

    // Event-Konfiguration: genau 3 Tage, gültige Mahlzeiten; geänderte Tage gelten sofort.
    const adminGuestPlan = await request(h.base, "/admin/api/plan", {
      headers: { "cf-access-jwt-assertion": adminToken({ email: "other@example.test", pair }) },
    });
    assert.ok([401, 403].includes(adminGuestPlan.status), "Nicht-Admin ohne Adminrolle wird abgelehnt");
    const badDays = await request(h.base, "/admin/api/event", {
      method: "PUT",
      headers: owner,
      body: { days: [...DAYS, "2027-08-02"] },
    });
    assert.equal(badDays.status, 400);
    const badMeals = await request(h.base, "/admin/api/event", {
      method: "PUT",
      headers: owner,
      body: { mealTimes: { breakfast: "9", lunch: "13:00", dinner: "19:00" } },
    });
    assert.equal(badMeals.status, 400);
    const changedDays = await request(h.base, "/admin/api/event", {
      method: "PUT",
      headers: owner,
      body: { days: ["2027-08-06", "2027-08-07", "2027-08-08"] },
    });
    assert.equal(changedDays.status, 200);
    assert.deepEqual(changedDays.data.event.days, ["2027-08-06", "2027-08-07", "2027-08-08"]);
    const me = await request(h.base, "/api/me", { cookie });
    assert.deepEqual(me.data.festival.days, ["2027-08-06", "2027-08-07", "2027-08-08"]);
    const oldDayNowInvalid = await request(h.base, "/api/me/registration", {
      method: "PUT",
      cookie,
      body: {
        displayName: "Gast",
        attendance: "zugesagt",
        arrivalDay: "2027-07-30",
        arrivalSlot: "morning",
        departureDay: "2027-08-01",
        departureSlot: "afternoon",
      },
    });
    assert.equal(oldDayNowInvalid.status, 400);
  } finally {
    await h.close();
  }
});
