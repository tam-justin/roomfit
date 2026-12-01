import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Room } from "@roomfit/schema";
import { SAMPLE_ROOMS } from "../../dev/sampleRooms";
import type { RoomDetail } from "../../data/types";
import { apiError, mockApi, renderApp, signIn } from "../../test/api";
import { lookupPolling } from "../fit/productLookup";
import { toast as sonner } from "../../components/ui/sonner";
import { RoomPage } from "./RoomPage";

const ID = "66666666-6666-4666-8666-666666666666";
const bedroom = SAMPLE_ROOMS[0]!.room;

const detail = (p: Partial<RoomDetail> = {}): RoomDetail => ({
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
  version: 3,
  layout: bedroom,
  scan: null,
  upload: null,
  ...p,
});

const moved = (room: Room, id: string, center: [number, number]): Room => ({
  ...room,
  items: room.items.map((i) => (i.id === id ? { ...i, center } : i)),
});

const planItem = (id: string) => document.querySelector(`[data-item-id="${id}"][data-testid="item"]`)!;

function open(routes: Parameters<typeof mockApi>[0] = {}) {
  const api = mockApi({ [`GET /rooms/${ID}`]: detail(), [`GET /rooms/${ID}/chat`]: { messages: [] }, ...routes });
  const user = userEvent.setup();
  renderApp(<RoomPage />, { path: `/rooms/${ID}`, route: "/rooms/:id" });
  return { api, user };
}

/** Nudge the bed one step so there is something to save. */
async function editBed() {
  await screen.findByRole("application");
  fireEvent.pointerDown(planItem("bed-1"), { button: 0, pointerId: 1 });
  fireEvent.keyDown(screen.getByRole("application"), { key: "ArrowLeft" });
  expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
}

async function ask(user: ReturnType<typeof userEvent.setup>, text: string) {
  if (!screen.queryByRole("region", { name: "Assistant" })) await user.click(screen.getByRole("button", { name: "Assistant" }));
  await user.type(screen.getByLabelText("Message"), text);
  await user.click(screen.getByRole("button", { name: "Send" }));
}

