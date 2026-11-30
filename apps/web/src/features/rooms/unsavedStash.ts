import { Room } from "@roomfit/schema";

/**
 * Unsaved room edits kept through a re-sign-in. When a session expires mid-edit (a 401 signs the tab out), the
 * room page unmounts before anything can ask, so the editor's layout is kept here, per account and room, and
 * offered back once that same account signs in again. sessionStorage: this tab only, gone when it closes.
 * Signing out on purpose removes every kept layout.
 */
const PREFIX = "roomfit.unsaved.";
/** A kept layout older than this is dropped unread. */
export const STASH_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface Stash {
  version: number;
  layout: Room;
}

const keyOf = (email: string, roomId: string) => `${PREFIX}${email.toLowerCase()}.${roomId}`;

function storage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function writeStash(email: string, roomId: string, version: number, layout: Room): void {
  try {
    storage()?.setItem(keyOf(email, roomId), JSON.stringify({ version, layout, savedAt: Date.now() }));
  } catch {
    /* storage full or blocked: nothing to keep the edits in */
  }
}

/**
 * This account's kept layout for the room, or null. One that doesn't parse, isn't a valid room or is older than
 * {@link STASH_MAX_AGE_MS} is removed; another account's is never read (each account has its own key).
 */
export function readStash(email: string, roomId: string, now = Date.now()): Stash | null {
  const s = storage();
  const key = keyOf(email, roomId);
  let raw: string | null = null;
  try {
    raw = s?.getItem(key) ?? null;
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const kept = JSON.parse(raw) as { version?: unknown; layout?: unknown; savedAt?: unknown };
    const room = Room.safeParse(kept.layout);
    const fresh = typeof kept.savedAt === "number" && now - kept.savedAt >= 0 && now - kept.savedAt < STASH_MAX_AGE_MS;
    if (Number.isInteger(kept.version) && room.success && fresh) return { version: kept.version as number, layout: room.data };
  } catch {
    /* not JSON: drop it below */
  }
  removeStash(email, roomId);
  return null;
}

export function removeStash(email: string, roomId: string): void {
  try {
    storage()?.removeItem(keyOf(email, roomId));
  } catch {
    /* storage blocked */
  }
}

/** Removes every kept layout of every account (signing out on purpose). */
export function clearAllStashes(): void {
  const s = storage();
  if (!s) return;
  try {
    for (const k of Object.keys(s)) if (k.startsWith(PREFIX)) s.removeItem(k);
  } catch {
    /* storage blocked */
  }
}
