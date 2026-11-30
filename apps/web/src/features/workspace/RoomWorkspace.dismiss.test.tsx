import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import type { ReactNode } from "react";
import type { Item, Room } from "@roomfit/schema";
import { roomProblems, withDismissals } from "@roomfit/geometry";
import { PreferencesProvider } from "../../lib/preferences";
import { SAMPLE_ROOMS } from "../../dev/sampleRooms";
import { RoomWorkspace, type RoomWorkspaceProps } from "./RoomWorkspace";

const bedroom = SAMPLE_ROOMS[0]!.room;
const withItem = (room: Room, id: string, patch: Partial<Item>): Room => ({
  ...room,
  items: room.items.map((i) => (i.id === id ? { ...i, ...patch } : i)),
});
// Nightstand pushed into the door's swing: "Nightstand blocks the door from opening."
const blocked = withItem(bedroom, "nightstand-1", { center: [0.6, 0.35] });
const DOOR_MSG = "Nightstand blocks the door from opening.";

function renderWorkspace(props: Partial<RoomWorkspaceProps> = {}) {
  const ui: ReactNode = <RoomWorkspace name="Test room" room={blocked} {...props} />;
  return render(
    <PreferencesProvider>
      <MemoryRouter>{ui}</MemoryRouter>
    </PreferencesProvider>,
  );
}

const planItem = (id: string) => document.querySelector(`[data-item-id="${id}"][data-testid="item"]`)!;
const selectItem = (id: string) => fireEvent.pointerDown(planItem(id), { button: 0, pointerId: 1 });
const inspector = () => screen.getByRole("complementary", { name: "Inspector" });
const checkLine = (id: string) => within(inspector()).getByRole("list", { name: "Room checks" }).querySelector(`[data-check="${id}"]`)!;
const unsaved = () => screen.queryByText("Unsaved changes");

