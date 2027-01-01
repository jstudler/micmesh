import { DEFAULT_ROOM } from "./model";

export type RoomTrack = { trackId: string; deviceId: string; host: boolean; seconds: number };

export type RoomPlan = {
  room: string;
  // The global reference for the main room; otherwise the room's own reference.
  referenceTrackId: string;
  // Tracks aligned by audio to referenceTrackId.
  trackIds: string[];
  // The room of the global reference. Other rooms are placed by the clock estimate.
  main: boolean;
};

const roomFor = (rooms: Record<string, string> | undefined, deviceId: string) =>
  rooms && Object.hasOwn(rooms, deviceId) ? rooms[deviceId] : DEFAULT_ROOM;

// Host tracks first (their clock is the one everything was measured
// against), then the longest; ties keep the given order.
export function pickReference(tracks: RoomTrack[]): string | undefined {
  let best: RoomTrack | undefined;
  for (const track of tracks) {
    if (!best || Number(track.host) > Number(best.host) || (track.host === best.host && track.seconds > best.seconds)) best = track;
  }
  return best?.trackId;
}

// Fine (audio) alignment only compares tracks recorded in the same room.
export function planRooms(tracks: RoomTrack[], rooms: Record<string, string> | undefined, referenceTrackId: string): RoomPlan[] {
  const groups = new Map<string, RoomTrack[]>();
  for (const track of tracks) {
    const room = roomFor(rooms, track.deviceId);
    const group = groups.get(room);
    if (group) group.push(track);
    else groups.set(room, [track]);
  }
  const reference = tracks.find((track) => track.trackId === referenceTrackId);
  const mainRoom = reference ? roomFor(rooms, reference.deviceId) : undefined;
  const plans: RoomPlan[] = [];
  for (const [room, members] of groups) {
    const main = room === mainRoom;
    const ref = main ? referenceTrackId : pickReference(members)!;
    plans.push({ room, referenceTrackId: ref, trackIds: members.filter((t) => t.trackId !== ref).map((t) => t.trackId), main });
  }
  return plans.sort((a, b) => Number(b.main) - Number(a.main));
}
