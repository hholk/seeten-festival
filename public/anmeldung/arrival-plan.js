// Grobe Tageszeit-Raster für Anreise/Abreise und konservative Mahlzeiten-Schätzung.
// Die Bänder sind absichtlich grob (keine exakten Uhrzeiten) und werden sowohl
// im Gästeformular als auch serverseitig für Validierung und Admin-Auswertung genutzt.

export const ARRIVAL_SLOTS = [
  { key: "morning", label: "Vormittag", hint: "bis 12 Uhr", startMinutes: 0, endMinutes: 720 },
  { key: "afternoon", label: "Nachmittag", hint: "12–18 Uhr", startMinutes: 720, endMinutes: 1080 },
  { key: "night", label: "Abend/Nacht", hint: "ab 18 Uhr", startMinutes: 1080, endMinutes: 1800 },
];
// "night" endet am Folgetag um 06:00 (1800 Minuten ab Tagesbeginn) – Übernachtung
// über Mitternacht wird damit explizit abgebildet.

export const SLOT_KEYS = ARRIVAL_SLOTS.map((slot) => slot.key);
const SLOT_MAP = new Map(ARRIVAL_SLOTS.map((slot, index) => [slot.key, { ...slot, index }]));

export const MEAL_DEFS = [
  { key: "breakfast", label: "Frühstück", defaultTime: "09:00" },
  { key: "lunch", label: "Mittagessen", defaultTime: "13:00" },
  { key: "dinner", label: "Abendessen", defaultTime: "19:00" },
];

