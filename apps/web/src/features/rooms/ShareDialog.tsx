import { useId, useState } from "react";
import { Check, Copy, LoaderCircle, Share2 } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../../components/ui/dialog";
import { Hint } from "../../components/ui/tooltip";
import { Input } from "../../components/ui/input";
import { Switch } from "../../components/ui/switch";
import { toast } from "../../components/ui/sonner";
import { api } from "../../data/api";
import type { ShareState } from "../../data/types";

export const shareLink = (code: string) => `${window.location.origin}/s/${code}`;

/** Share on/off with a copyable view-only link. Turning it off revokes the link; turning it on makes a new one. */
export function ShareDialog({ roomId, initial, onChange }: { roomId: string; initial: ShareState; onChange?: (s: ShareState) => void }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [share, setShare] = useState<ShareState>(initial);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const on = share.shareEnabled && Boolean(share.shareCode);
  const link = on && share.shareCode ? shareLink(share.shareCode) : "";

  const toggle = async (next: boolean) => {
    setBusy(true);
    try {
      const out = next ? await api.shareOn(roomId) : await api.shareOff(roomId);
      setShare(out);
      setCopied(false);
      onChange?.(out);
    } catch (e) {
      toast.error(next ? "Couldn't turn sharing on" : "Couldn't turn sharing off", { description: e instanceof Error ? e.message : undefined });
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      toast.success("Link copied");
    } catch {
      toast.error("Couldn't copy. Select the link and copy it yourself.");
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Hint label="Share">
        <Button variant="quiet" size="icon" aria-label="Share" onClick={() => setOpen(true)} data-shared={on || undefined}>
          <Share2 className={on ? "text-primary" : undefined} />
        </Button>
      </Hint>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Share this room</DialogTitle>
          <DialogDescription>Anyone with the link can see the floor plan and 3D view. They can't change anything.</DialogDescription>
        </DialogHeader>
        <div className="flex items-center justify-between gap-4 rounded-md border border-border px-3 py-2.5">
          <label htmlFor={id} className="grid gap-0.5">
            <span className="font-medium">View-only link</span>
            <span className="text-sm text-muted-foreground">{on ? "On" : "Off"}</span>
          </label>
          <div className="flex items-center gap-2">
            {busy && <LoaderCircle className="size-4 animate-spin text-muted-foreground" aria-hidden />}
            <Switch id={id} checked={on} disabled={busy} onCheckedChange={(v) => void toggle(v)} aria-label="Share with a link" />
          </div>
        </div>
        {on && (
          <div className="flex gap-2">
            <Input readOnly value={link} aria-label="Share link" className="tabular" onFocus={(e) => e.currentTarget.select()} />
            <Button onClick={() => void copy()}>
              {copied ? <Check /> : <Copy />}
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
        )}
        <p className="text-sm text-muted-foreground">
          Turning sharing off stops the link working right away. Turning it on again makes a new link.
        </p>
      </DialogContent>
    </Dialog>
  );
}
