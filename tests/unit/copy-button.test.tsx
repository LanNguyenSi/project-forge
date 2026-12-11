import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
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
  writeText = vi.fn().mockResolvedValue(undefined);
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

async function click(button: HTMLElement) {
  await act(async () => {
    fireEvent.click(button);
  });
}

const glyphClass = (button: HTMLElement) => button.querySelector("svg")?.getAttribute("class") ?? "";

describe("shared CopyButton click behaviour", () => {
  it("writes its text to the clipboard on click", async () => {
    const { button } = renderButton();
    await click(button);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(TEXT);
  });

  it("shows the check glyph after a fulfilled write and the copy glyph again after 2 s", async () => {
    const { button } = renderButton();
    expect(glyphClass(button)).not.toContain("text-success");
    await click(button);
    expect(glyphClass(button)).toContain("text-success");
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(glyphClass(button)).not.toContain("text-success");
  });
});

describe("shared CopyButton announces the outcome", () => {
  it("has the status region in the DOM before the click, empty, and keeps the button name", async () => {
    const { button } = renderButton();
    const region = screen.getByRole("status");
    expect(region).toHaveTextContent("");
    expect(region).toHaveAttribute("aria-live", "polite");
    await click(button);
    // the same node announces the result, and the name did not change
    expect(screen.getByRole("status")).toBe(region);
    expect(region).toHaveTextContent("Copied to clipboard");
    expect(button).toHaveAccessibleName("Copy to clipboard");
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(region).toHaveTextContent("");
  });

  // Each way a write can fail: the promise rejects, the call throws, there is
  // no clipboard API. None may show the check or say Copied.
  it.each([
    ["a rejected write", () => vi.fn().mockRejectedValue(new Error("denied"))],
    [
      "a write that throws",
      () =>
        vi.fn(() => {
          throw new Error("denied");
        }),
    ],
    ["a missing clipboard API", () => undefined],
  ])("announces and shows a failure for %s, never success", async (_name, makeWrite) => {
    const write = makeWrite();
    Object.defineProperty(navigator, "clipboard", {
      value: write ? { writeText: write } : undefined,
      configurable: true,
      writable: true,
    });
    const { button } = renderButton();
    await click(button);
    const region = screen.getByRole("status");
    expect(region).toHaveTextContent("Copy failed");
    expect(region.className).not.toContain("sr-only");
    expect(glyphClass(button)).not.toContain("text-success");
    expect(button).toHaveAccessibleName("Copy to clipboard");
  });

  it("shows no success while the write is still pending", async () => {
    let resolve!: () => void;
    writeText.mockReturnValue(new Promise<void>((r) => (resolve = r)));
    const { button } = renderButton();
    await click(button);
    expect(screen.getByRole("status")).toHaveTextContent("");
    expect(glyphClass(button)).not.toContain("text-success");
    await act(async () => resolve());
    expect(screen.getByRole("status")).toHaveTextContent("Copied to clipboard");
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
