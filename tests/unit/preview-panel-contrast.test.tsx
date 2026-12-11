import { describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { PreviewPanel } from "@/components/PreviewPanel";
import type { GenerationPreview } from "@/lib/types";

const preview: GenerationPreview = {
  sessionId: "00000000-0000-4000-8000-000000000001",
  projectName: "demo",
  tasks: [
    {
      id: "task-1",
      title: "Set up the repository",
      wave: "wave-1",
      category: "backend",
      priority: "high",
      summary: "Scaffold the initial commit.",
    },
  ],
  architectureOverview: "",
  fileTree: [],
  taskCount: 1,
  waveCount: 1,
};

describe("PreviewPanel task row contrast", () => {
  it("renders the task category in full text-forge-ash, not an opacity-reduced variant", () => {
    render(<PreviewPanel preview={preview} onConfirm={vi.fn()} onBack={vi.fn()} />);
    const category = screen.getByText("backend");
    expect(category.className).toContain("text-forge-ash");
    expect(category.className).not.toMatch(/text-forge-ash\/\d+/);
  });
});

describe("PreviewPanel tabs keyboard and ARIA", () => {
  const tabs = () => screen.getAllByRole("tab");
  const renderPanel = () => render(<PreviewPanel preview={preview} onConfirm={vi.fn()} onBack={vi.fn()} />);

  it("names the tablist and points every aria-controls at an element that exists", () => {
    const { container } = renderPanel();
    expect(screen.getByRole("tablist", { name: "Preview sections" })).toBeTruthy();
    for (const tab of tabs()) {
      const target = tab.getAttribute("aria-controls");
      expect(target).toBeTruthy();
      expect(container.querySelector(`#${target}`)).not.toBeNull();
    }
    expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", "tab-tasks");
  });

  it("makes only the selected tab reachable with the Tab key", () => {
    renderPanel();
    expect(tabs().map((t) => t.getAttribute("tabindex"))).toEqual(["0", "-1", "-1"]);
    fireEvent.click(tabs()[2]);
    expect(tabs().map((t) => t.getAttribute("tabindex"))).toEqual(["-1", "-1", "0"]);
  });

  // Start tab, key, expected selected tab (wrap around at both ends).
  it.each([
    [0, "ArrowRight", 1],
    [2, "ArrowRight", 0],
    [1, "ArrowLeft", 0],
    [0, "ArrowLeft", 2],
    [1, "Home", 0],
    [0, "End", 2],
  ])("from tab %i, %s selects and focuses tab %i", (start, key, expected) => {
    renderPanel();
    fireEvent.click(tabs()[start]);
    fireEvent.keyDown(tabs()[start], { key });
    expect(tabs()[expected]).toHaveAttribute("aria-selected", "true");
    expect(tabs()[expected]).toHaveFocus();
    expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", tabs()[expected].id);
  });

  it("ignores other keys", () => {
    renderPanel();
    fireEvent.keyDown(tabs()[0], { key: "a" });
    expect(tabs()[0]).toHaveAttribute("aria-selected", "true");
  });
});
