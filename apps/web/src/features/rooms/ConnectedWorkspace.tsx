import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "react-router-dom";
import type { Room } from "@roomfit/schema";
import { LoaderCircle } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../components/ui/dialog";
import { toast } from "../../components/ui/sonner";
import { api, staleCurrent, toApiUnits } from "../../data/api";
import type { RoomDetail } from "../../data/types";
import { useUnits } from "../../lib/preferences";
import { getSession, onSessionChange } from "../../lib/session";
import { readStash, removeStash, writeStash } from "./unsavedStash";
import type { Candidate } from "../plan/FloorPlan";
import { ProductLinkField, type ProductRequest } from "../fit/ProductLinkField";
import { ChatPanel } from "../workspace/ChatPanel";
import { RoomWorkspace, SaveHandledError, type WorkspaceHandle } from "../workspace/RoomWorkspace";
import { HistoryPopover } from "./HistoryPopover";
import { ShareDialog } from "./ShareDialog";
import { useRoomChat } from "./useRoomChat";

/** `mine` is the room to store; `from` is the editor room it was made from, when they differ (dismissals pruned on save). */
type Conflict = { mine: Room; from?: Room; current: { version: number; layout: Room } };

/**
 * The room workspace wired to the API: saves with `baseVersion` (409 → "changed elsewhere" dialog), version
 * history with compare/restore/undo, share, product links in "will it fit", and the assistant.
 * Local undo/redo stays for unsaved edits; the server versions are the saved history.
 */
