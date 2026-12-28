import { createTodoBoard } from "./todos.js";
import { createApiClient } from "../api-client.js";

const api = createApiClient();

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

let state = {
  me: null,
  overview: null,
  invitations: [],
  answers: [],
  content: {},
  photoAlbum: null,
  newsletter: null,
  todoBoard: null,
};

function el(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function fmtDate(value) {
  if (!value) return "–";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("de-DE", { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function showError(message) {
  const box = $("#admin-error");
  box.textContent = message;
  box.hidden = !message;
  if (message) {
    window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  }
}

function prefersReducedMotion() {
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
}

const paneMeta = {
  overview: { title: "Start", subtitle: "Überblick über Zusagen, Planung und letzte Aktivitäten." },
  guests: { title: "Anmeldungen", subtitle: "Alle Gäste filtern, durchsuchen und im Seitenfenster bearbeiten." },
  invitations: { title: "Einladungen", subtitle: "Persönliche Zugangscodes erzeugen, verwalten oder widerrufen." },
  answers: { title: "Antworten", subtitle: "Rohübersicht aller eingegangenen Gästeantworten." },
  newsletter: { title: "Newsletter", subtitle: "Nachrichten an Abonnenten schreiben, prüfen und versenden." },
  todos: { title: "Todos", subtitle: "Karten per Ziehen und Ablegen organisieren, Listen verwalten und Checklisten pflegen." },
  event: { title: "Festivaldaten", subtitle: "Termin, Ort, Hinweise und Anmeldeeinstellungen." },
  content: { title: "Inhalte & Fotos", subtitle: "Texte der Start- und Gästeseite sowie Fotoalbum-Link pflegen." },
  team: { title: "Team", subtitle: "Wer Zugriff auf den Adminbereich hat." },
  mcp: { title: "KI / MCP", subtitle: "Privater KI-Zugang per MCP mit OAuth 2.1 – Einrichtung für ChatGPT und Claude, Berechtigungen und Widerruf." },
};

function showPane(name) {
  $$(".tab").forEach((tab) => {
    const active = tab.dataset.tab === name;
    tab.classList.toggle("is-active", active);
    if (active) {
      tab.setAttribute("aria-current", "page");
      const meta = paneMeta[name];
      $("#pane-title").textContent = meta?.title || tab.querySelector(".nav-label")?.textContent || tab.textContent;
      const subtitle = $("#pane-subtitle");
      if (subtitle) subtitle.textContent = meta?.subtitle || "";
      tab.scrollIntoView({ block: "nearest", inline: "nearest" });
    } else tab.removeAttribute("aria-current");
  });
  $$(".admin-pane").forEach((pane) => {
    pane.hidden = pane.id !== `pane-${name}`;
  });
  document.body.classList.toggle("is-todos-view", name === "todos");
}

function setMessage(selector, message, type = "ok") {
  const element = $(selector);
  element.textContent = message;
  element.className = `alert${type === "error" ? " alert-error" : type === "ok" ? " alert-ok" : ""}`;
  element.hidden = !message;
}

const campingLabels = {
  zelt: "Zelt",
  camper: "Camper / Van",
  wohnwagen: "Wohnwagen",
  halle: "In der Halle",
  ohne: "Heimschläfer",
  noch_offen: "Noch offen",
};

const foodLabels = {
  alles: "Alles",
  vegetarisch: "Vegetarisch",
  vegan: "Vegan",
  sonstiges: "Sonstiges",
  noch_offen: "Noch offen",
};

function renderBars(containerSelector, counts, labels, metaSelector) {
  const values = Object.keys(labels).map((key) => Number(counts?.[key] || 0));
  const total = values.reduce((sum, v) => sum + v, 0);
  const max = Math.max(1, ...values);
  if (metaSelector) {
    const meta = $(metaSelector);
    if (meta) meta.textContent = total ? `${total} Anmeldungen (Gruppenangabe)` : "Noch keine Daten";
  }
  $(containerSelector).replaceChildren(
    ...Object.values(labels).map((label, index) => {
      const count = values[index];
      const pct = total ? Math.round((count / total) * 100) : 0;
      const li = el("li");
      const bar = el("progress");
      bar.max = max;
      bar.value = count;
      bar.setAttribute("aria-label", label);
      const metric = el("strong");
      metric.append(document.createTextNode(`${count} `));
      metric.append(el("span", "bar-pct", `${pct}%`));
      li.append(el("span", "", label), bar, metric);
      return li;
    }),
  );
}

function setNavCount(id, count) {
  const node = $(id);
  if (!node) return;
  const value = Number(count || 0);
  node.textContent = String(value);
  node.hidden = value <= 0;
}

function renderTrendChart(invitations) {
  const container = $("#trend-chart");
  const meta = $("#trend-meta");
  if (!container) return;
  container.replaceChildren();

  const accepted = (invitations || [])
    .filter((item) => !item.revoked_at && item.attendance === "zugesagt")
    .map((item) => {
      const ts = item.registration_updated_at || item.updated_at || item.created_at;
      const date = ts ? new Date(ts) : null;
      return date && !Number.isNaN(date.getTime())
        ? { date, people: Math.max(1, Number(item.adults || 1) + Number(item.children || 0)) }
        : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.date - b.date);

  const totalPeople = accepted.reduce((sum, entry) => sum + entry.people, 0);
  if (meta) meta.textContent = accepted.length ? `${totalPeople} Personen · ${accepted.length} ${accepted.length === 1 ? "Zusage" : "Zusagen"}` : "Noch keine Zusagen";

  const summary = el("div", "trend-summary");
  summary.append(
    el("strong", "", `${totalPeople} ${totalPeople === 1 ? "Person" : "Personen"}`),
    el("span", "", accepted.length ? "kumulierte Zusagen über Zeit" : "Sobald Gäste zusagen, erscheint hier der Verlauf."),
  );
  container.append(summary);

  if (!accepted.length) {
    container.append(el("p", "trend-empty", "Aktuell liegen noch keine bestätigten Zusagen vor."));
    return;
  }

  // Group cumulative people by day.
  const byDay = new Map();
  for (const entry of accepted) {
    const key = entry.date.toISOString().slice(0, 10);
    byDay.set(key, (byDay.get(key) || 0) + entry.people);
  }
  const dayKeys = [...byDay.keys()].sort();
  let running = 0;
  const points = dayKeys.map((key) => {
    running += byDay.get(key);
    return { key, label: new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit" }).format(new Date(`${key}T12:00:00Z`)), value: running };
  });
  if (points.length === 1) {
    const prevDate = new Date(`${points[0].key}T12:00:00Z`);
    prevDate.setUTCDate(prevDate.getUTCDate() - 1);
    const prevLabel = new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit" }).format(prevDate);
    points.unshift({ key: prevDate.toISOString().slice(0, 10), label: prevLabel, value: 0 });
  }

  const ns = "http://www.w3.org/2000/svg";
  const svgEl = (tag, attrs = {}) => {
    const node = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  };
  const width = 560;
  const height = 148;
  const padL = 34;
  const padR = 14;
  const padT = 12;
  const padB = 26;
  const chartW = width - padL - padR;
  const chartH = height - padT - padB;
  const maxVal = Math.max(4, ...points.map((p) => p.value));
  const yMax = Math.ceil(maxVal / 2) * 2;

  const svg = svgEl("svg", { viewBox: `0 0 ${width} ${height}`, class: "trend-svg", role: "img", "aria-label": "Verlauf der zugesagten Personen" });
  const defs = svgEl("defs");
  const grad = svgEl("linearGradient", { id: "trend-area-grad", x1: "0", y1: "0", x2: "0", y2: "1" });
  grad.append(svgEl("stop", { offset: "0%", "stop-color": "#5469d4", "stop-opacity": "0.18" }));
  grad.append(svgEl("stop", { offset: "100%", "stop-color": "#5469d4", "stop-opacity": "0" }));
  defs.append(grad);
  svg.append(defs);

  // Horizontal gridlines (0, 50%, 100%).
  for (const ratio of [0, 0.5, 1]) {
    const y = padT + chartH - ratio * chartH;
    svg.append(svgEl("line", { x1: padL, y1: y, x2: width - padR, y2: y, class: "trend-grid" }));
    const lbl = svgEl("text", { x: padL - 8, y: y + 3.5, "text-anchor": "end", class: "trend-axis-text" });
    lbl.textContent = String(Math.round(yMax * ratio));
    svg.append(lbl);
  }

  const coords = points.map((p, idx) => ({
    ...p,
    x: padL + (points.length === 1 ? chartW : (idx / (points.length - 1)) * chartW),
    y: padT + chartH - (p.value / yMax) * chartH,
  }));

  const lineD = coords.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const areaD = `${lineD} L${coords[coords.length - 1].x.toFixed(1)},${(padT + chartH).toFixed(1)} L${coords[0].x.toFixed(1)},${(padT + chartH).toFixed(1)} Z`;
  svg.append(svgEl("path", { d: areaD, fill: "url(#trend-area-grad)" }));
  svg.append(svgEl("path", { d: lineD, class: "trend-line" }));

  const labelStep = Math.max(1, Math.ceil(coords.length / 6));
  coords.forEach((p, idx) => {
    const dot = svgEl("circle", { cx: p.x.toFixed(1), cy: p.y.toFixed(1), r: 3.5, class: "trend-dot" });
    const tip = svgEl("title");
    tip.textContent = `${p.label}: ${p.value} ${p.value === 1 ? "Person" : "Personen"}`;
    dot.append(tip);
    svg.append(dot);
    if (idx === 0 || idx === coords.length - 1 || idx % labelStep === 0) {
      const tx = svgEl("text", { x: p.x.toFixed(1), y: height - 6, "text-anchor": idx === 0 ? "start" : idx === coords.length - 1 ? "end" : "middle", class: "trend-axis-text" });
      tx.textContent = p.label;
      svg.append(tx);
    }
  });
  container.append(svg);
}

const priorityOrder = { urgent: 0, high: 1, medium: 2, low: 3 };

function renderOverviewTodos(snapshot) {
  const list = $("#overview-todos");
  if (!list) return;
  const todos = snapshot?.todos || [];
  const lists = snapshot?.lists || [];
  const listNames = new Map(lists.map((l) => [l.id, l.title]));
  const open = todos
    .filter((t) => t.status !== "done")
    .sort((a, b) => {
      const pa = priorityOrder[a.priority] ?? 2;
      const pb = priorityOrder[b.priority] ?? 2;
      if (pa !== pb) return pa - pb;
      if (a.due_date && b.due_date) return a.due_date.localeCompare(b.due_date);
      if (a.due_date) return -1;
      if (b.due_date) return 1;
      return 0;
    });
  setNavCount("#nav-count-todos", open.length);
  if (!open.length) {
    list.replaceChildren(el("li", "hint", "Keine offenen Aufgaben."));
    return;
  }
  list.replaceChildren(
    ...open.slice(0, 5).map((todo) => {
      const li = el("li");
      const btn = el("button", "overview-todo-row");
      btn.type = "button";
      btn.append(
        el("span", `overview-todo-dot priority-${todo.priority || "medium"}`),
        el("span", "overview-todo-title", todo.title),
        el("span", "overview-todo-meta", todo.due_date ? todo.due_date : listNames.get(todo.status) || ""),
      );
      btn.addEventListener("click", () => {
        showPane("todos");
        state.todoBoard?.openCard(todo.id);
      });
      li.append(btn);
      return li;
    }),
  );
}

function renderStats(stats, mailProvider) {
  const cards = [
    ["Personen zugesagt", stats.acceptedPeople, `${stats.acceptedAdults} Erw., ${stats.acceptedChildren} Ki.`, () => { state.guestFilter = "zugesagt"; showPane("guests"); renderGuests(state.invitations); }],
    ["Zusagen", stats.accepted, `${stats.declined} Absagen`, () => { state.guestFilter = "zugesagt"; showPane("guests"); renderGuests(state.invitations); }],
    ["Noch offen", stats.undecided, `${stats.invitations} Adressen insgesamt`, () => { state.guestFilter = "noch_offen"; showPane("guests"); renderGuests(state.invitations); }],
    ["Schlafen vor Ort", stats.camping, "Zusagen mit Schlafplatz", () => { state.guestFilter = "zugesagt"; showPane("guests"); renderGuests(state.invitations); }],
  ];
  $("#stats-grid").replaceChildren(
    ...cards.map(([label, value, detail, onClick]) => {
      const card = el("button", "kpi");
      card.type = "button";
      card.append(el("small", "", label), el("strong", "", String(value)), el("span", "", detail));
      card.addEventListener("click", onClick);
      return card;
    }),
  );
  setNavCount("#nav-count-guests", stats.invitations);

  renderBars("#sleeping-breakdown", stats.campingTypes, campingLabels, "#sleeping-meta");
  renderBars("#food-breakdown", stats.foodTypes, foodLabels, "#food-meta");
  $("#dietary-notes-summary").textContent = stats.dietaryNotesCount
    ? `${stats.dietaryNotesCount} mit Allergien oder Essenswünschen`
    : "";

  const mailBanner = $("#mail-status-banner");
  mailBanner.textContent = "Der E-Mail-Versand ist nicht eingerichtet. Codes aus den Einladungen funktionieren trotzdem.";
  mailBanner.hidden = mailProvider !== "none";
}

const actionLabels = {
  otp_sent: "Anmeldecode verschickt",
  otp_send_failed: "Versand des Codes fehlgeschlagen",
  guest_login_otp: "Angemeldet",
  guest_login_code: "Mit Einladungscode angemeldet",
  registration_updated: "Anmeldung gespeichert",
  registration_admin_updated: "Anmeldung von der Orga geändert",
  invitation_created: "Einladung erstellt",
  invitation_revoked: "Einladung widerrufen",
  event_updated: "Festivaldaten geändert",
  content_updated: "Inhalte geändert",
  todo_created: "Todo angelegt",
  todo_updated: "Todo geändert",
  todo_deleted: "Todo gelöscht",
  todo_list_created: "Todo-Liste angelegt",
  todo_list_updated: "Todo-Liste geändert",
  todo_list_deleted: "Todo-Liste gelöscht",
  newsletter_sent: "Newsletter verschickt",
  newsletter_unsubscribed: "Newsletter abbestellt",
};

function auditTone(action) {
  if (/failed|revoked|deleted/.test(action)) return "is-warn";
  if (/login|sent|created|updated/.test(action)) return "is-ok";
  return "";
}

function renderAudit(entries) {
  const list = $("#audit-list");
  const meta = $("#audit-meta");
  if (meta) meta.textContent = entries.length ? `Letzte ${entries.length} Einträge` : "";
  if (!entries.length) {
    list.replaceChildren(el("li", "hint", "Noch keine Aktivitäten."));
    return;
  }
  list.replaceChildren(
    ...entries.map((entry) => {
      const li = el("li");
      const dot = el("span", `activity-dot ${auditTone(entry.action)}`.trim());
      dot.setAttribute("aria-hidden", "true");
      li.append(
        dot,
        el("strong", "", actionLabels[entry.action] || entry.action),
        el("span", "", entry.actor),
        el("time", "", fmtDate(entry.created_at)),
      );
      return li;
    }),
  );
}

function partyLabel(item) {
  const adults = Number(item.adults || 1);
  const children = Number(item.children || 0);
  return `${adults} Erw.${children ? `, ${children} Ki.` : ""}`;
}

function statusBadge(attendance) {
  if (attendance === "zugesagt") return el("span", "badge badge-yes", "zugesagt");
  if (attendance === "abgesagt") return el("span", "badge badge-no", "abgesagt");
  return el("span", "badge badge-warn", "noch offen");
}

function mcpCopyButton(label, text, { disabled = false } = {}) {
  const wrap = el("span", "mcp-copy");
  const button = el("button", "btn btn-outline btn-small", label);
  button.type = "button";
  button.disabled = disabled;
  const status = el("span", "sr-only mcp-copy-status");
  status.setAttribute("aria-live", "polite");
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      status.textContent = "Kopiert.";
      button.textContent = "Kopiert ✓";
      window.setTimeout(() => {
        button.textContent = label;
      }, 1600);
    } catch {
      status.textContent = "Kopieren nicht möglich – bitte Text markieren.";
      button.textContent = "Kopieren fehlgeschlagen";
    }
  });
  wrap.append(button, status);
  return wrap;
}

function renderMcp(mcp) {
  const container = $("#mcp-content");
  const pill = $("#mcp-status-pill");
  if (!container) return;
  container.replaceChildren();
  if (!mcp) {
    if (pill) pill.textContent = "";
    container.append(el("p", "hint", "MCP-Status konnte nicht geladen werden."));
    return;
  }
  if (pill) pill.textContent = mcp.available ? "Verfügbar" : "Noch nicht aktiviert";
  const status = el("div", `mcp-status ${mcp.available ? "is-ready" : "is-staged"}`);
  status.append(el("strong", "", mcp.available ? "MCP-Server verfügbar" : "MCP-Server noch nicht aktiviert"));
  status.append(
    el(
      "p",
      "hint",
      mcp.available
        ? `Name: ${mcp.name} · Transport: ${mcp.transport} · Auth: ${mcp.auth}. Zugriff nur für aktive Admins; Rollen und Rechte werden bei jedem Aufruf neu geprüft.`
        : "Der Endpunkt ist vorbereitet, aber in dieser Umgebung noch nicht freigeschaltet (OAUTH_KV-Binding fehlt). Die Anleitung gilt nach der Aktivierung; aktuell funktioniert die Verbindung live noch nicht.",
    ),
  );
  container.append(status);

  const endpointRow = el("div", "mcp-endpoint-row");
  const endpointCode = el("code", "mcp-endpoint", mcp.endpoint);
  endpointRow.append(endpointCode, mcpCopyButton("Endpunkt kopieren", mcp.endpoint, { disabled: !mcp.available }));
  container.append(endpointRow);

  const scopeBox = el("div", "mcp-scopes");
  scopeBox.append(el("h3", "", "Berechtigungen (pro Verbindung einzeln freigebbar)"));
  const scopeList = el("ul", "mcp-scope-list");
  for (const scope of mcp.scopes || []) {
    const li = el("li");
    li.append(el("strong", "", scope.label), document.createTextNode(` (${scope.id}) – ${scope.description}`));
    scopeList.append(li);
  }
  scopeBox.append(scopeList);
  container.append(scopeBox);

  const chatgptText = `Seeten-Festival MCP einrichten (ChatGPT):
1. ChatGPT öffnen → Plugins/Apps → „+“ → „Add custom MCP server“ (je nach Plan/Workspace ggf. Developer-Modus nötig).
2. Name: Seeten-Festival
3. Endpoint: ${mcp.endpoint}
4. Authentifizierung: OAuth auswählen. Auf der Anmeldeseite deine Admin-E-Mail eingeben, den 6-stelligen Code aus deiner Mail im Anmeldefenster eingeben und die Berechtigungen prüfen.
5. Testen: „Fasse die offenen Todos und die Anreise-/Mahlzeiten-Schätzung zusammen.“
Wichtig: Keine Codes oder Tokens in den Chat kopieren.`;
  const claudeText = `Seeten-Festival MCP einrichten (Claude):
1. Claude öffnen → Settings/Customize → Connectors → „Add custom connector“.
2. Name: Seeten-Festival
3. Remote MCP server URL: ${mcp.endpoint}
4. OAuth-Verbindung starten; auf der Anmeldeseite Admin-E-Mail + E-Mail-Code eingeben und die Einwilligung prüfen.
5. Testen: „Lies die offenen Todos und die Anreise-/Mahlzeiten-Schätzung, ohne personenbezogene Daten.“
Optional in Claude Code: claude mcp add --transport http seeten-festival ${mcp.endpoint}
Wichtig: Keine Codes oder Tokens in den Chat kopieren.`;
  const guides = el("div", "mcp-guides");
  const addGuide = (title, steps, copyText, docHref, docLabel) => {
    const block = el("div", "mcp-guide");
    const head = el("div", "mcp-guide-head");
    head.append(el("h3", "", title), mcpCopyButton("Anleitung kopieren", copyText));
    block.append(head);
    const pre = el("pre", "mcp-pre", copyText);
    block.append(pre);
    const link = el("a", "mcp-doc-link", docLabel);
    link.href = docHref;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    block.append(link);
    return block;
  };
  guides.append(
    addGuide("ChatGPT", "web", chatgptText, mcp.docs.chatgpt, "Offizielle ChatGPT-Anleitung öffnen ↗"),
    addGuide("Claude", "desktop", claudeText, mcp.docs.claude, "Offizielle Claude-Anleitung öffnen ↗"),
  );
  container.append(guides);
  container.append(
    el(
      "p",
      "hint",
      "Hinweis: Custom-MCP-Verfügbarkeit in ChatGPT hängt von Plan und Workspace ab; in Claude von den Connector-Einstellungen deines Kontos. Der Verbindungstest ist erst nach Aktivierung des Servers live möglich. OAuth-Codes werden nur im Anmeldefenster eingegeben.",
    ),
  );

  const prompts = el("div", "mcp-prompts");
  prompts.append(el("h3", "", "Beispiel-Prompts"));
  const readPrompt = "Fasse die offenen Todos sowie die aggregierte Anreise- und Mahlzeiten-Schätzung zusammen. Keine personenbezogenen Daten ausgeben.";
  const draftPrompt = "Prüfe Todo-Karte … und schlage eine Änderung mit expectedRevision vor. Ändere sie erst nach meiner ausdrücklichen Bestätigung.";
  for (const [label, text] of [["Nur lesen", readPrompt], ["Sichere Änderung (Entwurf, Bestätigung nötig)", draftPrompt]]) {
    const row = el("div", "mcp-prompt-row");
    row.append(el("span", "mcp-prompt-label", label), el("code", "mcp-prompt-text", text), mcpCopyButton("Prompt kopieren", text));
    prompts.append(row);
  }
  container.append(prompts);

  const grantsBox = el("div", "mcp-grants");
  grantsBox.append(el("h3", "", "Aktive Verbindungen deines Kontos"));
  if (!mcp.available) {
    grantsBox.append(el("p", "hint", "Verbindungen erscheinen hier, sobald der MCP-Server aktiviert ist."));
  } else if (!(mcp.grants || []).length) {
    grantsBox.append(el("p", "hint", "Keine aktiven KI-Verbindungen für dieses Konto."));
  } else {
    const tableWrap = el("div", "table-wrap");
    const table = document.createElement("table");
    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const label of ["Client", "Ziel", "Berechtigungen", "Status", "Erstellt", ""]) {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = label;
      headRow.append(th);
    }
    thead.append(headRow);
    const tbody = document.createElement("tbody");
    for (const grant of mcp.grants) {
      const tr = document.createElement("tr");
      const clientTd = el("td", "", grant.clientName || "Client");
      const hostTd = el("td", "mono", grant.redirectHost || "–");
      const scopesTd = el("td", "", (grant.scopes || []).join(", ") || "–");
      const statusTd = el("td", "", grant.readOnly ? "Nur lesen" : "Lesen & bearbeiten");
      const createdTd = el("td", "", grant.createdAt ? new Date(grant.createdAt).toLocaleString("de-DE") : "–");
      const actionTd = document.createElement("td");
      const revoke = el("button", "btn btn-quiet btn-small todo-danger-text", "Widerrufen");
      revoke.type = "button";
      revoke.dataset.mcpRevoke = grant.id;
      revoke.setAttribute("aria-label", `Verbindung ${grant.clientName || "Client"} widerrufen`);
      actionTd.append(revoke);
      tr.append(clientTd, hostTd, scopesTd, statusTd, createdTd, actionTd);
      tbody.append(tr);
    }
    table.append(thead, tbody);
    tableWrap.append(table);
    grantsBox.append(tableWrap);
  }
  container.append(grantsBox);
}

function renderPlan(plan) {
  const container = $("#plan-content");
  const meta = $("#plan-meta");
  if (!container) return;
  container.replaceChildren();
  if (!plan) {
    if (meta) meta.textContent = "";
    container.append(el("p", "hint", "Anreise- und Mahlzeitendaten konnten nicht geladen werden."));
    return;
  }
  const totals = plan.totals || {};
  if (meta) meta.textContent = `${totals.totalAttendees ?? 0} zugesagte Personen`;
  const summary = el("p", "plan-summary");
  summary.textContent =
    `Zugesagte Personen: ${totals.totalAttendees ?? 0} · vollständig geplant: ${totals.fullyPlannedAttendees ?? 0} · ` +
    `nur ein Ende bekannt: ${totals.partialAttendees ?? 0} · ohne/Alt-Freitext: ${totals.unresolvedAttendees ?? 0} · ` +
    `Zeit nicht vollständig geklärt: ${totals.timingUnknownAttendees ?? 0} · ` +
    `alle registrierten Personen (inkl. offen/abgesagt): ${totals.totalGuests ?? 0}`;
  container.append(summary);
  const hint = el("p", "hint");
  hint.textContent =
    "Grobe Schätzung: Anreise/Abreise werden nur aus den gewählten Tageszeiten berechnet, nie aus Freitext geraten. " +
    "Alle Personen einer Anmeldung teilen sich deren Zeitangabe. Mahlzeiten: Minimum = sicher anwesend, Maximum = sicher + möglich; " +
    "Personen mit unvollständiger Zeitangabe stehen separat unter „Unklar“ und sind nicht im Maximum enthalten. " +
    (plan.rules?.slots || "");
  container.append(hint);

  const makeTable = (heading, rows, cellFn, columns) => {
    const block = el("div", "plan-block");
    block.append(el("h3", "", heading));
    const wrap = el("div", "table-wrap");
    const table = document.createElement("table");
    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const column of ["Tag", ...columns]) {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = column;
      headRow.append(th);
    }
    thead.append(headRow);
    const tbody = document.createElement("tbody");
    for (const row of rows) {
      const tr = document.createElement("tr");
      const th = document.createElement("th");
      th.scope = "row";
      th.textContent = row.label;
      tr.append(th);
      for (const value of cellFn(row)) {
        const td = document.createElement("td");
        td.textContent = String(value);
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(thead, tbody);
    wrap.append(table);
    block.append(wrap);
    return block;
  };

  const slotKeys = ["morning", "afternoon", "night"];
  const slotLabels = ["Vormittag", "Nachmittag", "Abend/Nacht"];
  const grid = el("div", "plan-grid");
  grid.append(
    makeTable(
      "Anreisen (Personen)",
      plan.days || [],
      (day) => slotKeys.map((key) => plan.arrivals?.[day.date]?.[key] ?? 0),
      slotLabels,
    ),
    makeTable(
      "Abreisen (Personen)",
      plan.days || [],
      (day) => slotKeys.map((key) => plan.departures?.[day.date]?.[key] ?? 0),
      slotLabels,
    ),
  );
  const mealDefs = plan.meals || [];
  grid.append(
    makeTable(
      "Mahlzeiten-Schätzung (Minimum–Maximum in Personen; Unklar separat)",
      plan.days || [],
      (day) => [
        ...mealDefs.map((meal) => {
          const cell = plan.mealsByDay?.[day.date]?.[meal.key] || { certain: 0, possible: 0, unknown: 0 };
          const unknown = cell.unknown ? ` (+${cell.unknown} unklar)` : "";
          return `${cell.certain}–${cell.certain + cell.possible}${unknown}`;
        }),
      ],
      mealDefs.map((meal) => `${meal.label} (${meal.time})`),
    ),
  );
  container.append(grid);
}

function renderGuests(invitations) {
  const body = $("#guests-body");
  body.replaceChildren();
  const query = ($("#guest-search")?.value || "").trim().toLowerCase();
  const statusFilter = state.guestFilter || "all";
  $$("#guest-filter button").forEach((button) => {
    const status = button.dataset.status;
    const count = invitations.filter((i) => status === "all" || (!i.revoked_at && (i.attendance || "noch_offen") === status));
    button.querySelector("span").textContent = String(count.length);
    button.setAttribute("aria-pressed", String(status === statusFilter));
  });

  const filtered = invitations.filter((item) => {
    const revoked = Boolean(item.revoked_at || item.revokedAt || item.status === "revoked");
    if (statusFilter !== "all" && (revoked || (item.attendance || "noch_offen") !== statusFilter)) return false;
    if (!query) return true;
    const hay = [
      item.display_name,
      item.name,
      item.email,
      campingLabels[item.camping],
      foodLabels[item.food_preference],
      item.food_notes,
      item.notes,
      item.arrival,
      item.departure,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return hay.includes(query);
  });

  if (!filtered.length) {
    const tr = el("tr");
    const td = el("td", "hint", invitations.length ? "Keine Einträge für diesen Filter." : "Noch keine Anmeldungen vorhanden.");
    td.colSpan = 7;
    tr.append(td);
    body.append(tr);
    return;
  }

  for (const item of filtered) {
    const tr = el("tr");

    const personTd = el("td");
    const nameText = item.display_name || item.name || "Noch kein Name";
    const countSuffix = ` (${partyLabel(item)})`;
    personTd.append(el("strong", "", `${nameText}${countSuffix}`), document.createElement("br"), el("span", "mono hint", item.email));

    const statusTd = el("td");
    statusTd.append(item.revoked_at ? el("span", "badge badge-no", "widerrufen") : statusBadge(item.attendance));

    const sleepTd = el("td", "", campingLabels[item.camping] || "Noch offen");

    const foodTd = el("td");
    foodTd.append(el("span", "", foodLabels[item.food_preference] || "Noch offen"));
    if (item.food_notes) {
      foodTd.append(document.createElement("br"), el("span", "hint", item.food_notes));
    }

    const travelTd = el("td", "", [item.arrival, item.departure].filter(Boolean).join(" → ") || "–");
    const notesTd = el("td", "", item.notes || "–");

    const actionsTd = el("td");
    const button = el("button", "btn btn-quiet btn-small", "Bearbeiten");
    button.type = "button";
    button.dataset.editRegistration = item.id;
    actionsTd.append(button);
    if (state.me?.isOwner) {
      const promote = el("button", "btn btn-quiet btn-small", "Zum Admin machen");
      promote.type = "button";
      promote.dataset.promoteAdmin = item.email;
      actionsTd.append(promote);
    }

    tr.append(personTd, statusTd, sleepTd, foodTd, travelTd, notesTd, actionsTd);
    body.append(tr);
  }
}

// ---------------------------------------------------------------------------
// Rich-Text-Editor (contenteditable, script/style-frei wegen CSP)
// ---------------------------------------------------------------------------

const richToolbarButtons = [
  { command: "bold", label: "F", title: "Fett" },
  { command: "italic", label: "K", title: "Kursiv" },
  { command: "formatBlock", value: "h2", label: "H2", title: "Überschrift" },
  { command: "insertUnorderedList", label: "• Liste", title: "Aufzählung" },
  { command: "insertOrderedList", label: "1. Liste", title: "Nummerierte Liste" },
  { command: "createLink", label: "Link", title: "Link einfügen" },
  { command: "removeFormat", label: "Klar", title: "Formatierung entfernen" },
];

function buildRichToolbars() {
  $$(".rte-toolbar").forEach((toolbar) => {
    const editor = document.getElementById(toolbar.dataset.for);
    if (!editor) return;
    toolbar.replaceChildren();
    for (const spec of richToolbarButtons) {
      const button = el("button", "rte-button", spec.label);
      button.type = "button";
      button.title = spec.title;
      button.setAttribute("aria-label", spec.title);
      button.addEventListener("mousedown", (event) => event.preventDefault());
      button.addEventListener("click", () => {
        editor.focus();
        if (spec.command === "createLink") {
          const url = prompt("Link-URL (https://…)", "https://");
          if (!url) return;
          const trimmed = url.trim();
          let safe = false;
          try {
            const parsed = new URL(trimmed);
            safe = parsed.protocol === "https:" || parsed.protocol === "mailto:";
          } catch {
            safe = false;
          }
          if (!safe) {
            setMessage("#content-message", "Ungültige Link-URL. Erlaubt sind nur https://- oder mailto:-Links.", "error");
            return;
          }
          document.execCommand("createLink", false, trimmed);
        } else if (spec.value) {
          document.execCommand(spec.command, false, spec.value);
        } else {
          document.execCommand(spec.command, false, null);
        }
      });
      toolbar.append(button);
    }
  });
}

function fillContentForm(content) {
  state.content = content || {};
  for (const key of ["landing_hero", "landing_camp", "landing_disclaimer", "guests_welcome", "guests_info"]) {
    const editor = document.getElementById(`content-${key}`);
    if (editor) editor.innerHTML = state.content[key] || "";
  }
  const imageForm = $("#content-image-form");
  const targetSelect = imageForm?.querySelector('[name="target"]');
  if (targetSelect) targetSelect.value = "landing_camp";
}

function insertImageInEditor(targetKey, url, alt) {
  const editor = document.getElementById(`content-${targetKey}`);
  if (!editor) return;
  const image = document.createElement("img");
  image.className = "content-image";
  image.src = url;
  image.alt = alt || "";
  image.loading = "lazy";
  editor.append(image);
}

function renderPhotoAlbum(album) {
  state.photoAlbum = album || null;
  const preview = $("#photo-album-preview");
  const link = $("#photo-album-preview-link");
  if (!preview || !link) return;
  if (album?.url) {
    link.href = album.url;
    const title = album.title || "Google-Fotos-Album öffnen";
    link.replaceChildren();
    link.append(el("strong", "", title), el("span", "hint", " · Vorschau-Link zum Teilen"));
    const previewUrl = $("#photo-album-preview-url");
    if (previewUrl) previewUrl.textContent = album.url;
    preview.hidden = false;
  } else {
    preview.hidden = true;
  }
  const form = $("#photo-album-form");
  if (form) {
    form.elements.url.value = album?.url || "";
    form.elements.title.value = album?.title || "";
  }
}

function renderAnswers(answers) {
  state.answers = answers || [];
  const body = $("#answers-body");
  if (!body) return;
  body.replaceChildren();
  const query = ($("#answers-search")?.value || "").trim().toLowerCase();
  const statusFilter = $("#answers-filter-status")?.value || "all";
  const filtered = state.answers.filter((item) => {
    const revoked = item.revokedAt || item.revoked_at;
    if (revoked) {
      if (statusFilter !== "all" && statusFilter !== "widerrufen") return false;
    } else if (statusFilter !== "all" && (item.attendance || "noch_offen") !== statusFilter) {
      return false;
    }
    if (!query) return true;
    return [
      item.email,
      item.name,
      item.attendance,
      campingLabels[item.camping],
      foodLabels[item.foodPreference || item.food_preference],
      item.foodNotes || item.food_notes,
      item.arrival,
      item.departure,
      item.notes,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase()
      .includes(query);
  });
  if (!filtered.length) {
    const tr = el("tr");
    const td = el("td", "hint", state.answers.length ? "Keine Einträge für diesen Filter." : "Noch keine Antworten vorhanden.");
    td.colSpan = 8;
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const item of filtered) {
    const tr = el("tr");
    const foodPref = item.foodPreference || item.food_preference || "noch_offen";
    const foodNote = item.foodNotes || item.food_notes || "";
    const revoked = item.revokedAt || item.revoked_at;
    tr.append(el("td", "mono", item.email));
    tr.append(el("td", "", item.name || "–"));
    const statusTd = el("td");
    statusTd.append(revoked ? el("span", "badge badge-no", "widerrufen") : statusBadge(item.attendance));
    tr.append(statusTd);
    tr.append(el("td", "", campingLabels[item.camping] || item.camping || "noch_offen"));
    const food = el("td", "", foodLabels[foodPref] || foodPref || "noch_offen");
    if (foodNote) food.append(document.createElement("br"), el("span", "hint", foodNote));
    tr.append(food);
    tr.append(el("td", "", [item.arrival, item.departure].filter(Boolean).join(" → ") || "–"));
    const notes = el("td");
    notes.append(el("span", "", item.notes || "–"));
    notes.append(document.createElement("br"), el("span", "hint", partyLabel(item)));
    tr.append(notes);
    const meta = el("td");
    const updated = item.updatedAt || item.updated_at;
    meta.append(el("span", "", updated ? fmtDate(updated) : "–"));
    if (item.privacyAcceptedAt || item.privacy_accepted_at) {
      meta.append(el("br"), el("span", "hint", "Datenschutz akzeptiert"));
    }
    if (item.email && state.me?.isOwner) {
      const promote = el("button", "btn btn-quiet btn-small", "Zum Admin machen");
      promote.type = "button";
      promote.dataset.promoteAdmin = item.email;
      meta.append(el("br"), promote);
    }
    tr.append(meta);
    body.append(tr);
  }
}

function fillNewsletter(recipientsCount, log, mailProvider) {
  const hint = $("#newsletter-recipient-hint");
  if (hint) hint.textContent = `Empfänger: ${recipientsCount} · Versand über ${mailProvider || "keinen Anbieter"}`;
  const body = $("#newsletter-log-body");
  if (!body) return;
  body.replaceChildren();
  if (!log?.length) {
    const tr = el("tr");
    const td = el("td", "hint", "Noch keine Newsletter versendet.");
    td.colSpan = 6;
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const item of log) {
    const tr = el("tr");
    tr.append(el("td", "", fmtDate(item.created_at)));
    tr.append(el("td", "", item.subject));
    tr.append(el("td", "", String(item.recipients_total ?? item.recipientsTotal ?? 0)));
    tr.append(el("td", "", String(item.sent_count ?? item.sentCount ?? 0)));
    tr.append(el("td", "", String(item.failed_count ?? item.failedCount ?? 0)));
    tr.append(el("td", "mono", item.sent_by || item.sentBy || "–"));
    body.append(tr);
  }
}

const newsletterLabels = { on: "abonniert", off_self: "selbst abbestellt", off_admin: "entfernt" };

async function loadSubscribers() {
  const { subscribers } = await api("/admin/api/subscribers");
  const body = $("#subscribers-body");
  body.replaceChildren();
  const active = subscribers.filter((s) => s.newsletter === "on" && !s.revoked_at).length;
  $("#subscribers-count").textContent = `${active} ${active === 1 ? "Abonnent" : "Abonnenten"}`;
  setNavCount("#nav-count-newsletter", active);
  for (const item of subscribers) {
    const tr = el("tr");
    tr.append(el("td", "mono", item.email), el("td", "", item.name || "–"));
    const status = el("td");
    const label = item.revoked_at ? "Zugang gesperrt" : newsletterLabels[item.newsletter];
    status.append(el("span", `badge ${item.newsletter === "on" && !item.revoked_at ? "badge-yes" : "badge-no"}`, label));
    const action = el("td");
    if (item.newsletter !== "off_self") {
      const button = el("button", "btn btn-quiet btn-small", item.newsletter === "on" ? "Entfernen" : "Wieder eintragen");
      button.type = "button";
      button.addEventListener("click", async () => {
        try {
          if (item.newsletter === "on") await api(`/admin/api/subscribers/${item.id}`, { method: "DELETE" });
          else await api("/admin/api/subscribers", { method: "POST", body: JSON.stringify({ email: item.email }) });
          await refresh();
        } catch (error) {
          setMessage("#subscriber-message", error.message, "error");
        }
      });
      action.append(button);
    }
    tr.append(status, action);
    body.append(tr);
  }
}

$("#subscriber-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    await api("/admin/api/subscribers", { method: "POST", body: JSON.stringify(Object.fromEntries(new FormData(form))) });
    form.reset();
    setMessage("#subscriber-message", "Eingetragen.");
    await refresh();
  } catch (error) {
    setMessage("#subscriber-message", error.message, "error");
  }
});

async function loadNewsletter() {
  try {
    const audience = $("#newsletter-audience")?.value || "all";
    const data = await api(`/admin/api/newsletter?audience=${encodeURIComponent(audience)}`);
    state.newsletter = data;
    fillNewsletter(data.recipientsCount, data.log, data.mailProvider);
    renderCampaigns(data.campaigns || []);
  } catch (error) {
    showError(error.message);
  }
}

function renderInvitations(invitations) {
  const body = $("#invitations-body");
  body.replaceChildren();
  if (!invitations.length) {
    const tr = el("tr");
    const td = el("td", "hint", "Noch keine Konten oder Einladungen angelegt.");
    td.colSpan = 7;
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const item of invitations) {
    const tr = el("tr");
    tr.append(el("td", "mono", item.email));
    tr.append(el("td", "", item.display_name || item.name || "–"));
    tr.append(el("td", "mono", item.code_hint || "E-Mail-Code"));
    const status = el("td");
    if (item.revoked_at) status.append(el("span", "badge badge-no", "widerrufen"));
    else if (item.expires_at && new Date(item.expires_at).getTime() < Date.now()) status.append(el("span", "badge badge-no", "abgelaufen"));
    else status.append(el("span", "badge badge-yes", "aktiv"));
    tr.append(status);
    tr.append(el("td", "", fmtDate(item.created_at)));
    tr.append(el("td", "", item.last_login_at ? fmtDate(item.last_login_at) : "noch nie"));
    const actions = el("td");
    const row = el("div", "row-actions");
    const rotate = el("button", "btn btn-outline btn-small", "Neuer Code");
    rotate.type = "button";
    rotate.dataset.action = "rotate";
    rotate.dataset.id = item.id;
    const toggle = el("button", "btn btn-outline btn-small", item.revoked_at ? "Reaktivieren" : "Widerrufen");
    toggle.type = "button";
    toggle.dataset.action = item.revoked_at ? "restore" : "revoke";
    toggle.dataset.id = item.id;
    const remove = el("button", "btn btn-quiet btn-small", "Löschen");
    remove.type = "button";
    remove.dataset.action = "delete";
    remove.dataset.id = item.id;
    row.append(rotate, toggle, remove);
    actions.append(row);
    tr.append(actions);
    body.append(tr);
  }
}

function renderAdmins(admins, isOwner) {
  const body = $("#admins-body");
  body.replaceChildren();
  for (const admin of admins) {
    const tr = el("tr");
    tr.append(el("td", "mono", admin.email));
    tr.append(el("td", "", admin.role === "owner" ? "Super-Admin" : "Admin"));
    const status = el("td");
    status.append(el("span", `badge ${admin.active ? "badge-yes" : "badge-no"}`, admin.active ? "aktiv" : "entzogen"));
    tr.append(status);
    tr.append(el("td", "", fmtDate(admin.created_at)));
    const action = el("td");
    if (isOwner && admin.role !== "owner" && admin.active && admin.email !== state.me.email) {
      const remove = el("button", "btn btn-quiet btn-small", "Entfernen");
      remove.type = "button";
      remove.dataset.removeAdmin = admin.id;
      action.append(remove);
    } else action.textContent = "–";
    tr.append(action);
    body.append(tr);
  }
  $("#admin-form").hidden = !isOwner;
  $("#admin-from-registration-form").hidden = !isOwner;
  $("#team-readonly").hidden = isOwner;
}

function fillEventForm(event) {
  const form = $("#event-form");
  for (const key of ["name", "claim", "dates", "location", "locationDetail", "publicNote", "description", "privateInfo", "contactEmail"]) {
    if (form.elements[key]) form.elements[key].value = event[key] ?? "";
  }
  const days = Array.isArray(event.days) ? event.days : [];
  for (let i = 0; i < 3; i += 1) {
    if (form.elements[`day${i + 1}`]) form.elements[`day${i + 1}`].value = days[i] || "";
  }
  const meals = event.mealTimes || {};
  if (form.elements.mealBreakfast) form.elements.mealBreakfast.value = meals.breakfast || "09:00";
  if (form.elements.mealLunch) form.elements.mealLunch.value = meals.lunch || "13:00";
  if (form.elements.mealDinner) form.elements.mealDinner.value = meals.dinner || "19:00";
  form.elements.registrationOpen.checked = Boolean(event.registrationOpen);
  form.elements.invitationOnly.checked = Boolean(event.invitationOnly);
}

async function refresh() {
  try {
    const [overview, invitations] = await Promise.all([
      api("/admin/api/overview"),
      api("/admin/api/invitations"),
    ]);
    const optional = await Promise.allSettled([
      api("/admin/api/answers"),
      api(`/admin/api/newsletter?audience=${encodeURIComponent($("#newsletter-audience")?.value || "all")}`),
      api("/admin/api/plan"),
      api("/admin/api/mcp/status"),
    ]);
    const optionalLabels = ["Antworten", "Newsletter", "Anreiseplan", "KI / MCP"];
    const optionalErrors = [];
    const [answersRes, newsletterRes] = optional.map((result, index) => {
      if (result.status === "fulfilled") return result.value;
      optionalErrors.push(`${optionalLabels[index]}: ${result.reason?.message || "Laden fehlgeschlagen"}`);
      return null;
    });
    state.overview = overview;
    state.invitations = invitations.invitations;
    state.me = { email: overview.email, role: overview.role, isOwner: Boolean(overview.isOwner), authMethod: overview.authMethod };
    state.answers = answersRes?.answers || [];
    state.plan = optional[2]?.status === "fulfilled" ? optional[2].value?.plan || null : null;
    state.mcp = optional[3]?.status === "fulfilled" ? optional[3].value?.mcp || null : null;
    state.newsletter = newsletterRes || { recipientsCount: 0, log: [], mailProvider: overview.mailProvider };
    $("#admin-identity").textContent = overview.email;
    const rolePill = $("#admin-role-pill");
    if (rolePill) {
      rolePill.textContent = overview.isOwner ? "Super-Admin" : "Admin";
      rolePill.hidden = false;
    }
    $("#admin-loading").hidden = true;
    $("#admin-denied").hidden = true;
    $("#admin-app").hidden = false;
    $("#side-nav").hidden = false;
    renderStats(overview.stats, overview.mailProvider);
    renderPlan(state.plan);
    renderMcp(state.mcp);
    renderTrendChart(invitations.invitations);
    renderAudit(overview.audit);
    renderGuests(invitations.invitations);
    renderInvitations(invitations.invitations);
    renderAnswers(state.answers);
    if (!state.todoBoard) {
      state.todoBoard = createTodoBoard({
        api,
        el,
        setMessage,
        getActorSuggestions: () => [
          state.me?.email,
          ...(state.overview?.admins || []).filter((admin) => admin.active).map((admin) => admin.email),
        ],
        onChange: (snapshot) => renderOverviewTodos(snapshot),
      });
    }
    try {
      await state.todoBoard.refresh();
    } catch (error) {
      optionalErrors.push(`Todos: ${error.message || "Laden fehlgeschlagen"}`);
    }
    fillEventForm(overview.event);
    // Editor-Inhalte nur beim ersten Laden bzw. nach dem Speichern füllen,
    // sonst gehen ungespeicherte Eingaben bei jedem refresh() verloren.
    if (!state.contentDirty) fillContentForm(overview.content || {});
    renderPhotoAlbum(overview.photoAlbum || null);
    fillNewsletter(state.newsletter.recipientsCount || 0, state.newsletter.log || [], state.newsletter.mailProvider || overview.mailProvider);
    renderCampaigns(state.newsletter.campaigns || []);
    renderAdmins(overview.admins, overview.isOwner);
    await loadSubscribers();
    showError(optionalErrors.length ? `Einige Bereiche konnten nicht geladen werden: ${optionalErrors.join("; ")}` : "");
  } catch (error) {
    if (error.status === 401 || error.status === 403) {
      $("#admin-loading").hidden = true;
      $("#admin-app").hidden = true;
      $("#side-nav").hidden = true;
      $("#admin-denied").hidden = false;
      $("#admin-denied-text").textContent = error.message;
    } else {
      $("#admin-loading").hidden = true;
      showError(error.message || "Adminbereich konnte nicht geladen werden. Bitte Seite neu laden.");
    }
  }
}

$$(".tab").forEach((tab) => tab.addEventListener("click", () => showPane(tab.dataset.tab)));
$$("[data-open-tab]").forEach((button) => button.addEventListener("click", () => showPane(button.dataset.openTab)));
$("#guest-search")?.addEventListener("input", () => renderGuests(state.invitations));
$$("#guest-filter button").forEach((button) =>
  button.addEventListener("click", () => {
    state.guestFilter = button.dataset.status;
    renderGuests(state.invitations);
  }),
);
$("#answers-search")?.addEventListener("input", () => renderAnswers(state.answers));
$("#answers-filter-status")?.addEventListener("change", () => renderAnswers(state.answers));
$("#answers-refresh")?.addEventListener("click", () => refresh());
document.addEventListener("click", async (event) => {
  const revoke = event.target.closest("[data-mcp-revoke]");
  if (!revoke) return;
  if (!confirm("KI-Verbindung wirklich widerrufen? Der Client muss sich danach neu mit Admin-Code anmelden; Cloudflare KV verteilt die Sperre in der Regel innerhalb weniger Sekunden.")) return;
  revoke.disabled = true;
  try {
    await api("/admin/api/mcp/revoke", { method: "POST", body: JSON.stringify({ grantId: revoke.dataset.mcpRevoke }) });
    const refreshed = await api("/admin/api/mcp/status");
    state.mcp = refreshed.mcp || null;
    renderMcp(state.mcp);
    setMessage("#mcp-message", "Widerruf gespeichert. Cloudflare KV verteilt die Sperre in der Regel innerhalb weniger Sekunden; Adminrechte werden bei jedem Aufruf sofort aus D1 geprüft.", "ok");
  } catch (error) {
    revoke.disabled = false;
    setMessage("#mcp-message", error.message || "Widerrufen fehlgeschlagen.", "error");
  }
});

document.addEventListener("click", async (event) => {
  const promote = event.target.closest("[data-promote-admin]");
  if (!promote) return;
  const email = promote.dataset.promoteAdmin;
  if (!email || !confirm(`${email} wirklich zum Admin machen?`)) return;
  promote.disabled = true;
  try {
    const result = await api("/admin/api/admins/from-registration", { method: "POST", body: JSON.stringify({ email }) });
    setMessage("#team-message", `${result.email} ist jetzt Admin.`);
    await refresh();
  } catch (error) {
    showError(error.message);
  } finally {
    promote.disabled = false;
  }
});

$("#invitation-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form).entries());
  data.sendEmail = form.elements.sendEmail.checked;
  setMessage("#invitation-message", "");
  const button = $("button[type='submit']", form);
  button.disabled = true;
  try {
    const result = await api("/admin/api/invitations", { method: "POST", body: JSON.stringify(data) });
    form.reset();
    form.elements.sendEmail.checked = true;
    $("#new-code-value").textContent = result.code;
    $("#new-code-email").textContent = result.emailSent
      ? `Für ${result.invitation.email} · auch per E-Mail verschickt`
      : `Für ${result.invitation.email} · einmalig sichtbar`;
    $("#new-code-box").hidden = false;
    setMessage("#invitation-message", result.emailSent ? "Einladung angelegt und per E-Mail gesendet." : "Einladung wurde angelegt.");
    await refresh();
  } catch (error) {
    setMessage("#invitation-message", error.message, "error");
  } finally {
    button.disabled = false;
  }
});

$("#copy-code").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("#new-code-value").textContent);
    $("#copy-code").textContent = "Kopiert";
    setTimeout(() => { $("#copy-code").textContent = "Code kopieren"; }, 1600);
  } catch {
    $("#copy-code").textContent = "Bitte manuell kopieren";
  }
});

