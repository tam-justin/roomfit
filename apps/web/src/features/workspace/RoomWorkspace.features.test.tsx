import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import type { ReactNode } from "react";
import type { Item, Room } from "@roomfit/schema";
import { buildBoundary } from "@roomfit/geometry";
import { PreferencesProvider } from "../../lib/preferences";
import { dist, distToSegment } from "../../lib/roomGeometry";
import { SAMPLE_ROOMS } from "../../dev/sampleRooms";
import { RoomWorkspace, type RoomWorkspaceProps } from "./RoomWorkspace";

const bedroom = SAMPLE_ROOMS[0]!.room;

function wrap(ui: ReactNode) {
  return render(
    <PreferencesProvider>
      <MemoryRouter>{ui}</MemoryRouter>
    </PreferencesProvider>,
  );
}

function renderWorkspace(props: Partial<RoomWorkspaceProps> = {}) {
  return wrap(<RoomWorkspace name="Test room" room={bedroom} {...props} />);
}

const withItem = (room: Room, id: string, patch: Partial<Item>): Room => ({
  ...room,
  items: room.items.map((i) => (i.id === id ? { ...i, ...patch } : i)),
});
const planItem = (id: string) => document.querySelector(`[data-item-id="${id}"][data-testid="item"]`)!;
const planItems = () => document.querySelectorAll('[data-testid="item"]');
const selectItem = (id: string) => fireEvent.pointerDown(planItem(id), { button: 0, pointerId: 1 });
const inspector = () => screen.getByRole("complementary", { name: "Inspector" });

/** Save and hand back the room the workspace would persist. */
async function savedRoom(user: ReturnType<typeof userEvent.setup>, onSave: ReturnType<typeof vi.fn>): Promise<Room> {
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  return onSave.mock.calls.at(-1)![0] as Room;
}

describe("live warnings", () => {
  it("flags an overlap and a blocked door on the plan, in the inspector and in the checks", async () => {
    const user = userEvent.setup();
    // Nightstand pushed into the door's swing.
    renderWorkspace({ room: withItem(bedroom, "nightstand-1", { center: [0.6, 0.35] }) });

    expect(planItem("desk-1")).toHaveAttribute("data-warning", "bad");
    expect(planItem("desk-1").getAttribute("aria-label")).toMatch(/Desk overlaps the desk chair/);
    expect(planItem("nightstand-1")).toHaveAttribute("data-warning", "bad");
    expect(planItem("nightstand-1").getAttribute("aria-label")).toMatch(/Nightstand blocks the door from opening/);
    expect(planItem("bed-1")).not.toHaveAttribute("data-warning");

    const checks = within(inspector()).getByRole("list", { name: "Room checks" });
    const doors = checks.querySelector('[data-check="doors"]')!;
    expect(doors).toHaveAttribute("data-level", "bad");
    expect(doors).toHaveTextContent("Door is blocked by the nightstand");
    expect(checks.querySelector('[data-check="overlaps"]')).toHaveAttribute("data-level", "bad");

    // The item link in the summary selects the item.
    await user.click(within(doors as HTMLElement).getByRole("button", { name: "Nightstand" }));
    expect(within(inspector()).getByRole("heading", { name: "Nightstand" })).toBeInTheDocument();
    expect(within(inspector()).getByRole("list", { name: "Problems" })).toHaveTextContent("Nightstand blocks the door from opening.");
  });

  it("updates as furniture moves", async () => {
    renderWorkspace();
    expect(planItem("chair-1")).toHaveAttribute("data-warning", "bad");
    selectItem("chair-1");
    // 25 cm left and 50 cm down: clear of the desk, the bed and the door swing.
    const plan = screen.getByRole("application");
    fireEvent.keyDown(plan, { key: "ArrowLeft", shiftKey: true });
    fireEvent.keyDown(plan, { key: "ArrowDown", shiftKey: true });
    fireEvent.keyDown(plan, { key: "ArrowDown", shiftKey: true });
    await waitFor(() => expect(planItem("chair-1")).not.toHaveAttribute("data-warning"));
    expect(planItem("desk-1")).not.toHaveAttribute("data-warning");
  });

  it("shows a problem that rests on an unknown door swing as amber 'may'", () => {
    const office = SAMPLE_ROOMS[1]!.room;
    // The office door's swing is unknown; put the floor lamp just inside it.
    wrap(<RoomWorkspace name="Office" room={withItem(office, "other-1", { center: [4.2, 0.35] })} />);
    expect(planItem("other-1")).toHaveAttribute("data-warning", "warn");
    expect(planItem("other-1").getAttribute("aria-label")).toMatch(/Floor lamp may block the door/);
  });
});

