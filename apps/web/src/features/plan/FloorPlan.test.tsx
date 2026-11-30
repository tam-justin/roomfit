import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { Room } from "@roomfit/schema";
import { SAMPLE_ROOMS } from "../../dev/sampleRooms";
import { FloorPlan } from "./FloorPlan";

const bedroom = SAMPLE_ROOMS[0]!.room;
const office = SAMPLE_ROOMS[1]!.room;

function setup(room: Room, props: Partial<Parameters<typeof FloorPlan>[0]> = {}) {
  const handlers = {
    onSelect: vi.fn(),
    onMoveItem: vi.fn(),
    onRotateItem: vi.fn(),
    onRemoveItem: vi.fn(),
    onUndo: vi.fn(),
    onRedo: vi.fn(),
  };
  const utils = render(<FloorPlan room={room} units="imperial" {...handlers} {...props} />);
  const plan = screen.getByRole("application", { name: "Floor plan" });
  return { ...utils, ...handlers, plan };
}

describe("FloorPlan rendering", () => {
  it("draws every wall and item", () => {
    const { container } = setup(office);
    expect(container.querySelectorAll('[data-testid="wall"]')).toHaveLength(office.walls.length);
    expect(container.querySelectorAll('[data-testid="item"]')).toHaveLength(office.items.length);
    expect(screen.getByRole("button", { name: /^Desk, / })).toBeInTheDocument();
  });

  it("dashes approximate walls and prefixes their label with 'about'", () => {
    const { container } = setup(office);
    const approx = container.querySelector('[data-wall-id="w5"]')!;
    expect(approx.getAttribute("data-approximate")).toBe("true");
    expect(approx.querySelector("line")!.getAttribute("stroke-dasharray")).toBeTruthy();
    const solid = container.querySelector('[data-wall-id="w1"] line')!;
    expect(solid.getAttribute("stroke-dasharray")).toBeNull();
    const labels = [...container.querySelectorAll('[data-testid="wall-label"]')].map((n) => n.textContent);
    expect(labels).toContain("about 8′ 2″");
    expect(labels).toContain("16′ 5″");
  });

  it("shows lengths in centimetres when units are metric", () => {
    const { container } = setup(bedroom, { units: "metric" });
    const labels = [...container.querySelectorAll('[data-testid="wall-label"]')].map((n) => n.textContent);
    expect(labels).toEqual(expect.arrayContaining(["360 cm", "320 cm"]));
  });

  it("draws open walls as a gap with an 'Open' label", () => {
    const room: Room = { ...bedroom, walls: bedroom.walls.map((w) => (w.id === "w2" ? { ...w, open: true } : w)) };
    const { container } = setup(room);
    const open = container.querySelector('[data-wall-id="w2"]')!;
    expect(open.getAttribute("data-open")).toBe("true");
    expect(open.querySelector("line")!.getAttribute("stroke-width")).toBe("1.25");
    expect([...container.querySelectorAll('[data-testid="wall-label"]')].some((n) => n.textContent?.startsWith("Open"))).toBe(true);
  });

  it("distinguishes doors, windows and mirrors, and unknown door swings", () => {
    const a = setup(bedroom);
    expect(a.container.querySelectorAll('[data-testid="door"]')).toHaveLength(1);
    expect(a.container.querySelector('[data-testid="door"]')!.getAttribute("data-door-swing")).toBe("in");
    expect(a.container.querySelectorAll('[data-testid="window"]')).toHaveLength(1);
    expect(a.container.querySelectorAll('[data-testid="mirror"]')).toHaveLength(1);
    a.unmount();
    const b = setup(office);
    expect(b.container.querySelector('[data-testid="door"]')!.getAttribute("data-door-swing")).toBe("unknown");
  });

  it("outlines items with warnings and draws candidates", () => {
    const { container } = setup(bedroom, {
      warnings: { "bed-1": [{ level: "bad", message: "Blocks the door" }], "desk-1": [{ level: "warn", message: "Walkway under 50 cm" }] },
      candidates: [{ center: [1, 1], angle: 0, size: [1, 0.5], label: "Spot 1" }],
    });
    expect(container.querySelector('[data-item-id="bed-1"][data-testid="item"]')!.getAttribute("data-warning")).toBe("bad");
    expect(container.querySelector('[data-item-id="desk-1"][data-testid="item"]')!.getAttribute("data-warning")).toBe("warn");
    expect(container.querySelectorAll('[data-testid="item-warning"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-testid="candidate"]')).toHaveLength(1);
    expect(screen.getByRole("button", { name: /Bed, .*Blocks the door/ })).toBeInTheDocument();
  });

  it("rotates items counter-clockwise on screen (SVG rotate is the negated angle)", () => {
    const { container } = setup(office);
    const desk = container.querySelector('[data-item-id="desk-1"][data-testid="item"]')!;
    expect(desk.getAttribute("transform")).toMatch(/rotate\(-30\)$/);
  });
});