$("#invitations-body").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const { action, id } = button.dataset;
  if (action === "delete" && !confirm("Einladung und zugehörige Anmeldung wirklich löschen?")) return;
  if (action === "rotate" && !confirm("Neuen Code erzeugen? Der alte Code und alle Gastsitzungen werden ungültig.")) return;
  if (action === "revoke" && !confirm("Einladung widerrufen? Der Zugang des Gastes wird sofort gesperrt.")) return;
  button.disabled = true;
  try {
    if (action === "rotate") {
      const result = await api(`/admin/api/invitations/${id}/rotate-code`, { method: "POST", body: "{}" });
      const item = state.invitations.find((entry) => entry.id === id);
      $("#new-code-value").textContent = result.code;
      $("#new-code-email").textContent = `Neuer Code für ${item?.email || "Gast"} · einmalig sichtbar`;
      $("#new-code-box").hidden = false;
      setMessage("#invitation-message", "Neuer Code erzeugt. Alte Sitzungen sind beendet.");
    } else if (action === "delete") {
      await api(`/admin/api/invitations/${id}`, { method: "DELETE" });
      setMessage("#invitation-message", "Einladung gelöscht.");
    } else {
      await api(`/admin/api/invitations/${id}/${action}`, { method: "POST", body: "{}" });
      setMessage("#invitation-message", action === "revoke" ? "Einladung widerrufen." : "Einladung reaktiviert.");
    }
    await refresh();
  } catch (error) {
    setMessage("#invitation-message", error.message, "error");
  } finally {
    button.disabled = false;
  }
});

