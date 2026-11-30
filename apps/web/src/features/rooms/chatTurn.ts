import { api, ApiRequestError } from "../../data/api";
import type { ChatReply } from "../../data/types";
import { lookupPolling } from "../fit/productLookup";

/**
 * Polls a background chat turn every 2 s (the same interval as product lookups; tests shorten
 * `lookupPolling.everyMs`) until the job has filled it in. `onDone` gets the finished reply. A turn can take two
 * minutes, so a failed request (network blip, 5xx, 429) doesn't end it: polling goes on. It stops with `onError`
 * on a request the server won't ever answer (a 4xx other than 429, e.g. 404) or after `giveUpMs` (the server
 * fails a turn 3 minutes after it was created anyway). Returns a function that stops polling (call it on unmount).
 */
export function pollChatTurn(
  roomId: string,
  turnId: number,
  onDone: (reply: ChatReply) => void,
  onError: (e: unknown) => void,
  everyMs = lookupPolling.everyMs,
  giveUpMs = 210_000,
): () => void {
  let stopped = false;
  let timer: number | undefined;
  const started = Date.now();
  const tick = async () => {
    try {
      const out = await api.chatTurn(roomId, turnId);
      if (stopped) return;
      if (out.state === "done") return onDone(out.reply);
      if (Date.now() - started > giveUpMs) return onError(new Error("The assistant didn't answer in time."));
    } catch (e) {
      if (stopped) return;
      const final = e instanceof ApiRequestError && e.status >= 400 && e.status < 500 && e.status !== 429;
      if (final || Date.now() - started > giveUpMs) return onError(e);
    }
    timer = window.setTimeout(() => void tick(), everyMs);
  };
  timer = window.setTimeout(() => void tick(), everyMs);
  return () => {
    stopped = true;
    window.clearTimeout(timer);
  };
}
