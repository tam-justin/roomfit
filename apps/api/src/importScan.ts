import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { devUserId, expandHome } from "@roomfit/adapters";
import { convertScanResult } from "@roomfit/schema";
import type { Deps } from "./deps.js";
import { makeScanSteps } from "./handlers/scanSteps.js";
import { attemptResultKey } from "./keys.js";

/**
 * Imports a finished scan run (a folder with results.json) as a room for a dev-login user, through the same
 * repository operations and scan-save step the workflow uses: room + scan + save-only attempt, raw result
 * uploaded to the attempt-scoped key, then the idempotent save (version 1, source scan).
 */
export function resolveRunDir(run: string, scanResultsDir: string): string {
  const candidates = [isAbsolute(expandHome(run)) ? expandHome(run) : resolve(run), join(scanResultsDir, run)];
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isDirectory() && existsSync(join(c, "results.json"))) return c;
    if (existsSync(c) && statSync(c).isFile() && c.endsWith(".json")) return c;
  }
  throw new Error(`No results.json found for "${run}" (looked in ${candidates.join(" and ")})`);
}

/**
 * Old runs predate the saved `orientation` on boxes. For a run folder `X-rewall`, the base run's raw Gemini answers
 * (`X/review/gemini_answer.json`) may exist; their box ids match the rewall run's, but their wall numbers refer to the
 * pre-rewall walls, so `back_wall` is only a hint: it goes in as `orientation` (source "gemini-legacy") and the converter
 * keeps it only if that wall is parallel to and within 0.25 m of the item's back and the side against it matches
 * faces_wall_with (long/short). Boxes that already carry
 * `orientation` are left alone. Returns the text unchanged when there is nothing to add.
 */
export function withLegacyOrientation(text: string, runDir: string): string {
  const m = /^(.+)-rewall$/.exec(basename(runDir));
  const answerFile = m ? join(dirname(runDir), m[1]!, "review", "gemini_answer.json") : null;
  if (!answerFile || !existsSync(answerFile)) return text;
  let answers: unknown;
  let data: { layout?: { boxes?: Record<string, unknown>[] } };
  try {
    answers = JSON.parse(readFileSync(answerFile, "utf8"));
    data = JSON.parse(text);
  } catch {
    return text;
  }
  const list = (answers as { boxes?: unknown }).boxes;
  const boxes = data.layout?.boxes;
  if (!Array.isArray(list) || !Array.isArray(boxes)) return text;
  const hints = new Map<string, { back_wall: number; faces_wall_with: string | null }>();
  for (const a of list as { id?: unknown; back_wall?: unknown; faces_wall_with?: unknown }[]) {
    if ((typeof a.id === "number" || typeof a.id === "string") && typeof a.back_wall === "number") {
      hints.set(String(a.id), { back_wall: a.back_wall, faces_wall_with: typeof a.faces_wall_with === "string" ? a.faces_wall_with : null });
    }
  }
  let added = 0;
  for (const b of boxes) {
    const hint = hints.get(String(b.id));
    if (hint === undefined || b.orientation !== undefined) continue;
    b.orientation = { ...hint, faces: { kind: "none", id: null }, source: "gemini-legacy" };
    added++;
  }
  return added ? JSON.stringify(data) : text;
}

export async function importScan(
  deps: Deps,
  opts: { run: string; email: string; name?: string; isAdmin?: boolean },
): Promise<{ roomId: string; status: string; version: number; walls: number; items: number; flagged: number }> {
  const dir = resolveRunDir(opts.run, deps.config.scanResultsDir);
  const file = dir.endsWith(".json") ? dir : join(dir, "results.json");
  const text = dir.endsWith(".json") ? readFileSync(file, "utf8") : withLegacyOrientation(readFileSync(file, "utf8"), dir);
  const conv = convertScanResult(text);
  if (!conv.ok) throw new Error(`The scan result can't be used: ${conv.reason}`);

  const email = opts.email.trim().toLowerCase();
  const userId = devUserId(email);
  await deps.repo.upsertUser({ userId, email, isAdmin: opts.isAdmin ?? deps.config.adminEmails.includes(email) });
  const roomId = randomUUID();
  const scanId = randomUUID();
  const attemptId = randomUUID();
  const resultKey = attemptResultKey(roomId, attemptId);
  const name = (opts.name ?? file.split("/").at(-2) ?? "Imported room").slice(0, 80);
  // The result goes to storage BEFORE the attempt exists in `saving`, so a reconcile never finds a save with no result.
  await deps.storage.put(resultKey, text, "application/json");
  await deps.repo.createImportedScan({
    userId,
    roomId,
    scanId,
    attemptId,
    name,
    resultKey,
  });

  const out = await makeScanSteps(deps).scanSave({ attemptId, roomId, userId, resultKey });
  if (out.next !== "done") throw new Error(`Saving the imported scan failed: ${out.error?.message ?? out.next}`);
  const detail = await deps.repo.getRoom({ userId, roomId });
  return {
    roomId,
    status: detail?.room.status ?? "unknown",
    version: detail?.version ?? 0,
    walls: conv.room.walls.length,
    items: conv.room.items.length,
    flagged: conv.room.items.filter((i) => i.check).length,
  };
}
