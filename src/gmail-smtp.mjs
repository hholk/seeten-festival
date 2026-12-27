// Minimal SMTP submission to Gmail over implicit TLS (port 465), using Workers TCP sockets.
const TIMEOUT_MS = 8000;
const encoder = new TextEncoder();

function base64(value) {
  let binary = "";
  for (const byte of encoder.encode(value)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

// RFC 2047 encoded words, split on code points so no character is cut in half.
function encodeHeader(value) {
  const chars = Array.from(String(value));
  const words = [];
  for (let i = 0; i < chars.length; i += 10) words.push(`=?UTF-8?B?${base64(chars.slice(i, i + 10).join(""))}?=`);
  return words.join("\r\n ");
}

function encodeBody(value) {
  return base64(value).replace(/.{76}/g, "$&\r\n");
}

export function buildMimeMessage({ from, to, subject, text, html }) {
  const boundary = `seeten-${crypto.randomUUID()}`;
  const part = (type, value) =>
    [`--${boundary}`, `Content-Type: ${type}; charset=utf-8`, "Content-Transfer-Encoding: base64", "", encodeBody(value)];
  return [
    `From: ${encodeHeader("Seeten-Festival")} <${from}>`,
    `To: <${to}>`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${crypto.randomUUID()}@seeten-festival.hholk.de>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    ...part("text/plain", text),
    ...part("text/html", html),
    `--${boundary}--`,
  ].join("\r\n");
}

async function converse(socket, { user, password, to, message }) {
  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();
  const decoder = new TextDecoder();
  let buffer = "";

  // Waits for the final line of a (possibly multi-line) reply and checks its status code.
  async function expect(code, step) {
    for (;;) {
      const final = buffer.match(/^(\d{3}) [^\n]*\r?\n/m);
      if (final) {
        buffer = buffer.slice(final.index + final[0].length);
        if (final[1] !== code) throw new Error(`Gmail SMTP ${step}: ${final[1]}`);
        return;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error(`Gmail SMTP ${step}: Verbindung beendet`);
      buffer += decoder.decode(value, { stream: true });
    }
  }
  async function send(line, code, step) {
    await writer.write(encoder.encode(`${line}\r\n`));
    await expect(code, step);
  }

  await expect("220", "connect");
  await send("EHLO seeten-festival.hholk.de", "250", "ehlo");
  await send(`AUTH PLAIN ${base64(`\0${user}\0${password}`)}`, "235", "auth");
  await send(`MAIL FROM:<${user}>`, "250", "sender");
  await send(`RCPT TO:<${to}>`, "250", "recipient");
  await send("DATA", "354", "data");
  await send(`${message}\r\n.`, "250", "message");
  await writer.write(encoder.encode("QUIT\r\n")).catch(() => {});
}

export async function sendViaGmailSmtp(env, { to, subject, text, html }) {
  const user = String(env.GMAIL_USER).trim();
  // Google displays app passwords in groups of four; the spaces are not part of it.
  const password = String(env.GMAIL_APP_PASSWORD).replace(/\s+/g, "");
  if (/[\s<>]/.test(to)) return { ok: false, provider: "gmail", error: "Ungültige Empfängeradresse." };
  let socket;
  let timer;
  try {
    const connect = env.smtpConnect ?? (await import("cloudflare:sockets")).connect;
    socket = connect({ hostname: "smtp.gmail.com", port: 465 }, { secureTransport: "on", allowHalfOpen: false });
    const message = buildMimeMessage({ from: user, to, subject, text, html });
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Gmail SMTP Zeitüberschreitung")), TIMEOUT_MS);
    });
    await Promise.race([converse(socket, { user, password, to, message }), timeout]);
    return { ok: true, provider: "gmail" };
  } catch (error) {
    return { ok: false, provider: "gmail", error: error?.message || "Gmail SMTP Fehler" };
  } finally {
    clearTimeout(timer);
    try {
      await socket?.close();
    } catch {
      // Socket is already closed.
    }
  }
}
