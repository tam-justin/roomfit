import { describe, expect, it } from "vitest";
import { approximateReasons, checkRoom, convertScanResult, roomStatus, sizeProblem, validateRoomPayload, type Item, type Room } from "../src/index.js";
import { loadFixture, type FixtureName } from "../src/fixtures.js";

function convert(name: FixtureName, mutate?: (r: any) => void) {
  const raw = loadFixture(name) as any;
  mutate?.(raw);
  const r = convertScanResult(raw);
  if (!r.ok) throw new Error(r.reason);
  return r;
}

const rectRoom = (): Room => structuredClone(convert("rect-bedroom").room);

describe("flags from fixtures", () => {
  it("shallow-dresser: the 7 cm deep dresser is flagged, its size unchanged", () => {
    const { room, status, warnings } = convert("shallow-dresser");
    const dresser = room.items.find((i) => i.name === "Tall dresser")!;
    expect(dresser.type).toBe("dresser");
    expect(dresser.check).toBe(true);
    expect(dresser.check_reason).toBe("Depth 7 cm looks too shallow for a dresser — check this size");
    expect(dresser.size).toEqual([1, 0.07, 1.6]);
    expect(dresser.back_wall_id).toBe("w3");
    expect(room.items.filter((i) => i.check)).toHaveLength(1);
    expect(room.review).toEqual([]);
    expect(status).toBe("needs_review");
    expect(warnings).toHaveLength(1);
  });

  it("item-outside: the chair beyond the walls is flagged", () => {
    const { room, status } = convert("item-outside");
    const out = room.items.filter((i) => i.check);
    expect(out.map((i) => [i.name, i.check_reason])).toEqual([["Chair", "It sits outside the room — check where it is"]]);
    expect(out[0]!.center).toEqual([4.5, 1]);
    expect(status).toBe("needs_review");
  });

  it("open-wall: a 70 cm gap puts the room up for review", () => {
    const { room, status } = convert("open-wall");
    expect(room.review).toEqual(["Walls don't close — there's a gap of 70 cm in the outline; check the walls"]);
    expect(room.items.every((i) => !i.check)).toBe(true);
    expect(status).toBe("needs_review");
  });

  it("review-skipped: says furniture wasn't double-checked", () => {
    const { room, status } = convert("review-skipped");
    expect(room.review).toEqual(["Furniture wasn't double-checked by AI"]);
    expect(status).toBe("needs_review");
  });

  it("a room with no doors needs review", () => {
    const { room, status } = convert("rect-bedroom", (r) => (r.layout.doors = []));
    expect(room.review).toEqual(["No door was found — add the door so walkway checks work"]);
    expect(status).toBe("needs_review");
  });

  it("small endpoint gaps (≤ 15 cm) still count as closed", () => {
    const { room, status } = convert("rect-bedroom", (r) => (r.layout.walls[3].b = [0, 0.12, 0.03]));
    expect(room.review).toEqual([]);
    expect(status).toBe("ready");
  });

  it("an item just inside or touching a wall is not outside", () => {
    const { room } = convert("rect-bedroom", (r) => (r.layout.boxes[4].center = [3.62, 1.0, 0.45]));
    expect(room.items[4]!.check).toBe(false);
  });
});

