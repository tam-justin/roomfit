import { forwardRef, type ComponentPropsWithoutRef, type ElementRef } from "react";
import { ScrollArea as ScrollPrimitive } from "radix-ui";
import { cn } from "../../lib/utils";

export const ScrollArea = forwardRef<ElementRef<typeof ScrollPrimitive.Root>, ComponentPropsWithoutRef<typeof ScrollPrimitive.Root>>(
  function ScrollArea({ className, children, ...props }, ref) {
    return (
      <ScrollPrimitive.Root ref={ref} className={cn("relative overflow-hidden", className)} {...props}>
        <ScrollPrimitive.Viewport className="size-full rounded-[inherit] [&>div]:!block">{children}</ScrollPrimitive.Viewport>
        <ScrollPrimitive.Scrollbar orientation="vertical" className="flex w-2.5 touch-none p-0.5 select-none">
          <ScrollPrimitive.Thumb className="relative flex-1 rounded-full bg-border" />
        </ScrollPrimitive.Scrollbar>
        <ScrollPrimitive.Corner />
      </ScrollPrimitive.Root>
    );
  },
);
