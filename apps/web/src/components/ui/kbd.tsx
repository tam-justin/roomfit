import type { HTMLAttributes } from "react";
import { cn } from "../../lib/utils";

/** Keyboard key hint. Inverts inside dark tooltips via currentColor borders. */
export function Kbd({ className, ...props }: HTMLAttributes<HTMLElement>) {
  return (
    <kbd
      className={cn(
        "inline-flex h-5 min-w-5 items-center justify-center rounded-[4px] border border-current/25 px-1 font-sans text-xs font-medium opacity-80",
        className,
      )}
      {...props}
    />
  );
}
