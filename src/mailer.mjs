export function getMailProvider(env = {}) {
  if (typeof env.sendMail === "function") return "custom";
  if (env.RESEND_API_KEY) return "resend";
  if (env.BREVO_API_KEY) return "brevo";
  if (env.EMAIL && typeof env.EMAIL.send === "function") return "cloudflare";
  return "none";
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function buildLoginCodeEmail({ code, eventName = "Seeten-Festival", dates = "", location = "", appOrigin = "" }) {
  const safeName = escapeHtml(eventName);
  const safeCode = escapeHtml(code);
  const safeDates = escapeHtml(dates || "Donnerstag, 29. Juli – Sonntag, 1. August 2027");
  const safeLocation = escapeHtml(location || "Remseder Straße 21, 49196 Bad Laer");
  const loginUrl = appOrigin ? `${appOrigin.replace(/\/+$/, "")}/anmeldung` : "https://seeten-festival.hholk.de/anmeldung";

  const subject = `Dein Anmeldecode für das ${eventName}: ${code}`;
  const text = [
    `Hallo!`,
    ``,
    `Dein persönlicher Anmeldecode für das ${eventName} lautet:`,
    ``,
    `    ${code}`,
    ``,
    `Der Code ist 15 Minuten gültig und kann einmalig verwendet werden.`,
    `Gib ihn direkt unter ${loginUrl} ein.`,
    ``,
    `Termin: ${dates || "Donnerstag, 29. Juli – Sonntag, 1. August 2027"}`,
    `Ort: ${location || "Remseder Straße 21, 49196 Bad Laer"}`,
    ``,
    `Falls du diesen Code nicht angefordert hast, kannst du diese E-Mail einfach ignorieren.`,
  ].join("\n");

  const html = `<!doctype html>
<html lang="de">
  <body style="margin:0;padding:24px;background:#fff8ea;color:#0a286f;font-family:system-ui,-apple-system,sans-serif;">
    <div style="max-width:520px;margin:0 auto;background:#ffffff;border:2px solid #0a286f;border-radius:18px;padding:28px;">
      <p style="margin:0 0 8px;color:#c92268;font-size:12px;font-weight:800;letter-spacing:0.12em;text-transform:uppercase;">${safeName}</p>
      <h1 style="margin:0 0 12px;font-size:24px;line-height:1.15;color:#0a286f;">Dein Anmeldecode</h1>
      <p style="margin:0 0 18px;color:#3c4f7a;font-size:15px;line-height:1.5;">
        Gib diesen Code auf der Anmeldeseite ein, um deine Teilnahme, deinen Schlafplatz und deine Essenswünsche einzutragen:
      </p>
      <div style="margin:18px 0;padding:18px;border:2px dashed #0a286f;border-radius:12px;background:#fff8ea;text-align:center;">
        <span style="font-family:ui-monospace,Menlo,monospace;font-size:32px;font-weight:800;letter-spacing:0.18em;color:#0a286f;">${safeCode}</span>
      </div>
      <p style="margin:0 0 16px;color:#3c4f7a;font-size:13px;">
        Gültig für 15 Minuten · <a href="${escapeHtml(loginUrl)}" style="color:#103a9e;font-weight:700;">Zur Anmeldung</a>
      </p>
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

export async function sendLoginCodeEmail(env, { to, code, event, appOrigin }) {
  const provider = getMailProvider(env);
  const from = env.MAIL_FROM || "Seeten-Festival <einladung@hholk.de>";
  const message = buildLoginCodeEmail({
    code,
    eventName: event?.name || "Seeten-Festival",
    dates: event?.dates || "",
    location: event?.location || "",
    appOrigin,
  });

  if (provider === "custom") {
    await env.sendMail({ to, from, code, ...message });
    return { ok: true, provider };
  }

  if (provider === "resend") {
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
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      return { ok: false, provider, error: `Resend HTTP ${response.status}: ${detail.slice(0, 160)}` };
    }
    return { ok: true, provider };
  }

  if (provider === "brevo") {
    const senderMatch = from.match(/^(.*?)<([^>]+)>$/);
    const sender = senderMatch
      ? { name: senderMatch[1].trim() || "Seeten-Festival", email: senderMatch[2].trim() }
      : { name: "Seeten-Festival", email: from.trim() };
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
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      return { ok: false, provider, error: `Brevo HTTP ${response.status}: ${detail.slice(0, 160)}` };
    }
    return { ok: true, provider };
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
      return { ok: false, provider, error: error?.message || "Cloudflare Email Send failed" };
    }
  }

  return { ok: false, provider: "none", error: "Kein E-Mail-Anbieter konfiguriert." };
}
