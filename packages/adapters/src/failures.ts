import type { Storage } from "./storage.js";

/**
 * Failure switches for the resilience drills. Stored in storage (`config/failures.json`), not the database,
 * so the "database unreachable" drill can be switched on and off while the database is "down".
 * Every reader caches the file for 10 s. A switch is scoped to one user, one attempt or everything, and expires.
 */
export const FAILURE_NAMES = ["modal", "gemini", "database", "lambda_error"] as const;
export type FailureName = (typeof FAILURE_NAMES)[number];
export const FAILURES_KEY = "config/failures.json";
export const FAILURES_CACHE_MS = 10_000;
export const MAX_SWITCH_SECONDS = 3600;

export interface FailureSwitch {
  name: FailureName;
  /** `user:<id>`, `attempt:<id>` or `all`. */
  scope: string;
  /** Optional handler/step name, e.g. `scan-check` for `lambda_error`. Absent = every handler. */
  target?: string;
  expiresAt: string;
}

export interface FailureContext {
  userId?: string | null;
  attemptId?: string | null;
  target?: string;
}

export interface FailureSwitches {
  list(): Promise<FailureSwitch[]>;
  set(sw: { name: FailureName; scope: string; target?: string; ttlSeconds: number }): Promise<FailureSwitch>;
  clear(name: FailureName, scope: string, target?: string): Promise<void>;
  isOn(name: FailureName, ctx: FailureContext): Promise<boolean>;
}

export function validScope(scope: string): boolean {
  return scope === "all" || /^(user|attempt):[A-Za-z0-9_.@:-]{1,80}$/.test(scope);
}

function matches(sw: FailureSwitch, name: FailureName, ctx: FailureContext): boolean {
  if (sw.name !== name) return false;
  if (sw.target && ctx.target && sw.target !== ctx.target) return false;
  if (sw.target && !ctx.target) return false;
  if (sw.scope === "all") return true;
  if (ctx.userId && sw.scope === `user:${ctx.userId}`) return true;
  if (ctx.attemptId && sw.scope === `attempt:${ctx.attemptId}`) return true;
  return false;
}

export function createStorageFailureSwitches(storage: Storage, opts: { cacheMs?: number; now?: () => number } = {}): FailureSwitches {
  const cacheMs = opts.cacheMs ?? FAILURES_CACHE_MS;
  const now = opts.now ?? Date.now;
  let cache: { at: number; switches: FailureSwitch[] } | null = null;

  const read = async (fresh = false): Promise<FailureSwitch[]> => {
    if (!fresh && cache && now() - cache.at < cacheMs) return cache.switches;
    let switches: FailureSwitch[] = [];
    try {
      const text = await storage.getText(FAILURES_KEY);
      const parsed = text ? (JSON.parse(text) as { switches?: FailureSwitch[] }) : null;
      switches = Array.isArray(parsed?.switches) ? parsed.switches : [];
    } catch {
      // Unreadable switch file: fail open (no injected failures) rather than breaking every request.
      switches = cache?.switches ?? [];
    }
    const live = switches.filter((s) => Date.parse(s.expiresAt) > now());
    cache = { at: now(), switches: live };
    return live;
  };

  const write = async (switches: FailureSwitch[]) => {
    await storage.put(FAILURES_KEY, JSON.stringify({ switches }, null, 2), "application/json");
    cache = { at: now(), switches };
  };

  return {
    list: () => read(true),
    async set({ name, scope, target, ttlSeconds }) {
      const ttl = Math.min(Math.max(1, ttlSeconds), MAX_SWITCH_SECONDS);
      const sw: FailureSwitch = { name, scope, ...(target ? { target } : {}), expiresAt: new Date(now() + ttl * 1000).toISOString() };
      const rest = (await read(true)).filter((s) => !(s.name === name && s.scope === scope && (s.target ?? "") === (target ?? "")));
      await write([...rest, sw]);
      return sw;
    },
    async clear(name, scope, target) {
      const rest = (await read(true)).filter((s) => !(s.name === name && s.scope === scope && (target === undefined || (s.target ?? "") === target)));
      await write(rest);
    },
    async isOn(name, ctx) {
      return (await read()).some((s) => matches(s, name, ctx));
    },
  };
}

/** No switches ever on (scripts that must not be affected). */
export const noFailures: FailureSwitches = {
  list: async () => [],
  set: async () => {
    throw new Error("failure switches are disabled here");
  },
  clear: async () => {},
  isOn: async () => false,
};
