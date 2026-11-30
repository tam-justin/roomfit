import { Toaster as Sonner } from "sonner";
import { usePreferences } from "../../lib/preferences";

/** App toaster: bottom-centre, themed with the app tokens. */
export function Toaster() {
  const { resolvedTheme } = usePreferences();
  return (
    <Sonner
      theme={resolvedTheme}
      position="bottom-center"
      toastOptions={{
        classNames: {
          toast: "!rounded-lg !border !border-border !bg-surface !text-foreground !shadow-pop !font-sans !text-base",
          description: "!text-muted-foreground",
          actionButton: "!bg-primary !text-primary-foreground",
        },
      }}
    />
  );
}

export { toast } from "sonner";
