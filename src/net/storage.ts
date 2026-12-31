const HOST_KEY = "micmesh.host";
const NAME_KEY = "micmesh.deviceName";
const guestKey = (code: string) => `micmesh.guest.${code}`;

export type HostRoom = { code: string; hostToken: string; createdAt: number };

function read<T>(key: string): T | undefined {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : undefined;
  } catch {
    return undefined;
  }
}

export function loadHostRoom(): HostRoom | undefined {
  return read<HostRoom>(HOST_KEY);
}

export function saveHostRoom(room: HostRoom) {
  localStorage.setItem(HOST_KEY, JSON.stringify(room));
}

export function clearHostRoom() {
  localStorage.removeItem(HOST_KEY);
}

export async function createRoom(): Promise<HostRoom> {
  const response = await fetch("/api/rooms", { method: "POST" });
  if (!response.ok) {
    throw new Error(
      response.status === 404 || response.status >= 500
        ? "The session service is not reachable. Is `wrangler dev` running?"
        : `Could not create a session (${response.status}).`,
    );
  }
  const body = (await response.json()) as { code: string; hostToken: string };
  const room = { ...body, createdAt: Date.now() };
  saveHostRoom(room);
  return room;
}

// Stable per session so a reloaded guest page rejoins as the same device.
export function guestPeerId(code: string): string {
  const existing = read<{ peerId: string }>(guestKey(code));
  if (existing?.peerId) return existing.peerId;
  const peerId = crypto.randomUUID().replaceAll("-", "");
  localStorage.setItem(guestKey(code), JSON.stringify({ peerId }));
  return peerId;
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
