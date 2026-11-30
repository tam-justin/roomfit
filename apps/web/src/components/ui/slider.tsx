import { forwardRef, type ComponentPropsWithoutRef, type ElementRef } from "react";
import { Slider as SliderPrimitive } from "radix-ui";
import { cn } from "../../lib/utils";

export const Slider = forwardRef<ElementRef<typeof SliderPrimitive.Root>, ComponentPropsWithoutRef<typeof SliderPrimitive.Root> & { thumbLabel?: string }>(
  function Slider({ className, thumbLabel, ...props }, ref) {
    return (
      <SliderPrimitive.Root
        ref={ref}
        className={cn("relative flex h-5 w-full touch-none items-center select-none data-[disabled]:opacity-50", className)}
        {...props}
      >
        <SliderPrimitive.Track className="relative h-1 w-full grow overflow-hidden rounded-full bg-surface-2">
          <SliderPrimitive.Range className="absolute h-full bg-primary" />
        </SliderPrimitive.Track>
        <SliderPrimitive.Thumb
          aria-label={thumbLabel}
          className="block size-4 rounded-full border-2 border-primary bg-surface shadow-sm transition-transform hover:scale-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        />
      </SliderPrimitive.Root>
    );
  },
);
