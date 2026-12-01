import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import type { Room } from "@roomfit/schema";
import { validateRoomPayload } from "@roomfit/schema";
import { dist, setWallLength } from "@roomfit/geometry";
import { PreferencesProvider } from "../../lib/preferences";
import { SAMPLE_ROOMS } from "../../dev/sampleRooms";
import { RoomWorkspace, type RoomWorkspaceProps, type WorkspaceHandle } from "./RoomWorkspace";

// Bedroom: ceiling 2.5 m, wall w1 3.6 m, door d1 0.8 m wide.
const bedroom = SAMPLE_ROOMS[0]!.room;
const OPEN = "Correct the size";
const FROM_VIDEO = "Sizes are measured from your video and are usually within about 10%.";

/** The one room-level note under the title. */
const note = () => screen.getByRole("note", { name: "Room sizes" });

function renderWorkspace(props: Partial<RoomWorkspaceProps> = {}) {
  return render(
    <PreferencesProvider>
      <MemoryRouter>
        <RoomWorkspace name="Test room" room={bedroom} {...props} />
      </MemoryRouter>
    </PreferencesProvider>,
  );
}

const dialog = () => screen.getByRole("dialog");
const lastSaved = (onSave: ReturnType<typeof vi.fn>) => onSave.mock.calls.at(-1)![0] as Room;

async function measureDoor(user: ReturnType<typeof userEvent.setup>, cm: string) {
  await user.click(within(dialog()).getByRole("radio", { name: "Door width" }));
  await user.click(within(dialog()).getByRole("radio", { name: "Centimetres" }));
  expect(within(dialog()).getByText(/^The scan says/)).toBeInTheDocument();
  const field = within(dialog()).getByLabelText("True width");
  await user.clear(field);
  await user.type(field, cm);
  await user.click(within(dialog()).getByRole("button", { name: "Correct sizes" }));
}

