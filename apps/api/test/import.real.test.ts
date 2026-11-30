import { existsSync } from "node:fs";
import { join } from "node:path";
import { expandHome } from "@roomfit/adapters";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { importScan } from "../src/importScan.js";
import setup from "./globalSetup.js";
import { makeTestApp, resetDb, type TestApp } from "./helpers.js";

// Local only (`npm run test:real`): imports Justin's real IMG_3408 rewall run into the test database.
const dir = expandHome(process.env.SCAN_RESULTS_DIR ?? "~/dev/CS486/roomfit-modal-test/results");
const RUN = "IMG_3408-20261125-220922-rewall";
if (!existsSync(join(dir, RUN, "results.json"))) {
  throw new Error(`Real scan run not found at ${join(dir, RUN)}. Set SCAN_RESULTS_DIR to the roomfit-modal-test results folder.`);
}

let t: TestApp;
beforeAll(async () => {
  await setup();
  await resetDb();
  t = await makeTestApp({ env: { SCAN_RESULTS_DIR: dir } });
});
afterAll(() => t?.close());

describe("import-scan of a real run", () => {
  it("IMG_3408 rewall: 8 walls, saved as converted, wardrobe flagged, readable through the API", async () => {
    const out = await importScan(t.app.deps, { run: RUN, email: "real@test.local", name: "IMG_3408" });
    expect(out.walls).toBe(8);
    const token = await t.login("real@test.local");
    const r = await t.call("GET", `/rooms/${out.roomId}`, { token });
    expect(r.status).toBe(200);
    expect(["ready", "needs_review"]).toContain(r.body.room.status);
    expect(r.body.room.status).toBe("needs_review");
    expect(r.body.version).toBe(1);
    expect(r.body.layout.walls).toHaveLength(8);
    const flagged = r.body.layout.items.filter((i: { check: boolean }) => i.check);
    expect(flagged).toHaveLength(1);
    expect(flagged[0]).toMatchObject({ type: "wardrobe" });
    expect(flagged[0].check_reason).toContain("too shallow");
    expect(r.body.scan.attempt).toMatchObject({ state: "succeeded", mode: "save_only", paid: false });
    // The base run's old Gemini answers are hints: the bed's back wall (2) is kept; the sofa's (0) would put its
    // short side on w0 although Gemini said "long side", so the snapped wall w1 stays.
    const items = r.body.layout.items as { type: string; back_wall_id: string | null; rules: string[] }[];
    const bed = items.find((i) => i.type === "bed")!;
    expect(bed.back_wall_id).toBe("w2");
    expect(bed.rules).toContain("Facing from AI review: back to wall w2");
    const sofa = items.find((i) => i.type === "sofa")!;
    expect(sofa.back_wall_id).toBe("w1");
    expect(sofa.rules.some((x) => x.startsWith("Facing from AI review"))).toBe(false);
  });
});
