import { escapeHtml, sanitizeRichText } from "./html-sanitizer.mjs";

const MAIL_FETCH_TIMEOUT_MS = 8000;

export function getMailProvider(env = {}) {
  if (typeof env.sendMail === "function") return "custom";
  if (env.STALWART_URL && env.STALWART_USER && env.STALWART_PASSWORD) return "stalwart";
  if (env.RESEND_API_KEY) return "resend";
  if (env.BREVO_API_KEY) return "brevo";
  if (env.EMAIL && typeof env.EMAIL.send === "function") return "cloudflare";
  return "none";
}

export function buildLoginCodeEmail({ code, eventName = "Seeten-Festival", dates = "", location = "", appOrigin = "", email = "", kind = "otp" }) {
  const safeName = escapeHtml(eventName);
  const safeCode = escapeHtml(code);
  const safeDates = escapeHtml(dates || "Freitag, 30. Juli – Sonntag, 1. August 2027");
  const safeLocation = escapeHtml(location || "Remseder Straße 21, 49196 Bad Laer");
  const loginUrl = appOrigin ? `${appOrigin.replace(/\/+$/, "")}/anmeldung` : "https://seeten-festival.hholk.de/anmeldung";

  // Magic link: the data sits in the URL fragment, which browsers never send to the server.
  const magicLink = email ? `${loginUrl}#${new URLSearchParams({ email, code })}` : loginUrl;
  const isMcpAdmin = kind === "mcp_admin";
  const validity =
    kind === "invite"
      ? "Das ist dein persönlicher Einladungscode. Bewahre diese E-Mail auf und leite sie nicht weiter."
      : isMcpAdmin
        ? "Der Code ist 10 Minuten gültig und einmalig verwendbar. Gib ihn nur im Anmeldefenster des KI-Zugangs ein – niemals in einen Chat."
        : "Code und Link sind 15 Minuten gültig und können einmalig verwendet werden.";

  const subject = isMcpAdmin
    ? `Dein Admin-Code für den KI-Zugang (${eventName}): ${code}`
    : `Dein Anmeldecode für das ${eventName}: ${code}`;
  const text = [
    `Hallo!`,
    ``,
    isMcpAdmin
      ? `Dein Admin-Code für den KI-/MCP-Zugang des ${eventName} lautet:`
      : `Dein persönlicher Anmeldecode für das ${eventName} lautet:`,
    ``,
    `    ${code}`,
    ``,
    ...(isMcpAdmin
      ? [`Gib den Code im Anmeldefenster ein, in dem du ihn angefordert hast. Kein Link nötig.`]
      : [`Direkt anmelden: ${magicLink}`, ``, `Oder gib den Code unter ${loginUrl} ein.`]),
    validity,
    ``,
    `Termin: ${dates || "Freitag, 30. Juli – Sonntag, 1. August 2027"}`,
    `Ort: ${location || "Remseder Straße 21, 49196 Bad Laer"}`,
    ``,
    `Falls du diesen Code nicht angefordert hast, kannst du diese E-Mail einfach ignorieren.`,
  ].join("\n");

  const htmlIntro = isMcpAdmin
    ? "Gib diesen Code im Anmeldefenster des KI-/MCP-Zugangs ein. Er gilt nur für aktive Admins:"
    : "Gib diesen Code auf der Anmeldeseite ein, um deine Teilnahme, deinen Schlafplatz und deine Essenswünsche einzutragen:";
  const htmlMagic = isMcpAdmin
    ? ""
    : `<p style="margin:0 0 16px;text-align:center;">
        <a href="${escapeHtml(magicLink)}" style="display:inline-block;background:#0a286f;color:#ffffff;font-weight:700;text-decoration:none;border-radius:999px;padding:14px 26px;">Direkt anmelden</a>
      </p>`;
  const html = `<!doctype html>
<html lang="de">
  <body style="margin:0;padding:24px;background:#fff8ea;color:#0a286f;font-family:system-ui,-apple-system,sans-serif;">
    <div style="max-width:520px;margin:0 auto;background:#ffffff;border:2px solid #0a286f;border-radius:18px;padding:28px;">
      <p style="margin:0 0 8px;color:#c92268;font-size:12px;font-weight:800;letter-spacing:0.12em;text-transform:uppercase;">${safeName}</p>
      <h1 style="margin:0 0 12px;font-size:24px;line-height:1.15;color:#0a286f;">${isMcpAdmin ? "Admin-Code für KI-Zugang" : "Dein Anmeldecode"}</h1>
      <p style="margin:0 0 18px;color:#3c4f7a;font-size:15px;line-height:1.5;">
        ${htmlIntro}
      </p>
      <div style="margin:18px 0;padding:18px;border:2px dashed #0a286f;border-radius:12px;background:#fff8ea;text-align:center;">
        <span style="font-family:ui-monospace,Menlo,monospace;font-size:32px;font-weight:800;letter-spacing:0.18em;color:#0a286f;">${safeCode}</span>
      </div>
      ${htmlMagic}
      <p style="margin:0 0 16px;color:#3c4f7a;font-size:13px;">${escapeHtml(validity)}</p>
      <hr style="border:0;border-top:1px solid rgba(10,40,111,0.14);margin:18px 0;" />
      <p style="margin:0;color:#3c4f7a;font-size:13px;line-height:1.5;">
        <strong>Termin:</strong> ${safeDates}<br />
        <strong>Ort:</strong> ${safeLocation}
      </p>
    </div>
  </body>
</html>`;

  return { subject, text, html };
}

