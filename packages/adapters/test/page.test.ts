import { describe, expect, it } from "vitest";
import { createPageFetcher, PAGE_USER_AGENT } from "../src/page.js";

type Step = { status: number; location?: string; body?: string | Uint8Array[] } | "hang";

/** A stubbed fetch that answers each request in turn (never the network); records what it was asked. */
function fakeFetch(steps: Step[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: URL | string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    const step = steps[calls.length - 1];
    if (!step) throw new Error("unexpected request");
    if (step === "hang") {
      return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
    }
    const headers = new Headers(step.location ? { location: step.location } : {});
    const chunks = typeof step.body === "string" ? [new TextEncoder().encode(step.body)] : (step.body ?? []);
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const ch of chunks) c.enqueue(ch);
        c.close();
      },
    });
    return new Response(step.status >= 300 && step.status < 400 ? null : body, { status: step.status, headers });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

const IKEA = "https://www.ikea.com/us/en/p/billy-bookcase-white-00263850/";
const make = (steps: Step[], maxBytes?: number) => {
  const f = fakeFetch(steps);
  return { ...f, get: createPageFetcher({ allowedHosts: ["www.ikea.com"], fetch: f.fetch, maxBytes }) };
};

describe("createPageFetcher", () => {
  it("GETs with a browser User-Agent, no redirects followed automatically, and returns the page", async () => {
    const { get, calls } = make([{ status: 200, body: "<title>x</title>" }]);
    expect(await get(IKEA, { timeoutMs: 1000 })).toEqual({ finalUrl: IKEA, status: 200, html: "<title>x</title>" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.redirect).toBe("manual");
    expect((calls[0]!.init.headers as Record<string, string>)["user-agent"]).toBe(PAGE_USER_AGENT);
    expect(PAGE_USER_AGENT).not.toMatch(/@|roomfit/i);
  });

  it("follows redirects on the same host (relative or absolute) and reports the final URL", async () => {
    const { get, calls } = make([
      { status: 301, location: "/us/en/cat/billy-bookcases-58288/" },
      { status: 302, location: "https://www.ikea.com/us/en/cat/billy-bookcases-58288/?x=1" },
      { status: 200, body: "<title>BILLY Bookcases</title>" },
    ]);
    expect(await get(IKEA, { timeoutMs: 1000 })).toMatchObject({ finalUrl: "https://www.ikea.com/us/en/cat/billy-bookcases-58288/?x=1", status: 200 });
    expect(calls.map((c) => c.url)).toEqual([IKEA, "https://www.ikea.com/us/en/cat/billy-bookcases-58288/", "https://www.ikea.com/us/en/cat/billy-bookcases-58288/?x=1"]);
  });

  it("refuses redirects to another host, to http, with credentials or a port, without a location, or too many", async () => {
    for (const location of ["https://evil.example/p/x", "https://ikea.com/p/x", "http://www.ikea.com/p/x", "https://u:p@www.ikea.com/p/x", "https://www.ikea.com:8443/p/x"]) {
      const { get, calls } = make([{ status: 302, location }, { status: 200, body: "never" }]);
      expect(await get(IKEA, { timeoutMs: 1000 }), location).toBeNull();
      expect(calls).toHaveLength(1);
    }
    expect(await make([{ status: 302 }]).get(IKEA, { timeoutMs: 1000 })).toBeNull();
    const loop = make(Array.from({ length: 10 }, () => ({ status: 302, location: IKEA })));
    expect(await loop.get(IKEA, { timeoutMs: 1000 })).toBeNull();
    expect(loop.calls).toHaveLength(6);
  });

  it("fetches only https links to an allowlisted host", async () => {
    for (const url of ["http://www.ikea.com/p/x", "https://www.amazon.com/dp/B004G7PK9O", "https://u:p@www.ikea.com/p/x", "https://www.ikea.com:444/p/x", "not a url"]) {
      const { get, calls } = make([{ status: 200, body: "x" }]);
      expect(await get(url, { timeoutMs: 1000 }), url).toBeNull();
      expect(calls).toHaveLength(0);
    }
  });

  it("cuts the body at maxBytes while streaming: a body that never ends stops being read and is cancelled", async () => {
    let pulls = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          pulls++;
          c.enqueue(new TextEncoder().encode("a".repeat(400)));
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const get = createPageFetcher({ allowedHosts: ["www.ikea.com"], maxBytes: 1000, fetch: (async () => new Response(endless, { status: 200 })) as unknown as typeof fetch });
    const out = await get(IKEA, { timeoutMs: 5000 });
    expect(out?.html).toHaveLength(1000);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(4);
  });

  it("gives null when the headers arrive but the body never finishes within the timeout", async () => {
    const stalled = (signal: AbortSignal) =>
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode("<title>BILLY"));
          signal.addEventListener("abort", () => c.error(signal.reason));
        },
      });
    const get = createPageFetcher({
      allowedHosts: ["www.ikea.com"],
      fetch: (async (_u: URL, init: RequestInit) => new Response(stalled(init.signal!), { status: 200 })) as unknown as typeof fetch,
    });
    const started = Date.now();
    expect(await get(IKEA, { timeoutMs: 50 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("returns non-2xx pages as they are (the caller decides)", async () => {
    expect(await make([{ status: 403, body: "denied" }]).get(IKEA, { timeoutMs: 1000 })).toEqual({ finalUrl: IKEA, status: 403, html: "denied" });
  });

  it("gives null when the fetch fails or times out", async () => {
    const started = Date.now();
    expect(await make(["hang"]).get(IKEA, { timeoutMs: 50 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
    const broken = createPageFetcher({
      allowedHosts: ["www.ikea.com"],
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch,
    });
    expect(await broken(IKEA, { timeoutMs: 1000 })).toBeNull();
  });
});
