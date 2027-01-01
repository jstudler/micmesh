import { getIdentity } from "./identity";

const CURRENT_KEY = "micmesh.host.current";
const SESSIONS_KEY = "micmesh.host.sessions";
const NAME_KEY = "micmesh.deviceName";
const HOST_PINS_KEY = "micmesh.hostPins";
const TRUSTED_HOSTS_KEY = "micmesh.trustedHosts";
const APPROVED_KEY = "micmesh.approvedDevices";

// A session this browser hosts. No secret is stored: the Worker only knows
// the host's public key, and the host proves itself with its private key.
export type HostSession = { code: string; label: string; createdAt: number };

function read<T>(key: string): T | undefined {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : undefined;
  } catch {
    return undefined;
  }
}

function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or blocked; nothing else depends on it.
  }
}

function record<T>(key: string): Record<string, T> {
  const value = read<Record<string, T>>(key);
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export function hostedSessions(): HostSession[] {
  const list = read<HostSession[]>(SESSIONS_KEY);
  return Array.isArray(list) ? list.filter((item) => typeof item?.code === "string") : [];
}

export function loadHostSession(): HostSession | undefined {
  const code = read<string>(CURRENT_KEY);
  return hostedSessions().find((item) => item.code === code);
}

export function saveHostSession(session: HostSession) {
  write(SESSIONS_KEY, [session, ...hostedSessions().filter((item) => item.code !== session.code)].slice(0, 50));
  write(CURRENT_KEY, session.code);
}

export function selectHostSession(code: string | undefined) {
  if (code) write(CURRENT_KEY, code);
  else localStorage.removeItem(CURRENT_KEY);
}

export function forgetHostSession(code: string) {
  write(SESSIONS_KEY, hostedSessions().filter((item) => item.code !== code));
  if (read<string>(CURRENT_KEY) === code) localStorage.removeItem(CURRENT_KEY);
}

export async function createSession(label = ""): Promise<HostSession> {
  const { publicKey } = await getIdentity();
  const response = await fetch("/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hostKey: publicKey, label }),
  });
  if (!response.ok) {
    throw new Error(
      response.status === 429
        ? "Too many new sessions from this network. Try again in a few seconds."
        : response.status === 404 || response.status >= 500
          ? "The session service is not reachable. Is the dev server running?"
          : `Could not create a session (${response.status}).`,
    );
  }
  const body = (await response.json()) as { code: string };
  const session = { code: body.code, label, createdAt: Date.now() };
  saveHostSession(session);
  return session;
}

// Guest side: the host key a session must present. Set from the QR link's
// fragment, or on first contact when the code was typed.
export function pinnedHost(code: string): string | undefined {
  return record<string>(HOST_PINS_KEY)[code];
}

export function pinHost(code: string, keyId: string) {
  write(HOST_PINS_KEY, { ...record<string>(HOST_PINS_KEY), [code]: keyId });
}

// Host keys this device has verified through a QR link before.
export function isTrustedHost(keyId: string): boolean {
  return Boolean(record<number>(TRUSTED_HOSTS_KEY)[keyId]);
}

export function trustHost(keyId: string) {
  write(TRUSTED_HOSTS_KEY, { ...record<number>(TRUSTED_HOSTS_KEY), [keyId]: Date.now() });
}

// Host side: guest devices that were accepted once are accepted again.
export function isApprovedDevice(keyId: string): boolean {
  return Boolean(record<unknown>(APPROVED_KEY)[keyId]);
}

export function approveDevice(keyId: string, name: string) {
  write(APPROVED_KEY, { ...record<unknown>(APPROVED_KEY), [keyId]: { name, at: Date.now() } });
}

export function defaultDeviceName(): string {
  const saved = localStorage.getItem(NAME_KEY);
  if (saved) return saved;
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "iPad";
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? "Android phone" : "Android tablet";
  if (/Macintosh/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows PC";
  if (/Linux/.test(ua)) return "Linux PC";
  return "Device";
}

export function saveDeviceName(name: string) {
  localStorage.setItem(NAME_KEY, name);
}

// What the host knows about each device in a take. Clock estimates at start
// and stop are the first input for aligning the tracks later.
export type TakeDevice = {
  name: string;
  state?: "recording" | "stopped" | "error";
  tracks?: number;
  message?: string;
  clockAtStart?: { offsetMs: number; rttMs: number };
  clockAtStop?: { offsetMs: number; rttMs: number };
};

export type SessionTake = {
  takeId: string;
  name: string;
  startedAt: number;
  stoppedAt?: number;
  devices: Record<string, TakeDevice>;
};

const takesKey = (code: string) => `micmesh.takes.${code}`;

export function loadSessionTakes(code: string): SessionTake[] {
  return read<SessionTake[]>(takesKey(code)) ?? [];
}

// If storage is full the list is rebuilt from the tracks on disk.
export function saveSessionTakes(code: string, takes: SessionTake[]) {
  write(takesKey(code), takes);
}