$("#guests-body").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-edit-registration]");
  if (!button) return;
  const item = state.invitations.find((entry) => entry.id === button.dataset.editRegistration);
  if (!item) return;
  const form = $("#edit-form");
  const values = {
    displayName: item.display_name || item.name || "",
    attendance: item.attendance || "noch_offen",
    adults: item.adults || 1,
    children: item.children || 0,
    camping: item.camping || "noch_offen",
    foodPreference: item.food_preference || "noch_offen",
    foodNotes: item.food_notes || "",
    arrival: item.arrival || "",
    departure: item.departure || "",
    notes: item.notes || "",
  };
  for (const [name, value] of Object.entries(values)) form.elements[name].value = String(value);
  form.dataset.id = item.id;
  $("#edit-email").textContent = item.email;
  setMessage("#edit-message", "");
  $("#edit-dialog").showModal();
  form.elements.displayName?.focus();
});

$("#edit-close").addEventListener("click", () => $("#edit-dialog").close());

let editSaving = false;
$("#edit-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (editSaving) return;
  const form = event.currentTarget;
  editSaving = true;
  const button = form.querySelector('button[type="submit"]');
  if (button) button.disabled = true;
  try {
    await api(`/admin/api/registrations/${form.dataset.id}`, {
      method: "PUT",
      body: JSON.stringify(Object.fromEntries(new FormData(form))),
    });
    $("#edit-dialog").close();
    await refresh();
  } catch (error) {
    setMessage("#edit-message", error.message, "error");
  } finally {
    editSaving = false;
    if (button) button.disabled = false;
  }
});

