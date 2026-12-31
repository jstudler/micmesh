const FALLBACK: RTCIceServer[] = [{ urls: ["stun:stun.cloudflare.com:3478"] }];

export type IceConfig = { iceServers: RTCIceServer[]; turn: boolean };

export async function fetchIceServers(): Promise<IceConfig> {
  try {
    const response = await fetch("/api/ice", { cache: "no-store" });
    if (!response.ok) throw new Error(String(response.status));
    const body = (await response.json()) as Partial<IceConfig>;
    return { iceServers: body.iceServers ?? FALLBACK, turn: Boolean(body.turn) };
  } catch {
    return { iceServers: FALLBACK, turn: false };
  }
}
