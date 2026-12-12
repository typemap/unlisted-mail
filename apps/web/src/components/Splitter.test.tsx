import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { Splitter, KEY_STEP, KEY_STEP_LARGE } from "./Splitter";

function Harness({ initial = 300 }: { initial?: number }) {
  const [v, setV] = useState(initial);
  return (
    <Splitter
      label="Resize test"
      value={v}
      min={200}
      max={400}
      defaultValue={300}
      onChange={setV}
    />
  );
}

const sep = () => screen.getByRole("separator", { name: "Resize test" });

describe("Splitter keyboard", () => {
  it("exposes separator semantics", () => {
    render(<Harness />);
    expect(sep()).toHaveAttribute("aria-valuenow", "300");
    expect(sep()).toHaveAttribute("aria-valuemin", "200");
    expect(sep()).toHaveAttribute("aria-valuemax", "400");
    expect(sep()).toHaveAttribute("aria-orientation", "vertical");
  });

  it("resizes with arrows and shift-arrows", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    sep().focus();
    await user.keyboard("{ArrowRight}");
    expect(sep()).toHaveAttribute("aria-valuenow", String(300 + KEY_STEP));
    await user.keyboard("{Shift>}{ArrowLeft}{/Shift}");
    expect(sep()).toHaveAttribute("aria-valuenow", String(300 + KEY_STEP - KEY_STEP_LARGE));
  });

  it("clamps to max and min", async () => {
    const user = userEvent.setup();
    render(<Harness initial={390} />);
    sep().focus();
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(sep()).toHaveAttribute("aria-valuenow", "400");
    await user.keyboard("{Home}");
    expect(sep()).toHaveAttribute("aria-valuenow", "200");
    await user.keyboard("{ArrowLeft}");
    expect(sep()).toHaveAttribute("aria-valuenow", "200");
    await user.keyboard("{End}");
    expect(sep()).toHaveAttribute("aria-valuenow", "400");
    await user.keyboard("{Enter}");
    expect(sep()).toHaveAttribute("aria-valuenow", "300");
  });
});