describe("dismissing warnings", () => {
  it("from the inspector: hides the warning everywhere, marks unsaved, and undo brings it back", async () => {
    const user = userEvent.setup();
    renderWorkspace({ onSave: vi.fn().mockResolvedValue(undefined) });
    expect(checkLine("doors")).toHaveAttribute("data-level", "bad");
    selectItem("nightstand-1");
    const problems = within(inspector()).getByRole("list", { name: "Problems" });
    expect(problems).toHaveTextContent(DOOR_MSG);
    expect(unsaved()).toBeNull();

    await user.click(within(problems).getByRole("button", { name: `Dismiss: ${DOOR_MSG}` }));
    await waitFor(() => expect(planItem("nightstand-1")).not.toHaveAttribute("data-warning"));
    expect(within(inspector()).queryByRole("list", { name: "Problems" })).toBeNull();
    expect(unsaved()).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled();

    await user.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(planItem("nightstand-1")).toHaveAttribute("data-warning", "bad"));
    expect(within(inspector()).getByRole("list", { name: "Problems" })).toHaveTextContent(DOOR_MSG);
    expect(unsaved()).toBeNull();
  });

  it("from the plan tooltip: Dismiss saves the dismissal with the room", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockResolvedValue(undefined);
    renderWorkspace({ onSave });
    const glyphs = [...document.querySelectorAll('[data-testid="item-warning"]')];
    const glyph = glyphs.find((g) => g.getAttribute("aria-label")?.includes(DOOR_MSG.replace(/\.$/, "")))!;
    await user.hover(glyph);
    const button = await screen.findByRole("button", { name: `Dismiss: ${DOOR_MSG}` });
    await user.click(button);
    await waitFor(() => expect(planItem("nightstand-1")).not.toHaveAttribute("data-warning"));
    expect(checkLine("doors")).toHaveAttribute("data-level", "good");

    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const saved = onSave.mock.calls.at(-1)![0] as Room;
    expect(saved.dismissed).toEqual([{ key: "blocks_door|nightstand-1|d1", fingerprint: expect.any(String), at: expect.any(String) }]);
    await waitFor(() => expect(screen.getByText("Saved")).toBeInTheDocument());
  });

  it("from the checks summary, then Show dismissed and Restore (undoable)", async () => {
    const user = userEvent.setup();
    renderWorkspace();
    expect(within(checkLine("overlaps") as HTMLElement).getByRole("button", { name: /^Dismiss:/ })).toBeInTheDocument();
    expect(within(checkLine("windows") as HTMLElement).queryByRole("button", { name: /^Dismiss:/ })).toBeNull();
    await user.click(within(checkLine("doors") as HTMLElement).getByRole("button", { name: "Dismiss: Door is blocked by the nightstand" }));
    expect(checkLine("doors")).toHaveAttribute("data-level", "good");
    expect(checkLine("doors")).toHaveTextContent("Nothing else blocks a door");
    expect(within(inspector()).queryByRole("list", { name: "Dismissed warnings" })).toBeNull();

    await user.click(within(inspector()).getByRole("button", { name: "Show dismissed (1)" }));
    const list = within(inspector()).getByRole("list", { name: "Dismissed warnings" });
    expect(list).toHaveTextContent(DOOR_MSG);
    await user.click(within(list).getByRole("button", { name: `Restore: ${DOOR_MSG}` }));
    expect(checkLine("doors")).toHaveAttribute("data-level", "bad");
    expect(within(inspector()).queryByRole("button", { name: /Show dismissed/ })).toBeNull();
    await waitFor(() => expect(planItem("nightstand-1")).toHaveAttribute("data-warning", "bad"));

    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(checkLine("doors")).toHaveAttribute("data-level", "good");
  });

  it("moving the item brings the warning back, and the stale dismissal is pruned on save", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockResolvedValue(undefined);
    renderWorkspace({ onSave });
    selectItem("nightstand-1");
    await user.click(within(inspector()).getByRole("button", { name: `Dismiss: ${DOOR_MSG}` }));
    await waitFor(() => expect(planItem("nightstand-1")).not.toHaveAttribute("data-warning"));

    // Moving an unrelated item keeps it dismissed.
    selectItem("bed-1");
    const plan = screen.getByRole("application");
    fireEvent.keyDown(plan, { key: "ArrowUp" });
    expect(checkLineAfterDeselect()).toHaveAttribute("data-level", "good");

    // 5 cm to the right: still in the door swing, so the warning is back.
    selectItem("nightstand-1");
    fireEvent.keyDown(plan, { key: "ArrowRight" });
    await waitFor(() => expect(planItem("nightstand-1")).toHaveAttribute("data-warning", "bad"));
    expect(within(inspector()).getByRole("list", { name: "Problems" })).toHaveTextContent(DOOR_MSG);

    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect((onSave.mock.calls.at(-1)![0] as Room).dismissed).toEqual([]);
    await waitFor(() => expect(screen.getByText("Saved")).toBeInTheDocument());
    expect(unsaved()).toBeNull();
  });

  it("read-only rooms honour saved dismissals but show no Dismiss or Restore", async () => {
    const user = userEvent.setup();
    const p = roomProblems(blocked)["nightstand-1"]!.find((x) => x.code === "blocks_door")!;
    const room = withDismissals(blocked, [{ itemId: "nightstand-1", target: p }]);
    renderWorkspace({ room, readOnly: true });
    expect(planItem("nightstand-1")).not.toHaveAttribute("data-warning");
    expect(checkLine("doors")).toHaveAttribute("data-level", "good");
    expect(screen.queryByRole("button", { name: /^Dismiss:/ })).toBeNull();
    await user.click(within(inspector()).getByRole("button", { name: "Show dismissed (1)" }));
    expect(within(inspector()).getByRole("list", { name: "Dismissed warnings" })).toHaveTextContent(DOOR_MSG);
    expect(screen.queryByRole("button", { name: /^Restore:/ })).toBeNull();
  });
});

/** Clears the selection so the inspector shows the room checks again, then returns the doors line. */
function checkLineAfterDeselect() {
  fireEvent.keyDown(screen.getByRole("application"), { key: "Escape" });
  return checkLine("doors");
}
