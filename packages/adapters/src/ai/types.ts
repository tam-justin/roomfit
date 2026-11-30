export type AiProvider = "gemini" | "groq";

export interface AiMessage {
  role: "user" | "assistant";
  text: string;
}

export interface AiRequest {
  system: string;
  messages: AiMessage[];
  /** Ask for a JSON reply (Gemini responseMimeType, Groq json_object). */
  json?: boolean;
  /** Let the model read URLs in the prompt (Gemini url_context tool). Groq can't, so it is never used for these. */
  urlContext?: boolean;
  /** Let the model search the web (Gemini google_search tool). Groq can't, so it is never used for these. */
  googleSearch?: boolean;
  /** Deadline per provider call, default 12 s. */
  timeoutMs?: number;
  /** Gemini thinking level (`thinkingConfig.thinkingLevel`); the model's default when unset. Groq ignores it. */
  thinking?: "low" | "medium" | "high";
}

/** Outcome of one URL Context fetch (Vertex `urlRetrievalStatus`). */
export type UrlRetrieval = "success" | "error" | "unsafe" | "other";

export interface AiReply {
  text: string;
  provider: AiProvider;
  /** One entry per URL the url_context tool tried to fetch (Gemini only; absent when it fetched none). */
  urlRetrieval?: UrlRetrieval[];
  /** Web searches the google_search tool ran (Gemini only; absent when it ran none). */
  searchQueries?: string[];
}

export interface AiClient {
  complete(req: AiRequest): Promise<AiReply>;
}

/** Both providers failed or neither is configured. The message never contains prompts or credentials. */
export class AiUnavailableError extends Error {
  constructor(message = "The assistant is unavailable right now") {
    super(message);
    this.name = "AiUnavailableError";
  }
}