export async function sendLoginCodeEmail(env, { to, code, event, appOrigin, kind = "otp" }) {
  const provider = getMailProvider(env);
  const from = env.MAIL_FROM || "Seeten-Festival <einladung@hholk.de>";
  const message = buildLoginCodeEmail({
    code,
    eventName: event?.name || "Seeten-Festival",
    dates: event?.dates || "",
    location: event?.location || "",
    appOrigin,
    email: to,
    kind,
  });

  return sendMailMessage(env, provider, { to, from, code, message });
}

async function sendMailMessage(env, provider, { to, from, code = undefined, message }) {

  if (provider === "custom") {
    try {
      await env.sendMail({ to, from, ...(code !== undefined ? { code } : {}), ...message });
      return { ok: true, provider };
    } catch (error) {
      // Nur explizit typisierte Ablehnung gilt als sicher "nicht gesendet".
      return { ok: false, provider, error: error?.message || "Custom mail send failed", definitive: error?.definitive === true };
    }
  }

  if (provider === "stalwart") {
    return sendViaStalwartJmap(env, { to, from, ...message });
  }

  if (provider === "resend") {
    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.RESEND_API_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from,
          to: [to],
          subject: message.subject,
          text: message.text,
          html: message.html,
        }),
        signal: AbortSignal.timeout(MAIL_FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        const definitive = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429;
        return { ok: false, provider, error: `Resend HTTP ${response.status}: ${detail.slice(0, 160)}`, definitive };
      }
      return { ok: true, provider };
    } catch (error) {
      return { ok: false, provider, error: error?.message || "Resend request failed", definitive: false };
    }
  }

  if (provider === "brevo") {
    const senderMatch = from.match(/^(.*?)<([^>]+)>$/);
    const sender = senderMatch
      ? { name: senderMatch[1].trim() || "Seeten-Festival", email: senderMatch[2].trim() }
      : { name: "Seeten-Festival", email: from.trim() };
    try {
      const response = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: {
          "api-key": env.BREVO_API_KEY,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          sender,
          to: [{ email: to }],
          subject: message.subject,
          textContent: message.text,
          htmlContent: message.html,
        }),
        signal: AbortSignal.timeout(MAIL_FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        const definitive = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429;
        return { ok: false, provider, error: `Brevo HTTP ${response.status}: ${detail.slice(0, 160)}`, definitive };
      }
      return { ok: true, provider };
    } catch (error) {
      return { ok: false, provider, error: error?.message || "Brevo request failed", definitive: false };
    }
  }

  if (provider === "cloudflare") {
    try {
      await env.EMAIL.send({
        from,
        to,
        subject: message.subject,
        text: message.text,
        html: message.html,
      });
      return { ok: true, provider };
    } catch (error) {
      return { ok: false, provider, error: error?.message || "Cloudflare Email Send failed", definitive: false };
    }
  }

  return { ok: false, provider: "none", error: "Kein E-Mail-Anbieter konfiguriert.", definitive: true };
}

