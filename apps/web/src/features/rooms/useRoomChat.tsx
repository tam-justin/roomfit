import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Room } from "@roomfit/schema";
import { Button } from "../../components/ui/button";
import { api, ApiRequestError, staleCurrent, toApiUnits } from "../../data/api";
import type { ChatCandidate, ChatMessageRow, ChatReply, ChatStarted, ProductResult } from "../../data/types";
import { formatLength, formatSize, type Units } from "../../lib/units";
import type { Candidate } from "../plan/FloorPlan";
import { ITEM_CATALOG } from "../editor/catalog";
import type { ProductRequest } from "../fit/ProductLinkField";
import { lookupStepText, pollLookup, productSource } from "../fit/productLookup";
import { guessItemType, itemForSpot } from "../fit/useFitSearch";
import type { ChatBubble } from "../workspace/ChatPanel";
import type { WorkspaceHandle } from "../workspace/RoomWorkspace";
import { pollChatTurn } from "./chatTurn";

/** Items that are new or moved, turned or resized between two layouts. */
export function changedItemIds(before: Room, after: Room): string[] {
  const old = new Map(before.items.map((i) => [i.id, i]));
  return after.items
    .filter((i) => {
      const o = old.get(i.id);
      return !o || o.center[0] !== i.center[0] || o.center[1] !== i.center[1] || o.angle !== i.angle || o.size.some((v, k) => v !== i.size[k]);
    })
    .map((i) => i.id);
}

type Found = Extract<ProductResult, { ok: true }>;

/** "LACK Side table: 1′ 10″ × 1′ 10″ × 1′ 6″" in the user's units. */
const foundText = (p: Found, units: Units) => `${p.name}: ${formatSize(p.size[0], p.size[1], units)} × ${formatLength(p.size[2], units)}`;
const badgeFor = (p: Found): ChatBubble["badge"] => {
  const source = productSource(p);
  return { text: source.check ? "Found by web search — check the sizes" : source.text, warn: source.check };
};

/** The product lookup a stored assistant turn is still waiting for (result `lookup`), if any. */
const pendingLookup = (m: ChatMessageRow): string | null => {
  const id = m.result === "lookup" ? (m.command as { lookupId?: unknown } | null)?.lookupId : undefined;
  return typeof id === "string" ? id : null;
};

const LOOKUP_REPLY = "Reading that product…";
const isStarted = (r: ChatReply | ChatStarted): r is ChatStarted => "turnId" in r;

function historyBubble(m: ChatMessageRow): ChatBubble {
  const tone = m.role === "assistant" && m.result && m.result !== "lookup" && m.result !== "running" ? (m.result as ChatBubble["tone"]) : undefined;
  const text = m.result === "preview" && m.confirmed ? `${m.text}\n(Applied.)` : m.text;
  return { id: `h${m.id}`, role: m.role, text, tone: tone === "preview" && !m.confirmed ? "preview" : tone };
}

interface Deps {
  roomId: string;
  units: Units;
  handle: RefObject<WorkspaceHandle | null>;
  /** The server version the editor is based on, read when a request goes out (updated as soon as a save lands). */
  getVersion: () => number;
  /** The server now holds `layout` at `version` (applied or confirmed). */
  onApplied: (version: number, layout: Room) => void;
  /** Show (or clear) the assistant's proposed layout as the compare overlay. */
  onPreview: (layout: Room | null) => void;
  /** Ghost placements from a "will it fit" answer. */
  onCandidates: (c: Candidate[]) => void;
  /** The room changed elsewhere: offer to reload. */
  onStale: (current: { version: number; layout: Room }) => void;
  /** A product link couldn't be read: open the Will-it-fit panel's paste box or typed size for it. */
  onProductFallback: (req: ProductRequest) => void;
}

/** The assistant panel's data: stored history, this session's turns and the actions on them. */
type Blocked = { kind: "send"; text: string } | { kind: "confirm"; messageId: number; bubbleId: string; userText: string };