export function isIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function parseTimeToMinutes(value) {
  if (typeof value !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return null;
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
}

export function normalizeDays(value) {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const days = value.map((entry) => (typeof entry === "string" ? entry.trim() : ""));
  if (!days.every(isIsoDate)) return null;
  if (!(days[0] < days[1] && days[1] < days[2])) return null;
  return days;
}

export function normalizeMealTimes(value) {
  const input = value && typeof value === "object" ? value : {};
  const result = {};
  for (const def of MEAL_DEFS) {
    const raw = input[def.key] ?? def.defaultTime;
    if (parseTimeToMinutes(raw) === null) return null;
    result[def.key] = raw;
  }
  return result;
}

export function dayLabel(iso) {
  if (!isIsoDate(iso)) return iso;
  const [year, month, day] = iso.split("-").map(Number);
  return new Intl.DateTimeFormat("de-DE", {
    weekday: "short",
    day: "2-digit",
    month: "2-digit",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

export function slotLabel(slotKey, { withHint = true } = {}) {
  const slot = SLOT_MAP.get(slotKey);
  if (!slot) return "";
  return withHint ? `${slot.label} (${slot.hint})` : slot.label;
}

export function encodePlanValue(day, slot) {
  return day && slot ? `${day}|${slot}` : "";
}

export function decodePlanValue(value) {
  if (typeof value !== "string" || !value.includes("|")) return { day: "", slot: "" };
  const [day, slot] = value.split("|");
  return { day: day || "", slot: slot || "" };
}

export function planValueLabel(day, slot) {
  if (!day || !slot || !isIsoDate(day) || !SLOT_MAP.has(slot)) return "Noch offen";
  return `${dayLabel(day)} · ${slotLabel(slot)}`;
}

// Validiert eine gespeicherte oder eingegebene Planung gegen die Event-Tage.
export function normalizePlanInput(input, days) {
  const allowedDays = normalizeDays(days) || [];
  const pick = (key) => {
    const raw = input?.[key];
    return typeof raw === "string" ? raw.trim() : "";
  };
  const arrivalDay = pick("arrivalDay");
  const arrivalSlot = pick("arrivalSlot");
  const departureDay = pick("departureDay");
  const departureSlot = pick("departureSlot");

  if (Boolean(arrivalDay) !== Boolean(arrivalSlot)) {
    return { ok: false, error: "Bitte für die Anreise Tag und Tageszeit wählen oder beides auf „Noch offen“ lassen." };
  }
  if (Boolean(departureDay) !== Boolean(departureSlot)) {
    return { ok: false, error: "Bitte für die Abreise Tag und Tageszeit wählen oder beides auf „Noch offen“ lassen." };
  }
  for (const [day, slot, label] of [
    [arrivalDay, arrivalSlot, "Anreise"],
    [departureDay, departureSlot, "Abreise"],
  ]) {
    if (!day && !slot) continue;
    if (!allowedDays.includes(day)) return { ok: false, error: `Unbekannter Tag für die ${label}.` };
    if (!SLOT_MAP.has(slot)) return { ok: false, error: `Unbekannte Tageszeit für die ${label}.` };
  }
  if (arrivalDay && departureDay) {
    const arrivalDayIndex = allowedDays.indexOf(arrivalDay);
    const departureDayIndex = allowedDays.indexOf(departureDay);
    const arrivalSlotIndex = SLOT_MAP.get(arrivalSlot).index;
    const departureSlotIndex = SLOT_MAP.get(departureSlot).index;
    const backwards =
      departureDayIndex < arrivalDayIndex ||
      (departureDayIndex === arrivalDayIndex && departureSlotIndex < arrivalSlotIndex);
    if (backwards) {
      return { ok: false, error: "Die Abreise muss nach der Anreise liegen." };
    }
  }
  return {
    ok: true,
    plan: {
      arrival_day: arrivalDay,
      arrival_slot: arrivalSlot,
      departure_day: departureDay,
      departure_slot: departureSlot,
    },
  };
}

export function hasStructuredPlan(registration) {
  const arrival = Boolean(registration?.arrival_day && registration?.arrival_slot);
  const departure = Boolean(registration?.departure_day && registration?.departure_slot);
  return arrival || departure;
}

function dayMinutes(day, days) {
  const index = days.indexOf(day);
  return index < 0 ? null : index * 1440;
}

// Liefert das explizite Anwesenheitsfenster in Minuten ab Tag 0, 00:00.
// earliest = frühester Zeitpunkt der Ankunft, latest = späteste Ankunft;
// departureEarliest = früheste Abreise, departureLatest = späteste Abreise.
export function presenceWindow(registration, days) {
  const arrival = SLOT_MAP.get(registration?.arrival_slot);
  const departure = SLOT_MAP.get(registration?.departure_slot);
  const arrivalBase = dayMinutes(registration?.arrival_day, days);
  const departureBase = dayMinutes(registration?.departure_day, days);
  if (!arrival || !departure || arrivalBase === null || departureBase === null) return null;
  return {
    arrivalEarliest: arrivalBase + arrival.startMinutes,
    arrivalLatest: arrivalBase + arrival.endMinutes,
    departureEarliest: departureBase + departure.startMinutes,
    departureLatest: departureBase + departure.endMinutes,
  };
}

// Konservative Regel:
// - sicher: Mahlzeit liegt zwischen spätestens Ankunft und frühester Abreise.
// - möglich: Mahlzeit liegt irgendwo zwischen frühester Ankunft und spätester Abreise,
//   aber nicht im sicheren Fenster.
// - sonst: nicht gezählt. Unbekannte/Altangaben werden nie geraten.
export function classifyMeal(registration, mealMinutes, days) {
  const window = presenceWindow(registration, days);
  if (!window) return { certain: false, possible: false };
  const certain = window.arrivalLatest <= mealMinutes && mealMinutes < window.departureEarliest;
  if (certain) return { certain: true, possible: false };
  const possible = window.arrivalEarliest <= mealMinutes && mealMinutes < window.departureLatest;
  return { certain: false, possible };
}

export function peopleCount(registration) {
  const adults = Number(registration?.adults);
  const children = Number(registration?.children);
  if (Number.isFinite(adults) || Number.isFinite(children)) {
    const sum = Math.max(0, Number.isFinite(adults) ? adults : 0) + Math.max(0, Number.isFinite(children) ? children : 0);
    if (sum > 0) return sum;
  }
  return Math.max(1, Number(registration?.guests_count) || 1);
}

function emptySlotCounts() {
  return { morning: 0, afternoon: 0, night: 0 };
}

// Aggregiert ausschließlich aggregierte Zahlen (keine personenbezogenen Daten).
// Eine Registrierung entspricht einer Partei; alle Personen dieser Partei teilen
// sich die gespeicherte Planung, weil es keine personenscharfe Planung gibt.
export function aggregateArrivalPlan(registrations, event) {
  const days = normalizeDays(event?.days) || [];
  const mealTimes = normalizeMealTimes(event?.mealTimes) || normalizeMealTimes({});
  const meals = MEAL_DEFS.map((def) => ({
    key: def.key,
    label: def.label,
    time: mealTimes[def.key],
    minutes: parseTimeToMinutes(mealTimes[def.key]),
  }));

  const arrivals = {};
  const departures = {};
  for (const day of days) {
    arrivals[day] = emptySlotCounts();
    departures[day] = emptySlotCounts();
  }
  const mealsByDay = {};
  for (const day of days) {
    mealsByDay[day] = {};
    for (const meal of meals) mealsByDay[day][meal.key] = { certain: 0, possible: 0 };
  }

  let totalGuests = 0;
  let totalAttendees = 0;
  let plannedAttendees = 0;
  let unresolvedAttendees = 0;
  const rows = Array.isArray(registrations) ? registrations : [];

  for (const registration of rows) {
    if (!registration) continue;
    const people = peopleCount(registration);
    totalGuests += people;
    if (registration.attendance !== "zugesagt") continue;
    totalAttendees += people;
    const plan = normalizePlanInput(
      {
        arrivalDay: registration.arrival_day,
        arrivalSlot: registration.arrival_slot,
        departureDay: registration.departure_day,
        departureSlot: registration.departure_slot,
      },
      days,
    );
    if (!plan.ok || (!plan.plan.arrival_day && !plan.plan.departure_day)) {
      // Fehlende, ungültige oder nur als Alt-Freitext vorliegende Angaben
      // bleiben explizit ungeklärt und werden nicht in sichere Zahlen gemischt.
      unresolvedAttendees += people;
      continue;
    }
    if (plan.plan.arrival_day) arrivals[plan.plan.arrival_day][plan.plan.arrival_slot] += people;
    if (plan.plan.departure_day) departures[plan.plan.departure_day][plan.plan.departure_slot] += people;
    plannedAttendees += people;

    days.forEach((day, dayIndex) => {
      for (const meal of meals) {
        const point = dayIndex * 1440 + meal.minutes;
        const result = classifyMeal(plan.plan, point, days);
        if (result.certain) mealsByDay[day][meal.key].certain += people;
        if (result.possible) mealsByDay[day][meal.key].possible += people;
      }
    });
  }

  const mealTotals = meals.map((meal) => {
    let certain = 0;
    let possible = 0;
    for (const day of days) {
      certain += mealsByDay[day][meal.key].certain;
      possible += mealsByDay[day][meal.key].possible;
    }
    return { key: meal.key, label: meal.label, time: meal.time, certain, possible, max: certain + possible };
  });

  return {
    days: days.map((date) => ({ date, label: dayLabel(date) })),
    slots: ARRIVAL_SLOTS.map((slot) => ({ key: slot.key, label: slot.label, hint: slot.hint })),
    meals,
    mealTotals,
    mealsByDay,
    arrivals,
    departures,
    totals: {
      totalGuests,
      totalAttendees,
      plannedAttendees,
      unresolvedAttendees,
    },
    rules: {
      slots: "Vormittag bis 12 Uhr, Nachmittag 12–18 Uhr, Abend/Nacht ab 18 Uhr bis 06 Uhr am Folgetag.",
      meals:
        "Sicher = Mahlzeit liegt zwischen spätestens Ankunft und frühester Abreise. Möglich = zusätzlich zwischen frühester Ankunft und spätester Abreise. Grobe Schätzung, keine Garantie.",
    },
  };
}