describe("headboards and mattress sizes", () => {
  // A 140 cm wide, 85 cm tall panel behind the bed's head end (the bed's back edge is 8 cm into it), clear of the
  // nightstands and below the window sill.
  const headboard: Item = {
    ...bedroom.items.find((i) => i.id === "bed-1")!,
    id: "headboard-1",
    type: "headboard",
    name: "Headboard",
    center: [1.8, 3.15],
    size: [1.4, 0.1, 0.85],
  };
  const withHeadboard: Room = { ...bedroom, items: [...bedroom.items, headboard] };

  it("draws a headboard on the plan with no overlap warning against the bed in front of it", () => {
    renderWorkspace({ room: withHeadboard });
    expect(planItem("headboard-1")).toBeTruthy();
    expect(planItem("headboard-1").getAttribute("aria-label")).toMatch(/Headboard/);
    expect(planItem("headboard-1")).not.toHaveAttribute("data-warning");
    expect(planItem("bed-1")).not.toHaveAttribute("data-warning");
    const checks = within(inspector()).getByRole("list", { name: "Room checks" });
    // The sample room's only overlap is its desk chair, which sits in the desk.
    expect(checks.querySelector('[data-check="overlaps"]')).toHaveTextContent("Desk overlaps the desk chair (and 1 more)");
    expect(checks.textContent).not.toMatch(/headboard/i);
  });

  it("adds a headboard from the catalog", async () => {
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole("button", { name: "Add item" }));
    await user.click(await screen.findByRole("menuitem", { name: "Headboard" }));
    expect(within(inspector()).getByRole("heading", { name: "Headboard" })).toBeInTheDocument();
    expect(within(inspector()).getByLabelText("Type")).toHaveTextContent("Headboard");
    expect(within(inspector()).queryByLabelText("Mattress")).toBeNull();
  });

  it("shows the mattress picker only for beds, with the current match or Custom", () => {
    renderWorkspace({ room: withItem(bedroom, "bed-1", { size: [1.53, 2.02, 0.55] }) });
    selectItem("desk-1");
    expect(within(inspector()).queryByLabelText("Mattress")).toBeNull();
    selectItem("bed-1");
    expect(within(inspector()).getByLabelText("Mattress")).toHaveTextContent("Queen");
  });

  it("picking Twin resizes the bed around its head end in one undoable step", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockResolvedValue(undefined);
    renderWorkspace({ onSave });
    selectItem("bed-1");
    const picker = within(inspector()).getByLabelText("Mattress");
    expect(picker).toHaveTextContent("Custom");
    await user.click(picker);
    await user.click(await screen.findByRole("option", { name: "Twin" }));
    expect(within(inspector()).getByLabelText("Mattress")).toHaveTextContent("Twin");
    expect(within(inspector()).getByText("Standard size")).toBeInTheDocument();
    expect(within(inspector()).getByText("Standard twin mattress")).toBeInTheDocument();

    const room = await savedRoom(user, onSave);
    const bed = room.items.find((i) => i.id === "bed-1")!;
    expect(bed.size).toEqual([0.99, 1.91, 0.55]);
    expect(bed).toMatchObject({ size_source: "standard", size_note: "standard twin mattress", angle: Math.PI });
    // Back edge (head, against w3 at y 3.2) stays at y 3.18; the foot moved 9 cm toward the head.
    expect(bed.center[0]).toBeCloseTo(1.8, 9);
    expect(bed.center[1] + bed.size[1] / 2).toBeCloseTo(3.18, 9);

    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(within(inspector()).getByLabelText("Mattress")).toHaveTextContent("Custom");
    const undone = (await savedRoom(user, onSave)).items.find((i) => i.id === "bed-1")!;
    expect(undone).toMatchObject({ center: [1.8, 2.18], size: [1.4, 2.0, 0.55] });
  });
});

