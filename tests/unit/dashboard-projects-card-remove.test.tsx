import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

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

interface Script {
  gets: unknown[];
  del?: { status: number } | "reject";
}

/** Answers GET /api/dashboard/projects from `gets` in order and DELETE per `del`. */
function script({ gets, del = { status: 200 } }: Script) {
  let getIndex = 0;
  fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
    if (init?.method === "DELETE") {
      if (del === "reject") throw new Error("network");
      return {
        ok: del.status === 200,
        status: del.status,
        json: async () => (del.status === 200 ? { ok: true } : { ok: false, error: "x" }),
      };
    }
    const body = gets[Math.min(getIndex, gets.length - 1)];
    getIndex += 1;
    return { ok: true, status: 200, json: async () => body };
  });
}

function calls(method: "GET" | "DELETE") {
  return fetchMock.mock.calls.filter(
    ([, init]) => ((init as { method?: string } | undefined)?.method ?? "GET") === method,
  );
}

const first = {
  ok: true,
  total: 5,
  projects: [row("id-a", "alpha"), row("id-b", "beta"), row("id-c", "gamma")],
};
const second = {
  ok: true,
  total: 4,
  projects: [row("id-b", "beta"), row("id-c", "gamma"), row("id-d", "delta")],
};

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("dashboard ProjectsCard remove control", () => {
  it("gives every entry a remove control named after the project, at least 44 px tall", async () => {
    script({ gets: [first] });
    render(<ProjectsCard />);
    for (const name of ["alpha", "beta", "gamma"]) {
      const btn = await screen.findByRole("button", { name: new RegExp(`remove ${name}`, "i") });
      expect(btn.className).toContain("min-h-11");
    }
  });

  it("names the project in the confirmation and sends nothing on cancel", async () => {
    script({ gets: [first] });
    render(<ProjectsCard />);
    fireEvent.click(await screen.findByRole("button", { name: /remove alpha/i }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("alpha");
    expect(dialog.textContent).not.toContain("repo-id-a");
    fireEvent.click(within(dialog).getByRole("button", { name: /cancel/i }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls("DELETE")).toHaveLength(0);
    expect(calls("GET")).toHaveLength(1);
    for (const name of ["alpha", "beta", "gamma"]) {
      expect(screen.getByRole("link", { name })).toBeTruthy();
    }
    expect(screen.getByText(/2 more projects not shown/)).toBeTruthy();
  });

  it("sends one DELETE then one GET on confirm and renders the reloaded answer", async () => {
    script({ gets: [first, second] });
    render(<ProjectsCard />);
    fireEvent.click(await screen.findByRole("button", { name: /remove alpha/i }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^remove project/i }));
    expect(await screen.findByRole("link", { name: "delta" })).toBeTruthy();
    expect(calls("DELETE")).toHaveLength(1);
    expect(calls("DELETE")[0][0]).toBe("/api/dashboard/projects?id=id-a");
    expect(calls("GET")).toHaveLength(2);
    const order = fetchMock.mock.calls.map(([, init]) => (init as { method?: string } | undefined)?.method ?? "GET");
    expect(order).toEqual(["GET", "DELETE", "GET"]);
    expect(screen.queryByRole("link", { name: "alpha" })).toBeNull();
    expect(screen.getByRole("link", { name: "beta" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "gamma" })).toBeTruthy();
    expect(screen.getByText(/1 more project not shown/)).toBeTruthy();
    expect(screen.queryByText(/2 more projects not shown/)).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the entry listed when the DELETE answers 500", async () => {
    script({ gets: [first, second], del: { status: 500 } });
    render(<ProjectsCard />);
    fireEvent.click(await screen.findByRole("button", { name: /remove beta/i }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^remove project/i }));
    await waitFor(() => expect(calls("DELETE")).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("link", { name: "beta" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "alpha" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/beta/);
    expect(calls("GET")).toHaveLength(1);
    expect(screen.getByText(/2 more projects not shown/)).toBeTruthy();
  });

  it("keeps the entry listed when the DELETE request itself fails", async () => {
    script({ gets: [first, second], del: "reject" });
    render(<ProjectsCard />);
    fireEvent.click(await screen.findByRole("button", { name: /remove beta/i }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^remove project/i }));
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(screen.getByRole("link", { name: "beta" })).toBeTruthy();
    expect(calls("GET")).toHaveLength(1);
  });

  it("shows the existing empty state after the only entry is removed", async () => {
    script({
      gets: [{ ok: true, total: 1, projects: [row("id-e", "epsilon")] }, { ok: true, total: 0, projects: [] }],
    });
    render(<ProjectsCard />);
    fireEvent.click(await screen.findByRole("button", { name: /remove epsilon/i }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^remove project/i }));
    expect(await screen.findByText(/No projects yet/)).toBeTruthy();
    expect(calls("GET")).toHaveLength(2);
    expect(calls("DELETE")[0][0]).toBe("/api/dashboard/projects?id=id-e");
  });

  it("shows the error state when the reload after a successful removal fails", async () => {
    script({ gets: [first, { ok: false }] });
    render(<ProjectsCard />);
    fireEvent.click(await screen.findByRole("button", { name: /remove alpha/i }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^remove project/i }));
    expect(await screen.findByText(/could not be loaded/)).toBeTruthy();
  });

  it("falls back to the repository URL in the control and the confirmation when the name is empty", async () => {
    script({ gets: [{ ok: true, total: 1, projects: [row("id-z", "")] }] });
    render(<ProjectsCard />);
    fireEvent.click(await screen.findByRole("button", { name: /remove https:\/\/github.com\/me\/repo-id-z/i }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("https://github.com/me/repo-id-z");
  });

  it("moves focus to the next entry's remove control after a confirmed removal", async () => {
    script({ gets: [first, second] });
    render(<ProjectsCard />);
    fireEvent.click(await screen.findByRole("button", { name: /remove alpha/i }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^remove project/i }));
    await screen.findByRole("link", { name: "delta" });
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: /remove beta/i })),
    );
  });

  it("moves focus to the previous entry's remove control when the last entry is removed", async () => {
    script({ gets: [first, { ok: true, total: 2, projects: [row("id-a", "alpha"), row("id-b", "beta")] }] });
    render(<ProjectsCard />);
    fireEvent.click(await screen.findByRole("button", { name: /remove gamma/i }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^remove project/i }));
    await waitFor(() => expect(screen.queryByRole("link", { name: "gamma" })).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: /remove beta/i })),
    );
  });

  it("moves focus to the empty-state link when the list becomes empty", async () => {
    script({
      gets: [{ ok: true, total: 1, projects: [row("id-e", "epsilon")] }, { ok: true, total: 0, projects: [] }],
    });
    render(<ProjectsCard />);
    fireEvent.click(await screen.findByRole("button", { name: /remove epsilon/i }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^remove project/i }));
    const link = await screen.findByRole("link", { name: /create a project/i });
    await waitFor(() => expect(document.activeElement).toBe(link));
  });

  it("moves focus to the card heading when the neighbour is gone after the reload", async () => {
    script({
      gets: [
        { ok: true, total: 2, projects: [row("id-a", "alpha"), row("id-b", "beta")] },
        { ok: true, total: 1, projects: [row("id-c", "gamma")] },
      ],
    });
    render(<ProjectsCard />);
    fireEvent.click(await screen.findByRole("button", { name: /remove alpha/i }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^remove project/i }));
    await screen.findByRole("link", { name: "gamma" });
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Your projects" })),
    );
  });

  it("returns focus to the opener after a failed removal", async () => {
    script({ gets: [first], del: { status: 500 } });
    render(<ProjectsCard />);
    const opener = await screen.findByRole("button", { name: /remove beta/i });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^remove project/i }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(opener);
  });

  it("shows no stale failure alert when the dialog is opened again", async () => {
    script({ gets: [first], del: { status: 500 } });
    render(<ProjectsCard />);
    fireEvent.click(await screen.findByRole("button", { name: /remove beta/i }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: /^remove project/i }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: /remove gamma/i }));
    await screen.findByRole("dialog");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("ignores Escape and a second confirm while the DELETE is pending", async () => {
    let release: (v: unknown) => void = () => {};
    fetchMock.mockImplementation(async (_url: string, init?: { method?: string }) => {
      if (init?.method === "DELETE") {
        await new Promise((res) => {
          release = res;
        });
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: true, status: 200, json: async () => first };
    });
    render(<ProjectsCard />);
    fireEvent.click(await screen.findByRole("button", { name: /remove alpha/i }));
    const dialog = await screen.findByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: /^remove project/i });
    // Two clicks inside one act: React has not re-rendered the button as disabled in between.
    act(() => {
      confirm.click();
      confirm.click();
    });
    await waitFor(() => expect(calls("DELETE")).toHaveLength(1));
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(confirm);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(calls("DELETE")).toHaveLength(1);
    release(undefined);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls("DELETE")).toHaveLength(1);
  });

  it("focuses the next entry after a middle removal, and the opener after a later failed removal", async () => {
    let getIndex = 0;
    const lists = [
      { ok: true, total: 3, projects: [row("id-a", "alpha"), row("id-b", "beta"), row("id-c", "gamma")] },
      { ok: true, total: 2, projects: [row("id-a", "alpha"), row("id-c", "gamma")] },
    ];
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (init?.method === "DELETE") {
        const okDelete = url.endsWith("id=id-b");
        return { ok: okDelete, status: okDelete ? 200 : 500, json: async () => ({ ok: okDelete }) };
      }
      const body = lists[Math.min(getIndex, lists.length - 1)];
      getIndex += 1;
      return { ok: true, status: 200, json: async () => body };
    });
    render(<ProjectsCard />);
    fireEvent.click(await screen.findByRole("button", { name: /remove beta/i }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: /^remove project/i }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /remove beta/i })).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: /remove gamma/i })),
    );

    const opener = screen.getByRole("button", { name: /remove alpha/i });
    opener.focus();
    fireEvent.click(opener);
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: /^remove project/i }));
    await screen.findByRole("alert");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(opener);
  });
});
