import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { importScan, withLegacyOrientation } from "../src/importScan.js";
import { makeTestApp, resetDb, type TestApp } from "./helpers.js";

// A 4 x 3 m room (w0 south, w1 east, w2 north, w3 west) with a dresser 10 cm off the east wall, wall-side short end,
// and a chair in the middle. The old Gemini answers say: dresser back to wall 1, chair back to wall 2 (wrong for the
// chair: it is nowhere near wall 2, so the converter must ignore that hint).
const results = {
  point_cloud: { ceiling_height_m: 2.4 },
  layout: {
    walls: [
      [0, 0, 4, 0],
      [4, 0, 4, 3],
      [4, 3, 0, 3],
      [0, 3, 0, 0],
    ].map(([ax, ay, bx, by], i) => ({ id: i, a: [ax, ay, 0], b: [bx, by, 0], height: 2.4 })),
    doors: [],
    windows: [],
    boxes: [
      { id: 4, label: "dresser", center: [3.65, 1.5, 0.4], angle: 0, size: [0.5, 1.0, 0.8], confidence: 0.9, rules: [] },
      { id: 9, label: "chair", center: [2, 1.5, 0.4], angle: 0.3, size: [0.5, 0.5, 0.9], confidence: 0.9, rules: [] },
    ],
  },
};
const answers = {
  beds: [],
  boxes: [
    { id: 4, verdict: "keep", type: "dresser", against_walls: [1], back_wall: 1, faces_wall_with: "long side" },
    { id: 9, verdict: "keep", type: "chair", against_walls: [], back_wall: 2, faces_wall_with: "long side" },
    { id: 12, verdict: "duplicate", type: "chair", against_walls: [], back_wall: null, faces_wall_with: "not against a wall" },
  ],
  missing: [],
  windows: [],
};

let t: TestApp;
let root: string;
let runDir: string;
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "roomfit-import-"));
  runDir = join(root, "IMG_0001-20261201-120000-rewall");
  mkdirSync(runDir);
  writeFileSync(join(runDir, "results.json"), JSON.stringify(results));
  mkdirSync(join(root, "IMG_0001-20261201-120000", "review"), { recursive: true });
  writeFileSync(join(root, "IMG_0001-20261201-120000", "review", "gemini_answer.json"), JSON.stringify(answers));
  await resetDb();
  t = await makeTestApp();
});
afterAll(async () => {
  await t?.close();
  rmSync(root, { recursive: true, force: true });
});

describe("import-scan with the base run's old Gemini answers", () => {
  it("injects back_wall hints as orientation (source gemini-legacy), only for matching boxes", () => {
    const out = JSON.parse(withLegacyOrientation(JSON.stringify(results), runDir));
    expect(out.layout.boxes.map((b: { orientation?: unknown }) => b.orientation)).toEqual([
      { back_wall: 1, faces_wall_with: "long side", faces: { kind: "none", id: null }, source: "gemini-legacy" },
      { back_wall: 2, faces_wall_with: "long side", faces: { kind: "none", id: null }, source: "gemini-legacy" },
    ]);
  });

  it("leaves the text alone for a run that is not X-rewall or has no answers", () => {
    const text = JSON.stringify(results);
    expect(withLegacyOrientation(text, join(root, "IMG_0001-20261201-120000"))).toBe(text);
    expect(withLegacyOrientation(text, join(root, "IMG_0002-rewall"))).toBe(text);
  });

  it("imports the room: the hint backs the dresser onto w1, the chair's bad hint is ignored", async () => {
    const out = await importScan(t.app.deps, { run: runDir, email: "import@test.local", name: "Legacy hints" });
    const token = await t.login("import@test.local");
    const r = await t.call("GET", `/rooms/${out.roomId}`, { token });
    expect(r.status).toBe(200);
    const [dresser, chair] = r.body.layout.items;
    expect(dresser).toMatchObject({ back_wall_id: "w1", center: [3.65, 1.5], size: [1.0, 0.5, 0.8] });
    expect(dresser.angle).toBeCloseTo(Math.PI / 2, 12);
    expect(dresser.rules).toEqual(["Facing from AI review: back to wall w1", "Turned to face away from wall w1"]);
    expect(chair).toMatchObject({ back_wall_id: null, angle: 0.3, rules: ["Facing unknown — check in the editor"] });
  });
});
