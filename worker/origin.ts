// Browsers always send Origin on WebSocket upgrades and POSTs. Refusing other
// origins stops other sites (and plain-http copies of this one) from creating
// sessions or opening sockets from a visitor's browser (cross-site WebSocket
// hijacking). Non-browser clients send none; they still have to sign a challenge.
export function crossOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return false;
  try {
    // "null" (sandboxed frames, files) throws and is refused.
    const from = new URL(origin);
    const to = new URL(request.url);
    if (from.protocol !== "https:" && from.protocol !== "http:") return true;
    // Host and port must match exactly (URL drops default ports on both sides).
    if (from.host !== to.host) return true;
    // An http page may not reach the https site. The reverse is fine: when TLS
    // ends in front of the Worker (the dev server with --mode lan proxies
    // WebSocket upgrades as plain http), an https page reaches an http URL.
    return from.protocol === "http:" && to.protocol === "https:";
  } catch {
    return true;
  }
}