describe("sizeProblem", () => {
  it.each([
    ["dresser", [1.0, 0.07, 1.6], "Depth 7 cm looks too shallow for a dresser — check this size"],
    ["wardrobe", [0.75, 0.075, 1.87], "Depth 8 cm looks too shallow for a wardrobe — check this size"],
    ["bookshelf", [0.1, 0.3, 1.8], "Width 10 cm looks too narrow for a bookshelf — check this size"],
    ["bed", [1.5, 2.0, 0.1], "Height 10 cm looks too low for a bed — check this size"],
    ["sofa", [2.0, 0.12, 0.8], "Depth 12 cm looks too shallow for a sofa — check this size"],
    ["desk", [1.2, 0.6, 0.05], "Height 5 cm looks too low for a desk — check this size"],
    ["bed", [4.5, 2.0, 0.6], "Width 4.50 m looks too long for a bed — check this size"],
    ["table", [1.0, 0.8, 4.2], "Height 4.20 m looks too tall for a table — check this size"],
    ["other", [0.5, 5, 0.5], "Depth 5.00 m looks too deep for an item — check this size"],
    ["nightstand", [0.44, 2.53, 0.9], "44 cm × 2.53 m is an odd shape for a nightstand — check this size"],
    ["bed", [3.0, 0.6, 0.5], "3.00 m × 60 cm is an odd shape for a bed — check this size"],
    ["chair", [0.6, 0.15, 0.9], "60 cm × 15 cm is an odd shape for a chair — check this size"],
    ["headboard", [0.4, 0.1, 1.1], "Width 40 cm looks too narrow for a headboard — check this size"],
    ["headboard", [3.4, 0.1, 1.1], "Width 3.40 m looks too long for a headboard — check this size"],
    ["headboard", [1.6, 0.02, 1.1], "Depth 2 cm looks too shallow for a headboard — check this size"],
    ["headboard", [1.6, 0.1, 0.2], "Height 20 cm looks too low for a headboard — check this size"],
    ["headboard", [1.6, 0.1, 1.9], "Height 1.90 m looks too tall for a headboard — check this size"],
  ] as const)("%s %j", (type, size, msg) => {
    expect(sizeProblem({ type, size: [...size] })).toBe(msg);
  });

  it.each([
    ["chair", [0.1, 0.1, 0.1]], // tiny chairs are not in the thin-side list and are square
    ["nightstand", [0.16, 0.3, 0.36]],
    ["tv_stand", [0.27, 2.35, 0.8]],
    ["bed", [1.52, 2.03, 0.6]],
    ["other", [0.05, 3.9, 0.05]],
    ["dresser", [0.15, 0.6, 0.8]],
    ["headboard", [1.6, 0.1, 1.1]], // a thin panel is fine (not "too shallow", not an odd shape)
    ["headboard", [2.9, 0.03, 0.3]],
    ["headboard", [3.0, 0.35, 0.9]], // a low headboard shelf
  ] as const)("accepts %s %j", (type, size) => {
    expect(sizeProblem({ type, size: [...size] })).toBeNull();
  });
});

describe("approximateReasons", () => {
  const base: Item = {
    id: "i0", type: "wardrobe", name: "Wardrobe", center: [1, 1], angle: 0, size: [1.0, 0.6, 2.0], size_source: "measured",
    back_wall_id: null, size_note: null, check: false, check_reason: null, origin: "scan", rules: [],
  };
  it("is empty for a plain scanned item", () => expect(approximateReasons(base)).toEqual([]));
  it("names a cut-off top", () =>
    expect(approximateReasons({ ...base, height_lower_bound: true })).toEqual(["Its top was cut off in the video, so it may be taller"]));
  it("names a shape flag (a 3 in deep wardrobe)", () => {
    const thin = { ...base, size: [1.0, 0.076, 2.0] as [number, number, number] };
    expect(sizeProblem(thin)).not.toBeNull();
    expect(approximateReasons({ ...thin, check: true, check_reason: sizeProblem(thin) })).toEqual(["Its measured shape looks off"]);
  });
  it("ignores items the user sized or added", () => {
    expect(approximateReasons({ ...base, height_lower_bound: true, size_source: "user" })).toEqual([]);
    expect(approximateReasons({ ...base, height_lower_bound: true, origin: "user" })).toEqual([]);
  });
});

describe("checkRoom", () => {
  it("does not size-check items the user sized, but still checks position", () => {
    const room = rectRoom();
    room.items[0]!.size = [1.5, 0.05, 0.6];
    room.items[0]!.size_source = "user";
    expect(checkRoom(room).room.items[0]!.check).toBe(false);
    room.items[0]!.center = [10, 10];
    expect(checkRoom(room).room.items[0]!.check_reason).toBe("It sits outside the room — check where it is");
  });

  it("joins several reasons for one item", () => {
    const room = rectRoom();
    room.items[0]!.size = [1.5, 0.05, 0.6];
    room.items[0]!.center = [10, 10];
    expect(checkRoom(room).room.items[0]!.check_reason).toBe(
      "Depth 5 cm looks too shallow for a bed — check this size; It sits outside the room — check where it is",
    );
  });

  it("clears an old flag once the item is fixed, and does not mutate its input", () => {
    const room = rectRoom();
    room.items[0]!.check = true;
    room.items[0]!.check_reason = "old";
    const out = checkRoom(room);
    expect(out.room.items[0]).toMatchObject({ check: false, check_reason: null });
    expect(room.items[0]!.check).toBe(true);
    expect(out.status).toBe("ready");
  });

  it("dedupes extra reasons", () => {
    const out = checkRoom(rectRoom(), ["x", "x"]);
    expect(out.room.review).toEqual(["x"]);
    expect(out.status).toBe("needs_review");
  });

  it("roomStatus is ready only with no review reasons and no checked items", () => {
    const room = rectRoom();
    expect(roomStatus(room)).toBe("ready");
    expect(roomStatus({ ...room, review: ["x"] })).toBe("needs_review");
    room.items[1]!.check = true;
    expect(roomStatus(room)).toBe("needs_review");
  });
});

