import { afterEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { TooltipProvider } from "../../components/ui/tooltip";
import { DoorsToggle, useDoorsOpen } from "./DoorsToggle";

function Harness() {
  const [open, setOpen] = useDoorsOpen();
  return (
    <TooltipProvider>
      <DoorsToggle open={open} onOpenChange={setOpen} />
      <output data-testid="state">{open ? "open" : "closed"}</output>
    </TooltipProvider>
  );
}

describe("DoorsToggle", () => {
  afterEach(() => window.localStorage.clear());

  it("starts with doors open and toggles them closed and back", () => {
    render(<Harness />);
    const toggle = screen.getByRole("button", { name: "Doors closed" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("state")).toHaveTextContent("open");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("state")).toHaveTextContent("closed");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "false");
  });

  it("remembers the choice for this viewer", () => {
    const first = render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Doors closed" }));
    expect(window.localStorage.getItem("roomfit.doors3d")).toBe("closed");
    first.unmount();
    render(<Harness />);
    expect(screen.getByRole("button", { name: "Doors closed" })).toHaveAttribute("aria-pressed", "true");
  });
});
