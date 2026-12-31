const PREFS_KEY = "micmesh.mic";

// Whether the user last left the mic on, and which input, so a reload can
// reopen it without asking again.
export type MicPrefs = { on: boolean; deviceId?: string };

export function loadMicPrefs(): MicPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    const prefs = raw ? (JSON.parse(raw) as Partial<MicPrefs>) : {};
    return { on: prefs.on === true, deviceId: typeof prefs.deviceId === "string" ? prefs.deviceId : undefined };
  } catch {
    return { on: false };
  }
}

export function saveMicPrefs(prefs: MicPrefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Storage can be unavailable (private mode quotas); the mic still works.
  }
}

export type MicPermission = PermissionState | "unknown";

export async function queryMicPermission(): Promise<{ state: MicPermission; status?: PermissionStatus }> {
  try {
    const status = await navigator.permissions.query({ name: "microphone" as PermissionName });
    return { state: status.state, status };
  } catch {
    return { state: "unknown" };
  }
}

function browser(): "ios" | "firefox" | "safari" | "chromium" {
  const ua = navigator.userAgent;
  if (/iPhone|iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "ios";
  if (/Firefox\//.test(ua)) return "firefox";
  if (/Safari\//.test(ua) && !/Chrome\/|Chromium\/|Edg\//.test(ua)) return "safari";
  return "chromium";
}

// Shown when the browser forgot an earlier "Allow".
export function rememberHint(): string {
  switch (browser()) {
    case "ios":
      return "To skip this next time: tap “aA” in the address bar → Website Settings → Microphone → Allow.";
    case "firefox":
      return "To skip this next time, tick “Remember this decision” when Firefox asks.";
    case "safari":
      return "To skip this next time: Safari → Settings → Websites → Microphone → set this site to Allow.";
    default:
      return "To skip this next time, choose “Allow on every visit” (not “Allow this time”).";
  }
}

export function deniedHint(): string {
  return browser() === "ios"
    ? "Microphone access is blocked. Tap “aA” in the address bar → Website Settings → Microphone → Allow, then reload."
    : "Microphone access is blocked for this site. Allow it in the site settings (icon left of the address), then reload.";
}