// CSP-safe body markup (no inline styles, no style attributes): used both for the
// e-mail HTML and for the in-app preview that renders inside the site's CSP.
export function buildNewsletterBodyHtml({ text = "", html = "" } = {}) {
  const sanitizedHtml = html ? sanitizeRichText(html, { maxLength: 24000 }) : "";
  if (sanitizedHtml) return sanitizedHtml;
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .trim()
    .split(/\n{2,}/)
    .filter((paragraph) => paragraph.trim())
    .map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, "<br />")}</p>`)
    .join("");
}

function wrapNewsletterHtml({ bodyHtml, eventName, appOrigin, subject, recipientName }) {
  const safeName = escapeHtml(eventName);
  const safeSubject = escapeHtml(subject);
  const greeting = recipientName ? `Hallo ${escapeHtml(recipientName)},` : "Hallo!";
  const siteUrl = appOrigin ? escapeHtml(String(appOrigin).replace(/\/+$/, "")) : "https://seeten-festival.hholk.de";
  return `<!doctype html>
<html lang="de">
  <body style="margin:0;padding:24px;background:#fff8ea;color:#0a286f;font-family:system-ui,-apple-system,sans-serif;">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border:2px solid #0a286f;border-radius:18px;padding:28px;">
      <p style="margin:0 0 8px;color:#c92268;font-size:12px;font-weight:800;letter-spacing:0.12em;text-transform:uppercase;">${safeName}</p>
      <h1 style="margin:0 0 14px;font-size:24px;line-height:1.15;color:#0a286f;">${safeSubject}</h1>
      <p style="margin:0 0 16px;color:#3c4f7a;font-size:15px;line-height:1.5;">${greeting}</p>
      <div style="color:#3c4f7a;font-size:15px;line-height:1.55;">${bodyHtml}</div>
      <hr style="border:0;border-top:1px solid rgba(10,40,111,0.14);margin:22px 0;" />
      <p style="margin:0;color:#3c4f7a;font-size:13px;line-height:1.5;">
        <a href="${siteUrl}/anmeldung" style="color:#103a9e;font-weight:700;">Zum Gästebereich</a>
      </p>
    </div>
  </body>
