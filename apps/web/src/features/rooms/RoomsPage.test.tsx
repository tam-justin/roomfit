import { beforeEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { RoomSummary } from "../../data/types";
import { apiError, mockApi, renderApp, signIn } from "../../test/api";
import { RoomsPage } from "./RoomsPage";

const room = (p: Partial<RoomSummary>): RoomSummary => ({
  id: "11111111-1111-4111-8111-111111111111",
  name: "Bedroom",
  status: "ready",
  version: 1,
  shareEnabled: false,
  thumbnailUrl: "http://storage.local/thumb.png?sig=1",
  createdAt: "2026-11-25T10:00:00Z",
  updatedAt: "2026-11-25T10:00:00Z",
  ...p,
});

const scanningId = "22222222-2222-4222-8222-222222222222";

describe("rooms dashboard", () => {
  beforeEach(() => signIn());

  it("lists rooms with server thumbnails and plain status chips", async () => {
    mockApi({
      "GET /rooms": {
        rooms: [
          room({}),
          room({ id: scanningId, name: "Office", status: "scanning", thumbnailUrl: null }),
          room({ id: "33333333-3333-4333-8333-333333333333", name: "Den", status: "needs_review" }),
          room({ id: "44444444-4444-4444-8444-444444444444", name: "Attic", status: "failed", thumbnailUrl: null }),
        ],
      },
      [`GET /rooms/${scanningId}`]: {
        room: { id: scanningId, status: "scanning" },
        version: null,
        layout: null,
        scan: { id: "s", steps: [], attempt: { step: "walls", state: "running" }, failure: null, canRetry: false },
        upload: null,
      },
    });
    renderApp(<RoomsPage />);
    const cards = await screen.findAllByTestId("room-card");
    expect(cards).toHaveLength(4);
    expect(cards[0]!.querySelector("img")).toHaveAttribute("src", "http://storage.local/thumb.png?sig=1");
    expect(within(cards[0]!).queryByTestId("room-status")).toBeNull();
    expect(await within(cards[1]!).findByText("Scanning · Finding the walls")).toBeInTheDocument();
    expect(within(cards[2]!).getByText("Needs review")).toBeInTheDocument();
    expect(within(cards[3]!).getByText("Scan failed")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Scan a room/ })).toBeInTheDocument();
  });

  it("always offers another scan, however many rooms there are", async () => {
    mockApi({ "GET /rooms": { rooms: [1, 2, 3, 4, 5, 6].map((n) => room({ id: `0000000${n}-1111-4111-8111-111111111111`, name: `Room ${n}` })) } });
    renderApp(<RoomsPage />);
    expect(await screen.findAllByTestId("room-card")).toHaveLength(6);
    expect(screen.getByRole("link", { name: /Scan a room/ })).toHaveAttribute("href", "/rooms/new");
  });

  it("points an empty account at the upload page", async () => {
    mockApi({ "GET /rooms": { rooms: [] } });
    renderApp(<RoomsPage />);
    expect(await screen.findByRole("heading", { name: "Scan your first room" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Upload a video" })).toHaveAttribute("href", "/rooms/new");
  });

  it("shows a retryable error with Try again", async () => {
    let fail = true;
    mockApi({
      "GET /rooms": () => (fail ? apiError(503, "database_unavailable", "We can't reach the database right now.", true) : { rooms: [room({})] }),
    });
    renderApp(<RoomsPage />);
    expect(await screen.findByText("We can't reach the database right now.")).toBeInTheDocument();
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("room-card")).toBeInTheDocument();
  });

  it("deletes a room after confirming", async () => {
    let rooms = [room({})];
    const api = mockApi({
      "GET /rooms": () => ({ rooms }),
      "DELETE /rooms/:id": () => {
        rooms = [];
        return { status: 204 };
      },
    });
    const user = userEvent.setup();
    renderApp(<RoomsPage />);
    await user.click(await screen.findByRole("button", { name: "Delete Bedroom" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/can't be undone/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Delete room" }));
    await waitFor(() => expect(api.called("DELETE /rooms/11111111-1111-4111-8111-111111111111")).toHaveLength(1));
    expect(await screen.findByRole("heading", { name: "Scan your first room" })).toBeInTheDocument();
    expect(api.calls[0]!.headers.Authorization).toBe("Bearer test-token");
  });
});
