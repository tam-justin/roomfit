import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { apiError, mockApi, renderApp, signIn } from "../../test/api";
import { UploadPage } from "./UploadPage";

const durations = vi.hoisted(() => ({ seconds: 60 as number | null }));
vi.mock("../../data/upload", async (orig) => ({
  ...(await orig<typeof import("../../data/upload")>()),
  readVideoDuration: vi.fn(async () => durations.seconds),
}));

const ROOM_ID = "55555555-5555-4555-8555-555555555555";

/** XMLHttpRequest stand-in: records the form and plays upload progress, then 204 with an ETag. */
class FakeXhr {
  static last: FakeXhr | null = null;
  static status = 204;
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  status = 0;
  responseText = "";
  url = "";
  form: FormData | null = null;
  open(_m: string, url: string) {
    this.url = url;
  }
  getResponseHeader(name: string) {
    return name.toLowerCase() === "etag" ? '"etag-1"' : null;
  }
  send(form: FormData) {
    this.form = form;
    FakeXhr.last = this;
  }
  /** Drive the upload from the test. */
  progress(loaded: number, total: number) {
    this.upload.onprogress?.({ lengthComputable: true, loaded, total });
  }
  finish() {
    this.status = FakeXhr.status;
    this.onload?.();
  }
}

const video = (opts: { type?: string; size?: number; name?: string } = {}) => {
  const f = new File(["x"], opts.name ?? "room.mov", { type: opts.type ?? "video/quicktime" });
  if (opts.size) Object.defineProperty(f, "size", { value: opts.size });
  return f;
};

/** Turnstile that passes at once, and passes again (new token) after each reset. */
function stubTurnstile() {
  let cb: ((t: string) => void) | null = null;
  let n = 0;
  const render = vi.fn((_el: HTMLElement, opts: Record<string, unknown>) => {
    cb = opts.callback as (t: string) => void;
    cb("turnstile-token");
    return "w1";
  });
  const reset = vi.fn(() => cb?.(`turnstile-token-${++n}`));
  window.turnstile = { render, reset, remove: vi.fn() };
  return render;
}

const reservation = {
  room: { id: ROOM_ID, name: "Dorm", status: "uploading" },
  reservation: { id: "r1", state: "open", expiresAt: "2026-11-27T00:00:00Z", formExpiresAt: "2026-11-26T01:00:00Z" },
  upload: { url: "http://storage.local/bucket", fields: { key: "rooms/x/video.mov", "Content-Type": "video/quicktime", Policy: "p" }, expiresAt: "", maxBytes: 1610612736 },
};

