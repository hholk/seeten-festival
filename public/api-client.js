// Gemeinsamer Fetch-Wrapper für Gast- und Admin-Oberfläche.
export function createApiClient({ fetchImpl = (...args) => globalThis.fetch(...args) } = {}) {
  return async function api(path, options = {}) {
    let response;
    try {
      response = await fetchImpl(path, {
        credentials: "same-origin",
        headers: {
          accept: "application/json",
          ...(options.body ? { "content-type": "application/json" } : {}),
          ...(options.headers || {}),
        },
        ...options,
      });
    } catch {
      const error = new Error(
        "Netzwerkfehler: Verbindung zum Server fehlgeschlagen. Bitte Verbindung prüfen und erneut versuchen.",
      );
      error.status = 0;
      throw error;
    }
    let payload = {};
    try {
      payload = await response.json();
    } catch {
      // Keep status error.
    }
    if (!response.ok) {
      const error = new Error(payload.error || `Anfrage fehlgeschlagen (${response.status}).`);
      error.status = response.status;
      const retryAfter = Number(response.headers.get("retry-after")) || Number(payload.retryAfterSeconds) || null;
      if (retryAfter) error.retryAfter = retryAfter;
      throw error;
    }
    return payload;
  };
}
