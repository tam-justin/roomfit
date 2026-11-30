import { describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { UnitField } from "./UnitField";

function setup(value: number) {
  const onCommit = vi.fn();
  const ui = (v: number) => <UnitField label="Length" value={v} units="metric" onCommit={onCommit} />;
  const r = render(ui(value));
  const input = screen.getByLabelText("Length") as HTMLInputElement;
  return { onCommit, input, setValue: (v: number) => r.rerender(ui(v)) };
}

describe("UnitField", () => {
  it("commits typed text once on Enter, and leaving the field afterwards commits nothing more", () => {
    const { onCommit, input, setValue } = setup(1);
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "240 cm" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenLastCalledWith(2.4);
    // The value comes back measured differently (as a door position does past the wall's middle).
    setValue(0.8);
    expect(input.value).toBe("80 cm");
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it("a refused draft never comes back: after outside changes, blur keeps the latest value", () => {
    const { onCommit, input, setValue } = setup(1);
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "abc" } });
    fireEvent.blur(input);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    // An undo (outside change) while the field isn't focused shows the value again.
    setValue(1.5);
    expect(input.value).toBe("150 cm");
    // Focused but untouched: another outside change still shows, and blur commits nothing.
    fireEvent.focus(input);
    setValue(2);
    expect(input.value).toBe("200 cm");
    fireEvent.blur(input);
    expect(onCommit).not.toHaveBeenCalled();
    expect(input.value).toBe("200 cm");
  });

  it("while the user is typing, an outside change doesn't overwrite the draft", () => {
    const { onCommit, input, setValue } = setup(1);
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "120 cm" } });
    setValue(1.1);
    expect(input.value).toBe("120 cm");
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenLastCalledWith(1.2);
  });

  it("unmounted while typing, a usable length is committed through its own onCommit; unusable typing is dropped", () => {
    const { onCommit, input } = setup(1);
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "150 cm" } });
    cleanup();
    expect(onCommit).toHaveBeenCalledWith(1.5);

    const second = setup(1);
    fireEvent.focus(second.input);
    fireEvent.change(second.input, { target: { value: "abc" } });
    cleanup();
    expect(second.onCommit).not.toHaveBeenCalled();
  });
});
