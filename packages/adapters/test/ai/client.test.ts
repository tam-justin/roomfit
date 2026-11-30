import { describe, expect, it } from "vitest";
import { AiUnavailableError, createAiClient, createFakeAi, vertexBody, vertexMeta, vertexText, vertexUrl } from "../../src/ai/index.js";

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** Fetch stub: records each request and answers from the Gemini handler. */
function stubFetch(handlers: { gemini?: () => Response | Promise<Response> }) {
  const seen: Seen[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) });
    const h = handlers.gemini;
    if (!h) throw new TypeError("fetch failed");
    return h();
  }) as typeof globalThis.fetch;
  return { fetch, seen };
}

const geminiOk = (text: string) => () =>
  new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] } }] }), { status: 200 });

const req = { system: "sys", messages: [{ role: "user" as const, text: "hi" }, { role: "assistant" as const, text: "yo" }] };

describe("Vertex request builder", () => {
  it("builds regional and global URLs", () => {
    expect(vertexUrl({ project: "p1", location: "us-central1", model: "gemini-x" })).toBe(
      "https://us-central1-aiplatform.googleapis.com/v1/projects/p1/locations/us-central1/publishers/google/models/gemini-x:generateContent",
    );
    expect(vertexUrl({ project: "p1", location: "global", model: "gemini-x" })).toBe(
      "https://aiplatform.googleapis.com/v1/projects/p1/locations/global/publishers/google/models/gemini-x:generateContent",
    );
  });

  it("maps roles, JSON mime type and the url_context tool", () => {
    const plain = vertexBody(req);
    expect(plain).toEqual({
      systemInstruction: { parts: [{ text: "sys" }] },
      contents: [
        { role: "user", parts: [{ text: "hi" }] },
        { role: "model", parts: [{ text: "yo" }] },
      ],
      generationConfig: { temperature: 0.2 },
    });
    const json = vertexBody({ ...req, json: true });
    expect(json.generationConfig).toEqual({ temperature: 0.2, responseMimeType: "application/json" });
    expect(json.tools).toBeUndefined();
    expect(vertexBody({ ...req, thinking: "low" }).generationConfig).toEqual({ temperature: 0.2, thinkingConfig: { thinkingLevel: "low" } });
    expect(vertexBody({ ...req, urlContext: true }).tools).toEqual([{ url_context: {} }]);
    expect(vertexBody({ ...req, googleSearch: true }).tools).toEqual([{ google_search: {} }]);
    expect(vertexBody({ ...req, urlContext: true, googleSearch: true }).tools).toEqual([{ url_context: {} }, { google_search: {} }]);
  });

  it("reads URL retrieval statuses and web search queries from the first candidate", () => {
    // Shapes recorded from Vertex (Gemini 3.8 Flash, Nov 26, 2026): Amazon blocked, IKEA read, a grounded search.
    expect(
      vertexMeta({
        candidates: [
          {
            content: { parts: [{ text: "Amazon blocks automated access" }] },
            urlContextMetadata: { urlMetadata: [{ retrievedUrl: "https://www.amazon.com/dp/B004G7PK9O", urlRetrievalStatus: "URL_RETRIEVAL_STATUS_ERROR" }] },
          },
        ],
      }),
    ).toEqual({ urlRetrieval: ["error"] });
    expect(
      vertexMeta({
        candidates: [
          {
            urlContextMetadata: {
              urlMetadata: [
                { urlRetrievalStatus: "URL_RETRIEVAL_STATUS_SUCCESS" },
                { urlRetrievalStatus: "URL_RETRIEVAL_STATUS_UNSAFE" },
                { urlRetrievalStatus: "URL_RETRIEVAL_STATUS_PAYWALL" },
              ],
            },
          },
        ],
      }),
    ).toEqual({ urlRetrieval: ["success", "unsafe", "other"] });
    expect(
      vertexMeta({ candidates: [{ groundingMetadata: { webSearchQueries: ["B07FKX3H1H dimensions", "", 3], groundingChunks: [] } }] }),
    ).toEqual({ searchQueries: ["B07FKX3H1H dimensions"] });
    expect(vertexMeta({ candidates: [{ groundingMetadata: { webSearchQueries: [] }, urlContextMetadata: { urlMetadata: [] } }] })).toEqual({});
    expect(vertexMeta({ candidates: [] })).toEqual({});
    expect(vertexMeta(null)).toEqual({});
  });

  it("returns the metadata with the reply", async () => {
    const payload = {
      candidates: [{ content: { parts: [{ text: '{"width":48}' }] }, groundingMetadata: { webSearchQueries: ["B08BJ2QRM9 dimensions"] } }],
    };
    const { fetch, seen } = stubFetch({ gemini: () => new Response(JSON.stringify(payload), { status: 200 }) });
    const out = await createAiClient({ vertexProject: "p", fetch, getAccessToken: async () => "t" }).complete({ ...req, googleSearch: true });
    expect(out).toEqual({ text: '{"width":48}', provider: "gemini", searchQueries: ["B08BJ2QRM9 dimensions"] });
    expect(seen[0]!.body.tools).toEqual([{ google_search: {} }]);
  });

  it("reads candidate text and skips thought parts", () => {
    expect(vertexText({ candidates: [{ content: { parts: [{ text: "x", thought: true }, { text: "a" }, { text: "b" }] } }] })).toBe("ab");
    expect(vertexText({ candidates: [] })).toBeNull();
    expect(vertexText({ promptFeedback: { blockReason: "SAFETY" } })).toBeNull();
  });

  it("sends the bearer token from the token provider to the Vertex URL", async () => {
    const { fetch, seen } = stubFetch({ gemini: geminiOk('{"ok":true}') });
    const ai = createAiClient({ vertexProject: "proj", vertexLocation: "europe-west4", geminiModel: "gm", fetch, getAccessToken: async () => "tok-123" });
    const out = await ai.complete({ ...req, json: true, urlContext: true });
    expect(out).toEqual({ text: '{"ok":true}', provider: "gemini" });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://europe-west4-aiplatform.googleapis.com/v1/projects/proj/locations/europe-west4/publishers/google/models/gm:generateContent");
    expect(seen[0]!.headers.authorization).toBe("Bearer tok-123");
    expect(seen[0]!.body).toMatchObject({ generationConfig: { responseMimeType: "application/json" }, tools: [{ url_context: {} }] });
  });
});

