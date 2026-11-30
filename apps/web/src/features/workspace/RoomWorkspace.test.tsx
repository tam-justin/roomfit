import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { createRef, type ReactNode } from "react";
import { PreferencesProvider } from "../../lib/preferences";
import { SAMPLE_ROOMS } from "../../dev/sampleRooms";
import { RoomWorkspace, type RoomWorkspaceProps, type WorkspaceHandle } from "./RoomWorkspace";

const bedroom = SAMPLE_ROOMS[0]!.room;
const office = SAMPLE_ROOMS[1]!.room;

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

const item = (id: string) => document.querySelector(`[data-item-id="${id}"][data-testid="item"]`)!;
const selectItem = (id: string) => fireEvent.pointerDown(item(id), { button: 0, pointerId: 1 });
const inspector = () => screen.getByRole("complementary", { name: "Inspector" });

describe("RoomWorkspace inspector", () => {
  it("shows where sizes come from, never a room-wide Approximate", () => {
    renderWorkspace();
    const summary = within(inspector()).getByText("Sizes").parentElement!;
    expect(summary).toHaveTextContent("SizesFrom your video");
    expect(within(inspector()).queryByText("Scale")).toBeNull();
    expect(within(inspector()).queryByText("Approximate")).toBeNull();
    expect(screen.queryByText("Approximate scale")).toBeNull();
  });

  it("marks an item Approximate only for what the scan measured (cut-off top, odd shape)", () => {
    const room = {
      ...bedroom,
      items: bedroom.items.map((it) =>
        it.id === "dresser-1"
          ? { ...it, height_lower_bound: true }
          : it.id === "desk-1"
            ? { ...it, size: [1.2, 0.08, 0.75] as [number, number, number], check: true, check_reason: "Depth 3 in looks too shallow" }
            : it,
      ),
    };
    renderWorkspace({ room });
    selectItem("dresser-1");
    expect(within(inspector()).getByText("Approximate")).toBeInTheDocument();
    expect(within(inspector()).getByRole("list", { name: "Why the size is approximate" })).toHaveTextContent(
      "Its top was cut off in the video, so it may be taller",
    );
    selectItem("desk-1");
    expect(within(inspector()).getByRole("list", { name: "Why the size is approximate" })).toHaveTextContent("Its measured shape looks off");
    selectItem("bed-1");
    expect(within(inspector()).queryByText("Approximate")).toBeNull();
  });

  it("lists furniture when nothing is selected", () => {
    renderWorkspace();
    expect(within(inspector()).getByRole("heading", { name: "Furniture" })).toBeInTheDocument();
    expect(within(within(inspector()).getByRole("list", { name: "Furniture" })).getAllByRole("button", { name: /Nightstand/ })).toHaveLength(2);
  });

  it("typing a width in feet-and-inches resizes the item on the plan", async () => {
    const user = userEvent.setup();
    renderWorkspace();
    selectItem("bed-1");
    const width = within(inspector()).getByLabelText("Width");
    expect(width).toHaveValue("4′ 7″");
    await user.clear(width);
    await user.type(width, "5' 0\"{Enter}");
    expect(width).toHaveValue("5′ 0″");
    expect(item("bed-1").getAttribute("aria-label")).toMatch(/^Bed, 5′ 0″ × 6′ 7″/);
    expect(within(inspector()).getByText("Set by you")).toBeInTheDocument();
  });

  it("rejects an unreadable length and keeps the old size", async () => {
    const user = userEvent.setup();
    renderWorkspace();
    selectItem("bed-1");
    const depth = within(inspector()).getByLabelText("Depth");
    await user.clear(depth);
    await user.type(depth, "very long{Enter}");
    expect(screen.getByRole("alert")).toHaveTextContent("Type a length");
    expect(item("bed-1").getAttribute("aria-label")).toMatch(/× 6′ 7″/);
  });

  it("renames, retypes and rotates through the panel", async () => {
    const user = userEvent.setup();
    renderWorkspace();
    selectItem("desk-1");
    const name = within(inspector()).getByLabelText("Name");
    await user.clear(name);
    await user.type(name, "Writing desk{Enter}");
    expect(item("desk-1").getAttribute("aria-label")).toMatch(/^Writing desk,/);

    const rotation = within(inspector()).getByLabelText("Rotation");
    await user.clear(rotation);
    await user.type(rotation, "45{Enter}");
    expect(item("desk-1").getAttribute("transform")).toMatch(/rotate\(-45\)$/);
  });

  it("duplicates and deletes, with undo restoring the deleted item", async () => {
    const user = userEvent.setup();
    renderWorkspace();
    selectItem("chair-1");
    await user.click(within(inspector()).getByRole("button", { name: "Duplicate" }));
    expect(document.querySelectorAll('[data-testid="item"]')).toHaveLength(bedroom.items.length + 1);
    await user.click(within(inspector()).getByRole("button", { name: "Delete" }));
    expect(document.querySelectorAll('[data-testid="item"]')).toHaveLength(bedroom.items.length);
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(document.querySelectorAll('[data-testid="item"]')).toHaveLength(bedroom.items.length + 1);
  });

  it("shows the check-this-size notice and clears it when the size is kept", async () => {
    const user = userEvent.setup();
    wrap(<RoomWorkspace name="Office" room={office} />);
    selectItem("tv_stand-1");
    expect(within(inspector()).getByText("Check this size")).toBeInTheDocument();
    await user.click(within(inspector()).getByRole("button", { name: "keep this size" }));
    expect(within(inspector()).queryByText("Check this size")).toBeNull();
  });

  it("shows the needs-review reasons", () => {
    wrap(<RoomWorkspace name="Office" room={office} />);
    const banner = screen.getByRole("region", { name: "Needs review" });
    expect(within(banner).getAllByRole("listitem")).toHaveLength(office.review.length);
  });

  it("switches units from the top bar", async () => {
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole("radio", { name: "Centimetres" }));
    selectItem("bed-1");
    expect(within(inspector()).getByLabelText("Width")).toHaveValue("140 cm");
  });

  it("saves and reports the state", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockResolvedValue(undefined);
    renderWorkspace({ onSave });
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    selectItem("bed-1");
    fireEvent.keyDown(screen.getByRole("application"), { key: "ArrowLeft" });
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Saved")).toBeInTheDocument();
  });

  it("save() while a save is in flight waits for it and returns its result (no second request)", async () => {
    let finish: () => void = () => undefined;
    const onSave = vi.fn(() => new Promise<void>((r) => (finish = r)));
    const ref = createRef<WorkspaceHandle>();
    renderWorkspace({ onSave, handleRef: ref });
    selectItem("bed-1");
    fireEvent.keyDown(screen.getByRole("application"), { key: "ArrowLeft" });
    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    await act(async () => {
      first = ref.current!.save();
      second = ref.current!.save();
    });
    let secondDone = false;
    void second.then(() => (secondDone = true));
    await act(async () => {});
    expect(secondDone).toBe(false); // not a silent `false` while the first save runs
    await act(async () => finish());
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Saved")).toBeInTheDocument();
  });

  it("save() during a save also saves edits made after that save started", async () => {
    const finishers: (() => void)[] = [];
    const onSave = vi.fn(() => new Promise<void>((r) => finishers.push(r)));
    const ref = createRef<WorkspaceHandle>();
    renderWorkspace({ onSave, handleRef: ref });
    selectItem("bed-1");
    fireEvent.keyDown(screen.getByRole("application"), { key: "ArrowLeft" });
    let first!: Promise<boolean>;
    await act(async () => {
      first = ref.current!.save();
    });
    // A newer edit lands while the first save is still running.
    fireEvent.keyDown(screen.getByRole("application"), { key: "ArrowLeft" });
    let second!: Promise<boolean>;
    await act(async () => {
      second = ref.current!.save();
    });
    await act(async () => finishers[0]!());
    await expect(first).resolves.toBe(true);
    // The waiting caller saves again with the newer edit instead of reporting the old save's result.
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    await act(async () => finishers[1]!());
    await expect(second).resolves.toBe(true);
    const [firstRoom] = onSave.mock.calls[0] as unknown as [typeof bedroom];
    const [secondRoom] = onSave.mock.calls[1] as unknown as [typeof bedroom];
    const x = (r: typeof bedroom) => r.items.find((i) => i.id === "bed-1")!.center[0];
    expect(x(secondRoom)).toBeLessThan(x(firstRoom));
    expect(ref.current!.dirty()).toBe(false);
  });

  it("hides editing tools when read-only", () => {
    renderWorkspace({ readOnly: true });
    expect(screen.queryByRole("navigation", { name: "Tools" })).toBeNull();
    selectItem("bed-1");
    expect(within(inspector()).getByLabelText("Width")).toBeDisabled();
    expect(within(inspector()).queryByRole("button", { name: "Delete" })).toBeNull();
  });
});
