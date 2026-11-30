import { useCallback, useState } from "react";
import { DoorClosed, DoorOpen } from "lucide-react";
import { Toggle } from "../../components/ui/toggle";
import { Hint } from "../../components/ui/tooltip";
import { safeStorage } from "../../lib/utils";

const KEY = "roomfit.doors3d";

/** Whether the 3D view shows doors open (default) or closed; remembered per viewer. */
export function useDoorsOpen(): [boolean, (open: boolean) => void] {
  const [open, setOpenState] = useState(() => safeStorage.get(KEY) !== "closed");
  const setOpen = useCallback((next: boolean) => {
    setOpenState(next);
    safeStorage.set(KEY, next ? "open" : "closed");
  }, []);
  return [open, setOpen];
}

/** Icon toggle for the 3D view's corner: pressed = doors closed. */
export function DoorsToggle({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const label = open ? "Close doors" : "Open doors";
  return (
    <Hint label={label} side="left">
      <Toggle
        size="icon"
        aria-label="Doors closed"
        pressed={!open}
        onPressedChange={(closed) => onOpenChange(!closed)}
        className="size-9 border border-border bg-surface/95 shadow-pop"
      >
        {open ? <DoorOpen /> : <DoorClosed />}
      </Toggle>
    </Hint>
  );
}
