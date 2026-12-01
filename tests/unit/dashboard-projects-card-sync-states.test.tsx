import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { ProjectsCard } from "@/components/dashboard/ProjectsCard";

const fetchMock = vi.fn();

function row(id: string, name: string) {
  return {
    id,
    repoUrl: `https://github.com/me/repo-${id}`,
    projectName: name,
    createdAt: "2026-03-05T10:00:00.000Z",
  };
}

const list = {
  ok: true,
  total: 2,
  projects: [row("id-1", "alpha"), row("id-2", "beta")],
};

function route(handler: (url: string, method: string) => { status: number; body: unknown }) {
  fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const { status, body } = handler(String(url), method);
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  });
}

function syncCalls() {
  return fetchMock.mock.calls.filter(
    ([url, init]) =>
      ((init as { method?: string } | undefined)?.method ?? "GET").toUpperCase() === "POST" &&
      String(url).startsWith("/api/dashboard/projects/sync"),
  );
}

function syncButton() {
  return screen.getByRole("button", { name: /sync with github/i });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("dashboard ProjectsCard sync states", () => {
  it("renders without the prop and sends no sync request (default not connected)", async () => {
    route((url, method) =>
      method === "GET"
        ? { status: 200, body: list }
        : { status: 400, body: { ok: false, error: "invalid_body" } },
    );
    render(<ProjectsCard />);
    await screen.findByRole("link", { name: "alpha" });
    const control = syncButton();
    expect(control.hasAttribute("disabled")).toBe(true);
    fireEvent.click(control);
    await waitFor(() => expect(syncCalls()).toHaveLength(0));
  });

  it("without a token shows a disabled control and a hint linking to /settings, and sends no request", async () => {
    route((url, method) =>
      method === "GET"
        ? { status: 200, body: list }
        : { status: 400, body: { ok: false, error: "invalid_body" } },
    );
    render(<ProjectsCard githubPatConnected={false} />);
    await screen.findByRole("link", { name: "alpha" });
    const control = syncButton();
    expect(control.hasAttribute("disabled")).toBe(true);
    const hint = screen.getByRole("link", { name: /connect github/i });
    expect(hint.getAttribute("href")).toBe("/settings");
    fireEvent.click(control);
    await waitFor(() => expect(syncCalls()).toHaveLength(0));
  });

  it("for a rejected token shows a reconnect hint with a /settings link and no not-found list", async () => {
    route((url, method) => {
      if (method === "GET") return { status: 200, body: list };
      return { status: 403, body: { ok: false, error: "github_token_rejected" } };
    });
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "alpha" });
    fireEvent.click(syncButton());
    const hint = await screen.findByRole("link", { name: /reconnect github/i });
    expect(hint.getAttribute("href")).toBe("/settings");
    expect(screen.queryByText(/not found or not accessible/)).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(syncCalls()).toHaveLength(1));
    expect(syncButton().hasAttribute("disabled")).toBe(false);
  });

  it("for an unreachable GitHub shows a try again later message and no not-found list", async () => {
    route((url, method) => {
      if (method === "GET") return { status: 200, body: list };
      return { status: 503, body: { ok: false, error: "github_unreachable" } };
    });
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "alpha" });
    fireEvent.click(syncButton());
    expect(await screen.findByRole("status")).toBeTruthy();
    expect(screen.getByText(/try again later/i)).toBeTruthy();
    expect(screen.queryByText(/not found or not accessible/)).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("link", { name: /reconnect github/i })).toBeNull();
    await waitFor(() => expect(syncCalls()).toHaveLength(1));
    expect(syncButton().hasAttribute("disabled")).toBe(false);
  });

  it("says nothing to remove or relink when nothing is not found and nothing changed, and still lists unchecked", async () => {
    route((url, method) => {
      if (method === "GET") return { status: 200, body: list };
      return {
        status: 200,
        body: {
          ok: true,
          notFound: [],
          linkChanges: [],
          unchecked: [{ id: "id-2", projectName: "beta" }],
        },
      };
    });
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "alpha" });
    fireEvent.click(syncButton());
    expect(await screen.findByText(/nothing to remove or relink/i)).toBeTruthy();
    expect(screen.queryByText(/up to date with GitHub/i)).toBeNull();
    expect(screen.getByText(/could not be checked/i)).toBeTruthy();
    // beta appears both as its row link and as the unchecked entry (>= 2 nodes).
    expect(screen.getAllByText("beta").length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(/not found or not accessible/)).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("still says up to date when nothing is not found, changed or unchecked", async () => {
    route((url, method) => {
      if (method === "GET") return { status: 200, body: list };
      return { status: 200, body: { ok: true, notFound: [], linkChanges: [], unchecked: [] } };
    });
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "alpha" });
    fireEvent.click(syncButton());
    expect(await screen.findByText(/up to date with GitHub/i)).toBeTruthy();
    expect(screen.queryByText(/nothing to remove or relink/i)).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a failed check says to try the sync again, not to reload the page", async () => {
    route((url, method) => {
      if (method === "GET") return { status: 200, body: list };
      return { status: 500, body: { ok: false, error: "boom" } };
    });
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "alpha" });
    fireEvent.click(syncButton());
    const note = await screen.findByText(/could not be completed/i);
    expect(note.textContent).toMatch(/try the sync again/i);
    expect(note.textContent).not.toMatch(/reload the page/i);
    expect(screen.queryByText(/not found or not accessible/)).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