describe("fix walls", () => {
  it("typing a wall length moves the far corner and keeps the outline closed", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockResolvedValue(undefined);
    renderWorkspace({ onSave });
    await user.click(screen.getByRole("button", { name: "Fix walls" }));
    const panel = screen.getByRole("complementary", { name: "Wall details" });
    await user.click(within(panel).getByRole("button", { name: /^Wall 1/ }));

    const length = within(panel).getByLabelText("Length");
    expect(length).toHaveValue("11′ 10″");
    await user.clear(length);
    await user.type(length, "400 cm{Enter}");

    expect(within(screen.getByRole("list", { name: "Walls" })).getByRole("button", { name: /^Wall 1/ })).toHaveTextContent("13′ 1″");
    expect(document.querySelector('[data-wall-id="w1"] line')).toBeTruthy();
    expect(within(panel).getByText("The walls make a closed outline.")).toBeInTheDocument();

    const room = await savedRoom(user, onSave);
    const w1 = room.walls.find((w) => w.id === "w1")!;
    expect(dist(w1.a, w1.b)).toBeCloseTo(4, 6);
    expect(w1.origin).toBe("user");
    expect(buildBoundary(room.walls).closed).toBe(true);
    // The east wall's south end moved out 40 cm; the desk backed onto it moved and turned with it,
    // keeping its 30 cm distance off the wall.
    const w2 = room.walls.find((w) => w.id === "w2")!;
    const desk = room.items.find((i) => i.id === "desk-1")!;
    expect(w2.a).toEqual([4, 0]);
    expect(desk.center[0]).toBeGreaterThan(3.3);
    expect(distToSegment(desk.center, w2.a, w2.b)).toBeCloseTo(0.3, 6);
  });

  it("closes a gap in one click, and undo brings it back", async () => {
    const user = userEvent.setup();
    const gapped: Room = { ...bedroom, walls: bedroom.walls.map((w) => (w.id === "w2" ? { ...w, b: [3.6, 2.7] } : w)) };
    renderWorkspace({ room: gapped });
    await user.click(screen.getByRole("button", { name: "Fix walls" }));
    const panel = screen.getByRole("complementary", { name: "Wall details" });
    expect(within(panel).getByText(/The walls don't close/)).toBeInTheDocument();
    expect(document.querySelectorAll('[data-testid="gap"]')).toHaveLength(1);

    await user.click(within(panel).getByRole("button", { name: "Close gap" }));
    expect(document.querySelectorAll('[data-testid="gap"]')).toHaveLength(0);
    expect(within(panel).getByText("The walls make a closed outline.")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(document.querySelectorAll('[data-testid="gap"]')).toHaveLength(1);
  });

  it("splits a wall and marks a wall open", async () => {
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole("button", { name: "Fix walls" }));
    const panel = screen.getByRole("complementary", { name: "Wall details" });
    await user.click(within(panel).getByRole("button", { name: /^Wall 3/ }));
    await user.click(within(panel).getByRole("button", { name: "Split in two" }));
    expect(document.querySelectorAll('[data-testid="wall"]')).toHaveLength(5);

    await user.click(within(panel).getByRole("radio", { name: "Opening" }));
    expect(document.querySelector('[data-wall-id="w3"]')).toHaveAttribute("data-open", "true");
  });

  it("drags a corner with the arrow keys", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockResolvedValue(undefined);
    renderWorkspace({ onSave });
    await user.click(screen.getByRole("button", { name: "Fix walls" }));
    const handles = document.querySelectorAll<SVGElement>('[data-testid="corner-handle"]');
    expect(handles).toHaveLength(4);
    // First handle is w1's end a, the corner at the origin.
    fireEvent.keyDown(handles[0]!, { key: "ArrowLeft", shiftKey: true });
    const room = await savedRoom(user, onSave);
    expect(room.walls.find((w) => w.id === "w1")!.a).toEqual([-0.25, 0]);
    expect(room.walls.find((w) => w.id === "w4")!.b).toEqual([-0.25, 0]);
    expect(buildBoundary(room.walls).closed).toBe(true);
  });
});