$("#event-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form).entries());
  data.days = [form.elements.day1?.value, form.elements.day2?.value, form.elements.day3?.value].map((v) => v || "");
  data.mealTimes = {
    breakfast: form.elements.mealBreakfast?.value || "09:00",
    lunch: form.elements.mealLunch?.value || "13:00",
    dinner: form.elements.mealDinner?.value || "19:00",
  };
  delete data.day1;
  delete data.day2;
  delete data.day3;
  delete data.mealBreakfast;
  delete data.mealLunch;
  delete data.mealDinner;
  data.registrationOpen = form.elements.registrationOpen.checked;
  data.invitationOnly = form.elements.invitationOnly.checked;
  setMessage("#event-message", "");
  const button = $("button[type='submit']", form);
  button.disabled = true;
  try {
    await api("/admin/api/event", { method: "PUT", body: JSON.stringify(data) });
    setMessage("#event-message", "Festivaldaten gespeichert.");
    await refresh();
  } catch (error) {
    setMessage("#event-message", error.message, "error");
  } finally {
    button.disabled = false;
  }
});

$("#admin-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form).entries());
  setMessage("#team-message", "");
  try {
    await api("/admin/api/admins", { method: "POST", body: JSON.stringify(data) });
    form.reset();
    setMessage("#team-message", "Admin wurde eingerichtet und kann sich jetzt über Cloudflare Access anmelden.");
    await refresh();
  } catch (error) {
    setMessage("#team-message", error.message, "error");
  }
});

