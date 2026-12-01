import { describe, expect, it } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import { SAMPLE_ROOMS } from "../../dev/sampleRooms";
import { apiError, mockApi, renderApp } from "../../test/api";
import { roomProblems, withDismissals } from "@roomfit/geometry";
import { SharedPage, sharedToRoom } from "./SharedPage";

const CODE = "AbCdEfGhIjKlMnOpQrStUvWx";

describe("shared view", () => {
  it("renders the room read-only without signing in", async () => {
    const { scale, walls, doors, windows, items } = SAMPLE_ROOMS[0]!.room;
    const api = mockApi({ [`GET /shared/${CODE}`]: { name: "Bedroom", room: { scale, walls, doors, windows, items } } });
    renderApp(<SharedPage />, { path: `/s/${CODE}`, route: "/s/:code" });
    expect(await screen.findByRole("heading", { name: "Bedroom" })).toBeInTheDocument();
    expect(screen.getByText("Shared, view only")).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Tools" })).toBeNull();
    expect(screen.getByRole("radio", { name: "Centimetres" })).toBeInTheDocument();
    expect(api.calls[0]!.headers.Authorization).toBeUndefined();
    // No editing affordances: no assistant, no undo/save, a view-only hint, no Correct sizes.
    expect(screen.queryByRole("button", { name: "Assistant" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Correct/ })).toBeNull();
    expect(screen.getByText("Select an item to see its details.")).toBeInTheDocument();
    expect(screen.queryByText(/to edit it/)).toBeNull();
    // "?" lists the editing shortcuts in the editor; a view-only page has none to show.
    fireEvent.keyDown(screen.getByRole("application"), { key: "?" });
    fireEvent.keyDown(window, { key: "?" });
    expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).toBeNull();
  });

  it("honours the owner's dismissed warnings, with no Dismiss or Restore buttons", async () => {
    const base = SAMPLE_ROOMS[0]!.room;
    // Nightstand in the door swing, with that warning dismissed by the owner.
    const owner = { ...base, items: base.items.map((i) => (i.id === "nightstand-1" ? { ...i, center: [0.6, 0.35] as [number, number] } : i)) };
    const p = roomProblems(owner)["nightstand-1"]!.find((x) => x.code === "blocks_door")!;
    const { scale, walls, doors, windows, items, dismissed } = withDismissals(owner, [{ itemId: "nightstand-1", target: p }], "2026-11-26T10:00:00.000Z");
    const shownItems = items.map(({ id, type, name, center, angle, size }) => ({ id, type, name, center, angle, size }));
    const shownDismissed = dismissed!.map(({ key, fingerprint }) => ({ key, fingerprint }));
    mockApi({ [`GET /shared/${CODE}`]: { name: "Bedroom", room: { scale, walls, doors, windows, items: shownItems, dismissed: shownDismissed } } });
    renderApp(<SharedPage />, { path: `/s/${CODE}`, route: "/s/:code" });
    expect(await screen.findByRole("heading", { name: "Bedroom" })).toBeInTheDocument();
    expect(document.querySelector('[data-item-id="nightstand-1"][data-testid="item"]')).not.toHaveAttribute("data-warning");
    const checks = screen.getByRole("list", { name: "Room checks" });
    expect(checks.querySelector('[data-check="doors"]')).toHaveAttribute("data-level", "good");
    expect(screen.getByRole("button", { name: "Show dismissed (1)" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Dismiss/ })).toBeNull();
    expect(sharedToRoom({ scale, walls, doors, windows, items: shownItems, dismissed: shownDismissed }).dismissed).toEqual(shownDismissed);
  });

  it("says the link was turned off on 404", async () => {
    mockApi({ [`GET /shared/${CODE}`]: apiError(404, "not_found", "This share link is off or doesn't exist.") });
    renderApp(<SharedPage />, { path: `/s/${CODE}`, route: "/s/:code" });
    expect(await screen.findByRole("heading", { name: "This link was turned off" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});
