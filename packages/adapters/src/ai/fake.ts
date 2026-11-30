import type { AiClient, AiProvider, AiReply, AiRequest } from "./types.js";

/** One recorded reply: plain text (from Gemini), a full reply, an error to throw, or a function of the request. */
export type FakeStep = string | AiReply | Error | ((req: AiRequest) => string | AiReply | Promise<string | AiReply>);

export interface FakeAi extends AiClient {
  /** Every request received, in order. */
  calls: AiRequest[];
}

/**
 * Recorded-reply AI for tests: each `complete` call consumes the next step of the script.
 * Running out of steps throws, so a test notices an unexpected extra call.
 */
export function createFakeAi(script: FakeStep[], provider: AiProvider = "gemini"): FakeAi {
  const steps = [...script];
  const calls: AiRequest[] = [];
  return {
    calls,
    async complete(req) {
      calls.push(req);
      const step = steps.shift();
      if (step === undefined) throw new Error(`Fake AI script exhausted after ${calls.length - 1} replies`);
      if (step instanceof Error) throw step;
      const out = typeof step === "function" ? await step(req) : step;
      return typeof out === "string" ? { text: out, provider } : out;
    },
  };
}
