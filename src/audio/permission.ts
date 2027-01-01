import { isChannelMode, isInputIndex, type ChannelMode } from "./routing";

const PREFS_KEY = "micmesh.channels";
const LEGACY_PREFS_KEY = "micmesh.mic";

// Each channel's name, input and whether the user last left it on, so a
// reload can reopen it without asking again.
export type ChannelPrefs = { id: string; name: string; deviceId?: string; on: boolean; mode?: ChannelMode; input?: number };

export function loadChannelPrefs(): ChannelPrefs[] {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (raw) {
      const list = JSON.parse(raw) as Partial<ChannelPrefs>[];
      const valid = list.filter((item): item is ChannelPrefs => typeof item.id === "string" && typeof item.name === "string");
      if (valid.length) {
        return valid.map((item) => ({
          id: item.id,
          name: item.name,
          deviceId: typeof item.deviceId === "string" ? item.deviceId : undefined,
          on: item.on === true,
          mode: isChannelMode(item.mode) ? item.mode : undefined,
          input: isInputIndex(item.input) ? item.input : undefined,
        }));
      }
    }
    const legacy = JSON.parse(localStorage.getItem(LEGACY_PREFS_KEY) ?? "{}") as { on?: unknown; deviceId?: unknown };
    return [
      {
        id: "ch1",
        name: "Channel 1",
        deviceId: typeof legacy.deviceId === "string" ? legacy.deviceId : undefined,
        on: legacy.on === true,
      },
    ];
  } catch {
    return [{ id: "ch1", name: "Channel 1", on: false }];
  }
}

export function saveChannelPrefs(prefs: ChannelPrefs[]) {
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