describe("will it fit", () => {
  const fitPanel = () => screen.getByRole("complementary", { name: "Will it fit" });

  async function askToFit(user: ReturnType<typeof userEvent.setup>, w: string, d: string, h: string) {
    await user.click(screen.getByRole("button", { name: "Will it fit?" }));
    const panel = fitPanel();
    await user.type(within(panel).getByLabelText("Name"), "Big desk");
    await user.type(within(panel).getByLabelText("Width"), w);
    await user.type(within(panel).getByLabelText("Depth"), d);
    await user.type(within(panel).getByLabelText("Height"), h);
    await user.click(within(panel).getByRole("button", { name: "Find spots" }));
  }

  it("finds spots for a 200 × 90 cm desk, shows them as ghosts, and places one", async () => {
    const user = userEvent.setup();
    const room: Room = { ...bedroom, items: bedroom.items.filter((i) => i.id !== "bed-1") };
    renderWorkspace({ room });
    await askToFit(user, "200 cm", "90 cm", "75 cm");

    const spots = await within(fitPanel()).findAllByTestId("fit-spot");
    expect(spots.length).toBeGreaterThanOrEqual(1);
    expect(document.querySelectorAll('[data-testid="candidate"]')).toHaveLength(spots.length);

    await user.hover(spots[0]!);
    expect(document.querySelector('[data-testid="candidate"][data-active]')).toBeTruthy();

    await user.click(within(spots[0]!).getByRole("button", { name: /^Place here/ }));
    expect(planItems()).toHaveLength(room.items.length + 1);
    expect(screen.queryByRole("complementary", { name: "Will it fit" })).toBeNull();
    expect(document.querySelectorAll('[data-testid="candidate"]')).toHaveLength(0);
    // The new item is selected, at the typed size, set by the user.
    expect(within(inspector()).getByRole("heading", { name: "Big desk" })).toBeInTheDocument();
    expect(within(inspector()).getByLabelText("Width")).toHaveValue("6′ 7″");
    expect(within(inspector()).getByText("Set by you")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(planItems()).toHaveLength(room.items.length);
  });

  it("Place here saves at once only when nothing else is unsaved; otherwise it stays an unsaved edit", async () => {
    const user = userEvent.setup();
    const room: Room = { ...bedroom, items: bedroom.items.filter((i) => i.id !== "bed-1") };
    const onSave = vi.fn().mockResolvedValue(undefined);
    const { unmount } = renderWorkspace({ room, onSave });
    await askToFit(user, "200 cm", "90 cm", "75 cm");
    await user.click(within((await within(fitPanel()).findAllByTestId("fit-spot"))[0]!).getByRole("button", { name: /^Place here/ }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    unmount();

    // With another unsaved edit (a nudged desk), placing doesn't save it behind the user's back.
    onSave.mockClear();
    renderWorkspace({ room, onSave });
    selectItem("desk-1");
    fireEvent.keyDown(screen.getByRole("application"), { key: "ArrowLeft" });
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    await askToFit(user, "200 cm", "90 cm", "75 cm");
    await user.click(within((await within(fitPanel()).findAllByTestId("fit-spot"))[0]!).getByRole("button", { name: /^Place here/ }));
    expect(planItems()).toHaveLength(room.items.length + 1);
    await new Promise((r) => setTimeout(r, 50));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    const saved = await savedRoom(user, onSave);
    expect(saved.items).toHaveLength(room.items.length + 1);
    expect(saved.items.find((i) => i.id === "desk-1")!.center[0]).toBeLessThan(room.items.find((i) => i.id === "desk-1")!.center[0]);
  });

  it("explains why an oversized item doesn't fit", async () => {
    const user = userEvent.setup();
    renderWorkspace();
    await askToFit(user, "500 cm", "200 cm", "75 cm");
    const why = await within(fitPanel()).findByRole("list", { name: "Why it doesn't fit" });
    expect(within(fitPanel()).getByText(/doesn’t fit/)).toBeInTheDocument();
    expect(why.querySelector('[data-check="room"]')).toHaveTextContent("No spot inside the walls is big enough for 16′ 5″ × 6′ 7″");
    expect(document.querySelectorAll('[data-testid="candidate"]')).toHaveLength(0);
  });

  it("asks for readable sizes", async () => {
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole("button", { name: "Will it fit?" }));
    await user.type(within(fitPanel()).getByLabelText("Width"), "wide");
    await user.click(within(fitPanel()).getByRole("button", { name: "Find spots" }));
    expect(within(fitPanel()).getAllByRole("alert").map((a) => a.textContent)).toEqual([
      "Type a length, e.g. 6′ 2″ or 74 in",
      "Required",
      "Required",
    ]);
  });
});

describe("before / after", () => {
  it("overlays the compare room as faint outlines", async () => {
    const user = userEvent.setup();
    const before = withItem(bedroom, "bed-1", { center: [1.8, 1.5] });
    renderWorkspace({ compareRoom: before, compareLabel: "the original" });
    expect(document.querySelector('[data-testid="compare-overlay"]')).toBeNull();
    await user.click(screen.getByRole("button", { name: "Compare before and after" }));
    const overlay = document.querySelector('[data-testid="compare-overlay"]')!;
    expect(overlay).toBeTruthy();
    expect(overlay.querySelectorAll('[data-testid="compare-item"]')).toHaveLength(before.items.length);
    expect(screen.getByText("Dashed: the original")).toBeInTheDocument();
  });

  it("compares with the last save when no room is given", async () => {
    const user = userEvent.setup();
    renderWorkspace();
    const toggle = screen.getByRole("button", { name: "Compare before and after" });
    expect(toggle).toBeDisabled();
    selectItem("bed-1");
    fireEvent.keyDown(screen.getByRole("application"), { key: "ArrowDown" });
    expect(toggle).toBeEnabled();
    await user.click(toggle);
    expect(document.querySelector('[data-testid="compare-overlay"]')).toBeTruthy();
  });
});

describe("keyboard", () => {
  it("opens the shortcut sheet with ?", async () => {
    const user = userEvent.setup();
    renderWorkspace();
    await user.keyboard("?");
    const dialog = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
    expect(within(dialog).getByText("Duplicate")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("adds from the catalog, duplicates, retypes and rotates without a mouse", async () => {
    const user = userEvent.setup();
    renderWorkspace();
    const before = planItems().length;

    // Add a wardrobe from the catalog.
    screen.getByRole("button", { name: "Add item" }).focus();
    await user.keyboard("{Enter}");
    const wardrobe = await screen.findByRole("menuitem", { name: "Wardrobe" });
    wardrobe.focus();
    await user.keyboard("{Enter}");
    expect(planItems()).toHaveLength(before + 1);
    expect(within(inspector()).getByRole("heading", { name: "Wardrobe" })).toBeInTheDocument();

    // Duplicate with Ctrl+D.
    screen.getByRole("application").focus();
    await user.keyboard("{Control>}d{/Control}");
    expect(planItems()).toHaveLength(before + 2);

    // Retype through the select.
    within(inspector()).getByLabelText("Type").focus();
    await user.keyboard("{Enter}");
    await user.click(await screen.findByRole("option", { name: "Dresser" }));
    expect(within(inspector()).getByLabelText("Type")).toHaveTextContent("Dresser");

    // Rotate with R on the plan, and by typing.
    screen.getByRole("application").focus();
    await user.keyboard("r");
    expect(within(inspector()).getByLabelText("Rotation")).toHaveValue("345");
    const rotation = within(inspector()).getByLabelText("Rotation");
    await user.clear(rotation);
    await user.type(rotation, "90{Enter}");
    expect(rotation).toHaveValue("90");
  });
});