describe("validateRoomPayload", () => {
  it("accepts a converted room and a JSON string of it", () => {
    const room = rectRoom();
    expect(validateRoomPayload(room)).toEqual({ ok: true, room });
    expect(validateRoomPayload(JSON.stringify(room))).toEqual({ ok: true, room });
  });

  it("accepts optional dismissed warnings (old rooms have none) and bounds them", () => {
    const room = rectRoom();
    expect("dismissed" in room).toBe(false);
    const withD = { ...room, dismissed: [{ key: "overlap|i0|i1", fingerprint: "abc" }, { key: "too_tall|i2|", fingerprint: "def", at: "2026-11-26T10:00:00.000Z" }] };
    expect(validateRoomPayload(withD)).toEqual({ ok: true, room: withD });
    const tooMany = { ...room, dismissed: Array.from({ length: 201 }, (_, i) => ({ key: `k${i}`, fingerprint: "x" })) };
    expect(validateRoomPayload(tooMany)).toMatchObject({ ok: false, errors: [{ code: "invalid_schema", path: "dismissed" }] });
    expect(validateRoomPayload({ ...room, dismissed: [{ key: "k", fingerprint: "" }] })).toMatchObject({ ok: false, errors: [{ path: "dismissed.0.fingerprint" }] });
  });

  it("rejects invalid JSON", () => {
    expect(validateRoomPayload("{")).toEqual({ ok: false, errors: [{ code: "invalid_json", path: "", message: "Payload is not valid JSON" }] });
  });

  it.each([
    ["NaN coordinate", (r: any) => (r.walls[0].a[0] = Number.NaN), "walls.0.a.0"],
    ["Infinity in an item", (r: any) => (r.items[0].center[1] = Number.POSITIVE_INFINITY), "items.0.center.1"],
    ["negative size", (r: any) => (r.items[0].size[0] = -1), "items.0.size.0"],
    ["bad enum", (r: any) => (r.items[0].type = "piano"), "items.0.type"],
    ["missing field", (r: any) => delete r.scale, "scale"],
    ["too many items", (r: any) => (r.items = Array.from({ length: 61 }, (_, i) => ({ ...r.items[0], id: `x${i}` }))), "items"],
  ])("rejects %s via the schema", (_, mutate, path) => {
    const room = rectRoom();
    mutate(room);
    const r = validateRoomPayload(room);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toContainEqual(expect.objectContaining({ code: "invalid_schema", path }));
  });

  it("rejects duplicate IDs, also across collections", () => {
    const room = rectRoom();
    room.items[1]!.id = "i0";
    room.windows[0]!.id = "w1";
    const r = validateRoomPayload(room);
    expect(r).toEqual({
      ok: false,
      errors: [
        { code: "duplicate_id", path: "windows.0.id", message: 'ID "w1" is also used at walls.1.id' },
        { code: "duplicate_id", path: "items.1.id", message: 'ID "i0" is also used at items.0.id' },
      ],
    });
  });

  it("rejects references to missing walls but allows null", () => {
    const room = rectRoom();
    room.doors[0]!.wall_id = "w9";
    room.windows[0]!.wall_id = null;
    room.items[0]!.back_wall_id = "nope";
    const r = validateRoomPayload(room);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.map((e) => [e.code, e.path])).toEqual([
        ["bad_reference", "doors.0.wall_id"],
        ["bad_reference", "items.0.back_wall_id"],
      ]);
    }
  });

  it("rejects fewer than three usable walls", () => {
    const room = rectRoom();
    room.walls = room.walls.slice(0, 2);
    room.doors[0]!.wall_id = null;
    for (const it of room.items) it.back_wall_id = null;
    const r = validateRoomPayload(room);
    expect(r).toEqual({ ok: false, errors: [{ code: "too_few_walls", path: "walls", message: "Only 2 usable walls; a room needs at least 3" }] });
  });
});