</html>`;
}

/**
 * Builds a newsletter email. `html` is optional rich-text (sanitized server-side with
 * the same allowlist as page content); when absent the plain-text body is escaped.
 */
export function buildNewsletterEmail({
  subject,
  text,
  html = "",
  eventName = "Seeten-Festival",
  appOrigin = "",
  recipientName = "",
  unsubscribeUrl = "",
}) {
  const cleanSubject = String(subject ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 200) || "Neuigkeiten vom Seeten-Festival";
  const cleanText = String(text ?? "").replace(/\r\n?/g, "\n").trim().slice(0, 20000);
  const bodyHtml = buildNewsletterBodyHtml({ text: cleanText, html });
  const plainText = cleanText || "Es gibt Neuigkeiten vom Seeten-Festival. Schau gern im Gästebereich vorbei.";
  const personalizedText = recipientName ? `Hallo ${recipientName},\n\n${plainText}` : plainText;
  const unsubscribeText = unsubscribeUrl ? `\n\nNewsletter abbestellen: ${unsubscribeUrl}` : "";
  const unsubscribeHtml = unsubscribeUrl
    ? `<p style="margin:24px 0 0;font-size:12px;"><a href="${escapeHtml(unsubscribeUrl)}" style="color:#3c4f7a;">Newsletter abbestellen</a></p>`
    : "";
  return {
    subject: cleanSubject,
    text: personalizedText + unsubscribeText,
    html: wrapNewsletterHtml({
      bodyHtml: bodyHtml + unsubscribeHtml,
      eventName,
      appOrigin,
      subject: cleanSubject,
      recipientName: String(recipientName ?? "").trim().slice(0, 80),
    }),
  };
}

/**
 * Sends the newsletter to all recipients via the configured provider.
 * Recipients are processed in small sequential batches; within a batch sends run
 * concurrently. One failed recipient never aborts the remaining sends.
 */
export async function sendNewsletterEmail(
  env,
  { subject, text, html = "", recipients = [], eventName = "Seeten-Festival", appOrigin = "", batchSize = 10 },
) {
  const provider = getMailProvider(env);
  const from = env.MAIL_FROM || "Seeten-Festival <einladung@hholk.de>";
  const normalizedRecipients = [];
  const seen = new Set();
  for (const entry of recipients) {
    const rawEmail = typeof entry === "string" ? entry : entry?.email;
    const email = String(rawEmail ?? "").trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);
    normalizedRecipients.push({ email, name: typeof entry === "object" && entry ? String(entry.name ?? "") : "", unsubscribeUrl: entry?.unsubscribeUrl || "" });
  }
  if (provider === "none") {
    return {
      ok: false,
      provider,
      total: normalizedRecipients.length,
      sent: 0,
      failed: normalizedRecipients.length,
      failures: normalizedRecipients.map((r) => ({ to: r.email, error: "Kein E-Mail-Anbieter konfiguriert." })),
      error: "Kein E-Mail-Anbieter konfiguriert.",
    };
  }
  const size = Math.max(1, Math.min(25, Number.parseInt(batchSize, 10) || 10));
  let sent = 0;
  const failures = [];
  for (let offset = 0; offset < normalizedRecipients.length; offset += size) {
    const batch = normalizedRecipients.slice(offset, offset + size);
    const results = await Promise.all(
      batch.map(async (recipient) => {
        const message = buildNewsletterEmail({
          subject,
          text,
          html,
          eventName,
          appOrigin,
          recipientName: recipient.name,
          unsubscribeUrl: recipient.unsubscribeUrl,
        });
        const result = await sendMailMessage(env, provider, { to: recipient.email, from, message });
        return { ...result, to: recipient.email };
      }),
    );
    for (const result of results) {
      if (result.ok) sent += 1;
      else failures.push({ to: result.to, error: String(result.error || "Versand fehlgeschlagen").slice(0, 240), definitive: result.definitive === true });
    }
  }
  return {
    ok: failures.length === 0,
    provider,
    total: normalizedRecipients.length,
    sent,
    failed: failures.length,
    failures,
  };
}

function parseMailbox(address) {
  const match = String(address ?? "").match(/^(.*?)<([^>]+)>$/);
  if (match) {
    return { name: match[1].trim() || null, email: match[2].trim() };
  }
  return { name: null, email: String(address ?? "").trim() };
}

async function sendViaStalwartJmap(env, { to, from, subject, text, html }) {
  const baseUrl = String(env.STALWART_URL || "").replace(/\/+$/, "");
  const auth = `Basic ${btoa(`${env.STALWART_USER}:${env.STALWART_PASSWORD}`)}`;
  const headers = {
    authorization: auth,
    accept: "application/json",
    "content-type": "application/json",
  };

  try {
    // 1. Discover JMAP session + primary submission account
    const sessionRes = await fetch(`${baseUrl}/jmap/session`, {
      headers: { authorization: auth, accept: "application/json" },
      signal: AbortSignal.timeout(MAIL_FETCH_TIMEOUT_MS),
    });
    if (!sessionRes.ok) {
      return { ok: false, provider: "stalwart", error: `Stalwart session HTTP ${sessionRes.status}`, definitive: true };
    }
    const session = await sessionRes.json();
    const accountId = session?.primaryAccounts?.["urn:ietf:params:jmap:submission"] || session?.primaryAccounts?.["urn:ietf:params:jmap:mail"];
    if (!accountId) {
      return { ok: false, provider: "stalwart", error: "Stalwart JMAP accountId missing", definitive: true };
    }

    // 2. Fetch Drafts mailbox + Identity
    const metaRes = await fetch(`${baseUrl}/jmap/`, {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(MAIL_FETCH_TIMEOUT_MS),
      body: JSON.stringify({
        using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"],
        methodCalls: [
          ["Mailbox/get", { accountId, properties: ["id", "role", "name"] }, "m1"],
          ["Identity/get", { accountId, properties: ["id", "email", "name"] }, "i1"],
        ],
      }),
    });
    if (!metaRes.ok) {
      return { ok: false, provider: "stalwart", error: `Stalwart meta HTTP ${metaRes.status}`, definitive: true };
    }
    const metaData = await metaRes.json();
    const mailboxes = metaData?.methodResponses?.find((r) => r[0] === "Mailbox/get")?.[1]?.list || [];
    const identities = metaData?.methodResponses?.find((r) => r[0] === "Identity/get")?.[1]?.list || [];
    const draftBox = mailboxes.find((m) => m.role === "drafts") || mailboxes[0];
    const fromParsed = parseMailbox(from);
    const identity = identities.find((i) => i.email?.toLowerCase() === fromParsed.email.toLowerCase()) || identities[0];
    if (!draftBox || !identity) {
      return { ok: false, provider: "stalwart", error: "Stalwart mailbox or identity missing", definitive: true };
    }

    // 3. Create email and submit in a single batched JMAP call, auto-destroying draft on success
    const submitRes = await fetch(`${baseUrl}/jmap/`, {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(MAIL_FETCH_TIMEOUT_MS),
      body: JSON.stringify({
        using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"],
        methodCalls: [
          [
            "Email/set",
            {
              accountId,
              create: {
                draft1: {
                  mailboxIds: { [draftBox.id]: true },
                  keywords: { $draft: true },
                  from: [fromParsed],
                  to: [parseMailbox(to)],
                  subject,
                  // Without this the server uses its host name (1blu.de), which does not match the sender domain.
                  messageId: [`${crypto.randomUUID()}@${fromParsed.email.split("@")[1]}`],
                  bodyValues: {
                    plain: { value: text },
                    rich: { value: html },
                  },
                  textBody: [{ partId: "plain", type: "text/plain" }],
                  htmlBody: [{ partId: "rich", type: "text/html" }],
                },
              },
            },
            "e1",
          ],
          [
            "EmailSubmission/set",
            {
              accountId,
              create: {
                sub1: {
                  identityId: identity.id,
                  emailId: "#draft1",
                },
              },
              onSuccessDestroyEmail: ["#sub1"],
            },
            "s1",
          ],
        ],
      }),
    });
    if (!submitRes.ok) {
      const definitive = submitRes.status >= 400 && submitRes.status < 500 && submitRes.status !== 408 && submitRes.status !== 429;
      return { ok: false, provider: "stalwart", error: `Stalwart submit HTTP ${submitRes.status}`, definitive };
    }
    const submitData = await submitRes.json();
    const subResp = submitData?.methodResponses?.find((r) => r[0] === "EmailSubmission/set")?.[1];
    if (!subResp?.created?.sub1) {
      const errDetail = JSON.stringify(subResp?.notCreated || submitData?.methodResponses || {}).slice(0, 180);
      return { ok: false, provider: "stalwart", error: `Stalwart submission rejected: ${errDetail}`, definitive: false };
    }
    return { ok: true, provider: "stalwart" };
  } catch (error) {
    return { ok: false, provider: "stalwart", error: error?.message || "Stalwart JMAP error", definitive: false };
  }
}