$("#admins-body").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-remove-admin]");
  if (!button) return;
  if (!confirm("Adminrechte für diese Person wirklich entziehen?")) return;
  try {
    await api(`/admin/api/admins/${button.dataset.removeAdmin}`, { method: "DELETE" });
    setMessage("#team-message", "Adminrechte entzogen.");
    await refresh();
  } catch (error) {
    setMessage("#team-message", error.message, "error");
  }
});

// ---------------------------------------------------------------------------
// Inhalte, Fotoalbum, Todos, Newsletter, Admin-Links
// ---------------------------------------------------------------------------

$("#content-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const content = {};
  for (const key of ["landing_hero", "landing_camp", "landing_disclaimer", "guests_welcome", "guests_info"]) {
    const editor = document.getElementById(`content-${key}`);
    if (editor) content[key] = editor.innerHTML;
  }
  setMessage("#content-message", "");
  const button = $("button[type='submit']", event.currentTarget);
  button.disabled = true;
  try {
    await api("/admin/api/content", { method: "PUT", body: JSON.stringify({ content }) });
    state.contentDirty = false;
    setMessage("#content-message", "Inhalte gespeichert. Die öffentlichen Seiten zeigen jetzt die neuen Texte.");
    await refresh();
  } catch (error) {
    setMessage("#content-message", error.message, "error");
  } finally {
    button.disabled = false;
  }
});