export function useRoomChat({ roomId, units, handle, getVersion, onApplied, onPreview, onCandidates, onStale, onProductFallback }: Deps) {
  // Fetched fresh each time the panel mounts (turns finish in the background while the user is elsewhere), then
  // kept: this session's turns are added locally.
  const history = useQuery({ queryKey: ["chat", roomId], queryFn: () => api.chatHistory(roomId), staleTime: Infinity, refetchOnMount: "always" });
  const [turns, setTurns] = useState<ChatBubble[]>([]);
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState<Blocked | null>(null);
  /** The assistant saved a change while the user had unsaved edits; offered as a reload instead of applied. */
  const [behind, setBehind] = useState<{ version: number; layout: Room } | null>(null);
  const [pending, setPending] = useState<number | null>(null);
  const seq = useRef(0);
  /**
   * Stops for the background work being polled (live turns and pending ones from the history): product lookups by
   * lookup ID, chat turns by `turn:<id>`.
   */
  const polls = useRef(new Map<string, () => void>());
  /** Pending turns from the history whose lookup has since finished, by message ID. */
  const [resolved, setResolved] = useState<Record<number, Partial<ChatBubble>>>({});
  /** Running turns from the history that finished here: their live reply replaces the stored bubble. */
  const [replaced, setReplaced] = useState<Set<number>>(new Set());
  const handledTurns = useRef(new Set<number>());
  const busyRef = useRef(false);
  busyRef.current = busy;

  useEffect(() => {
    const running = polls.current;
    return () => {
      for (const stop of running.values()) stop();
      running.clear();
    };
  }, []);

  // A turn stored while its job or lookup was still running (e.g. the page was reloaded): follow it to its outcome.
  useEffect(() => {
    for (const m of history.data ?? []) {
      if (m.role === "assistant" && m.result === "running") {
        const key = `turn:${m.id}`;
        // Each stored running turn is followed once per mount (the history query isn't refetched, so it still
        // says `running` after the turn finished here).
        if (handledTurns.current.has(m.id)) continue;
        handledTurns.current.add(m.id);
        const stop = pollChatTurn(
          roomId,
          m.id,
          (reply) => {
            polls.current.delete(key);
            // Shown like a live reply (Confirm/Discard, spots, the stale notice) in place of the "Thinking…" bubble.
            const userText = [...(history.data ?? [])].reverse().find((q) => q.id < m.id && q.role === "user")?.text ?? "";
            setReplaced((x) => new Set(x).add(m.id));
            handleReplyRef.current(reply, userText);
          },
          () => {
            polls.current.delete(key);
            setResolved((x) => ({ ...x, [m.id]: { tone: "error", text: "That didn't work, try again." } }));
          },
        );
        polls.current.set(key, stop);
        continue;
      }
      const lookupId = pendingLookup(m);
      if (!lookupId || polls.current.has(lookupId)) continue;
      const stop = pollLookup(
        roomId,
        lookupId,
        (l) => {
          if (l.state === "running" || !l.result) return;
          polls.current.delete(lookupId);
          const r = l.result;
          setResolved((x) => ({ ...x, [m.id]: r.ok ? { tone: "answer", text: foundText(r, units), badge: badgeFor(r) } : { tone: "clarify", text: r.reason } }));
        },
        () => polls.current.delete(lookupId),
      );
      polls.current.set(lookupId, stop);
    }
  }, [history.data, roomId, units]);

  const add = (b: Omit<ChatBubble, "id">) => {
    seq.current += 1;
    const id = `t${seq.current}`;
    setTurns((t) => [...t, { ...b, id }]);
    return id;
  };
  const patch = (id: string, p: Partial<ChatBubble>) => setTurns((t) => t.map((b) => (b.id === id ? { ...b, ...p } : b)));

  const load = useCallback(
    (v: number, layout: Room) => {
      const before = handle.current?.room();
      handle.current?.load(layout);
      onApplied(v, layout);
      if (before) handle.current?.highlight(changedItemIds(before, layout));
    },
    [handle, onApplied],
  );

  /** Show the server's new layout, unless the user started editing meanwhile: never drop their edits. */
  const apply = (v: number, layout: Room) => {
    if (handle.current?.dirty()) {
      setBehind({ version: v, layout });
      return;
    }
    setBehind(null);
    load(v, layout);
  };


  const placeCandidate = (c: ChatCandidate, name: string, bubbleId: string, fromProduct: boolean) => {
    const h = handle.current;
    if (!h) return;
    const room = h.room();
    const item = itemForSpot(room, { name, width: c.size[0], depth: c.size[1], height: c.size[2], fromProduct }, {
      center: c.center,
      angle: c.angle,
      size: c.size,
      score: 0,
      notes: [],
      wallIds: room.walls.map((w) => w.id),
      uncertain: null,
    });
    h.addItem(item, { save: true });
    onCandidates([]);
    patch(bubbleId, { actions: undefined, text: `${name} placed.` });
  };

  /**
   * Confirm a preview. The preview was planned on the saved version and the server applies it only on top of that
   * version, so with unsaved edits the user chooses: save them and ask again, or drop them and apply.
   */
  const confirm = async (messageId: number, bubbleId: string, userText: string, discarded = false) => {
    if (!discarded && handle.current?.dirty()) {
      setBlocked({ kind: "confirm", messageId, bubbleId, userText });
      return;
    }
    patch(bubbleId, { actions: <span className="text-xs text-muted-foreground">Applying…</span> });
    try {
      const out = await api.confirmChat(roomId, messageId);
      onPreview(null);
      setPending(null);
      setBehind(null);
      // The user just dropped their edits for this: load it even if the editor hasn't caught up yet.
      if (discarded) load(out.version, out.layout);
      else apply(out.version, out.layout);
      patch(bubbleId, { tone: "applied", actions: <span className="text-xs text-muted-foreground">Applied</span> });
    } catch (e) {
      const cur = staleCurrent(e);
      if (cur) onStale(cur);
      onPreview(null);
      setPending(null);
      patch(bubbleId, { actions: undefined, tone: "error", text: e instanceof Error ? e.message : "Couldn't apply that change." });
    }
  };

  const discard = (bubbleId: string) => {
    onPreview(null);
    setPending(null);
    patch(bubbleId, { tone: "clarify", actions: <span className="text-xs text-muted-foreground">Discarded</span> });
  };

  const handleReply = (r: ChatReply, userText: string) => {
    switch (r.kind) {
      case "applied":
        // A reply for a version the editor is already past (e.g. picked up after a reload and a save) isn't loaded.
        if (r.version > getVersion()) apply(r.version, r.layout);
        add({ role: "assistant", tone: "applied", text: r.reply });
        return;
      case "preview": {
        onPreview(r.proposedLayout);
        setPending(r.messageId);
        const id = add({ role: "assistant", tone: "preview", text: `${r.reply}\nThe dashed outline on the plan shows the change.` });
        patch(id, {
          actions: (
            <>
              <Button size="sm" variant="primary" className="h-7" onClick={() => void confirm(r.messageId, id, userText)}>
                Confirm
              </Button>
              <Button size="sm" variant="quiet" className="h-7" onClick={() => discard(id)}>
                Discard
              </Button>
            </>
          ),
        });
        return;
      }
      case "refused":
        add({ role: "assistant", tone: "refused", text: r.reply, reasons: r.reasons.length > 1 ? r.reasons : undefined });
        return;
      case "clarify":
        add({ role: "assistant", tone: "clarify", text: r.reply });
        return;
      case "answer": {
        const type = guessItemType(userText);
        const id = add({ role: "assistant", tone: "answer", text: r.reply });
        showSpots(id, r.candidates, type === "other" ? "New item" : ITEM_CATALOG[type].label);
        return;
      }
      case "lookup": {
        const id = add({ role: "assistant", text: lookupStepText(r.step) });
        followLookup(r.lookupId, id, r.url);
        return;
      }
      case "error":
        if (r.current) onStale(r.current);
        failed(r.reply, r.retryable, userText);
        return;
    }
  };

  const handleReplyRef = useRef(handleReply);
  handleReplyRef.current = handleReply;

  /** An error bubble, with "Try again" when asking again may work. */
  const failed = (msg: string, retryable: boolean, userText: string) => {
    const id = add({ role: "assistant", tone: "error", text: msg });
    if (!retryable) return;
    patch(id, {
      actions: (
        <Button
          size="sm"
          className="h-7"
          onClick={() => {
            if (busyRef.current) return;
            patch(id, { actions: undefined });
            void sendNow(userText, "retry");
          }}
        >
          Try again
        </Button>
      ),
    });
  };

  /** Wait for a background chat turn: polls every 2 s while the panel shows "Thinking…". */
  const waitForTurn = (turnId: number) =>
    new Promise<ChatReply>((resolve, reject) => {
      const key = `turn:${turnId}`;
      const stop = pollChatTurn(
        roomId,
        turnId,
        (reply) => {
          polls.current.delete(key);
          resolve(reply);
        },
        (e) => {
          polls.current.delete(key);
          reject(e);
        },
      );
      polls.current.set(key, () => {
        stop();
        reject(new Error("stopped"));
      });
    });

  /** Ghosts on the plan and in 3D for a fit answer's spots, with "Place here" for the best three. */
  const showSpots = (id: string, candidates: ChatCandidate[], name: string, fromProduct = false) => {
    const spots = candidates.slice(0, 3);
    onCandidates(candidates.map((c, i) => ({ center: c.center, angle: c.angle, size: c.size, label: String(i + 1) })));
    if (!spots.length) return;
    patch(id, {
      actions: (
        <>
          {spots.map((c, i) => (
            <Button key={i} size="sm" className="h-7" onClick={() => placeCandidate(c, name, id, fromProduct)}>
              Place here{spots.length > 1 ? ` (${i + 1})` : ""}
            </Button>
          ))}
          <Button
            size="sm"
            variant="quiet"
            className="h-7"
            onClick={() => {
              onCandidates([]);
              patch(id, { actions: undefined });
            }}
          >
            Hide spots
          </Button>
        </>
      ),
    });
  };

  const fallbackActions = (url: string, reason: string, canPaste: boolean) => (
    <>
      {canPaste && (
        <Button size="sm" className="h-7" onClick={() => onProductFallback({ url, mode: "paste", reason })}>
          Paste details
        </Button>
      )}
      <Button size="sm" className="h-7" onClick={() => onProductFallback({ url, mode: "type", reason })}>
        Type the size
      </Button>
    </>
  );

  /**
   * A product lookup finished: show the product and its size (from the lookup, never the model), then the fit from
   * the same findSpots the Will-it-fit panel uses (POST /rooms/{id}/fit). A failure says why and offers the paste
   * box or a typed size.
   */
  const lookupFinished = async (id: string, result: ProductResult, url: string) => {
    if (!result.ok) {
      patch(id, { tone: "clarify", text: result.reason, actions: fallbackActions(url, result.reason, Boolean(result.canPaste)) });
      return;
    }
    const found = foundText(result, units);
    patch(id, { tone: "answer", text: `${found}\nChecking where it fits…`, badge: badgeFor(result) });
    const [width, depth, height] = result.size;
    try {
      const fit = await api.fit(roomId, { width, depth, height, units: toApiUnits(units) });
      const n = fit.spots.length;
      const why = fit.failed.length ? fit.failed.slice(0, 2).map((f) => f.message).join("; also, ") : "no place passed the checks";
      const summary = n ? `It fits in ${n} spot${n === 1 ? "" : "s"}, best first (dashed on the plan).` : `It doesn't fit: ${why}.`;
      const unsure = fit.uncertain ? ` ${fit.uncertain.replace(/\.$/, "")}.` : "";
      patch(id, { text: `${found}\n${summary}${unsure}` });
      showSpots(id, fit.spots, result.name.slice(0, 60), result.via === "page");
    } catch (e) {
      const reason = e instanceof Error ? e.message : "Couldn't check where it fits.";
      patch(id, { text: `${found}\n${reason}`, actions: fallbackActions(url, reason, false) });
    }
  };

  /** Poll a chat lookup and update its bubble in place (step, then the outcome). */
  const followLookup = (lookupId: string, id: string, url: string) => {
    const stop = pollLookup(
      roomId,
      lookupId,
      (l) => {
        if (l.state === "running") {
          patch(id, { text: lookupStepText(l.step) });
          return;
        }
        polls.current.delete(lookupId);
        if (l.result) void lookupFinished(id, l.result, url);
      },
      (e) => {
        polls.current.delete(lookupId);
        patch(id, { tone: "error", text: e instanceof Error ? e.message : "Couldn't read that product." });
      },
    );
    polls.current.set(lookupId, stop);
  };

  const sendNow = async (text: string, userBubble?: string) => {
    if (!userBubble) add({ role: "user", text });
    setBusy(true);
    try {
      const out = await api.chat(roomId, text, getVersion());
      if (!isStarted(out)) handleReply(out, text);
      else if (out.lookup) handleReply({ kind: "lookup", reply: LOOKUP_REPLY, messageId: out.turnId, ...out.lookup }, text);
      else handleReply(await waitForTurn(out.turnId), text);
    } catch (e) {
      if (e instanceof Error && e.message === "stopped") return; // unmounted while waiting
      const cur = staleCurrent(e);
      if (cur) onStale(cur);
      const retryable = e instanceof ApiRequestError ? e.retryable : true;
      failed(e instanceof Error ? e.message : "The assistant couldn't answer.", retryable, text);
    } finally {
      setBusy(false);
    }
  };

  /** Unsaved local edits: the assistant would plan against the saved version, so save first. */
  const send = (text: string) => {
    if (pending !== null) onPreview(null);
    setPending(null);
    if (handle.current?.dirty()) {
      setBlocked({ kind: "send", text });
      return;
    }
    void sendNow(text);
  };

  /**
   * Save, then send against the version that save just made. For a blocked preview the original request is sent
   * again, so the assistant re-plans on top of the saved edits (the old preview can't be applied on them).
   */
  const saveAndContinue = async () => {
    const b = blocked;
    if (!b || !handle.current) return;
    if (!(await handle.current.save())) return; // the save failed; its toast or dialog says why
    setBlocked(null);
    if (b.kind === "send") {
      void sendNow(b.text);
      return;
    }
    onPreview(null);
    setPending(null);
    patch(b.bubbleId, { tone: "clarify", actions: <span className="text-xs text-muted-foreground">Replaced — asked again</span> });
    void sendNow(b.userText);
  };

  /** Drop the unsaved edits (back to the saved layout the preview was planned on), then apply the preview. */
  const discardAndApply = async () => {
    const b = blocked;
    if (!b || b.kind !== "confirm" || !handle.current) return;
    setBlocked(null);
    await handle.current.revert();
    void confirm(b.messageId, b.bubbleId, b.userText, true);
  };

  const reloadLatest = () => {
    if (!behind) return;
    setBehind(null);
    load(behind.version, behind.layout);
  };

  const bubbles = useMemo(
    () => [...(history.data ?? []).filter((m) => !replaced.has(m.id)).map((m) => ({ ...historyBubble(m), ...resolved[m.id] })), ...turns],
    [history.data, replaced, resolved, turns],
  );

  const notice =
    blocked || behind ? (
      <>
        {blocked && (
          <div className="grid gap-2 rounded-md bg-warning-soft p-2.5 text-sm" role="alert">
            <p>
              {blocked.kind === "send"
                ? "You have unsaved changes. Save them first so the assistant works on the layout you see."
                : "You have unsaved changes. The suggestion was made for your last saved layout, so it can't go on top of them."}
            </p>
            <div className="flex flex-wrap gap-1.5">
              <Button size="sm" variant="primary" className="h-7" onClick={() => void saveAndContinue()}>
                {blocked.kind === "send" ? "Save and send" : "Save my edits, then ask again"}
              </Button>
              {blocked.kind === "confirm" && (
                <Button size="sm" className="h-7" onClick={discardAndApply}>
                  Discard my edits and apply
                </Button>
              )}
              <Button size="sm" variant="quiet" className="h-7" onClick={() => setBlocked(null)}>
                Cancel
              </Button>
            </div>
          </div>
        )}
        {behind && (
          <div className="grid gap-2 rounded-md bg-primary-soft p-2.5 text-sm" role="status">
            <p>The assistant changed the room — reload to see it. Reloading drops your unsaved changes.</p>
            <div className="flex gap-1.5">
              <Button size="sm" className="h-7" onClick={reloadLatest}>
                Reload
              </Button>
              <Button size="sm" variant="quiet" className="h-7" onClick={() => setBehind(null)}>
                Keep editing
              </Button>
            </div>
          </div>
        )}
      </>
    ) : null;

  // Sending waits for the history: a turn saved before the history arrived would otherwise show up twice.
  return { bubbles, busy, send: history.isFetching ? undefined : send, notice };
}
