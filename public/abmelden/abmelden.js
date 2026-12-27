const params = new URLSearchParams(window.location.hash.slice(1));
const button = document.querySelector("#unsubscribe");
const message = document.querySelector("#unsubscribe-message");

button.addEventListener("click", async () => {
  button.disabled = true;
  const response = await fetch("/api/newsletter/unsubscribe", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ id: params.get("id"), token: params.get("token") }),
  }).catch(() => null);
  const ok = Boolean(response?.ok);
  message.textContent = ok ? "Du bist abgemeldet." : "Das hat nicht geklappt. Du kannst den Newsletter auch nach der Anmeldung abwählen.";
  message.className = ok ? "alert alert-ok" : "alert alert-error";
  message.hidden = false;
  button.disabled = ok;
});
