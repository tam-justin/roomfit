import { GoogleAuth } from "google-auth-library";
import { vertexBody, vertexMeta, vertexText, vertexUrl } from "./gemini.js";
import { AiUnavailableError, type AiClient, type AiReply, type AiRequest } from "./types.js";

export { AiUnavailableError, type AiClient, type AiMessage, type AiProvider, type AiReply, type AiRequest, type UrlRetrieval } from "./types.js";
export { vertexBody, vertexMeta, vertexText, vertexUrl, type VertexTarget } from "./gemini.js";
export { createFakeAi, type FakeAi, type FakeStep } from "./fake.js";

export const DEFAULT_TIMEOUT_MS = 12_000;
export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
export const DEFAULT_VERTEX_LOCATION = "global";
export const DEFAULT_GROQ_MODEL = "llama-3.3-70b-versatile";
/** Part of a request's deadline kept back for the Groq fallback (a quarter, at most 20 s). */
export const fallbackReserveMs = (ms: number) => Math.min(Math.floor(ms / 4), 20_000);
export const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

export interface AiConfig {
  vertexProject?: string;
  vertexLocation?: string;
  geminiModel?: string;
  groqApiKey?: string;
  groqModel?: string;
  /** Failure switch (`POST /admin/failures`): true skips Gemini as if it were down. */
  isFailing?: (provider: "gemini") => boolean | Promise<boolean>;
  fetch?: typeof fetch;
  /**
   * Service account key JSON for Vertex (AWS). Defaults to env `GOOGLE_SERVICE_ACCOUNT_JSON`; when neither is set,
   * Application Default Credentials are used (locally: `gcloud auth application-default login`).
   */
  serviceAccountJson?: string;
  /** Override the OAuth token source (tests). */
  getAccessToken?: () => Promise<string>;
}

class ProviderError extends Error {}

/** Gemini on Vertex AI, falling back to Groq (not for url-context or web-search requests). */
export function createAiClient(cfg: AiConfig): AiClient {
  const doFetch = cfg.fetch ?? globalThis.fetch;
  const location = cfg.vertexLocation || DEFAULT_VERTEX_LOCATION;
  const geminiModel = cfg.geminiModel || DEFAULT_GEMINI_MODEL;
  const groqModel = cfg.groqModel || DEFAULT_GROQ_MODEL;
  let auth: GoogleAuth | null = null;

  const token = async (): Promise<string> => {
    if (cfg.getAccessToken) return cfg.getAccessToken();
    if (!auth) {
      const keyJson = cfg.serviceAccountJson ?? process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
      const scopes = ["https://www.googleapis.com/auth/cloud-platform"];
      auth = keyJson ? new GoogleAuth({ scopes, credentials: JSON.parse(keyJson) }) : new GoogleAuth({ scopes });
    }
    const t = await auth.getAccessToken();
    if (!t) throw new ProviderError("no Google access token");
    return t;
  };

  const withDeadline = async <T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      return await run(ctrl.signal);
    } catch (e) {
      if (ctrl.signal.aborted) throw new ProviderError(`timed out after ${ms} ms`);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  };

  const gemini = async (req: AiRequest, ms: number): Promise<AiReply> => {
    const project = cfg.vertexProject;
    if (!project) throw new ProviderError("not configured");
    return withDeadline(ms, async (signal) => {
      const res = await doFetch(vertexUrl({ project, location, model: geminiModel }), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${await token()}` },
        body: JSON.stringify(vertexBody(req)),
        signal,
      });
      if (!res.ok) throw new ProviderError(`HTTP ${res.status}`);
      const payload: unknown = await res.json();
      const text = vertexText(payload);
      if (text === null) throw new ProviderError("empty reply");
      return { text, provider: "gemini", ...vertexMeta(payload) };
    });
  };

  const groq = async (req: AiRequest, ms: number): Promise<string> => {
    const key = cfg.groqApiKey;
    if (!key) throw new ProviderError("not configured");
    const body: Record<string, unknown> = {
      model: groqModel,
      temperature: 0.2,
      messages: [{ role: "system", content: req.system }, ...req.messages.map((m) => ({ role: m.role, content: m.text }))],
    };
    if (req.json) body.response_format = { type: "json_object" };
    return withDeadline(ms, async (signal) => {
      const res = await doFetch(GROQ_URL, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal,
      });
      if (!res.ok) throw new ProviderError(`HTTP ${res.status}`);
      const payload = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
      const text = payload?.choices?.[0]?.message?.content;
      if (typeof text !== "string" || !text.trim()) throw new ProviderError("empty reply");
      return text;
    });
  };

  // Only our own short reasons go into errors: never prompts, response bodies or tokens.
  const reason = (e: unknown) => (e instanceof ProviderError ? e.message : e instanceof Error ? e.name : "error");

  return {
    async complete(req: AiRequest): Promise<AiReply> {
      const ms = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      // One deadline for the whole request: Gemini stops early enough to leave the Groq fallback its reserve, and
      // Groq gets whatever is left (so a chat turn's model call stays within its budget).
      const deadline = Date.now() + ms;
      const canFallBack = Boolean(cfg.groqApiKey) && !req.urlContext && !req.googleSearch;
      let geminiWhy: string;
      if (await cfg.isFailing?.("gemini")) geminiWhy = "switched off";
      else {
        try {
          return await gemini(req, canFallBack ? ms - fallbackReserveMs(ms) : ms);
        } catch (e) {
          geminiWhy = reason(e);
        }
      }
      if (req.urlContext || req.googleSearch) {
        throw new AiUnavailableError(`Gemini unavailable (${geminiWhy}); no fallback can read pages or search`);
      }
      try {
        return { text: await groq(req, Math.max(1, deadline - Date.now())), provider: "groq" };
      } catch (e) {
        throw new AiUnavailableError(`Gemini unavailable (${geminiWhy}); Groq unavailable (${reason(e)})`);
      }
    },
  };
}