describe("when Gemini fails", () => {
  const base = { vertexProject: "proj", getAccessToken: async () => "t" };

  it("throws AiUnavailableError with a short reason, without leaking prompts or tokens", async () => {
    const { fetch } = stubFetch({ gemini: () => new Response("x", { status: 503 }) });
    const err = await createAiClient({ ...base, getAccessToken: async () => "tok-secret", fetch }).complete(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AiUnavailableError);
    expect((err as Error).message).toContain("HTTP 503");
    expect((err as Error).message).not.toContain("tok-secret");
    expect((err as Error).message).not.toContain("sys");
  });

  it("turns a network error (fetch rejects) into AiUnavailableError, naming only the error type", async () => {
    const fetch = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof globalThis.fetch;
    const err = await createAiClient({ ...base, fetch }).complete(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AiUnavailableError);
    expect((err as Error).message).toContain("TypeError");
  });

  it("gives Gemini the whole timeout", async () => {
    const started = Date.now();
    let abortedAt = 0;
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener("abort", () => {
          abortedAt = Date.now() - started;
          reject(new DOMException("aborted", "AbortError"));
        }),
      )) as typeof globalThis.fetch;
    const err = await createAiClient({ ...base, fetch }).complete({ ...req, timeoutMs: 200 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AiUnavailableError);
    expect((err as Error).message).toContain("timed out after 200 ms");
    expect(abortedAt).toBeGreaterThanOrEqual(190);
  });

  it("skips Gemini when the failure switch is on, and when Vertex isn't configured", async () => {
    const a = stubFetch({ gemini: geminiOk("g") });
    const err = await createAiClient({ ...base, fetch: a.fetch, isFailing: async (p) => p === "gemini" }).complete(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AiUnavailableError);
    expect((err as Error).message).toContain("switched off");
    expect(a.seen).toHaveLength(0);

    const b = stubFetch({});
    await expect(createAiClient({ fetch: b.fetch }).complete(req)).rejects.toBeInstanceOf(AiUnavailableError);
    expect(b.seen).toHaveLength(0);
  });
});

describe("createFakeAi", () => {
  it("replays the script, records calls and throws scripted errors", async () => {
    const ai = createFakeAi(["one", { text: "two", provider: "gemini" }, new Error("down"), (r) => `echo ${r.system}`]);
    expect(await ai.complete(req)).toEqual({ text: "one", provider: "gemini" });
    expect(await ai.complete(req)).toEqual({ text: "two", provider: "gemini" });
    await expect(ai.complete(req)).rejects.toThrow("down");
    expect((await ai.complete(req)).text).toBe("echo sys");
    await expect(ai.complete(req)).rejects.toThrow(/exhausted/);
    expect(ai.calls).toHaveLength(5);
  });
});
