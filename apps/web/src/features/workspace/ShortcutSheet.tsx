import { Fragment, type ReactNode } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../../components/ui/dialog";
import { Kbd } from "../../components/ui/kbd";
import { isMac } from "../../lib/utils";

const mod = isMac ? "⌘" : "Ctrl";

const GROUPS: { title: string; rows: [ReactNode, string][] }[] = [
  {
    title: "Furniture",
    rows: [
      [<><Kbd>Tab</Kbd></>, "Select the next item on the plan"],
      [<><Kbd>←</Kbd><Kbd>→</Kbd><Kbd>↑</Kbd><Kbd>↓</Kbd></>, "Move 5 cm (hold Shift for 25 cm)"],
      [<><Kbd>R</Kbd></>, "Turn 15° clockwise"],
      [<><Kbd>Shift</Kbd><Kbd>R</Kbd></>, "Turn 15° counter-clockwise"],
      [<><Kbd>{mod}</Kbd><Kbd>D</Kbd></>, "Duplicate"],
      [<><Kbd>Delete</Kbd></>, "Remove"],
      [<><Kbd>Esc</Kbd></>, "Clear the selection"],
    ],
  },
  {
    title: "Fix walls",
    rows: [
      [<><Kbd>Tab</Kbd></>, "Move between corners and walls"],
      [<><Kbd>←</Kbd><Kbd>→</Kbd><Kbd>↑</Kbd><Kbd>↓</Kbd></>, "Move the focused corner"],
      [<><Kbd>Enter</Kbd></>, "Select the focused wall"],
    ],
  },
  {
    title: "Room",
    rows: [
      [<><Kbd>{mod}</Kbd><Kbd>Z</Kbd></>, "Undo"],
      [isMac ? <><Kbd>⇧</Kbd><Kbd>⌘</Kbd><Kbd>Z</Kbd></> : <><Kbd>Ctrl</Kbd><Kbd>Y</Kbd></>, "Redo"],
      [<><Kbd>{mod}</Kbd><Kbd>S</Kbd></>, "Save"],
      [<><Kbd>?</Kbd></>, "Show these shortcuts"],
    ],
  },
];

/** "?" dialog listing the editor's keyboard shortcuts. */
export function ShortcutSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>Click the plan or the 3D view first so it has focus. In 3D the arrows follow the camera, and Tab doesn't pick items. Every edit can also be typed in the right-hand panel.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          {GROUPS.map((g) => (
            <section key={g.title} aria-label={g.title} className="grid gap-1.5">
              <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">{g.title}</h3>
              <dl className="grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-1.5 text-sm">
                {g.rows.map(([keys, what]) => (
                  <Fragment key={what}>
                    <dt>{what}</dt>
                    <dd className="flex justify-end gap-1">{keys}</dd>
                  </Fragment>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
