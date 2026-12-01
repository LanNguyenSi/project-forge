import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { CopyButton } from "@/components/CopyButton";

/**
 * One shared copy button (components/CopyButton.tsx) for the clone command on
 * /create and the new API token on /settings. It holds a 44 by 44 px hit box
 * around the 16 px glyph, so it meets the same floor as the Alert close button
 * and the sm Button, and the negative margins keep the line it sits in from
 * growing. These tests pin the button's own classes and behaviour; both pages
 * render this component (the last describe pins that neither has its own).
 */

const root = path.resolve(__dirname, "../..");
const read = (f: string) => readFileSync(path.join(root, f), "utf-8");

const TEXT = "git clone https://github.com/example/demo";

let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  writeText = vi.fn();
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  vi.useRealTimers();
});

function renderButton() {
  render(<CopyButton text={TEXT} />);
  const button = screen.getByRole("button", { name: "Copy to clipboard" });
  return { button, classes: button.className.split(/\s+/) };
}

describe("shared CopyButton target size and name", () => {
  it("carries a 44 by 44 px hit box (h-11 w-11)", () => {
    const { classes } = renderButton();
    expect(classes).toContain("h-11");
    expect(classes).toContain("w-11");
  });

  it("pulls the 44 px box back with negative margins so the line does not grow", () => {
    const { classes } = renderButton();
    expect(classes).toContain("-my-2.5");
    expect(classes).toContain("-mr-2.5");
  });

  it("keeps a visible focus outline on keyboard focus", () => {
    const { classes } = renderButton();
    expect(classes).toContain("focus-visible:outline-2");
    expect(classes).toContain("focus-visible:outline-offset-2");
    expect(classes).toContain("focus-visible:outline-current");
  });

  it("keeps the accessible name Copy to clipboard", () => {
    const { button } = renderButton();
    expect(button.getAttribute("aria-label")).toBe("Copy to clipboard");
    expect(button.getAttribute("type")).toBe("button");
  });
});

describe("shared CopyButton click behaviour", () => {
  it("writes its text to the clipboard on click", () => {
    const { button } = renderButton();
    fireEvent.click(button);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(TEXT);
  });

  it("shows the check glyph after a click and the copy glyph again after 2 s", () => {
    const { button } = renderButton();
    const glyphClass = () => button.querySelector("svg")?.getAttribute("class") ?? "";
    expect(glyphClass()).not.toContain("text-success");
    fireEvent.click(button);
    expect(glyphClass()).toContain("text-success");
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(glyphClass()).not.toContain("text-success");
  });
});

describe("both pages use the one shared component", () => {
  const pages = ["app/(dashboard)/create/page.tsx", "app/(dashboard)/settings/page.tsx"];
  for (const page of pages) {
    it(`${page} imports the shared component and defines no copy button of its own`, () => {
      const src = read(page);
      expect(src).toContain('import { CopyButton } from "@/components/CopyButton";');
      expect(src).toMatch(/<CopyButton text=\{/);
      expect(src).not.toMatch(/function CopyButton/);
      // the button in the markup still carries no size class of its own
      expect(src).not.toContain('aria-label="Copy to clipboard"');
    });
  }
});