describe("room workspace wired to the API", () => {
  beforeEach(() => signIn());

  it("saves with baseVersion and uses the new version next time", async () => {
    let next = 4;
    const { api, user } = open({ [`PUT /rooms/${ID}/layout`]: () => ({ version: next++, warnings: [] }) });
    await editBed();
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Saved")).toBeInTheDocument();
    const first = api.called(`PUT /rooms/${ID}/layout`)[0]!;
    expect(first.body.baseVersion).toBe(3);
    expect(first.body.layout.items.find((i: { id: string }) => i.id === "bed-1").center[0]).toBeLessThan(bedroom.items.find((i) => i.id === "bed-1")!.center[0]);

    await editBed();
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    await waitFor(() => expect(api.called(`PUT /rooms/${ID}/layout`)).toHaveLength(2));
    expect(api.called(`PUT /rooms/${ID}/layout`)[1]!.body.baseVersion).toBe(4);
  });

  it("a save refused with 401 says the session ended, with no Try again", async () => {
    const { user } = open({ [`PUT /rooms/${ID}/layout`]: { status: 401, body: { message: "Unauthorized" } } });
    await editBed();
    await user.click(screen.getByRole("button", { name: "Save" }));
    const toast = (await screen.findByText("Couldn't save the layout")).closest("[data-sonner-toast]")!;
    expect(toast).toHaveTextContent("Your session ended. Sign in again; unsaved changes to a room are kept in this tab.");
    expect(toast.textContent).not.toMatch(/server/i);
    expect(within(toast as HTMLElement).queryByRole("button", { name: "Try again" })).toBeNull();
    // Toasts outlive the render: clear this one so later tests don't see it.
    sonner.dismiss();
    await waitFor(() => expect(screen.queryByText("Couldn't save the layout")).toBeNull());
  });

  it("on a stale save shows the changed-elsewhere dialog; Keep mine re-saves on top", async () => {
    const theirs = moved(bedroom, "desk-1", [2.5, 2.5]);
    const { api, user } = open({
      [`PUT /rooms/${ID}/layout`]: ({ body }) =>
        body.baseVersion === 3
          ? apiError(409, "stale_version", "This room was changed somewhere else.", false, { current: { version: 7, layout: theirs } })
          : { version: 8, warnings: [] },
    });
    await editBed();
    await user.click(screen.getByRole("button", { name: "Save" }));
    const dialog = await screen.findByRole("dialog", { name: "This room changed elsewhere" });
    await user.click(within(dialog).getByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const puts = api.called(`PUT /rooms/${ID}/layout`);
    expect(puts.map((p) => p.body.baseVersion)).toEqual([3, 7]);
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  it("Keep mine leaves the editor saved when the save also pruned a stale dismissal", async () => {
    const theirs = moved(bedroom, "desk-1", [2.5, 2.5]);
    const { api, user } = open({
      [`GET /rooms/${ID}`]: detail({ layout: { ...bedroom, dismissed: [{ key: "no-longer-a-warning", fingerprint: "stale" }] } }),
      [`PUT /rooms/${ID}/layout`]: ({ body }) =>
        body.baseVersion === 3
          ? apiError(409, "stale_version", "This room was changed somewhere else.", false, { current: { version: 7, layout: theirs } })
          : { version: 8, warnings: [] },
    });
    await editBed();
    await user.click(screen.getByRole("button", { name: "Save" }));
    const dialog = await screen.findByRole("dialog", { name: "This room changed elsewhere" });
    await user.click(within(dialog).getByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.called(`PUT /rooms/${ID}/layout`).at(-1)!.body.layout.dismissed).toEqual([]);
    expect(screen.getByText("Saved")).toBeInTheDocument();
    expect(screen.queryByText("Unsaved changes")).toBeNull();
  });

  it("Load the latest replaces the layout with the newer version", async () => {
    const theirs = moved(bedroom, "desk-1", [2.5, 2.5]);
    const { user } = open({
      [`PUT /rooms/${ID}/layout`]: apiError(409, "stale_version", "Changed.", false, { current: { version: 7, layout: theirs } }),
    });
    await editBed();
    const before = planItem("desk-1").getAttribute("transform");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await user.click(await screen.findByRole("button", { name: "Load the latest" }));
    await waitFor(() => expect(planItem("desk-1").getAttribute("transform")).not.toBe(before));
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  it("keeps edits made while a save is in flight (still unsaved afterwards)", async () => {
    let finish: (v: unknown) => void = () => undefined;
    const { api, user } = open({ [`PUT /rooms/${ID}/layout`]: () => new Promise((r) => (finish = r)) });
    await editBed();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.called(`PUT /rooms/${ID}/layout`)).toHaveLength(1));
    // Keep nudging the bed while the PUT is pending.
    fireEvent.keyDown(screen.getByRole("application"), { key: "ArrowLeft" });
    const during = planItem("bed-1").getAttribute("transform");
    finish({ version: 4, warnings: [] });
    expect(await screen.findByText("Unsaved changes")).toBeInTheDocument();
    expect(planItem("bed-1").getAttribute("transform")).toBe(during);
    // The next save sends the newer edit on top of version 4.
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.called(`PUT /rooms/${ID}/layout`)).toHaveLength(2));
    const [first, second] = api.called(`PUT /rooms/${ID}/layout`);
    expect(second!.body.baseVersion).toBe(4);
    const bedX = (c: typeof first) => c!.body.layout.items.find((i: { id: string }) => i.id === "bed-1").center[0] as number;
    expect(bedX(second)).toBeLessThan(bedX(first));
  });

  describe("assistant", () => {
    it("applied: replaces the room and highlights what moved", async () => {
      const after = moved(bedroom, "desk-1", [2.4, 0.6]);
      const { api, user } = open({
        [`POST /rooms/${ID}/chat`]: { kind: "applied", reply: "I moved the desk under the window.", command: {}, messageId: 2, version: 4, layout: after },
      });
      await screen.findByRole("application");
      await ask(user, "move the desk under the window");
      expect(await screen.findByText("I moved the desk under the window.")).toBeInTheDocument();
      expect(api.called(`POST /rooms/${ID}/chat`)[0]!.body).toEqual({ message: "move the desk under the window", baseVersion: 3 });
      expect(planItem("desk-1")).toHaveAttribute("data-highlight", "true");
      expect(screen.getByText("Saved")).toBeInTheDocument();
    });

    it("preview: shows the proposal on the plan and Confirm applies it", async () => {
      const proposal = { ...bedroom, items: bedroom.items.filter((i) => i.id !== "chair-1") };
      const { api, user } = open({
        [`POST /rooms/${ID}/chat`]: { kind: "preview", reply: "I'd remove the desk chair.", command: {}, messageId: 9, baseVersion: 3, proposedLayout: proposal },
        [`POST /rooms/${ID}/chat/confirm`]: { version: 4, layout: proposal },
      });
      await screen.findByRole("application");
      await ask(user, "remove the chair");
      expect(await screen.findByText(/I'd remove the desk chair/)).toBeInTheDocument();
      expect(screen.getByText("Dashed: the suggested change")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Confirm" }));
      await waitFor(() => expect(planItem("chair-1")).toBeNull());
      expect(api.called(`POST /rooms/${ID}/chat/confirm`)[0]!.body).toEqual({ messageId: 9 });
    });

    it("preview: Discard leaves the room alone", async () => {
      const proposal = { ...bedroom, items: [] };
      const { api, user } = open({
        [`POST /rooms/${ID}/chat`]: { kind: "preview", reply: "I'd clear the room.", command: {}, messageId: 9, baseVersion: 3, proposedLayout: proposal },
      });
      await screen.findByRole("application");
      await ask(user, "clear the room");
      await user.click(await screen.findByRole("button", { name: "Discard" }));
      expect(screen.queryByText("Dashed: the suggested change")).toBeNull();
      expect(planItem("chair-1")).not.toBeNull();
      expect(api.called(`POST /rooms/${ID}/chat/confirm`)).toHaveLength(0);
    });

    it("refused lists the reasons; clarify asks back", async () => {
      let turn = 0;
      const { user } = open({
        [`POST /rooms/${ID}/chat`]: () =>
          ++turn === 1
            ? { kind: "refused", reply: "I didn't move the bed.", reasons: ["It would block the door", "It would cover the window"], command: {}, messageId: 3 }
            : { kind: "clarify", reply: "Which chair do you mean?", messageId: 4 },
      });
      await screen.findByRole("application");
      await ask(user, "move the bed to the door");
      expect(await screen.findByText("It would block the door")).toBeInTheDocument();
      expect(screen.getByText("It would cover the window")).toBeInTheDocument();
      await ask(user, "move the chair");
      expect(await screen.findByText("Which chair do you mean?")).toBeInTheDocument();
    });

    it("answer with spots draws ghosts and Place here adds and saves the item", async () => {
      const { api, user } = open({
        [`POST /rooms/${ID}/chat`]: {
          kind: "answer",
          reply: "Yes, it fits in 1 spot.",
          candidates: [{ center: [1.0, 2.6], angle: 0, size: [1.8, 0.9, 0.85] }],
          messageId: 5,
          version: 3,
        },
        [`PUT /rooms/${ID}/layout`]: { version: 4, warnings: [] },
      });
      await screen.findByRole("application");
      await ask(user, "will a 180 x 90 x 85 cm sofa fit?");
      expect(await screen.findByText("Yes, it fits in 1 spot.")).toBeInTheDocument();
      expect(document.querySelector('[data-layer="candidates"]')).not.toBeNull();
      await user.click(screen.getByRole("button", { name: "Place here" }));
      await waitFor(() => expect(api.called(`PUT /rooms/${ID}/layout`)).toHaveLength(1));
      const saved = api.called(`PUT /rooms/${ID}/layout`)[0]!.body.layout as Room;
      expect(saved.items).toHaveLength(bedroom.items.length + 1);
      expect(saved.items.at(-1)).toMatchObject({ type: "sofa", size: [1.8, 0.9, 0.85] });
    });

    it("Place here on an assistant spot with other unsaved edits adds it unsaved instead of saving everything", async () => {
      const { api, user } = open({
        [`POST /rooms/${ID}/chat`]: {
          kind: "answer",
          reply: "Yes, it fits in 1 spot.",
          candidates: [{ center: [1.0, 2.6], angle: 0, size: [1.8, 0.9, 0.85] }],
          messageId: 5,
          version: 3,
        },
        [`PUT /rooms/${ID}/layout`]: { version: 4, warnings: [] },
      });
      await screen.findByRole("application");
      await ask(user, "will a 180 x 90 x 85 cm sofa fit?");
      expect(await screen.findByText("Yes, it fits in 1 spot.")).toBeInTheDocument();
      // An edit made after the answer, still unsaved when the spot is placed.
      await editBed();
      await user.click(screen.getByRole("button", { name: "Place here" }));
      await waitFor(() => expect(document.querySelectorAll('[data-testid="item"]')).toHaveLength(bedroom.items.length + 1));
      await new Promise((r) => setTimeout(r, 50));
      expect(api.called(`PUT /rooms/${ID}/layout`)).toHaveLength(0);
      expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    });

    it("AI unavailable shows a plain retryable message", async () => {
      let down = true;
      const { user } = open({
        [`POST /rooms/${ID}/chat`]: () =>
          down
            ? apiError(503, "ai_unavailable", "The assistant is unavailable right now. Your room wasn't changed; please try again in a minute.", true)
            : { kind: "clarify", reply: "Which desk?", messageId: 4 },
      });
      await screen.findByRole("application");
      await ask(user, "move the desk");
      expect(await screen.findByText(/assistant is unavailable right now/)).toBeInTheDocument();
      down = false;
      await user.click(screen.getByRole("button", { name: "Try again" }));
      expect(await screen.findByText("Which desk?")).toBeInTheDocument();
    });

    it("confirming a preview with unsaved edits: Save my edits, then ask again re-sends the request on the saved version", async () => {
      const proposal = { ...bedroom, items: bedroom.items.filter((i) => i.id !== "chair-1") };
      let turn = 0;
      const { api, user } = open({
        [`POST /rooms/${ID}/chat`]: () =>
          ++turn === 1
            ? { kind: "preview", reply: "I'd remove the desk chair.", command: {}, messageId: 9, baseVersion: 3, proposedLayout: proposal }
            : { kind: "preview", reply: "Planned again: I'd remove the desk chair.", command: {}, messageId: 10, baseVersion: 4, proposedLayout: proposal },
        [`PUT /rooms/${ID}/layout`]: { version: 4, warnings: [] },
        [`POST /rooms/${ID}/chat/confirm`]: { version: 5, layout: proposal },
      });
      await screen.findByRole("application");
      await ask(user, "remove the chair");
      await screen.findByText(/I'd remove the desk chair/);
      await editBed();
      const edited = planItem("bed-1").getAttribute("transform");
      await user.click(screen.getByRole("button", { name: "Confirm" }));
      expect(await screen.findByText(/made for your last saved layout/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Discard my edits and apply" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
      expect(api.called(`POST /rooms/${ID}/chat/confirm`)).toHaveLength(0);
      await user.click(screen.getByRole("button", { name: "Save my edits, then ask again" }));
      expect(await screen.findByText(/Planned again/)).toBeInTheDocument();
      expect(api.called(`PUT /rooms/${ID}/layout`)).toHaveLength(1);
      // The old preview (planned on version 3) is never confirmed; the same request goes out on version 4.
      expect(api.called(`POST /rooms/${ID}/chat/confirm`)).toHaveLength(0);
      expect(api.called(`POST /rooms/${ID}/chat`).map((c) => c.body)).toEqual([
        { message: "remove the chair", baseVersion: 3 },
        { message: "remove the chair", baseVersion: 4 },
      ]);
      expect(screen.getByText("Replaced — asked again")).toBeInTheDocument();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(planItem("bed-1").getAttribute("transform")).toBe(edited);
      // The new preview applies normally.
      await user.click(screen.getByRole("button", { name: "Confirm" }));
      await waitFor(() => expect(planItem("chair-1")).toBeNull());
      expect(api.called(`POST /rooms/${ID}/chat/confirm`).map((c) => c.body)).toEqual([{ messageId: 10 }]);
    });

    it("confirming a preview with unsaved edits: Discard my edits and apply drops them and applies the preview", async () => {
      const proposal = { ...bedroom, items: bedroom.items.filter((i) => i.id !== "chair-1") };
      const { api, user } = open({
        [`POST /rooms/${ID}/chat`]: { kind: "preview", reply: "I'd remove the desk chair.", command: {}, messageId: 9, baseVersion: 3, proposedLayout: proposal },
        [`POST /rooms/${ID}/chat/confirm`]: { version: 4, layout: proposal },
      });
      await screen.findByRole("application");
      const original = planItem("bed-1").getAttribute("transform");
      await ask(user, "remove the chair");
      await screen.findByText(/I'd remove the desk chair/);
      await editBed();
      expect(planItem("bed-1").getAttribute("transform")).not.toBe(original);
      await user.click(screen.getByRole("button", { name: "Confirm" }));
      await user.click(await screen.findByRole("button", { name: "Discard my edits and apply" }));
      await waitFor(() => expect(planItem("chair-1")).toBeNull());
      expect(api.called(`POST /rooms/${ID}/chat/confirm`).map((c) => c.body)).toEqual([{ messageId: 9 }]);
      expect(api.called(`PUT /rooms/${ID}/layout`)).toHaveLength(0);
      expect(planItem("bed-1").getAttribute("transform")).toBe(original);
      expect(screen.getByText("Saved")).toBeInTheDocument();
      expect(screen.queryByText(/reload to see it/)).toBeNull();
    });

    it("confirming a preview with unsaved edits: Cancel keeps the edits and applies nothing", async () => {
      const proposal = { ...bedroom, items: bedroom.items.filter((i) => i.id !== "chair-1") };
      const { api, user } = open({
        [`POST /rooms/${ID}/chat`]: { kind: "preview", reply: "I'd remove the desk chair.", command: {}, messageId: 9, baseVersion: 3, proposedLayout: proposal },
      });
      await screen.findByRole("application");
      await ask(user, "remove the chair");
      await screen.findByText(/I'd remove the desk chair/);
      await editBed();
      const edited = planItem("bed-1").getAttribute("transform");
      await user.click(screen.getByRole("button", { name: "Confirm" }));
      await user.click(await screen.findByRole("button", { name: "Cancel" }));
      expect(screen.queryByText(/made for your last saved layout/)).toBeNull();
      expect(api.called(`POST /rooms/${ID}/chat/confirm`)).toHaveLength(0);
      expect(api.called(`PUT /rooms/${ID}/layout`)).toHaveLength(0);
      expect(planItem("bed-1").getAttribute("transform")).toBe(edited);
      expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    });

    it("an applied reply that lands after the user started editing doesn't wipe the edits", async () => {
      const after = moved(bedroom, "desk-1", [2.4, 0.6]);
      let reply: (v: unknown) => void = () => undefined;
      const { api, user } = open({ [`POST /rooms/${ID}/chat`]: () => new Promise((r) => (reply = r)) });
      await screen.findByRole("application");
      const desk = planItem("desk-1").getAttribute("transform");
      await ask(user, "move the desk under the window");
      await waitFor(() => expect(api.called(`POST /rooms/${ID}/chat`)).toHaveLength(1));
      await editBed();
      const edited = planItem("bed-1").getAttribute("transform");
      reply({ kind: "applied", reply: "I moved the desk under the window.", command: {}, messageId: 2, version: 4, layout: after });
      expect(await screen.findByText(/The assistant changed the room — reload to see it/)).toBeInTheDocument();
      expect(planItem("bed-1").getAttribute("transform")).toBe(edited);
      expect(planItem("desk-1").getAttribute("transform")).toBe(desk);
      expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Reload" }));
      await waitFor(() => expect(planItem("desk-1").getAttribute("transform")).not.toBe(desk));
      expect(screen.getByText("Saved")).toBeInTheDocument();
      expect(screen.queryByText(/reload to see it/)).toBeNull();
    });

    it("asks to save unsaved edits before chatting", async () => {
      const { api, user } = open({
        [`PUT /rooms/${ID}/layout`]: { version: 4, warnings: [] },
        [`POST /rooms/${ID}/chat`]: { kind: "clarify", reply: "Which desk?", messageId: 4 },
      });
      await editBed();
      await ask(user, "move the desk");
      expect(await screen.findByText(/You have unsaved changes/)).toBeInTheDocument();
      expect(api.called(`POST /rooms/${ID}/chat`)).toHaveLength(0);
      await user.click(screen.getByRole("button", { name: "Save and send" }));
      expect(await screen.findByText("Which desk?")).toBeInTheDocument();
      expect(api.called(`POST /rooms/${ID}/chat`)[0]!.body.baseVersion).toBe(4);
    });
  });

  describe("assistant: background turns", () => {
    beforeEach(() => {
      lookupPolling.everyMs = 20;
    });
    afterEach(() => {
      lookupPolling.everyMs = 2000;
    });

    it("202: shows Thinking… and polls the turn until it is filled in, then applies it", async () => {
      const after = moved(bedroom, "desk-1", [2.4, 0.6]);
      let done = false;
      const { api, user } = open({
        [`POST /rooms/${ID}/chat`]: { status: 202, body: { turnId: 12, state: "running" } },
        [`GET /rooms/${ID}/chat/12`]: () =>
          done
            ? { turnId: 12, state: "done", reply: { kind: "applied", reply: "I moved the desk under the window.", command: {}, messageId: 12, version: 4, layout: after } }
            : { turnId: 12, state: "running" },
      });
      await screen.findByRole("application");
      await ask(user, "move the desk under the window");
      expect(await screen.findByText("Thinking…")).toBeInTheDocument();
      await waitFor(() => expect(api.called(`GET /rooms/${ID}/chat/12`).length).toBeGreaterThanOrEqual(2));
      expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
      done = true;
      expect(await screen.findByText("I moved the desk under the window.")).toBeInTheDocument();
      expect(screen.queryByText("Thinking…")).toBeNull();
      expect(planItem("desk-1")).toHaveAttribute("data-highlight", "true");
    });

    it("a turn that found the room changed says so, offers the reload and Try again", async () => {
      const theirs = moved(bedroom, "desk-1", [2.5, 2.5]);
      const reply = "The room changed while I was thinking, so I didn't change anything. Please try again.";
      open({
        [`POST /rooms/${ID}/chat`]: { status: 202, body: { turnId: 13, state: "running" } },
        [`GET /rooms/${ID}/chat/13`]: { turnId: 13, state: "done", reply: { kind: "error", reply, messageId: 13, code: "stale_version", retryable: true, current: { version: 5, layout: theirs } } },
      });
      const user = userEvent.setup();
      await screen.findByRole("application");
      await ask(user, "move the desk");
      expect(await screen.findByText(reply)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
      expect(await screen.findByRole("dialog", { name: "This room changed elsewhere" })).toBeInTheDocument();
    });

    it("a turn still running after a reload is followed to its outcome", async () => {
      signIn();
      mockApi({
        [`GET /rooms/${ID}`]: detail(),
        [`GET /rooms/${ID}/chat`]: {
          messages: [
            { id: 1, role: "user", text: "which chair?", command: null, result: null, baseVersion: 3, appliedVersion: null, proposedLayout: null, confirmed: null, createdAt: "2026-11-26T10:00:00Z" },
            { id: 2, role: "assistant", text: "Thinking…", command: null, result: "running", baseVersion: 3, appliedVersion: null, proposedLayout: null, confirmed: null, createdAt: "2026-11-26T10:00:00Z" },
          ],
        },
        [`GET /rooms/${ID}/chat/2`]: { turnId: 2, state: "done", reply: { kind: "clarify", reply: "Which chair do you mean?", messageId: 2 } },
      });
      const user = userEvent.setup();
      renderApp(<RoomPage />, { path: `/rooms/${ID}`, route: "/rooms/:id" });
      await screen.findByRole("application");
      await user.click(screen.getByRole("button", { name: "Assistant" }));
      expect(await screen.findByText("Which chair do you mean?")).toBeInTheDocument();
    });

    it("a failed poll request (503) doesn't end the wait: polling goes on until the turn is done", async () => {
      let calls = 0;
      const { user } = open({
        [`POST /rooms/${ID}/chat`]: { status: 202, body: { turnId: 15, state: "running" } },
        [`GET /rooms/${ID}/chat/15`]: () =>
          ++calls === 1
            ? apiError(503, "db_unavailable", "Busy.", true)
            : { turnId: 15, state: "done", reply: { kind: "clarify", reply: "Which desk?", messageId: 15 } },
      });
      await screen.findByRole("application");
      await ask(user, "move the desk");
      expect(await screen.findByText("Which desk?")).toBeInTheDocument();
      expect(screen.queryByText("Busy.")).toBeNull();
    });

    it("a preview finished after a reload gets Confirm and Discard", async () => {
      const proposal = { ...bedroom, items: bedroom.items.slice(1) };
      signIn();
      mockApi({
        [`GET /rooms/${ID}`]: detail(),
        [`GET /rooms/${ID}/chat`]: {
          messages: [
            { id: 1, role: "user", text: "remove the chair", command: null, result: null, baseVersion: 3, appliedVersion: null, proposedLayout: null, confirmed: null, createdAt: "2026-11-26T10:00:00Z" },
            { id: 2, role: "assistant", text: "Thinking…", command: null, result: "running", baseVersion: 3, appliedVersion: null, proposedLayout: null, confirmed: null, createdAt: "2026-11-26T10:00:00Z" },
          ],
        },
        [`GET /rooms/${ID}/chat/2`]: { turnId: 2, state: "done", reply: { kind: "preview", reply: "Remove the chair?", command: {}, messageId: 2, baseVersion: 3, proposedLayout: proposal } },
      });
      const user = userEvent.setup();
      renderApp(<RoomPage />, { path: `/rooms/${ID}`, route: "/rooms/:id" });
      await screen.findByRole("application");
      await user.click(screen.getByRole("button", { name: "Assistant" }));
      expect(await screen.findByRole("button", { name: "Confirm" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Discard" })).toBeInTheDocument();
      expect(screen.queryByText("Thinking…")).toBeNull();
    });

    it("a product link inside a chat message follows its lookup", async () => {
      const URL_ = "https://www.ikea.com/us/en/p/lack-side-table-white-30449908/";
      open({
        [`POST /rooms/${ID}/chat`]: { status: 202, body: { turnId: 14, state: "running", lookup: { lookupId: "C2", step: "page", url: URL_ } } },
        [`GET /rooms/${ID}/product/C2`]: { lookupId: "C2", state: "failed", step: "page", result: { ok: false, code: "needs_typed_size", reason: "Blocked.", canPaste: true } },
      });
      const user = userEvent.setup();
      await screen.findByRole("application");
      await ask(user, URL_);
      expect(await screen.findByText("Blocked.")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Type the size" })).toBeInTheDocument();
    });
  });

  describe("assistant: product links", () => {
    const URL_ = "https://www.ikea.com/us/en/p/lack-side-table-white-30449908/";
    const LACK = { ok: true, name: "LACK Side table", size: [0.55, 0.55, 0.45], sourceUnits: "cm", variant: null, via: "page" };
    const lookupReply = { kind: "lookup", reply: "Reading that product…", lookupId: "C1", step: "page", url: URL_, messageId: 7 };
    beforeEach(() => {
      lookupPolling.everyMs = 20;
    });
    afterEach(() => {
      lookupPolling.everyMs = 2000;
    });

    it("the bubble follows the lookup (page → search → found), then shows the fit from POST /fit with Place here", async () => {
      let phase: "page" | "search" | "done" = "page";
      const { api, user } = open({
        [`POST /rooms/${ID}/chat`]: lookupReply,
        [`GET /rooms/${ID}/product/C1`]: () =>
          phase === "done" ? { lookupId: "C1", state: "done", step: "search", result: { ...LACK, via: "search" } } : { lookupId: "C1", state: "running", step: phase },
        [`POST /rooms/${ID}/fit`]: {
          version: 3,
          spots: [{ center: [1.0, 2.6], angle: 0, size: [0.55, 0.55, 0.45], score: 1, notes: ["By the window"], wallIds: [], uncertain: null }],
          failed: [],
          uncertain: null,
        },
        [`PUT /rooms/${ID}/layout`]: { version: 4, warnings: [] },
      });
      await screen.findByRole("application");
      await ask(user, `will this fit? ${URL_}`);
      expect(await screen.findByText("Reading the product page…")).toBeInTheDocument();
      phase = "search";
      expect(await screen.findByText("Searching the web for the size…")).toBeInTheDocument();
      phase = "done";
      expect(await screen.findByText(/^LACK Side table: 1′ 10″ × 1′ 10″ × 1′ 6″ It fits in 1 spot/)).toBeInTheDocument();
      expect(screen.getByTestId("bubble-badge")).toHaveTextContent("Found by web search — check the sizes");
      expect(api.called(`POST /rooms/${ID}/fit`)[0]!.body).toEqual({ width: 0.55, depth: 0.55, height: 0.45, units: "ft" });
      expect(document.querySelector('[data-layer="candidates"]')).not.toBeNull();
      await user.click(screen.getByRole("button", { name: "Place here" }));
      await waitFor(() => expect(api.called(`PUT /rooms/${ID}/layout`)).toHaveLength(1));
      const saved = api.called(`PUT /rooms/${ID}/layout`)[0]!.body.layout as Room;
      expect(saved.items.at(-1)).toMatchObject({ name: "LACK Side table", size: [0.55, 0.55, 0.45] });
    });

    it("a failed lookup says why and offers Paste details (opens the panel's paste box with the link) and Type the size", async () => {
      const reason = "IKEA blocks automatic reading. Paste the product details or type the size.";
      const { user } = open({
        [`POST /rooms/${ID}/chat`]: lookupReply,
        [`GET /rooms/${ID}/product/C1`]: { lookupId: "C1", state: "failed", step: "page", result: { ok: false, code: "needs_typed_size", reason, canPaste: true } },
      });
      await screen.findByRole("application");
      await ask(user, URL_);
      expect(await screen.findByText(reason)).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Paste details" }));
      const panel = await screen.findByRole("complementary", { name: "Will it fit" });
      expect(within(panel).getByLabelText("Paste a product link")).toHaveValue(URL_);
      await waitFor(() => expect(within(panel).getByLabelText("Paste the product details")).toHaveFocus());
      expect(within(panel).getByText(reason)).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Type the size" }));
      await waitFor(() => expect(within(panel).getByLabelText("Width")).toHaveFocus());
    });

    it("a turn still waiting after a reload follows its lookup to the outcome", async () => {
      signIn();
      mockApi({
        [`GET /rooms/${ID}`]: detail(),
        [`GET /rooms/${ID}/chat`]: {
          messages: [
            { id: 1, role: "user", text: URL_, command: null, result: null, baseVersion: 3, appliedVersion: null, proposedLayout: null, confirmed: null, createdAt: "2026-11-26T10:00:00Z" },
            {
              id: 2,
              role: "assistant",
              text: "Reading that product…",
              command: { command: "product_lookup", lookupId: "H1" },
              result: "lookup",
              baseVersion: 3,
              appliedVersion: null,
              proposedLayout: null,
              confirmed: null,
              createdAt: "2026-11-26T10:00:00Z",
            },
          ],
        },
        [`GET /rooms/${ID}/product/H1`]: { lookupId: "H1", state: "done", step: "page", result: LACK },
      });
      const user = userEvent.setup();
      renderApp(<RoomPage />, { path: `/rooms/${ID}`, route: "/rooms/:id" });
      await screen.findByRole("application");
      await user.click(screen.getByRole("button", { name: "Assistant" }));
      expect(await screen.findByText("LACK Side table: 1′ 10″ × 1′ 10″ × 1′ 6″")).toBeInTheDocument();
      expect(screen.getByTestId("bubble-badge")).toHaveTextContent("From the product page");
    });
  });

  describe("will it fit: product link", () => {
    const openFit = async (user: ReturnType<typeof userEvent.setup>) => {
      await screen.findByRole("application");
      await user.click(screen.getByRole("button", { name: "Will it fit?" }));
      return screen.getByRole("complementary", { name: "Will it fit" });
    };
    const MALM = { ok: true, name: "MALM Desk", size: [1.4, 0.65, 0.73], sourceUnits: "cm", variant: "White", via: "page" };
    /** GET replies for one lookup, in order; the last one repeats. */
    const lookup = (...replies: object[]) => () => (replies.length > 1 ? replies.shift() : replies[0]);

    beforeEach(() => {
      lookupPolling.everyMs = 20;
    });
    afterEach(() => {
      lookupPolling.everyMs = 2000;
    });

    it("polls the background lookup with a progress line, shows the size for confirmation, then fills the typed fields", async () => {
      const { api, user } = open({
        [`POST /rooms/${ID}/product`]: { status: 202, body: { lookupId: "L1", state: "running", step: "page" } },
        [`GET /rooms/${ID}/product/L1`]: lookup({ lookupId: "L1", state: "running", step: "page" }, { lookupId: "L1", state: "done", step: "page", result: MALM }),
      });
      const panel = await openFit(user);
      await user.type(within(panel).getByLabelText("Paste a product link"), "https://www.ikea.com/us/en/p/malm-desk");
      await user.click(within(panel).getByRole("button", { name: "Read size" }));
      expect(await within(panel).findByText("Reading the product page…")).toBeInTheDocument();
      const found = await within(panel).findByRole("status", { name: "Product size" });
      expect(within(found).getByText("MALM Desk")).toBeInTheDocument();
      expect(within(found).getByText("Variant: White")).toBeInTheDocument();
      expect(within(found).getByText(/From the product page, in cm/)).toBeInTheDocument();
      expect(within(found).queryByText(/web search/)).toBeNull();
      expect(api.called(`POST /rooms/${ID}/product`)[0]!.body).toEqual({ url: "https://www.ikea.com/us/en/p/malm-desk" });
      expect(api.called(`GET /rooms/${ID}/product/L1`)).toHaveLength(2);
      await user.click(within(panel).getByRole("button", { name: "Use these sizes" }));
      expect(within(panel).getByLabelText("Width")).toHaveValue("4′ 7″");
      expect(within(panel).getByLabelText("Name")).toHaveValue("MALM Desk");
    });

    it("a new lookup clears the previous product's sizes and spots, and a lookup without a size leaves them clear", async () => {
      const { user } = open({
        [`POST /rooms/${ID}/product`]: ({ body }) =>
          body.url.includes("malm")
            ? { state: "done", result: MALM }
            : { state: "failed", result: { ok: false, code: "needs_typed_size", reason: "This store isn't supported yet — type the size instead." } },
      });
      const panel = await openFit(user);
      const link = within(panel).getByLabelText("Paste a product link");
      await user.type(link, "https://www.ikea.com/us/en/p/malm-desk");
      await user.click(within(panel).getByRole("button", { name: "Read size" }));
      await user.click(await within(panel).findByRole("button", { name: "Use these sizes" }));
      await user.click(within(panel).getByRole("button", { name: "Find spots" }));
      // "Fit results" is a region with spots, a status when nothing fits.
      expect(await within(panel).findByLabelText("Fit results")).toBeInTheDocument();

      await user.clear(link);
      await user.type(link, "https://example.com/sofa");
      await user.click(within(panel).getByRole("button", { name: "Read size" }));
      expect(await within(panel).findByText("This store isn't supported yet — type the size instead.")).toBeInTheDocument();
      expect(within(panel).queryByLabelText("Fit results")).toBeNull();
      for (const field of ["Name", "Width", "Depth", "Height"]) expect(within(panel).getByLabelText(field)).toHaveValue("");
    });

    it("needs_typed_size explains and focuses the typed fields", async () => {
      const { user } = open({
        [`POST /rooms/${ID}/product`]: { state: "failed", result: { ok: false, code: "needs_typed_size", reason: "This store isn't supported yet — type the size instead." } },
      });
      const panel = await openFit(user);
      await user.type(within(panel).getByLabelText("Paste a product link"), "https://example.com/sofa");
      await user.click(within(panel).getByRole("button", { name: "Read size" }));
      expect(await within(panel).findByText("This store isn't supported yet — type the size instead.")).toBeInTheDocument();
      await waitFor(() => expect(within(panel).getByLabelText("Width")).toHaveFocus());
      expect(within(panel).queryByLabelText("Paste the product details")).toBeNull();
    });

    it("a search-first store says it is searching; a size found by web search is marked for checking", async () => {
      const { user } = open({
        [`POST /rooms/${ID}/product`]: { status: 202, body: { lookupId: "L2", state: "running", step: "search" } },
        [`GET /rooms/${ID}/product/L2`]: lookup(
          { lookupId: "L2", state: "running", step: "search" },
          { lookupId: "L2", state: "done", step: "search", result: { ok: true, name: "Sauder Bookcase", size: [0.896, 0.336, 1.112], sourceUnits: "in", variant: null, via: "search" } },
        ),
      });
      const panel = await openFit(user);
      await user.type(within(panel).getByLabelText("Paste a product link"), "https://www.amazon.com/dp/B004G7PK9O");
      await user.click(within(panel).getByRole("button", { name: "Read size" }));
      expect(await within(panel).findByText("Searching the web for the size…")).toBeInTheDocument();
      const found = await within(panel).findByRole("status", { name: "Product size" });
      expect(within(found).getByText("Found by web search — check the sizes before using them.")).toBeInTheDocument();
      expect(within(found).queryByText(/From the product page/)).toBeNull();
    });

    it("a blocked page opens the paste box; pasted details are read and confirmed", async () => {
      const reason = "Amazon blocks automatic reading and a web search didn't find the size. Paste the product details or type the size.";
      const { api, user } = open({
        [`POST /rooms/${ID}/product`]: ({ body }) =>
          body.url
            ? { status: 202, body: { lookupId: "L3", state: "running", step: "search" } }
            : { state: "done", result: { ok: true, name: "FLEXISPOT Desk", size: [1.219, 0.61, 0.737], sourceUnits: "in", variant: null, via: "paste" } },
        [`GET /rooms/${ID}/product/L3`]: { lookupId: "L3", state: "failed", step: "search", result: { ok: false, code: "needs_typed_size", reason, canPaste: true } },
      });
      const panel = await openFit(user);
      await user.type(within(panel).getByLabelText("Paste a product link"), "https://www.amazon.com/dp/B08BJ2QRM9");
      await user.click(within(panel).getByRole("button", { name: "Read size" }));
      expect(await within(panel).findByText(reason)).toBeInTheDocument();
      const box = within(panel).getByLabelText("Paste the product details");
      await waitFor(() => expect(box).toHaveFocus());
      await user.type(box, 'FLEXISPOT Desk{enter}24"D x 48"W x 29"H');
      await user.click(within(panel).getByRole("button", { name: "Read details" }));
      const found = await within(panel).findByRole("status", { name: "Product size" });
      expect(within(found).getByText(/From the text you pasted, in in/)).toBeInTheDocument();
      expect(api.called(`POST /rooms/${ID}/product`)[1]!.body).toEqual({ text: 'FLEXISPOT Desk\n24"D x 48"W x 29"H' });
      expect(within(panel).queryByLabelText("Paste the product details")).toBeNull();
      await user.click(within(panel).getByRole("button", { name: "Use these sizes" }));
      expect(within(panel).getByLabelText("Width")).toHaveValue("4′ 0″");
    });

    it("“Paste details instead” opens the box without a link; a failed paste focuses the typed size", async () => {
      const { api, user } = open({
        [`POST /rooms/${ID}/product`]: { status: 202, body: { lookupId: "L4", state: "running", step: "text" } },
        [`GET /rooms/${ID}/product/L4`]: { lookupId: "L4", state: "failed", step: "text", result: { ok: false, code: "needs_typed_size", reason: "We couldn't find a size in that text — type it instead." } },
      });
      const panel = await openFit(user);
      expect(within(panel).queryByLabelText("Paste the product details")).toBeNull();
      await user.click(within(panel).getByRole("button", { name: "Paste details instead" }));
      const box = within(panel).getByLabelText("Paste the product details");
      await waitFor(() => expect(box).toHaveFocus());
      await user.type(box, "A lovely desk");
      await user.click(within(panel).getByRole("button", { name: "Read details" }));
      expect(await within(panel).findByText("We couldn't find a size in that text — type it instead.")).toBeInTheDocument();
      await waitFor(() => expect(within(panel).getByLabelText("Width")).toHaveFocus());
      expect(api.called(`POST /rooms/${ID}/product`)[0]!.body).toEqual({ text: "A lovely desk" });
      await user.click(within(panel).getByRole("button", { name: "Cancel" }));
      expect(within(panel).queryByLabelText("Paste the product details")).toBeNull();
    });

    it("Stop ends the polling; closing the panel while reading stops it too", async () => {
      const { api, user } = open({
        [`POST /rooms/${ID}/product`]: { status: 202, body: { lookupId: "L5", state: "running", step: "page" } },
        [`GET /rooms/${ID}/product/L5`]: { lookupId: "L5", state: "running", step: "page" },
      });
      const gets = () => api.called(`GET /rooms/${ID}/product/L5`).length;
      const pause = () => new Promise((r) => setTimeout(r, 120));
      let panel = await openFit(user);
      await user.type(within(panel).getByLabelText("Paste a product link"), "https://www.ikea.com/us/en/p/malm-desk");
      await user.click(within(panel).getByRole("button", { name: "Read size" }));
      await waitFor(() => expect(gets()).toBeGreaterThan(1));
      await user.click(within(panel).getByRole("button", { name: "Stop" }));
      expect(within(panel).queryByText("Reading the product page…")).toBeNull();
      expect(within(panel).getByRole("button", { name: "Read size" })).toBeEnabled();
      let before = gets();
      await pause();
      expect(gets()).toBe(before);

      await user.click(within(panel).getByRole("button", { name: "Read size" }));
      await waitFor(() => expect(gets()).toBeGreaterThan(before + 1));
      await user.click(screen.getByRole("button", { name: "Close will it fit" }));
      before = gets();
      await pause();
      expect(gets()).toBe(before);
      panel = await openFit(user);
      expect(within(panel).queryByText("Reading the product page…")).toBeNull();
    });
  });

  it("share: turning it on shows a /s/ link, turning it off revokes it", async () => {
    const code = "AbCdEfGhIjKlMnOpQrStUvWx";
    const { api, user } = open({
      [`POST /rooms/${ID}/share`]: { shareEnabled: true, shareCode: code, shareUrl: `http://localhost:5173/s/${code}` },
      [`DELETE /rooms/${ID}/share`]: { shareEnabled: false, shareCode: null, shareUrl: null },
    });
    await screen.findByRole("application");
    await user.click(screen.getByRole("button", { name: "Share" }));
    const dialog = screen.getByRole("dialog", { name: "Share this room" });
    const toggle = within(dialog).getByRole("switch", { name: "Share with a link" });
    expect(toggle).not.toBeChecked();
    await user.click(toggle);
    expect(await within(dialog).findByLabelText("Share link")).toHaveValue(`${window.location.origin}/s/${code}`);
    expect(api.called(`POST /rooms/${ID}/share`)).toHaveLength(1);
    await user.click(toggle);
    await waitFor(() => expect(within(dialog).queryByLabelText("Share link")).toBeNull());
    expect(api.called(`DELETE /rooms/${ID}/share`)).toHaveLength(1);
    expect(within(dialog).getByText(/stops the link working/)).toBeInTheDocument();
  });

  it("history lists versions; Compare overlays one and Restore saves it as the newest", async () => {
    const v1 = moved(bedroom, "desk-1", [2.5, 2.5]);
    const { api, user } = open({
      [`GET /rooms/${ID}/versions`]: {
        versions: [
          { version: 3, source: "chat", restoredFrom: null, createdAt: "2026-11-25T12:00:00Z" },
          { version: 2, source: "user", restoredFrom: null, createdAt: "2026-11-25T11:00:00Z" },
          { version: 1, source: "scan", restoredFrom: null, createdAt: "2026-11-25T10:00:00Z" },
        ],
      },
      [`GET /rooms/${ID}/versions/1`]: { version: 1, source: "scan", restoredFrom: null, createdAt: "", layout: v1 },
      [`PUT /rooms/${ID}/layout`]: { version: 4, warnings: [] },
    });
    await screen.findByRole("application");
    await user.click(screen.getByRole("button", { name: "History" }));
    const list = await screen.findByRole("list", { name: "Versions" });
    expect(within(list).getByText("Changed by the assistant")).toBeInTheDocument();
    expect(within(list).getByText("From the scan")).toBeInTheDocument();
    await user.click(within(list).getByRole("button", { name: "Compare with version 1" }));
    expect(await screen.findByText("Dashed: version 1")).toBeInTheDocument();
    await user.click(within(list).getByRole("button", { name: "Restore version 1" }));
    await waitFor(() => expect(api.called(`PUT /rooms/${ID}/layout`)).toHaveLength(1));
    expect(api.called(`PUT /rooms/${ID}/layout`)[0]!.body).toMatchObject({ baseVersion: 3, layout: v1 });
  });

  it("a failed scan shows the step and message, and Retry asks for a fresh attempt", async () => {
    const failed = detail({
      room: { ...detail().room, status: "failed" },
      layout: null,
      version: null,
      scan: {
        id: "s1",
        steps: ["frames", "3d", "walls", "furniture", "review", "cleanup", "done"],
        attempt: {
          id: "a1",
          state: "failed",
          step: "frames",
          mode: "rerun",
          paid: true,
          error: { code: "worker_not_configured", message: "The scan worker isn't set up.", retryable: true, step: "frames" },
          reviewSkipped: false,
          createdAt: "",
          updatedAt: "",
        },
        failure: "Scan failed at reading the video: The scan worker isn't set up.",
        canRetry: true,
      },
    });
    const keys: string[] = [];
    const { api, user } = open({
      [`GET /rooms/${ID}`]: failed,
      [`POST /rooms/${ID}/scan`]: ({ body }) => {
        keys.push(body.idempotencyKey);
        return { status: 202, body: { attempt: { id: "a2" }, room: { id: ID, status: "scanning" } } };
      },
    });
    expect(await screen.findByText("Scan failed at reading the video: The scan worker isn't set up.")).toBeInTheDocument();
    expect(document.querySelector('[data-step="frames"]')).toHaveAttribute("data-state", "failed");
    await user.click(screen.getByRole("button", { name: "Retry scan" }));
    await waitFor(() => expect(api.called(`POST /rooms/${ID}/scan`)).toHaveLength(1));
    await user.click(screen.getByRole("button", { name: "Retry scan" }));
    await waitFor(() => expect(keys).toHaveLength(2));
    expect(keys[0]).not.toBe(keys[1]);
  });
});
