export type AiProvider = "gemini";

export interface AiMessage {
  role: "user" | "assistant";
  text: string;
}

export interface AiRequest {
  system: string;
  messages: AiMessage[];
  /** Ask for a JSON reply (Gemini responseMimeType). */
  json?: boolean;
  /** Let the model read URLs in the prompt (Gemini url_context tool). */
  urlContext?: boolean;
  /** Let the model search the web (Gemini google_search tool). */
  googleSearch?: boolean;
  /** Deadline for the Gemini call, default 12 s. */
  timeoutMs?: number;
  /** Gemini thinking level (`thinkingConfig.thinkingLevel`); the model's default when unset. */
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

/** Gemini failed, is switched off or isn't configured. The message never contains prompts or credentials. */
export class AiUnavailableError extends Error {
  constructor(message = "The assistant is unavailable right now") {
    super(message);
    this.name = "AiUnavailableError";
  }
}
