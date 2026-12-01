import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { ProjectForm } from "@/components/ProjectForm";
import type { ProjectInput } from "@/lib/types";
import {
  GENERATE_CONSTRAINTS_MAX_CHARS,
  GENERATE_FEATURES_MAX_CHARS,
  GENERATE_FEATURES_MAX_ITEMS,
  GENERATE_PROJECT_NAME_MAX_CHARS,
  GENERATE_SUMMARY_MAX_CHARS,
  GENERATE_TARGET_USERS_MAX_CHARS,
} from "@/lib/limits";

const first: ProjectInput = {
  projectName: "Alpha",
  summary: "first summary",
  features: ["a", "b"],
  constraints: [],
};
const second: ProjectInput = {
  projectName: "Beta",
  summary: "second summary",
  features: ["c"],
  constraints: [],
};

describe("ProjectForm initialValues seeding", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ enabled: false }), { status: 200 }),
      ),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("seeds the fields on first render", () => {
    render(<ProjectForm onSubmit={vi.fn()} initialValues={first} />);
    expect((screen.getByRole("textbox", { name: /Project Name/ }) as HTMLInputElement).value).toBe("Alpha");
    expect((screen.getByRole("textbox", { name: /Summary/ }) as HTMLTextAreaElement).value).toBe("first summary");
  });

  it("re-seeds the fields when a different initialValues object arrives", () => {
    const { rerender } = render(<ProjectForm onSubmit={vi.fn()} initialValues={first} />);
    rerender(<ProjectForm onSubmit={vi.fn()} initialValues={second} />);
    expect((screen.getByRole("textbox", { name: /Project Name/ }) as HTMLInputElement).value).toBe("Beta");
    expect((screen.getByRole("textbox", { name: /Summary/ }) as HTMLTextAreaElement).value).toBe("second summary");
  });

  it("seeds late when initialValues arrives after the first render", () => {
    const { rerender } = render(<ProjectForm onSubmit={vi.fn()} />);
    rerender(<ProjectForm onSubmit={vi.fn()} initialValues={first} />);
    expect((screen.getByRole("textbox", { name: /Project Name/ }) as HTMLInputElement).value).toBe("Alpha");
  });

  it("keeps user edits when the same initialValues object is passed again", () => {
    const { rerender } = render(<ProjectForm onSubmit={vi.fn()} initialValues={first} />);
    const input = screen.getByRole("textbox", { name: /Project Name/ }) as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, "Edited");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    rerender(<ProjectForm onSubmit={vi.fn()} initialValues={first} />);
    expect((screen.getByRole("textbox", { name: /Project Name/ }) as HTMLInputElement).value).toBe("Edited");
  });

  it("leaves the fields alone when initialValues goes back to undefined", () => {
    const { rerender } = render(<ProjectForm onSubmit={vi.fn()} initialValues={first} />);
    rerender(<ProjectForm onSubmit={vi.fn()} />);
    expect((screen.getByRole("textbox", { name: /Project Name/ }) as HTMLInputElement).value).toBe("Alpha");
  });
});

describe("ProjectForm generate text caps", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ enabled: false }), { status: 200 }),
      ),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const valid: ProjectInput = {
    projectName: "Alpha",
    summary: "ok summary",
    features: ["a"],
    constraints: [],
    targetUsers: ["devs"],
  };

  // jsdom applies the maxlength constraint to programmatically set values
  // (a browser does not), so submit the form directly, as a browser would
  // after magic fill.
  function submit() {
    fireEvent.submit(screen.getByRole("button", { name: /Generate Project Plan/ }).closest("form")!);
  }

  it("sets maxLength on the five controls equal to the caps", () => {
    render(<ProjectForm onSubmit={vi.fn()} />);
    const max = (name: RegExp) =>
      (screen.getByRole("textbox", { name }) as HTMLInputElement | HTMLTextAreaElement).maxLength;
    expect(max(/Project Name/)).toBe(GENERATE_PROJECT_NAME_MAX_CHARS);
    expect(max(/Summary/)).toBe(GENERATE_SUMMARY_MAX_CHARS);
    expect(max(/Core Features/)).toBe(GENERATE_FEATURES_MAX_CHARS);
    expect(max(/Constraints/)).toBe(GENERATE_CONSTRAINTS_MAX_CHARS);
    expect(max(/Target Users/)).toBe(GENERATE_TARGET_USERS_MAX_CHARS);
  });

  it("submits a body inside every cap", () => {
    const onSubmit = vi.fn();
    render(<ProjectForm onSubmit={onSubmit} initialValues={valid} />);
    submit();
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it("refuses a magic-filled summary over the cap with the form alert and no submit", () => {
    const onSubmit = vi.fn();
    render(
      <ProjectForm
        onSubmit={onSubmit}
        initialValues={{ ...valid, summary: "x".repeat(GENERATE_SUMMARY_MAX_CHARS + 1) }}
      />,
    );
    submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toMatch(/summary is 4,001 chars; limit is 4,000/);
  });

  it("refuses more feature lines than the item cap with the form alert and no submit", () => {
    const onSubmit = vi.fn();
    render(
      <ProjectForm
        onSubmit={onSubmit}
        initialValues={{
          ...valid,
          features: Array.from({ length: GENERATE_FEATURES_MAX_ITEMS + 1 }, () => "f"),
        }}
      />,
    );
    submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toMatch(/features has 101 items; limit is 100/);
  });
});
