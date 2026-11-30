import { afterEach, describe, expect, it, vi } from "vitest";
import { mockApi, signIn } from "../../test/api";
import { lookupPolling, lookupStepText, pollLookup } from "./productLookup";

const ID = "55555555-5555-4555-8555-555555555555";

describe("pollLookup", () => {
  afterEach(() => vi.useRealTimers());

  it("polls every 2 s until the lookup is done; stop() ends it", async () => {
    expect(lookupPolling.everyMs).toBe(2000);
    signIn();
    vi.useFakeTimers();
    const replies = [{ state: "running", step: "page" }, { state: "running", step: "search" }, { state: "done", result: { ok: false, code: "needs_typed_size", reason: "x" } }];
    const api = mockApi({ [`GET /rooms/${ID}/product/L`]: () => replies.shift() });
    const seen: string[] = [];
    pollLookup(ID, "L", (l) => seen.push(`${l.state}:${l.step ?? ""}`), () => seen.push("error"));
    await vi.advanceTimersByTimeAsync(1999);
    expect(api.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(4000);
    expect(seen).toEqual(["running:page", "running:search", "done:"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api.calls).toHaveLength(3);

    const again = mockApi({ [`GET /rooms/${ID}/product/M`]: { state: "running", step: "page" } });
    const stop = pollLookup(ID, "M", () => {}, () => {});
    await vi.advanceTimersByTimeAsync(4000);
    stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(again.calls).toHaveLength(2);
  });

  it("a failed request is reported once and polling stops", async () => {
    signIn();
    vi.useFakeTimers();
    const api = mockApi({});
    const errors: unknown[] = [];
    pollLookup(ID, "gone", () => {}, (e) => errors.push(e));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(errors).toHaveLength(1);
    expect(api.calls).toHaveLength(1);
  });

  it("describes each step calmly", () => {
    expect(lookupStepText("page")).toBe("Reading the product page…");
    expect(lookupStepText(null)).toBe("Reading the product page…");
    expect(lookupStepText("search")).toBe("Searching the web for the size…");
    expect(lookupStepText("text")).toBe("Reading the details…");
  });
});