describe("FloorPlan interaction", () => {
  it("selects an item on pointer down and clears on empty click", () => {
    const { container, onSelect } = setup(bedroom);
    fireEvent.pointerDown(container.querySelector('[data-item-id="bed-1"][data-testid="item"]')!, { button: 0, pointerId: 1 });
    expect(onSelect).toHaveBeenLastCalledWith("bed-1");
    const svg = screen.getByTestId("floor-plan-svg");
    fireEvent.pointerDown(svg, { button: 0, pointerId: 2, clientX: 5, clientY: 5 });
    fireEvent.pointerUp(svg, { pointerId: 2 });
    expect(onSelect).toHaveBeenLastCalledWith(null);
  });

  it("drags an item and reports one shared gesture", () => {
    const { container, onMoveItem } = setup(bedroom, { selectedId: "bed-1" });
    const svg = screen.getByTestId("floor-plan-svg");
    fireEvent.pointerDown(container.querySelector('[data-item-id="bed-1"][data-testid="item"]')!, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(svg, { pointerId: 1, clientX: 150, clientY: 100 });
    fireEvent.pointerMove(svg, { pointerId: 1, clientX: 200, clientY: 100 });
    fireEvent.pointerUp(svg, { pointerId: 1 });
    expect(onMoveItem).toHaveBeenCalledTimes(2);
    const [id, center, g1] = onMoveItem.mock.calls[0]!;
    const g2 = onMoveItem.mock.calls[1]![2];
    expect(id).toBe("bed-1");
    expect(center[0]).toBeGreaterThan(1.8); // moved east
    expect(center[1]).toBeCloseTo(2.18); // not north/south
    expect(g1).toBe(g2);
  });

  it("nudges with arrow keys: 5 cm, Shift for 25 cm, up is +y", () => {
    const { plan, onMoveItem } = setup(bedroom, { selectedId: "bed-1" });
    fireEvent.keyDown(plan, { key: "ArrowRight" });
    expect(onMoveItem).toHaveBeenLastCalledWith("bed-1", [1.85, 2.18]);
    fireEvent.keyDown(plan, { key: "ArrowUp", shiftKey: true });
    expect(onMoveItem).toHaveBeenLastCalledWith("bed-1", [1.8, 2.43]);
    fireEvent.keyDown(plan, { key: "ArrowDown" });
    expect(onMoveItem).toHaveBeenLastCalledWith("bed-1", [1.8, 2.13]);
  });

  it("R rotates 15° clockwise, Shift+R counter-clockwise, snapped", () => {
    const { plan, onRotateItem } = setup(office, { selectedId: "desk-1" });
    fireEvent.keyDown(plan, { key: "r" });
    expect(onRotateItem.mock.calls[0]![0]).toBe("desk-1");
    expect(onRotateItem.mock.calls[0]![1]).toBeCloseTo(Math.PI / 12);
    fireEvent.keyDown(plan, { key: "R", shiftKey: true });
    expect(onRotateItem.mock.calls[1]![1]).toBeCloseTo(Math.PI / 4);
  });

  it("Delete removes, Escape deselects, Cmd/Ctrl+Z undoes and Shift redoes", () => {
    const { plan, onRemoveItem, onSelect, onUndo, onRedo } = setup(bedroom, { selectedId: "desk-1" });
    fireEvent.keyDown(plan, { key: "Delete" });
    expect(onRemoveItem).toHaveBeenCalledWith("desk-1");
    fireEvent.keyDown(plan, { key: "Escape" });
    expect(onSelect).toHaveBeenCalledWith(null);
    fireEvent.keyDown(plan, { key: "z", metaKey: true });
    expect(onUndo).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(plan, { key: "z", ctrlKey: true, shiftKey: true });
    expect(onRedo).toHaveBeenCalledTimes(1);
  });

  it("does not edit in read-only mode", () => {
    const { plan, onMoveItem, onRemoveItem, onRotateItem } = setup(bedroom, { selectedId: "desk-1", readOnly: true });
    fireEvent.keyDown(plan, { key: "ArrowRight" });
    fireEvent.keyDown(plan, { key: "r" });
    fireEvent.keyDown(plan, { key: "Delete" });
    expect(onMoveItem).not.toHaveBeenCalled();
    expect(onRotateItem).not.toHaveBeenCalled();
    expect(onRemoveItem).not.toHaveBeenCalled();
    expect(screen.queryByTestId("rotate-handle")).toBeNull();
  });

  it("shows a rotate handle on the selected item", () => {
    setup(bedroom, { selectedId: "bed-1" });
    expect(screen.getByTestId("rotate-handle")).toBeInTheDocument();
  });
});
