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

  // Follow outside changes (undo, unit switch) unless the user is typing.
  useEffect(() => {
    if (!focused.current) {
      setDraft(formatted);
      setError(null);
    }
  }, [formatted]);

  const commit = () => {
    if (draft.trim() === formatted) {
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
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
          } else if (e.key === "Escape") {
            e.preventDefault();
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