$("#photo-album-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  setMessage("#photo-album-message", "");
  const button = $("button[type='submit']", form);
  button.disabled = true;
  try {
    await api("/admin/api/photo-album", {
      method: "PUT",
      body: JSON.stringify({
        photoAlbumUrl: form.elements.url.value.trim(),
        title: form.elements.title.value.trim(),
      }),
    });
    await refresh();
    setMessage("#photo-album-message", state.photoAlbum ? "Fotoalbum-Link gespeichert." : "Fotoalbum-Link entfernt.");
  } catch (error) {
    setMessage("#photo-album-message", error.message, "error");
  } finally {
    button.disabled = false;
  }
});

$("#content-image-insert")?.addEventListener("click", () => {
  const form = $("#content-image-form");
  const urlInput = form.querySelector('[name="url"]');
  const altInput = form.querySelector('[name="alt"]');
  const targetInput = form.querySelector('[name="target"]');
  const url = urlInput.value.trim();
  const alt = altInput.value.trim();
  const target = targetInput.value;
  setMessage("#image-message", "");
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") throw new Error("Bild-URL muss mit https:// beginnen.");
  } catch (error) {
    setMessage("#image-message", error.message || "Ungültige Bild-URL.", "error");
    return;
  }
  insertImageInEditor(target, url, alt);
  state.contentDirty = true;
  urlInput.value = "";
  altInput.value = "";
  setMessage("#image-message", "Bild eingefügt. Mit „Inhalte speichern“ übernehmen.", "ok");
});

