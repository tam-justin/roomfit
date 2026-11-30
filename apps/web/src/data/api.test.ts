import { afterEach, describe, expect, it, vi } from "vitest";
import { apiBase } from "./api";

describe("API base URL", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("defaults to the /api dev proxy and strips trailing slashes from VITE_API_URL", () => {
    expect(apiBase(undefined)).toBe("/api");
    expect(apiBase("")).toBe("/api");
    expect(apiBase("https://abc123.execute-api.us-east-1.amazonaws.com/prod/")).toBe("https://abc123.execute-api.us-east-1.amazonaws.com/prod");
  });

  it("sends requests to VITE_API_URL when it is set", async () => {
    vi.stubEnv("VITE_API_URL", "https://api.example.com/prod/");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { api } = await import("./api");
    await api.status();
    expect(fetchMock).toHaveBeenCalledWith("https://api.example.com/prod/status", expect.anything());
  });
});
