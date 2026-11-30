import { forwardRef, type InputHTMLAttributes } from "react";
import { cn } from "../../lib/utils";

export const inputClass =
  "flex h-9 w-full min-w-0 rounded-md border border-input bg-surface px-3 text-base text-foreground " +
  "placeholder:text-muted-foreground transition-colors " +
  "focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-ring focus-visible:border-ring " +
  "disabled:cursor-not-allowed disabled:opacity-50 " +
  "aria-invalid:border-danger aria-invalid:focus-visible:outline-danger";

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input(
  { className, type = "text", ...props },
  ref,
) {
  return <input ref={ref} type={type} className={cn(inputClass, className)} {...props} />;
});
