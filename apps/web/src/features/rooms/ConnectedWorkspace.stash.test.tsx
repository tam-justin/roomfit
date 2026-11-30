import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import type { Room } from "@roomfit/schema";
import { SAMPLE_ROOMS } from "../../dev/sampleRooms";
import type { RoomDetail } from "../../data/types";
import { toast } from "../../components/ui/sonner";
import { setSession } from "../../lib/session";
import { mockApi, renderApp, signIn } from "../../test/api";
import { RoomPage } from "./RoomPage";
import { clearAllStashes, readStash, STASH_MAX_AGE_MS, writeStash } from "./unsavedStash";

const ID = "77777777-7777-4777-8777-777777777777";
const A = "a@test.local";
const B = "b@test.local";
const bedroom = SAMPLE_ROOMS[0]!.room;
const KEY_A = `roomfit.unsaved.${A}.${ID}`;

const detail = (version = 3): RoomDetail => ({
  room: {
    id: ID,
    name: "Bedroom",
    status: "ready",
    shareEnabled: false,
    shareCode: null,
    shareUrl: null,
    thumbnailUrl: null,
    createdAt: "2026-11-25T10:00:00Z",
    updatedAt: "2026-11-25T10:00:00Z",
  },
  version,
  layout: bedroom,
  scan: null,
  upload: null,
});

const movedBed = (): Room => ({ ...bedroom, items: bedroom.items.map((i) => (i.id === "bed-1" ? { ...i, center: [i.center[0] - 0.3, i.center[1]] } : i)) });
const bedX = () => Number(document.querySelector('[data-item-id="bed-1"][data-testid="item"]')!.getAttribute("transform")!.match(/translate\(([-\d.]+)/)![1]);

function open(serverVersion = 3) {
  mockApi({ [`GET /rooms/${ID}`]: detail(serverVersion), [`GET /rooms/${ID}/chat`]: { messages: [] } });
  renderApp(<RoomPage />, { path: `/rooms/${ID}`, route: "/rooms/:id" });
  return userEvent.setup();
}

describe("unsaved edits kept through a re-sign-in", () => {
  beforeEach(() => {
    // Toasts live in a module-level store: drop the previous test's.
    act(() => void toast.dismiss());
    window.sessionStorage.clear();
    signIn({ email: A });
  });

  it("an expired session keeps the unsaved layout for that account; signing out on purpose keeps nothing", async () => {
    open();
    await screen.findByRole("application");
    fireEvent.pointerDown(document.querySelector('[data-item-id="bed-1"][data-testid="item"]')!, { button: 0, pointerId: 1 });
    fireEvent.keyDown(screen.getByRole("application"), { key: "ArrowLeft" });
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    act(() => setSession(null));
    expect(window.sessionStorage.getItem(KEY_A)).toBeNull();
  });

  it("a 401-style sign-out (expired) writes the stash", async () => {
    open();
    await screen.findByRole("application");
    fireEvent.pointerDown(document.querySelector('[data-item-id="bed-1"][data-testid="item"]')!, { button: 0, pointerId: 1 });
    fireEvent.keyDown(screen.getByRole("application"), { key: "ArrowLeft" });
    act(() => setSession(null, { ended: "expired" }));
    expect(readStash(A, ID)).toMatchObject({ version: 3 });
    clearAllStashes();
    expect(window.sessionStorage.getItem(KEY_A)).toBeNull();
  });

  it("restores the kept layout as an unsaved edit; Discard all goes back to the saved layout", async () => {
    writeStash(A, ID, 3, movedBed());
    const user = open();
    await screen.findByRole("application");
    expect(await screen.findByText("Your unsaved changes are back")).toBeInTheDocument();
    expect(screen.getByText("Unsaved changes", { exact: true })).toBeInTheDocument();
    expect(window.sessionStorage.getItem(KEY_A)).toBeNull();
    const restoredX = bedX();
    await user.click(screen.getByRole("button", { name: "Discard all" }));
    await waitFor(() => expect(screen.getByText("Saved")).toBeInTheDocument());
    expect(bedX()).not.toBe(restoredX);
  });

  it("a room saved again meanwhile (server version moved on) drops the stash and says so", async () => {
    writeStash(A, ID, 3, movedBed());
    open(4);
    await screen.findByRole("application");
    expect(await screen.findByText("Your unsaved changes couldn't be brought back")).toBeInTheDocument();
    expect(screen.queryByText("Your unsaved changes are back")).toBeNull();
    expect(screen.getByText("Saved")).toBeInTheDocument();
    expect(window.sessionStorage.getItem(KEY_A)).toBeNull();
  });

  it("a malformed or expired stash is dropped silently", async () => {
    window.sessionStorage.setItem(KEY_A, JSON.stringify({ version: 3, layout: { walls: "nope" }, savedAt: Date.now() }));
    expect(readStash(A, ID)).toBeNull();
    expect(window.sessionStorage.getItem(KEY_A)).toBeNull();
    window.sessionStorage.setItem(KEY_A, JSON.stringify({ version: 3.5, layout: bedroom, savedAt: Date.now() }));
    expect(readStash(A, ID)).toBeNull();
    writeStash(A, ID, 3, bedroom);
    expect(readStash(A, ID, Date.now() + STASH_MAX_AGE_MS + 1)).toBeNull();
    window.sessionStorage.setItem(KEY_A, "{not json");
    open();
    await screen.findByRole("application");
    await waitFor(() => expect(window.sessionStorage.getItem(KEY_A)).toBeNull());
    expect(screen.queryByText(/Your unsaved changes/)).toBeNull();
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  it("another account signing in on the tab doesn't get the stash, and it stays for its owner", async () => {
    writeStash(A, ID, 3, movedBed());
    signIn({ email: B });
    open();
    await screen.findByRole("application");
    // Give the restore a chance to run (it would fetch the room first).
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(/Your unsaved changes/)).toBeNull();
    expect(screen.getByText("Saved")).toBeInTheDocument();
    expect(readStash(A, ID)).toMatchObject({ version: 3 });
  });
});
