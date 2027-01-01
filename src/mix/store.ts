import { sanitizeMix, type MixSettings } from "./params";

const key = (takeId: string) => `micmesh.mix.${takeId}`;

const storage = (): Storage | undefined => (typeof localStorage === "undefined" ? undefined : localStorage);

// Stored settings are untrusted: always parsed through sanitizeMix.
export function loadMix(takeId: string, store = storage()): MixSettings {
  try {
    return sanitizeMix(JSON.parse(store?.getItem(key(takeId)) ?? "null"));
  } catch {
    return sanitizeMix(null);
  }
}

export function saveMix(takeId: string, mix: MixSettings, store = storage()) {
  try {
    store?.setItem(key(takeId), JSON.stringify(mix));
  } catch {
    // Storage full: the mix stays in memory for this session.
  }
}

export function removeMix(takeId: string, store = storage()) {
  store?.removeItem(key(takeId));
}