$("#newsletter-preview-button")?.addEventListener("click", async () => {
  const form = $("#newsletter-form");
  const data = Object.fromEntries(new FormData(form).entries());
  const box = $("#newsletter-preview");
  try {
    const result = await api("/admin/api/newsletter/preview", { method: "POST", body: JSON.stringify(data) });
    box.replaceChildren();
    const subject = el("p", "hint", `Vorschau · Betreff: ${result.preview.subject}`);
    const body = document.createElement("div");
    body.className = "newsletter-preview-body rich-copy";
    // Server-sanitized content (same allowlist as page content).
    body.innerHTML = result.previewBodyHtml || "";
    box.append(subject, body);
    box.hidden = false;
  } catch (error) {
    setMessage("#newsletter-message", error.message, "error");
  }
});

let newsletterAudienceSeq = 0;
$("#newsletter-audience")?.addEventListener("change", async (event) => {
  const audience = event.currentTarget.value || "all";
  const requestId = ++newsletterAudienceSeq;
  const hint = $("#newsletter-recipient-hint");
  if (hint) hint.textContent = "Empfänger werden geladen …";
  try {
    const data = await api(`/admin/api/newsletter?audience=${encodeURIComponent(audience)}`);
    if (requestId !== newsletterAudienceSeq) return;
    state.newsletter = { ...(state.newsletter || {}), ...data };
    fillNewsletter(data.recipientsCount, data.log || state.newsletter.log || [], data.mailProvider);
    renderCampaigns(data.campaigns || state.newsletter.campaigns || []);
    showError("");
  } catch (error) {
    if (requestId !== newsletterAudienceSeq) return;
    showError(error.message);
  }
});

let newsletterSending = false;
function campaignProgressText(campaign) {
  const c = campaign.counts || {};
  return `${campaign.processed}/${campaign.total} verarbeitet · ${c.sent || 0} gesendet · ${c.failed || 0} Fehler · ${c.unknown || 0} unklar · ${c.skipped || 0} übersprungen`;
}

function renderCampaigns(campaigns) {
  const list = $("#newsletter-campaigns");
  if (!list) return;
  list.innerHTML = "";
  const wrap = $("#newsletter-campaigns-wrap");
  if (wrap) wrap.hidden = !list.childElementCount;
  for (const campaign of campaigns || []) {
    if (campaign.done) continue;
    const li = el("li", "newsletter-campaign-row");
    const info = el("span", "", `„${campaign.subject}“ · ${campaignProgressText(campaign)}`);
    const button = el("button", "btn btn-outline btn-small", newsletterSending ? "Versand läuft …" : "Fortsetzen");
    button.type = "button";
    button.disabled = newsletterSending;
    button.addEventListener("click", () => resumeCampaign(campaign.id));
    li.append(info, button);
    list.append(li);
  }
  if (wrap) wrap.hidden = !list.childElementCount;
}

async function sendCampaignBatch(campaignId, { start = false } = {}) {
  const form = $("#newsletter-form");
  const data = Object.fromEntries(new FormData(form).entries());
  let offset = 0;
  let sent = 0;
  let failed = 0;
  let unknown = 0;
  let skipped = 0;
  let total = 0;
  const failures = [];
  for (let guard = 0; guard < 100; guard += 1) {
    const idempotencyKey = start && offset === 0 ? `${campaignId}:start` : `${campaignId}:${offset}`;
    const payload = start && offset === 0 ? { ...data, campaignId, idempotencyKey } : { campaignId, offset, idempotencyKey };
    const result = await api(
      start && offset === 0 ? "/admin/api/newsletter/send" : "/admin/api/newsletter/continue",
      { method: "POST", body: JSON.stringify(payload) },
    );
    sent += result.sent || 0;
    failed += result.failed || 0;
    unknown += result.unknown || 0;
    skipped += result.skipped || 0;
    total = result.total || total;
    failures.push(...(result.failures || []));
    offset = result.nextOffset || 0;
    if (result.done) break;
    setMessage("#newsletter-message", `Versand läuft … ${campaignProgressText({ processed: offset, total, counts: { sent, failed, unknown, skipped } })}`, "ok");
  }
  return { sent, failed, unknown, skipped, total, failures };
}

async function resumeCampaign(campaignId) {
  if (newsletterSending) return;
  newsletterSending = true;
  setMessage("#newsletter-message", "");
  renderCampaigns(state.newsletter?.campaigns || []);
  try {
    const summary = await sendCampaignBatch(campaignId);
    const failedText = summary.failures.length
      ? ` Fehlgeschlagen/unklar: ${summary.failures.slice(0, 5).map((f) => `${f.to} (${f.status || "Fehler"})`).join(", ")}${summary.failures.length > 5 ? " …" : ""}.`
      : "";
    const text = `Versand abgeschlossen: ${summary.sent} von ${summary.total} erfolgreich, ${summary.failed} Fehler, ${summary.unknown} unklar, ${summary.skipped} übersprungen.${failedText}`;
    setMessage("#newsletter-message", text, summary.failed || summary.unknown ? "error" : "ok");
    await loadNewsletter();
  } catch (error) {
    setMessage("#newsletter-message", error.message, "error");
  } finally {
    newsletterSending = false;
    renderCampaigns(state.newsletter?.campaigns || []);
  }
}

