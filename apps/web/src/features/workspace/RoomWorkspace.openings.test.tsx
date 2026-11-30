import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import type { ReactNode } from "react";
import type { Room } from "@roomfit/schema";
import { PreferencesProvider } from "../../lib/preferences";
import { SAMPLE_ROOMS } from "../../dev/sampleRooms";
import { RoomWorkspace, type RoomWorkspaceProps } from "./RoomWorkspace";

// Bedroom: door d1 on w1 (hinge left, swings in), window win1 on w3, mirror m1 on w4.
const bedroom = SAMPLE_ROOMS[0]!.room;

function renderWorkspace(props: Partial<RoomWorkspaceProps> = {}) {
  const ui: ReactNode = <RoomWorkspace name="Test room" room={bedroom} {...props} />;
  return render(
    <PreferencesProvider>
      <MemoryRouter>{ui}</MemoryRouter>
    </PreferencesProvider>,
  );
}

const hit = (id: string) => document.querySelector(`[data-testid="opening-hit"][data-opening-id="${id}"]`)!;
const selectOpening = (id: string) => fireEvent.pointerDown(hit(id), { button: 0, pointerId: 1 });
const doors = () => document.querySelectorAll('[data-testid="door"]');
const windows = () => document.querySelectorAll('[data-testid="window"]');
const doorPanel = () => screen.getByRole("complementary", { name: "Door details" });

async function savedRoom(user: ReturnType<typeof userEvent.setup>, onSave: ReturnType<typeof vi.fn>): Promise<Room> {
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  return onSave.mock.calls.at(-1)![0] as Room;
}

describe("doors, windows and mirrors", () => {
  it("selecting a door on the plan opens the door inspector and outlines it", () => {
    renderWorkspace();
    selectOpening("d1");
    const panel = doorPanel();
    expect(within(panel).getByRole("radio", { name: "Door" })).toHaveAttribute("aria-checked", "true");
    expect(within(panel).getByRole("radiogroup", { name: "Hinge side" })).toBeInTheDocument();
    expect(within(panel).getByLabelText("Opens")).toBeInTheDocument();
    expect(within(panel).getByLabelText("From left end")).toBeInTheDocument();
    expect(within(panel).queryByLabelText("Sill height")).toBeNull();
    expect(screen.getByTestId("opening-selected")).toBeInTheDocument();
    expect(hit("d1")).toHaveAttribute("aria-pressed", "true");
  });

  it("is reachable from the keyboard", () => {
    renderWorkspace();
    const target = screen.getByRole("button", { name: /^Door, .* wide$/ });
    fireEvent.keyDown(target, { key: "Enter" });
    expect(doorPanel()).toBeInTheDocument();
  });

  it("deletes a door (button and Delete key), and undo brings it back", async () => {
    const user = userEvent.setup();
    renderWorkspace();
    selectOpening("d1");
    await user.click(within(doorPanel()).getByRole("button", { name: /Delete door/ }));
    expect(doors()).toHaveLength(0);
    // The checks have no door to talk about any more.
    expect(screen.queryByText(/Door opens fully/)).toBeNull();
    expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled();

    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(doors()).toHaveLength(1);

    selectOpening("d1");
    fireEvent.keyDown(screen.getByRole("application"), { key: "Delete" });
    expect(doors()).toHaveLength(0);
  });

  it("converts a door into a window: sill field appears and the plan draws a window", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockResolvedValue(undefined);
    renderWorkspace({ onSave });
    expect(windows()).toHaveLength(1);
    selectOpening("d1");
    await user.click(within(doorPanel()).getByRole("radio", { name: "Window" }));

    const panel = screen.getByRole("complementary", { name: "Window details" });
    expect(within(panel).getByLabelText("Sill height")).toBeInTheDocument();
    expect(within(panel).queryByRole("radiogroup", { name: "Hinge side" })).toBeNull();
    expect(doors()).toHaveLength(0);
    expect(windows()).toHaveLength(2);

    const room = await savedRoom(user, onSave);
    expect(room.doors).toHaveLength(0);
    const win = room.windows.find((w) => w.wall_id === "w1")!;
    expect(win).toMatchObject({ kind: "window", center: [0.6, 0], width: 0.8, base_z: 0.9, origin: "user" });
    expect(win.id).toMatch(/^win\d+$/);
  });

  it("changing the hinge moves the door's arc", async () => {
    const user = userEvent.setup();
    renderWorkspace();
    const arc = () => document.querySelector('[data-testid="door-arc"]')!.getAttribute("d");
    const before = arc();
    selectOpening("d1");
    await user.click(within(doorPanel()).getByRole("radio", { name: "Right" }));
    expect(document.querySelector('[data-testid="door"]')).toHaveAttribute("data-door-hinge", "right");
    expect(arc()).not.toBe(before);
  });

  it("adds a window on the selected wall in Fix walls mode and selects it", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockResolvedValue(undefined);
    renderWorkspace({ onSave });
    await user.click(screen.getByRole("button", { name: "Fix walls" }));
    const walls = screen.getByRole("complementary", { name: "Wall details" });
    await user.click(within(walls).getByRole("button", { name: /^Wall 2/ }));
    await user.click(within(walls).getByRole("button", { name: "Add window" }));

    expect(windows()).toHaveLength(2);
    expect(screen.getByRole("complementary", { name: "Window details" })).toBeInTheDocument();
    const room = await savedRoom(user, onSave);
    const added = room.windows.find((w) => w.wall_id === "w2")!;
    expect(added).toMatchObject({ width: 1.0, base_z: 0.9, height: 1.2, origin: "user" });
  });

  it("read-only views show opening details without edit controls", () => {
    renderWorkspace({ readOnly: true });
    selectOpening("d1");
    const panel = doorPanel();
    expect(within(panel).getByText("Hinge")).toBeInTheDocument();
    expect(within(panel).queryByRole("radio")).toBeNull();
    expect(within(panel).queryByRole("textbox")).toBeNull();
    expect(within(panel).queryByRole("button", { name: /Delete/ })).toBeNull();
    fireEvent.keyDown(screen.getByRole("application"), { key: "Delete" });
    expect(doors()).toHaveLength(1);
  });
});
