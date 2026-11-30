import { describe, expect, it, vi } from "vitest";
import { useRef } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SAMPLE_ROOMS } from "../../dev/sampleRooms";
import { mockApi, signIn } from "../../test/api";
import type { WorkspaceHandle } from "../workspace/RoomWorkspace";
import { useRoomChat } from "./useRoomChat";

const ID = "77777777-7777-4777-8777-777777777777";
const room = SAMPLE_ROOMS[0]!.room;

function Harness({ handle, getVersion }: { handle: WorkspaceHandle; getVersion: () => number }) {
  const ref = useRef<WorkspaceHandle | null>(handle);
  const chat = useRoomChat({
    roomId: ID,
    units: "metric",
    handle: ref,
    getVersion,
    onApplied: vi.fn(),
    onPreview: vi.fn(),
    onCandidates: vi.fn(),
    onStale: vi.fn(),
    onProductFallback: vi.fn(),
  });
  return (
    <>
      <button onClick={() => chat.send?.("move the desk")}>Ask</button>
      {chat.notice}
      {chat.bubbles.map((b) => (
        <p key={b.id}>{b.text}</p>
      ))}
    </>
  );
}

describe("useRoomChat", () => {
  it("Save and send sends right after the save, with the version it made, in one click", async () => {
    signIn();
    const api = mockApi({
      [`GET /rooms/${ID}/chat`]: { messages: [] },
      [`POST /rooms/${ID}/chat`]: { kind: "clarify", reply: "Which desk?", messageId: 4 },
    });
    let version = 3;
    // The editor hasn't re-rendered yet when save() resolves, so dirty() still says true.
    const handle: WorkspaceHandle = {
      room: () => room,
      dirty: () => true,
      load: vi.fn(),
      edit: vi.fn(),
      revert: vi.fn(),
      markSaved: vi.fn(),
      addItem: vi.fn(),
      highlight: vi.fn(),
      openFit: vi.fn(),
      save: vi.fn(async () => {
        version = 4;
        return true;
      }),
    };
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Harness handle={handle} getVersion={() => version} />
      </QueryClientProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Ask" }));
    await user.click(await screen.findByRole("button", { name: "Save and send" }));
    expect(await screen.findByText("Which desk?")).toBeInTheDocument();
    expect(handle.save).toHaveBeenCalledTimes(1);
    expect(api.called(`POST /rooms/${ID}/chat`)).toHaveLength(1);
    expect(api.called(`POST /rooms/${ID}/chat`)[0]!.body).toEqual({ message: "move the desk", baseVersion: 4 });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save and send" })).toBeNull());
  });

  it("a failed save keeps the prompt and sends nothing", async () => {
    signIn();
    const api = mockApi({ [`GET /rooms/${ID}/chat`]: { messages: [] } });
    const handle: WorkspaceHandle = {
      room: () => room,
      dirty: () => true,
      load: vi.fn(),
      edit: vi.fn(),
      revert: vi.fn(),
      markSaved: vi.fn(),
      addItem: vi.fn(),
      highlight: vi.fn(),
      openFit: vi.fn(),
      save: vi.fn(async () => false),
    };
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Harness handle={handle} getVersion={() => 3} />
      </QueryClientProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Ask" }));
    await user.click(await screen.findByRole("button", { name: "Save and send" }));
    await waitFor(() => expect(handle.save).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "Save and send" })).toBeInTheDocument();
    expect(api.called(`POST /rooms/${ID}/chat`)).toHaveLength(0);
  });
});