describe("correct the size", () => {
  it("note → dialog → warning (Cancel changes nothing) → apply → corrected note → Reset", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockResolvedValue(undefined);
    renderWorkspace({ onSave });

    expect(note()).toHaveAttribute("data-scale-status", "from_video");
    expect(note()).toHaveTextContent(`${FROM_VIDEO} Know one wall's length? Correct the size.`);
    await user.click(within(note()).getByRole("button", { name: OPEN }));
    expect(within(dialog()).getByText("Pick the wall on the plan or from the list.")).toBeInTheDocument();
    // The ceiling height is not offered as a reference.
    expect(within(dialog()).queryByRole("radio", { name: "Ceiling height" })).toBeNull();
    expect(within(dialog()).getAllByRole("radio", { name: /^(A wall|Door width)$/ })).toHaveLength(2);

    // 96 cm against a 0.8 m scan is 1.2×: warn, and Cancel goes back without changing anything.
    await measureDoor(user, "96");
    expect(within(dialog()).getByRole("heading", { name: "Is that the right door?" })).toBeInTheDocument();
    expect(dialog()).toHaveTextContent("20% bigger");
    await user.click(within(dialog()).getByRole("button", { name: "Cancel" }));
    expect(within(dialog()).getByRole("heading", { name: "Make sizes more accurate" })).toBeInTheDocument();
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    expect(onSave).not.toHaveBeenCalled();

    // 84 cm: 1.05×, no warning; applied as an unsaved edit that Save stores.
    const field = within(dialog()).getByLabelText("True width");
    await user.clear(field);
    await user.type(field, "84");
    await user.click(within(dialog()).getByRole("button", { name: "Correct sizes" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(note()).toHaveAttribute("data-scale-status", "user_corrected");
    expect(note()).toHaveTextContent(/^Sizes corrected using your measurement of the door's width\. Reset$/);
    expect(screen.queryByRole("button", { name: OPEN })).toBeNull();
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const saved = lastSaved(onSave);
    expect(saved.scale_correction).toMatchObject({ reference: { type: "door", id: "d1", typed_value: 84, typed_unit: "cm", scanned_m: 0.8 } });
    expect(saved.scale_correction!.factor).toBeCloseTo(1.05, 9);
    expect(saved.scale.ceiling_m).toBeCloseTo(2.625, 9);
    expect(validateRoomPayload(saved)).toMatchObject({ ok: true });

    // Reset restores the scan's values and removes the correction.
    await waitFor(() => expect(screen.getByText("Saved")).toBeInTheDocument());
    await user.click(within(note()).getByRole("button", { name: "Reset" }));
    expect(note()).toHaveAttribute("data-scale-status", "from_video");
    expect(within(note()).getByRole("button", { name: OPEN })).toBeInTheDocument();
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    expect(onSave).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(lastSaved(onSave)).toEqual(bedroom);
  });

  it("is an unsaved edit that Undo reverts, saved together with other edits; Reset too", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockResolvedValue(undefined);
    renderWorkspace({ onSave });
    // An unrelated unsaved edit first: correcting the sizes must not save it behind the user's back.
    const name = () => screen.getByLabelText("Name");
    await user.click(within(screen.getByRole("list", { name: "Furniture" })).getAllByRole("button")[0]!);
    await user.clear(name());
    await user.type(name(), "Renamed{Enter}");
    await user.keyboard("{Escape}");
    await user.click(within(note()).getByRole("button", { name: OPEN }));
    await measureDoor(user, "84");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(note()).toHaveAttribute("data-scale-status", "user_corrected");
    expect(onSave).not.toHaveBeenCalled();

    // Undo takes back the correction only: the rename made before it survives.
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(note()).toHaveAttribute("data-scale-status", "from_video");
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    expect(document.querySelector('[data-testid="item"][aria-label^="Renamed,"]')).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Redo" }));
    expect(note()).toHaveAttribute("data-scale-status", "user_corrected");

    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(lastSaved(onSave).scale_correction).toBeTruthy();
    expect(lastSaved(onSave).items.some((it) => it.name === "Renamed")).toBe(true);

    // Reset is the same kind of edit: unsaved, and Undo brings the correction back.
    await waitFor(() => expect(screen.getByText("Saved")).toBeInTheDocument());
    await user.click(within(note()).getByRole("button", { name: "Reset" }));
    expect(note()).toHaveAttribute("data-scale-status", "from_video");
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    expect(onSave).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(note()).toHaveAttribute("data-scale-status", "user_corrected");
    expect(screen.queryByText("Unsaved changes")).toBeNull();
  });

  it("a user-sized item keeps its size through correct → undo → redo; only its position scales", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockResolvedValue(undefined);
    const handle = createRef<WorkspaceHandle>();
    const room: Room = { ...bedroom, items: bedroom.items.map((it) => (it.id === "desk-1" ? { ...it, size_source: "user" as const } : it)) };
    const desk = room.items.find((it) => it.id === "desk-1")!;
    renderWorkspace({ room, onSave, handleRef: handle });
    const current = () => handle.current!.room().items.find((it) => it.id === "desk-1")!;
    await user.click(within(note()).getByRole("button", { name: OPEN }));
    await measureDoor(user, "84");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const corrected = current();
    expect(corrected.size).toEqual(desk.size);
    expect(corrected.center).not.toEqual(desk.center);
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(current()).toEqual(desk);
    await user.click(screen.getByRole("button", { name: "Redo" }));
    expect(current()).toEqual(corrected);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const saved = lastSaved(onSave).items.find((it) => it.id === "desk-1")!;
    expect(saved).toMatchObject({ size: desk.size, size_source: "user", center: corrected.center });
  });

  it("Confirm applies a factor outside 0.85–1.15", async () => {
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole("button", { name: OPEN }));
    await measureDoor(user, "64");
    expect(dialog()).toHaveTextContent("20% smaller");
    await user.click(within(dialog()).getByRole("button", { name: "Confirm" }));
    expect(note()).toHaveTextContent("Sizes corrected using your measurement of the door's width.");
  });

  it("refuses a number outside the hard 0.5–2.0 range", async () => {
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole("button", { name: OPEN }));
    await measureDoor(user, "192");
    expect(within(dialog()).getByRole("alert")).toHaveTextContent("over twice the scanned length");
    // The open dialog hides the page from the accessibility tree, so look the note up directly.
    expect(document.querySelector("[data-scale-status]")).toHaveAttribute("data-scale-status", "from_video");
  });

  it("a wall picked on the plan corrects the sizes; the note names it and offers only Reset", async () => {
    const user = userEvent.setup();
    renderWorkspace();
    const w1 = bedroom.walls[0]!;
    const scanned = dist(w1.a, w1.b);
    await user.click(screen.getByRole("button", { name: OPEN }));
    await user.click(within(dialog()).getByRole("button", { name: "Pick on plan" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("Click the wall you measured")).toBeInTheDocument();
    fireEvent.pointerDown(document.querySelector(`[data-wall-id="${w1.id}"] [role="button"]`)!);
    expect(within(dialog()).getByLabelText("Wall")).toHaveValue(w1.id);
    await user.click(within(dialog()).getByRole("radio", { name: "Centimetres" }));
    const typed = Math.round(scanned * 103 * 10) / 10; // 3% more than the scan
    await user.type(within(dialog()).getByLabelText("True length"), String(typed));
    await user.click(within(dialog()).getByRole("button", { name: "Correct sizes" }));
    expect(note()).toHaveTextContent("Sizes corrected using your measurement of wall 1.");
    expect(within(note()).getAllByRole("button").map((b) => b.textContent)).toEqual(["Reset"]);
  });

  it("preselects the wall most recently typed in Fix walls", async () => {
    const user = userEvent.setup();
    const typedRoom = setWallLength(bedroom, bedroom.walls[1]!.id, 3.2, "a", "2026-11-28T12:00:00.000Z");
    renderWorkspace({ room: typedRoom });
    await user.click(screen.getByRole("button", { name: OPEN }));
    expect(within(dialog()).getByLabelText("Wall")).toHaveValue(bedroom.walls[1]!.id);
    expect(within(dialog()).getByLabelText("True length")).toHaveValue("126"); // 3.2 m in inches, to 0.1
  });

  it("read-only rooms show the note without Reset or Correct the size", () => {
    const corrected: Room = {
      ...bedroom,
      scale_correction: {
        factor: 1,
        reference: { type: "wall", id: "w1", typed_value: 360, typed_unit: "cm", scanned_m: 3.6 },
        originals: { ceiling_m: 2.5, walls: {}, doors: {}, windows: {}, items: {} },
        at: "2026-11-28T12:00:00.000Z",
      },
    };
    const { unmount } = renderWorkspace({ room: corrected, readOnly: true });
    expect(note()).toHaveTextContent(/^Sizes corrected using your measurement of wall 1\.$/);
    expect(within(note()).queryByRole("button")).toBeNull();
    unmount();
    renderWorkspace({ readOnly: true });
    expect(note()).toHaveTextContent(new RegExp(`^${FROM_VIDEO.replace(".", "\\.")}$`));
    expect(screen.queryByRole("button", { name: OPEN })).toBeNull();
  });
});