export function ConnectedWorkspace({ detail }: { detail: RoomDetail & { layout: Room; version: number } }) {
  const roomId = detail.room.id;
  const qc = useQueryClient();
  const units = useUnits();
  const handle = useRef<WorkspaceHandle | null>(null);
  const [version, setVersionState] = useState(detail.version);
  const versionRef = useRef(version);
  const [dirty, setDirty] = useState(false);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [resolving, setResolving] = useState<"reload" | "keep" | null>(null);
  const [compare, setCompare] = useState<{ room: Room; label: string; version: number | null } | null>(null);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  /** A product link from the assistant to show in Will it fit (paste box or typed size). */
  const [productRequest, setProductRequest] = useState<ProductRequest | null>(null);
  const clearProductRequest = useCallback(() => setProductRequest(null), []);

  const setVersion = useCallback(
    (v: number, layout: Room) => {
      versionRef.current = v;
      setVersionState(v);
      // Coming back to this page shows what the server now holds; the dashboard thumbnail is out of date.
      qc.setQueryData<RoomDetail>(["room", roomId], (d) => (d ? { ...d, version: v, layout } : d));
      void qc.invalidateQueries({ queryKey: ["rooms"] });
    },
    [qc, roomId],
  );

  const onSave = useCallback(
    async (room: Room, from: Room) => {
      try {
        const out = await api.saveLayout(roomId, versionRef.current, room, toApiUnits(units));
        setVersion(out.version, room);
      } catch (e) {
        const current = staleCurrent(e);
        if (current) {
          setConflict({ mine: room, from, current });
          throw new SaveHandledError();
        }
        throw e;
      }
    },
    [roomId, units, setVersion],
  );

  const reload = (current: { version: number; layout: Room }) => {
    handle.current?.load(current.layout);
    setVersion(current.version, current.layout);
    setCompare(null);
  };

  const resolve = async (choice: "reload" | "keep") => {
    if (!conflict) return;
    if (choice === "reload") {
      reload(conflict.current);
      setConflict(null);
      toast("Loaded the latest version");
      return;
    }
    setResolving("keep");
    try {
      const out = await api.saveLayout(roomId, conflict.current.version, conflict.mine, toApiUnits(units));
      handle.current?.markSaved(conflict.mine, conflict.from);
      setVersion(out.version, conflict.mine);
      setConflict(null);
      toast.success("Layout saved");
    } catch (e) {
      const current = staleCurrent(e);
      if (current) setConflict({ ...conflict, current });
      else toast.error("Couldn't save the layout", { description: e instanceof Error ? e.message : undefined });
    } finally {
      setResolving(null);
    }
  };

  // Leaving the room inside the app (back arrow, links, the browser's Back) with unsaved edits asks first. Reads the
  // editor's live state, so a finished save, "Load the latest" or an applied chat change never triggers it.
  const blocker = useBlocker(({ currentLocation, nextLocation }) => Boolean(handle.current?.dirty()) && currentLocation.pathname !== nextLocation.pathname);
  const blockerRef = useRef(blocker);
  blockerRef.current = blocker;
  const [leaving, setLeaving] = useState(false);
  const saveAndLeave = async () => {
    setLeaving(true);
    const ok = (await handle.current?.save()) ?? false;
    setLeaving(false);
    // Read after the save: the blocker of the render that started it may be out of date.
    const b = blockerRef.current;
    if (b.state !== "blocked") return;
    if (ok) b.proceed();
    else b.reset();
  };

  // A session that expires mid-edit (a 401 signs the tab out) unmounts this page before anything can ask, so the
  // unsaved edits are kept for this account and room (unsavedStash.ts) and offered back after signing in again.
  useEffect(() => {
    const off = onSessionChange(({ previous, ended }) => {
      const h = handle.current;
      if (ended !== "expired" || !previous || !h?.dirty()) return;
      writeStash(previous.email, roomId, versionRef.current, h.room());
    });
    return () => void off();
  }, [roomId]);
  useEffect(() => {
    const email = getSession()?.email;
    const kept = email ? readStash(email, roomId) : null;
    if (!email || !kept) return;
    let cancelled = false;
    void (async () => {
      // The version this page was opened with may come from the cache: ask the server what it holds now.
      let fresh: RoomDetail;
      try {
        fresh = await qc.fetchQuery({ queryKey: ["room", roomId], queryFn: () => api.getRoom(roomId), staleTime: 0 });
      } catch {
        return; // kept for the next visit
      }
      const h = handle.current;
      if (cancelled || !h) return;
      removeStash(email, roomId);
      if (fresh.version !== kept.version || versionRef.current !== kept.version) {
        toast("Your unsaved changes couldn't be brought back", {
          description: "This room was saved again while you were signed out, so they were dropped.",
        });
        return;
      }
      h.edit(kept.layout, "restore unsaved changes");
      toast.success("Your unsaved changes are back", {
        description: "They were kept while you signed in again. Save to keep them.",
        action: { label: "Discard all", onClick: () => void handle.current?.revert() },
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [roomId, qc]);

  const onStale = useCallback((current: { version: number; layout: Room }) => {
    setConflict((c) => c ?? { mine: handle.current?.room() ?? current.layout, current });
  }, []);

  const chat = useRoomChat({
    roomId,
    units,
    handle,
    getVersion: () => versionRef.current,
    onApplied: (v, layout) => {
      setVersion(v, layout);
      setCompare(null);
    },
    onPreview: (layout) => setCompare(layout ? { room: layout, label: "the suggested change", version: null } : null),
    onCandidates: setCandidates,
    onStale,
    onProductFallback: (req) => {
      setProductRequest(req);
      handle.current?.openFit();
    },
  });

  const compareVersion = async (v: number | null) => {
    if (v === null) {
      setCompare(null);
      return;
    }
    try {
      const out = await api.getVersion(roomId, v);
      setCompare({ room: out.layout, label: `version ${v}`, version: v });
    } catch (e) {
      toast.error(`Couldn't load version ${v}`, { description: e instanceof Error ? e.message : undefined });
    }
  };

  const restore = async (v: number) => {
    try {
      const old = await api.getVersion(roomId, v);
      const out = await api.saveLayout(roomId, versionRef.current, old.layout, toApiUnits(units));
      handle.current?.load(old.layout);
      setVersion(out.version, old.layout);
      setCompare(null);
      toast.success(`Restored version ${v}`, { description: `Saved as version ${out.version}.` });
    } catch (e) {
      const current = staleCurrent(e);
      if (current) setConflict({ mine: handle.current?.room() ?? current.layout, current });
      else toast.error("Couldn't restore that version", { description: e instanceof Error ? e.message : undefined });
    }
  };

  const undo = async () => {
    try {
      const out = await api.undo(roomId, versionRef.current);
      handle.current?.load(out.layout);
      setVersion(out.version, out.layout);
      setCompare(null);
      toast.success("Went back one version");
    } catch (e) {
      const current = staleCurrent(e);
      if (current) setConflict({ mine: handle.current?.room() ?? current.layout, current });
      else toast.error("Couldn't undo", { description: e instanceof Error ? e.message : undefined });
    }
  };

  return (
    <>
      <RoomWorkspace
        name={detail.room.name}
        room={detail.layout}
        backTo={{ href: "/", label: "All rooms" }}
        handleRef={handle}
        onSave={onSave}
        onDirtyChange={setDirty}
        compareRoom={compare?.room}
        compareLabel={compare?.label}
        candidates={candidates}
        headerActions={
          <>
            <HistoryPopover
              roomId={roomId}
              version={version}
              dirty={dirty}
              comparing={compare?.version ?? null}
              onCompare={compareVersion}
              onRestore={restore}
              onUndo={undo}
            />
            <ShareDialog
              roomId={roomId}
              initial={{ shareEnabled: detail.room.shareEnabled, shareCode: detail.room.shareCode, shareUrl: detail.room.shareUrl }}
              onChange={() => void qc.invalidateQueries({ queryKey: ["rooms"] })}
            />
          </>
        }
        renderFitSizeSource={(fill, clear) => (
          <ProductLinkField roomId={roomId} units={units} fill={fill} clear={clear} request={productRequest} onRequestHandled={clearProductRequest} />
        )}
        renderChat={({ onClose }) => <ChatPanel onClose={onClose} onSend={chat.send} messages={chat.bubbles} busy={chat.busy} notice={chat.notice} />}
      />

      <Dialog open={conflict !== null} onOpenChange={(o) => !o && resolving === null && setConflict(null)}>
        <DialogContent hideClose>
          <DialogHeader>
            <DialogTitle>This room changed elsewhere</DialogTitle>
            <DialogDescription>
              A newer version was saved {conflict ? `(version ${conflict.current.version})` : ""}, maybe in another tab or by the assistant. Load it, or
              keep your layout and save it on top.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button onClick={() => void resolve("reload")} disabled={resolving !== null}>
              Load the latest
            </Button>
            <Button variant="primary" onClick={() => void resolve("keep")} disabled={resolving !== null}>
              {resolving === "keep" && <LoaderCircle className="animate-spin" />}
              Keep mine
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={blocker.state === "blocked"} onOpenChange={(o) => !o && !leaving && blocker.reset?.()}>
        <DialogContent hideClose role="alertdialog">
          <DialogHeader>
            <DialogTitle>Leave without saving?</DialogTitle>
            <DialogDescription>Your changes to this room aren't saved yet. If you leave now, they're lost.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button onClick={() => blocker.reset?.()} disabled={leaving}>
              Stay
            </Button>
            <Button variant="danger-ghost" onClick={() => blocker.proceed?.()} disabled={leaving}>
              Leave without saving
            </Button>
            <Button variant="primary" onClick={() => void saveAndLeave()} disabled={leaving}>
              {leaving && <LoaderCircle className="animate-spin" />}
              Save and leave
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
