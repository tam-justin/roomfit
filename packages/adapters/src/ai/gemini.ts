import type { AiReply, AiRequest, UrlRetrieval } from "./types.js";

/** Vertex AI generateContent request for one completion. Pure: no network, no credentials. */
export interface VertexTarget {
  project: string;
  location: string;
  model: string;
}

export function vertexUrl(t: VertexTarget): string {
  const host = t.location === "global" ? "aiplatform.googleapis.com" : `${t.location}-aiplatform.googleapis.com`;
  const p = encodeURIComponent(t.project);
  const loc = encodeURIComponent(t.location);
  const model = encodeURIComponent(t.model);
  return `https://${host}/v1/projects/${p}/locations/${loc}/publishers/google/models/${model}:generateContent`;
}

export function vertexBody(req: AiRequest): Record<string, unknown> {
  const generationConfig: Record<string, unknown> = { temperature: 0.2 };
  if (req.json) generationConfig.responseMimeType = "application/json";
  if (req.thinking) generationConfig.thinkingConfig = { thinkingLevel: req.thinking };
  const body: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: req.system }] },
    contents: req.messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.text }] })),
    generationConfig,
  };
  const tools: Record<string, unknown>[] = [];
  if (req.urlContext) tools.push({ url_context: {} });
  if (req.googleSearch) tools.push({ google_search: {} });
  if (tools.length) body.tools = tools;
  return body;
}

const RETRIEVAL: Record<string, UrlRetrieval> = {
  URL_RETRIEVAL_STATUS_SUCCESS: "success",
  URL_RETRIEVAL_STATUS_ERROR: "error",
  URL_RETRIEVAL_STATUS_UNSAFE: "unsafe",
};

/** URL Context fetch outcomes and web search queries of the first candidate; fields are omitted when absent. */
export function vertexMeta(payload: unknown): Pick<AiReply, "urlRetrieval" | "searchQueries"> {
  const cand = (payload as { candidates?: unknown[] })?.candidates?.[0] as
    | { urlContextMetadata?: { urlMetadata?: { urlRetrievalStatus?: unknown }[] }; groundingMetadata?: { webSearchQueries?: unknown } }
    | undefined;
  const out: Pick<AiReply, "urlRetrieval" | "searchQueries"> = {};
  const urls = cand?.urlContextMetadata?.urlMetadata;
  if (Array.isArray(urls) && urls.length) {
    out.urlRetrieval = urls.map((u) => RETRIEVAL[String(u?.urlRetrievalStatus)] ?? "other");
  }
  const queries = cand?.groundingMetadata?.webSearchQueries;
  if (Array.isArray(queries)) {
    const qs = queries.filter((q): q is string => typeof q === "string" && q.trim() !== "");
    if (qs.length) out.searchQueries = qs;
  }
  return out;
}

/** Joined text of the first candidate (thought parts skipped), or null when the model returned none. */
export function vertexText(payload: unknown): string | null {
  const cands = (payload as { candidates?: { content?: { parts?: { text?: unknown; thought?: unknown }[] } }[] })
    ?.candidates;
  const parts = Array.isArray(cands) ? cands[0]?.content?.parts : undefined;
  if (!Array.isArray(parts)) return null;
  const text = parts
    .filter((p) => typeof p?.text === "string" && p.thought !== true)
    .map((p) => p.text as string)
    .join("");
  return text.trim() ? text : null;
}