$("#newsletter-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (newsletterSending) return;
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form).entries());
  if (!confirm(`Newsletter „${data.subject}“ jetzt an die gewählte Empfängergruppe senden?`)) return;
  setMessage("#newsletter-message", "");
  const campaignId = (crypto.randomUUID?.() || String(Date.now())).replace(/[^a-zA-Z0-9_-]/g, "");
  newsletterSending = true;
  const button = $("button[type='submit']", form);
  button.disabled = true;
  try {
    const preview = await api("/admin/api/newsletter/preview", { method: "POST", body: JSON.stringify(data) });
    const box = $("#newsletter-preview");
    if (box) {
      box.replaceChildren();
      const subject = el("p", "hint", `Vorschau · Betreff: ${preview.preview.subject}`);
      const body = document.createElement("div");
      body.className = "newsletter-preview-body rich-copy";
      body.innerHTML = preview.previewBodyHtml || "";
      box.append(subject, body);
      box.hidden = false;
    }
    const summary = await sendCampaignBatch(campaignId, { start: true });
    const failedText = summary.failures.length
      ? ` Fehlgeschlagen/unklar: ${summary.failures.slice(0, 5).map((f) => `${f.to} (${f.status || "Fehler"})`).join(", ")}${summary.failures.length > 5 ? " …" : ""}.`
      : "";
    const text = `Versand abgeschlossen: ${summary.sent} von ${summary.total} erfolgreich, ${summary.failed} Fehler, ${summary.unknown} unklar, ${summary.skipped} übersprungen.${failedText}`;
    setMessage("#newsletter-message", text, summary.failed || summary.unknown ? "error" : "ok");
    await loadNewsletter();
  } catch (error) {
    setMessage("#newsletter-message", error.message, "error");
    await loadNewsletter().catch(() => {});
    if (error?.status === 0 || error?.status === undefined) {
      setMessage(
        "#newsletter-message",
        "Versand unterbrochen (Netzwerk). Bitte unter „Unterbrochene Kampagnen“ mit „Fortsetzen“ fortsetzen – nicht neu senden, um Doppelzustellungen zu vermeiden.",
        "error",
      );
    }
  } finally {
    newsletterSending = false;
    button.disabled = false;
    renderCampaigns(state.newsletter?.campaigns || []);
  }
});

$("#admin-from-registration-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const email = form.elements.email.value.trim();
  setMessage("#team-message", "");
  try {
    const result = await api("/admin/api/admins/from-registration", { method: "POST", body: JSON.stringify({ email }) });
    form.reset();
    setMessage("#team-message", `${result.email} ist jetzt Admin.`);
    await refresh();
  } catch (error) {
    setMessage("#team-message", error.message, "error");
  }
});

$("#admin-access-retry")?.addEventListener("click", () => window.location.reload());

function guardRichEditors() {
  $$(".rte-editor").forEach((editor) => {
    editor.addEventListener("input", () => {
      state.contentDirty = true;
    });
  });
}

guardRichEditors();

// ---------------------------------------------------------------------------
// Global quick search (Stripe-style command bar: `/` or `⌘K`)
// ---------------------------------------------------------------------------

const globalSearchInput = $("#global-search");
const globalSearchResults = $("#global-search-results");
let globalSearchMatches = [];
let globalSearchIndex = -1;

function closeGlobalSearch() {
  if (!globalSearchResults || !globalSearchInput) return;
  globalSearchResults.hidden = true;
  globalSearchInput.setAttribute("aria-expanded", "false");
  globalSearchMatches = [];
  globalSearchIndex = -1;
}

function buildGlobalMatches(rawQuery) {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [];
  const groups = [];

  const guestHits = (state.invitations || [])
    .filter((item) =>
      [item.display_name, item.name, item.email, item.food_notes, item.notes]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(query),
    )
    .slice(0, 5)
    .map((item) => ({
      title: item.display_name || item.name || item.email,
      subtitle: item.email,
      tag: item.revoked_at ? "widerrufen" : item.attendance === "zugesagt" ? "zugesagt" : item.attendance === "abgesagt" ? "abgesagt" : "offen",
      run: () => {
        state.guestFilter = "all";
        const field = $("#guest-search");
        if (field) field.value = item.email || "";
        showPane("guests");
        renderGuests(state.invitations);
      },
    }));
  if (guestHits.length) groups.push({ label: "Anmeldungen", items: guestHits });

  const todoSnapshot = state.todoBoard?.getSnapshot?.() || { todos: [], lists: [] };
  const listNames = new Map((todoSnapshot.lists || []).map((l) => [l.id, l.title]));
  const todoHits = (todoSnapshot.todos || [])
    .filter((t) => `${t.title} ${t.details || ""} ${t.assignee || ""}`.toLowerCase().includes(query))
    .slice(0, 5)
    .map((t) => ({
      title: t.title,
      subtitle: t.assignee ? `Zuständig: ${t.assignee}` : t.due_date ? `Fällig ${t.due_date}` : "Todo-Karte",
      tag: listNames.get(t.status) || "Todo",
      run: () => {
        showPane("todos");
        state.todoBoard?.openCard(t.id);
      },
    }));
  if (todoHits.length) groups.push({ label: "Todos", items: todoHits });

  const pageHits = Object.entries(paneMeta)
    .filter(([, meta]) => `${meta.title} ${meta.subtitle}`.toLowerCase().includes(query))
    .slice(0, 4)
    .map(([key, meta]) => ({
      title: meta.title,
      subtitle: meta.subtitle,
      tag: "Bereich",
      run: () => showPane(key),
    }));
  if (pageHits.length) groups.push({ label: "Bereiche", items: pageHits });

  return groups;
}

function renderGlobalSearch() {
  if (!globalSearchResults || !globalSearchInput) return;
  const query = globalSearchInput.value;
  if (!query.trim()) {
    closeGlobalSearch();
    return;
  }
  const groups = buildGlobalMatches(query);
  globalSearchResults.replaceChildren();
  globalSearchMatches = [];
  globalSearchIndex = -1;

  if (!groups.length) {
    globalSearchResults.append(el("div", "search-empty", "Keine Treffer."));
  } else {
    for (const group of groups) {
      globalSearchResults.append(el("div", "search-group-label", group.label));
      for (const hit of group.items) {
        const idx = globalSearchMatches.length;
        globalSearchMatches.push(hit);
        const btn = el("button", "search-result");
        btn.type = "button";
        btn.setAttribute("role", "option");
        const textWrap = el("div");
        textWrap.append(el("strong", "", hit.title), el("span", "", hit.subtitle));
        btn.append(textWrap, el("span", "search-result-tag", hit.tag));
        btn.addEventListener("click", () => {
          hit.run();
          globalSearchInput.value = "";
          closeGlobalSearch();
        });
        btn.addEventListener("mouseenter", () => {
          globalSearchIndex = idx;
          $$(".search-result", globalSearchResults).forEach((n, i) => n.classList.toggle("is-selected", i === idx));
        });
        globalSearchResults.append(btn);
      }
    }
  }
  globalSearchResults.hidden = false;
  globalSearchInput.setAttribute("aria-expanded", "true");
}

globalSearchInput?.addEventListener("input", renderGlobalSearch);
globalSearchInput?.addEventListener("focus", () => {
  if (globalSearchInput.value.trim()) renderGlobalSearch();
});
globalSearchInput?.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    closeGlobalSearch();
    globalSearchInput.blur();
    return;
  }
  if (!globalSearchMatches.length) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const delta = event.key === "ArrowDown" ? 1 : -1;
    globalSearchIndex = (globalSearchIndex + delta + globalSearchMatches.length) % globalSearchMatches.length;
    $$(".search-result", globalSearchResults).forEach((n, i) => n.classList.toggle("is-selected", i === globalSearchIndex));
    $$(".search-result", globalSearchResults)[globalSearchIndex]?.scrollIntoView({ block: "nearest" });
  } else if (event.key === "Enter" && globalSearchIndex >= 0) {
    event.preventDefault();
    globalSearchMatches[globalSearchIndex].run();
    globalSearchInput.value = "";
    closeGlobalSearch();
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key === "k" && (event.metaKey || event.ctrlKey)) {
    if (!$("#admin-app")?.hidden && globalSearchInput) {
      event.preventDefault();
      globalSearchInput.focus();
      globalSearchInput.select();
    }
    return;
  }
  if (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey) {
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.activeElement?.isContentEditable) return;
    if (!$("#admin-app")?.hidden && globalSearchInput) {
      event.preventDefault();
      globalSearchInput.focus();
    }
  }
});

document.addEventListener("click", (event) => {
  if (!event.target.closest("#global-search-wrap")) closeGlobalSearch();
});

buildRichToolbars();
refresh();
