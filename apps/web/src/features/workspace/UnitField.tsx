import { useEffect, useId, useRef, useState } from "react";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { formatLength, lengthHint, parseLength, type Units } from "../../lib/units";
import { cn } from "../../lib/utils";

/**
 * Length input in the current units. Shows the formatted value, accepts either
 * unit system when typing, and commits on Enter or blur. Escape reverts.
 */
export function UnitField({
  label,
  value,
  units,
  onCommit,
  disabled,
  min = 0.05,
  max = 6,
  className,
}: {
  label: string;
  value: number;
  units: Units;
  onCommit: (metres: number) => void;
  disabled?: boolean;
  min?: number;
  max?: number;
  className?: string;
}) {
  const id = useId();
  const errId = `${id}-err`;
  const formatted = formatLength(value, units);
  const [draft, setDraft] = useState(formatted);
  const focused = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const skipCommit = useRef(false);
  // True while the draft holds typing that hasn't been committed. A committed draft is never committed again: the
  // value it measured may have changed meaning since (a door position flips to the other wall end past the middle).
  const dirty = useRef(false);

  // Follow outside changes (undo, unit switch, the result of a commit) unless the user is typing.
  useEffect(() => {
    if (!focused.current || !dirty.current) {
      // The draft now shows the value: whatever was typed before (even a refused draft) is gone.
      dirty.current = false;
      setDraft(formatted);
      setError(null);
    }
  }, [formatted]);

  // Unmounted while the user is typing (e.g. picking another wall on the plan, which is selected on pointer-down
  // before this field's blur, and the details are keyed by wall): the typing is committed to what it was typed for.
  // This instance's onCommit is that one's; a draft that isn't a usable length is dropped.
  const pending = useRef({ draft, units, min, max, onCommit });
  pending.current = { draft, units, min, max, onCommit };
  useEffect(
    () => () => {
      if (!focused.current || !dirty.current) return;
      const p = pending.current;
      const m = parseLength(p.draft, p.units);
      if (m !== null && m >= p.min && m <= p.max) p.onCommit(m);
    },
    [],
  );

  const commit = () => {
    if (!dirty.current || draft.trim() === formatted) {
      dirty.current = false;
      setDraft(formatted);
      setError(null);
      return;
    }
    const m = parseLength(draft, units);
    if (m === null) {
      setError(`Type a length, ${lengthHint(units)}`);
      return;
    }
    if (m < min || m > max) {
      setError(`Use a length between ${formatLength(min, units)} and ${formatLength(max, units)}`);
      return;
    }
    setError(null);
    dirty.current = false;
    onCommit(m);
    setDraft(formatLength(m, units));
  };

  return (
    <div className={cn("grid gap-1.5", className)}>
      <Label htmlFor={id} className="text-xs text-muted-foreground">
        {label}
      </Label>
      <Input
        id={id}
        value={draft}
        disabled={disabled}
        inputMode="text"
        autoComplete="off"
        spellCheck={false}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errId : undefined}
        className="tabular h-8 px-2.5"
        onFocus={(e) => {
          focused.current = true;
          e.currentTarget.select();
        }}
        onBlur={() => {
          focused.current = false;
          if (skipCommit.current) {
            skipCommit.current = false;
            return;
          }
          commit();
        }}
        onChange={(e) => {
          dirty.current = true;
          setDraft(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            dirty.current = false;
            setDraft(formatted);
            setError(null);
            skipCommit.current = true;
            e.currentTarget.blur();
          }
        }}
      />
      {error && (
        <p id={errId} role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
