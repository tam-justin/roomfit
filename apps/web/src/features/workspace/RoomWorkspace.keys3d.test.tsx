import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import type { Room } from "@roomfit/schema";
import { PreferencesProvider } from "../../lib/preferences";
import { SAMPLE_ROOMS } from "../../dev/sampleRooms";
import { RoomWorkspace } from "./RoomWorkspace";
import type { Room3DProps } from "../view3d/Room3D";

// jsdom has no WebGL: pretend it does and stand in for the scene, so the keys are tested with the scene "shown".
// Like the real canvas, the stand-in's items aren't focusable, so clicking one leaves focus on the 3D view.
vi.mock("../view3d/webgl", () => ({ hasWebGL: () => true }));
vi.mock("../view3d/Room3D", () => ({
  default: ({ room, onSelect, onHeadingChange, onShownChange }: Room3DProps) => (
    <div data-testid="room-3d">
      {room.items.map((it) => (
        <div key={it.id} data-testid={`3d-${it.id}`} onClick={() => onSelect?.(it.id)} />
      ))}
      <div data-testid="3d-face-west" onClick={() => onHeadingChange?.(1)} />
      <div data-testid="3d-fail" onClick={() => onShownChange?.(false)} />
    </div>
  ),
}));

const bedroom = SAMPLE_ROOMS[0]!.room;
const desk = bedroom.items.find((i) => i.id === "desk-1")!;

function setup() {
  const user = userEvent.setup();
  const onSave = vi.fn(async (_room: Room) => {});
  render(
    <PreferencesProvider>
      <MemoryRouter>
        <RoomWorkspace name="Test room" room={bedroom} onSave={onSave} />
      </MemoryRouter>
    </PreferencesProvider>,
  );
  const saved = async () => {
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    return onSave.mock.calls.at(-1)![0] as Room;
  };
  return { user, saved };
}

const inspector = () => screen.getByRole("complementary", { name: "Inspector" });
const rotation = () => within(inspector()).getByLabelText("Rotation");
const view3dToggle = () => screen.getAllByRole("radio", { name: /3D/ })[0]!;

async function open3dAndSelectDesk(user: ReturnType<typeof userEvent.setup>) {
  await user.click(view3dToggle());
  await user.click(await screen.findByTestId("3d-desk-1"));
}

describe("RoomWorkspace 3D keyboard", () => {
  it("turns, nudges, removes and deselects once the 3D view has focus", async () => {
    const { user, saved } = setup();
    await open3dAndSelectDesk(user);
    expect(screen.getByRole("application", { name: "3D view of Test room" })).toHaveFocus();

    expect(rotation()).toHaveValue("90");
    await user.keyboard("r");
    expect(rotation()).toHaveValue("75");
    await user.keyboard("{Shift>}R{/Shift}");
    expect(rotation()).toHaveValue("90");

    await user.keyboard("{ArrowRight}{Shift>}{ArrowUp}{/Shift}");
    const moved = (await saved()).items.find((i) => i.id === "desk-1")!;
    expect(moved.center[0]).toBeCloseTo(desk.center[0] + 0.05);
    expect(moved.center[1]).toBeCloseTo(desk.center[1] + 0.25);

    await user.click(screen.getByTestId("3d-desk-1"));
    await user.keyboard("{Escape}");
    expect(within(inspector()).getByRole("heading", { name: "Furniture" })).toBeInTheDocument();

    await user.click(screen.getByTestId("3d-desk-1"));
    await user.keyboard("{Delete}");
    expect((await saved()).items.some((i) => i.id === "desk-1")).toBe(false);
  });

  it("leaves the item alone while a dialog is open", async () => {
    const { user } = setup();
    await open3dAndSelectDesk(user);
    await user.keyboard("?");
    expect(await screen.findByRole("dialog", { name: "Keyboard shortcuts" })).toBeInTheDocument();
    await user.keyboard("r{Delete}{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(rotation()).toHaveValue("90");
  });

  it("leaves the item alone while the view toggle has focus", async () => {
    const { user } = setup();
    await open3dAndSelectDesk(user);
    view3dToggle().focus();
    await user.keyboard("r{Shift>}{ArrowRight}{/Shift}{Delete}");
    expect(rotation()).toHaveValue("90");
    expect(screen.getByTestId("3d-desk-1")).toBeInTheDocument();
  });

  it("still turns furniture in Will it fit?, as on the plan", async () => {
    const { user, saved } = setup();
    await user.click(screen.getByRole("button", { name: "Will it fit?" }));
    await open3dAndSelectDesk(user);
    await user.keyboard("r");
    expect((await saved()).items.find((i) => i.id === "desk-1")!.angle).toBeCloseTo(desk.angle - Math.PI / 12);
  });

  it("Esc clears a selected door, as on the plan", async () => {
    const { user } = setup();
    fireEvent.pointerDown(document.querySelector('[data-testid="opening-hit"][data-opening-id="d1"]')!, { button: 0, pointerId: 1 });
    expect(screen.getByRole("complementary", { name: "Door details" })).toBeInTheDocument();
    await user.click(view3dToggle());
    screen.getByRole("application", { name: "3D view of Test room" }).focus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("complementary", { name: "Door details" })).toBeNull();
  });

  it("arrows follow the camera: facing west, ArrowUp moves the item west", async () => {
    const { user, saved } = setup();
    await open3dAndSelectDesk(user);
    await user.click(screen.getByTestId("3d-face-west"));
    await user.keyboard("{ArrowUp}{ArrowRight}");
    const moved = (await saved()).items.find((i) => i.id === "desk-1")!;
    expect(moved.center[0]).toBeCloseTo(desk.center[0] - 0.05); // ArrowUp: away from a west-facing camera
    expect(moved.center[1]).toBeCloseTo(desk.center[1] + 0.05); // ArrowRight: its right-hand side is north
  });

  it("Delete removes a selected door, as on the plan", async () => {
    const { user, saved } = setup();
    fireEvent.pointerDown(document.querySelector('[data-testid="opening-hit"][data-opening-id="d1"]')!, { button: 0, pointerId: 1 });
    await user.click(view3dToggle());
    screen.getByRole("application", { name: "3D view of Test room" }).focus();
    await user.keyboard("{Delete}");
    expect(screen.queryByRole("complementary", { name: "Door details" })).toBeNull();
    expect((await saved()).doors.some((d) => d.id === "d1")).toBe(false);
  });

  it("isn't focusable and ignores keys when the scene can't show", async () => {
    const { user } = setup();
    await open3dAndSelectDesk(user);
    await user.click(screen.getByTestId("3d-fail"));
    expect(screen.queryByRole("application", { name: "3D view of Test room" })).toBeNull();
    screen.getByTestId("room-3d").parentElement!.focus();
    await user.keyboard("r");
    expect(rotation()).toHaveValue("90");
  });

  it("doesn't edit furniture in Fix walls mode", async () => {
    const { user } = setup();
    await user.click(screen.getByRole("button", { name: "Fix walls" }));
    await open3dAndSelectDesk(user);
    await user.keyboard("r{ArrowRight}{Delete}");
    expect(screen.getByTestId("3d-desk-1")).toBeInTheDocument();

    // Back to furniture editing: the desk wasn't turned, and the keys work again.
    await user.click(screen.getByRole("button", { name: "Fix walls" }));
    await user.click(screen.getByTestId("3d-desk-1"));
    expect(rotation()).toHaveValue("90");
    await user.keyboard("r");
    expect(rotation()).toHaveValue("75");
  });
});