describe("upload", () => {
  beforeEach(() => {
    signIn();
    durations.seconds = 60;
    FakeXhr.last = null;
    FakeXhr.status = 204;
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    stubTurnstile();
  });
  afterEach(() => {
    delete window.turnstile;
  });

  /** After a quota refusal: the human check ran again and the next submit is a new upload (new key, new token). */
  const expectFreshStart = async (api: ReturnType<typeof mockApi>, user: ReturnType<typeof userEvent.setup>) => {
    await waitFor(() => expect(window.turnstile!.reset).toHaveBeenCalled());
    const before = api.called("POST /rooms").length;
    await user.click(screen.getByRole("button", { name: "Upload and scan" }));
    await waitFor(() => expect(api.called("POST /rooms")).toHaveLength(before + 1));
    const [first, next] = [api.called("POST /rooms")[0]!, api.called("POST /rooms")[before]!];
    expect(next.body.idempotencyKey).not.toBe(first.body.idempotencyKey);
    expect(next.body.turnstileToken).not.toBe(first.body.turnstileToken);
  };

  const setup = (routes: Parameters<typeof mockApi>[0] = {}) => {
    const api = mockApi({ ...routes });
    const user = userEvent.setup({ applyAccept: false });
    renderApp(<UploadPage />, { path: "/rooms/new", route: "/rooms/new", routes: { "/rooms/:id": <p>Room page</p> } });
    return { api, user };
  };

  it("rejects files that aren't videos, are over 1.5 GB, or are too short or long", async () => {
    const { user } = setup();
    const input = screen.getByLabelText("Video");
    await user.upload(input, video({ type: "image/png", name: "a.png" }));
    expect(await screen.findByText(/isn't a video/)).toBeInTheDocument();
    await user.upload(input, video({ size: 1.5 * 1024 ** 3 + 1 }));
    expect(await screen.findByText(/This video is 1\.6 GB\. Videos can be up to 1\.5 GB/)).toBeInTheDocument();
    durations.seconds = 12;
    await user.upload(input, video());
    expect(await screen.findByText(/at least 30 seconds/)).toBeInTheDocument();
    durations.seconds = 200;
    await user.upload(input, video());
    expect(await screen.findByText(/under 2 minutes/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Upload and scan" })).toBeDisabled();
  });

  it("accepts a video of exactly 1.5 GB (the API's limit; both sides pin 1610612736 bytes)", async () => {
    const { VIDEO_LIMITS } = await import("../../data/upload");
    expect(VIDEO_LIMITS.maxBytes).toBe(1610612736); // = uploadMaxBytes in packages/adapters/src/config.ts (rooms.test.ts)
    const { user } = setup();
    await user.upload(screen.getByLabelText("Video"), video({ size: 1610612736 }));
    expect(await screen.findByText(/^1\.5 GB/)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("reserves, uploads with progress, starts the scan and opens the room", async () => {
    const { api, user } = setup({
      "POST /rooms": { status: 201, body: reservation },
      [`POST /rooms/${ROOM_ID}/scan`]: { status: 202, body: { attempt: { id: "a1", state: "queued", step: "frames" }, room: { id: ROOM_ID, status: "scanning" } } },
    });
    await user.type(screen.getByLabelText("Room name"), "Dorm");
    await user.upload(screen.getByLabelText("Video"), video());
    await user.click(await screen.findByRole("button", { name: "Upload and scan" }));

    await waitFor(() => expect(FakeXhr.last).not.toBeNull());
    const create = api.called("POST /rooms")[0]!;
    expect(create.body).toMatchObject({ name: "Dorm", turnstileToken: "turnstile-token", contentType: "video/quicktime", sizeBytes: 1 });
    expect(create.headers["Idempotency-Key"]).toBe(create.body.idempotencyKey);
    const xhr = FakeXhr.last!;
    expect(xhr.url).toBe("http://storage.local/bucket");
    expect([...xhr.form!.keys()]).toEqual(["key", "Content-Type", "Policy", "file"]);

    xhr.progress(50, 100);
    expect(await screen.findByText("50%")).toBeInTheDocument();
    xhr.finish();

    expect(await screen.findByText("Room page")).toBeInTheDocument();
    const scan = api.called(`POST /rooms/${ROOM_ID}/scan`)[0]!;
    expect(scan.body).toEqual({ idempotencyKey: `${create.body.idempotencyKey}-scan`, uploadEtag: '"etag-1"' });
  });

  it("keeps the idempotency key when retrying a dropped upload", async () => {
    const { api, user } = setup({
      "POST /rooms": { status: 201, body: reservation },
      [`POST /rooms/${ROOM_ID}/scan`]: { status: 202, body: { attempt: { id: "a1" }, room: { id: ROOM_ID, status: "scanning" } } },
    });
    await user.type(screen.getByLabelText("Room name"), "Dorm");
    await user.upload(screen.getByLabelText("Video"), video());
    await user.click(await screen.findByRole("button", { name: "Upload and scan" }));
    await waitFor(() => expect(FakeXhr.last).not.toBeNull());
    FakeXhr.last!.onerror?.();
    expect(await screen.findByText(/upload stopped/)).toBeInTheDocument();

    FakeXhr.last = null;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(FakeXhr.last).not.toBeNull());
    FakeXhr.last!.finish();
    expect(await screen.findByText("Room page")).toBeInTheDocument();
    const [first, second] = api.called("POST /rooms");
    expect(second!.body.idempotencyKey).toBe(first!.body.idempotencyKey);
  });

  it("a used-up scan quota is refused at the reservation: the message shows and no video bytes are sent", async () => {
    const { api, user } = setup({ "POST /rooms": () => apiError(429, "scan_quota", "You've used today's 3 scans. Try again tomorrow (UTC).") });
    await user.type(screen.getByLabelText("Room name"), "Dorm");
    await user.upload(screen.getByLabelText("Video"), video());
    await user.click(await screen.findByRole("button", { name: "Upload and scan" }));
    expect(await screen.findByText("Today's scans are used up")).toBeInTheDocument();
    expect(screen.getByText("You've used today's 3 scans. Try again tomorrow (UTC).")).toBeInTheDocument();
    expect(api.called("POST /rooms")).toHaveLength(1);
    expect(FakeXhr.last).toBeNull(); // the S3 upload never started
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(api.called(`POST /rooms/${ROOM_ID}/scan`)).toHaveLength(0);
    // A later try is a fresh upload, not a replay of this one.
    await expectFreshStart(api, user);
  });

  it("race: the reservation passes, the upload finishes, then the scan start hits the limit: message shown, room removed", async () => {
    const { api, user } = setup({
      "POST /rooms": { status: 201, body: reservation },
      [`POST /rooms/${ROOM_ID}/scan`]: () => apiError(429, "scan_quota", "You've used today's 3 scans. Try again tomorrow (UTC)."),
      [`DELETE /rooms/${ROOM_ID}`]: { status: 204 },
    });
    await user.type(screen.getByLabelText("Room name"), "Dorm");
    await user.upload(screen.getByLabelText("Video"), video());
    await user.click(await screen.findByRole("button", { name: "Upload and scan" }));
    await waitFor(() => expect(FakeXhr.last).not.toBeNull());
    FakeXhr.last!.finish();

    expect(await screen.findByText("Today's scans are used up")).toBeInTheDocument();
    expect(screen.getByText("You've used today's 3 scans. Try again tomorrow (UTC).")).toBeInTheDocument();
    expect(screen.queryByText("Room page")).not.toBeInTheDocument();
    // The room that can't be scanned today is deleted, so the rooms list has no "Waiting for video" leftover.
    await waitFor(() => expect(api.called(`DELETE /rooms/${ROOM_ID}`)).toHaveLength(1));
    // That room is gone, so a later try starts a new upload.
    await expectFreshStart(api, user);
  });

  it("race: a failed cleanup DELETE still shows the limit message", async () => {
    const { api, user } = setup({
      "POST /rooms": { status: 201, body: reservation },
      [`POST /rooms/${ROOM_ID}/scan`]: () => apiError(429, "global_scan_quota", "Roomfit has reached today's scan limit. Try again tomorrow (UTC)."),
      [`DELETE /rooms/${ROOM_ID}`]: () => apiError(500, "internal", "Something went wrong.", true),
    });
    await user.type(screen.getByLabelText("Room name"), "Dorm");
    await user.upload(screen.getByLabelText("Video"), video());
    await user.click(await screen.findByRole("button", { name: "Upload and scan" }));
    await waitFor(() => expect(FakeXhr.last).not.toBeNull());
    FakeXhr.last!.finish();
    expect(await screen.findByText("Roomfit is at today's scan limit")).toBeInTheDocument();
    expect(screen.getByText("Roomfit has reached today's scan limit. Try again tomorrow (UTC).")).toBeInTheDocument();
    expect(api.called(`DELETE /rooms/${ROOM_ID}`)).toHaveLength(1);
    expect(screen.queryByText("Something went wrong.")).not.toBeInTheDocument();
  });

  it("a scan start error that isn't the limit keeps the room (no DELETE)", async () => {
    const { api, user } = setup({
      "POST /rooms": { status: 201, body: reservation },
      [`POST /rooms/${ROOM_ID}/scan`]: () => apiError(409, "upload_missing", "We haven't received the video yet. Finish the upload, then start the scan.", true),
    });
    await user.type(screen.getByLabelText("Room name"), "Dorm");
    await user.upload(screen.getByLabelText("Video"), video());
    await user.click(await screen.findByRole("button", { name: "Upload and scan" }));
    await waitFor(() => expect(FakeXhr.last).not.toBeNull());
    FakeXhr.last!.finish();
    expect(await screen.findByText("We haven't received the video yet. Finish the upload, then start the scan.")).toBeInTheDocument();
    expect(api.calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("the global daily cap is refused at the reservation the same way", async () => {
    const { user } = setup({ "POST /rooms": () => apiError(429, "global_scan_quota", "Roomfit has reached today's scan limit. Try again tomorrow (UTC).") });
    await user.type(screen.getByLabelText("Room name"), "Dorm");
    await user.upload(screen.getByLabelText("Video"), video());
    await user.click(await screen.findByRole("button", { name: "Upload and scan" }));
    expect(await screen.findByText("Roomfit is at today's scan limit")).toBeInTheDocument();
    expect(screen.getByText("Roomfit has reached today's scan limit. Try again tomorrow (UTC).")).toBeInTheDocument();
    expect(FakeXhr.last).toBeNull();
  });

  it("renders the Turnstile widget with the upload action", async () => {
    setup();
    await waitFor(() => expect(window.turnstile!.render).toHaveBeenCalled());
    expect(vi.mocked(window.turnstile!.render).mock.calls[0]![1]).toMatchObject({ action: "upload" });
  });
});
