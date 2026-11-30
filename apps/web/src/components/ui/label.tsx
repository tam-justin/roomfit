import { forwardRef, type ComponentPropsWithoutRef, type ElementRef } from "react";
import { Label as LabelPrimitive } from "radix-ui";
import { cn } from "../../lib/utils";

export const Label = forwardRef<ElementRef<typeof LabelPrimitive.Root>, ComponentPropsWithoutRef<typeof LabelPrimitive.Root>>(
  function Label({ className, ...props }, ref) {
    return (
      <LabelPrimitive.Root
        ref={ref}
        className={cn("text-sm font-medium text-foreground select-none peer-disabled:opacity-50", className)}
        {...props}
      />
    );
  },
);
