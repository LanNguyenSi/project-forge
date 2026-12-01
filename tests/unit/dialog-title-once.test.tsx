import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";

vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { email: "a@example.test" } }, status: "authenticated" }),
  signOut: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/settings",
}));
vi.mock("@/components/layout/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import SettingsPage from "@/app/(dashboard)/settings/page";
import { ConfirmModal } from "@/components/ConfirmModal";
import { DialogShell } from "@/components/DialogShell";
import { ErrorModal } from "@/components/ErrorModal";

const tokens = [
  {
    id: "t1",
    name: "ci-pipeline",
    tokenPrefix: "pf_aaaaaaa",
    lastUsedAt: null,
    createdAt: "2026-01-01T00:00:00Z",
  },
];

// The dialog's name and the single heading inside it must be the same element:
// one heading per dialog, named once.
function soleHeading(dialog: HTMLElement, name: string) {
  const headings = within(dialog).getAllByRole("heading");
  expect(headings).toHaveLength(1);
  expect(headings[0].textContent).toBe(name);
  expect(dialog.getAttribute("aria-labelledby")).toBe(headings[0].id);
  return headings[0];
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        url.includes("/pat") ? { ok: true, githubPat: "" } : { ok: true, tokens, user: {} },
    })),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("DialogShell title labelling", () => {
  it("renders a visually hidden h2 and labels the dialog by it when titleId is absent", () => {
    render(
      <DialogShell title="Hidden title dialog" onClose={vi.fn()}>
        <p>body</p>
      </DialogShell>,
    );

    const dialog = screen.getByRole("dialog", { name: "Hidden title dialog" });
    const heading = soleHeading(dialog, "Hidden title dialog");
    expect(heading.tagName).toBe("H2");
    expect(heading.className).toContain("sr-only");
  });

  it("labels by the given titleId and adds no hidden heading of its own", () => {
    render(
      <DialogShell title="Visible title dialog" titleId="caller-title" onClose={vi.fn()}>
        <h2 id="caller-title">Visible title dialog</h2>
        <button type="button">Close</button>
      </DialogShell>,
    );

    const dialog = screen.getByRole("dialog", { name: "Visible title dialog" });
    expect(dialog.getAttribute("aria-labelledby")).toBe("caller-title");
    const heading = soleHeading(dialog, "Visible title dialog");
    expect(heading.className).not.toContain("sr-only");
  });
});

describe("ConfirmModal title", () => {
  it("is named by its one visible heading", () => {
    render(
      <ConfirmModal
        projectName="demo-app"
        taskCount={3}
        waveCount={1}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Create GitHub Repository?" });
    const heading = soleHeading(dialog, "Create GitHub Repository?");
    expect(heading.className).not.toContain("sr-only");
  });
});

describe("ErrorModal title", () => {
  it("is named by its one visible heading with the default title", () => {
    render(<ErrorModal message="Generation failed." onClose={vi.fn()} />);

    const dialog = screen.getByRole("dialog", { name: "Something went wrong" });
    const heading = soleHeading(dialog, "Something went wrong");
    expect(heading.className).not.toContain("sr-only");
  });

  it("is named by its one visible heading with a custom title", () => {
    render(
      <ErrorModal title="Generation failed" message="planforge is unreachable." onClose={vi.fn()} />,
    );

    const dialog = screen.getByRole("dialog", { name: "Generation failed" });
    const heading = soleHeading(dialog, "Generation failed");
    expect(heading.className).not.toContain("sr-only");
  });
});

describe("settings page revoke dialog title", () => {
  it("is named by its one visible heading", async () => {
    render(<SettingsPage />);
    const revoke = await screen.findByRole("button", {
      name: "Revoke token ci-pipeline, prefix pf_aaaaaaa",
    });
    fireEvent.click(revoke);

    const dialog = await screen.findByRole("dialog", { name: "Revoke API token?" });
    const heading = soleHeading(dialog, "Revoke API token?");
    expect(heading.className).not.toContain("sr-only");
  });
});
