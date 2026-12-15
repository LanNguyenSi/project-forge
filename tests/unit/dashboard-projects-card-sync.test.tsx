import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { ProjectsCard } from "@/components/dashboard/ProjectsCard";

const fetchMock = vi.fn();

function row(id: string, name: string, repoUrl?: string) {
  return {
    id,
    repoUrl: repoUrl ?? `https://github.com/me/repo-${id}`,
    projectName: name,
    createdAt: "2026-03-05T10:00:00.000Z",
  };
}

const firstList = {
  ok: true,
  total: 6,
  projects: [
    row("id-n1", "gone-one"),
    row("id-n2", "gone-two"),
    row("id-n3", "gone-three"),
    row("id-link", "renamed", "https://github.com/me/old-repo"),
    row("id-unc", "unknown"),
    row("id-ok", "normal"),
  ],
};

// After the apply answer: N1 is gone, the link change carries its new repoUrl and name.
const reloadList = {
  ok: true,
  total: 5,
  projects: [
    row("id-n2", "gone-two"),
    row("id-n3", "gone-three"),
    row("id-link", "new-name", "https://github.com/me/new-repo"),
    row("id-unc", "unknown"),
    row("id-ok", "normal"),
  ],
};

const checkAnswer = {
  ok: true,
  notFound: [
    { id: "id-n1", projectName: "gone-one" },
    { id: "id-n2", projectName: "gone-two" },
    { id: "id-n3", projectName: "gone-three" },
  ],
  linkChanges: [
    {
      id: "id-link",
      projectName: "renamed",
      oldFullName: "me/old-repo",
      newFullName: "me/new-repo",
    },
  ],
  unchecked: [{ id: "id-unc", projectName: "unknown" }],
};

const applyAnswer = {
  ok: true,
  results: [
    { id: "id-n1", status: "removed" },
    { id: "id-n2", status: "kept" },
    { id: "id-n3", status: "not_checked" },
    {
      id: "id-link",
      status: "updated",
      repoUrl: "https://github.com/me/new-repo",
      projectName: "new-name",
    },
  ],
};

let getListIndex = 0;
let pendingCheck: (() => void) | null = null;
let holdCheck = false;
let pendingApply: (() => void) | null = null;
let holdApply = false;

function resetScript() {
  getListIndex = 0;
  pendingCheck = null;
  holdCheck = false;
  pendingApply = null;
  holdApply = false;
}

function route() {
  fetchMock.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const target = String(url);
    if (method === "POST" && target === "/api/dashboard/projects/sync/apply") {
      if (holdApply) {
        await new Promise<void>((res) => {
          pendingApply = res;
        });
      }
      return { ok: true, status: 200, json: async () => applyAnswer };
    }
    if (method === "POST" && target === "/api/dashboard/projects/sync") {
      if (holdCheck) {
        await new Promise<void>((res) => {
          pendingCheck = res;
        });
      }
      return { ok: true, status: 200, json: async () => checkAnswer };
    }
    const body = getListIndex === 0 ? firstList : reloadList;
    getListIndex += 1;
    return { ok: true, status: 200, json: async () => body };
  });
}

function methodOf(init: unknown) {
  return ((init as { method?: string } | undefined)?.method ?? "GET").toUpperCase();
}
function calls(method: string, suffix?: string) {
  return fetchMock.mock.calls.filter(
    ([url, init]) =>
      methodOf(init) === method &&
      (suffix === undefined || String(url).endsWith(suffix)),
  );
}
function syncButton() {
  return screen.getByRole("button", { name: /sync with github/i });
}
async function openConfirmation() {
  fireEvent.click(syncButton());
  return screen.findByRole("dialog");
}
// Exactly one list reload follows the apply call, in that order.
function expectOneGetAfterApply() {
  const seq = fetchMock.mock.calls.map(([url, init]) => `${methodOf(init)} ${url}`);
  const applyAt = seq.findIndex((s) => s.endsWith("/sync/apply"));
  expect(applyAt).toBeGreaterThan(-1);
  expect(seq.filter((s, i) => i > applyAt && s === "GET /api/dashboard/projects")).toHaveLength(1);
}

beforeEach(() => {
  fetchMock.mockReset();
  resetScript();
  vi.stubGlobal("fetch", fetchMock);
  route();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("dashboard ProjectsCard sync confirmation and apply", () => {
  it("shows a 44 px sync control and a confirmation of not-found, link changes and unchecked; cancel sends no apply", async () => {
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    expect(syncButton().className).toContain("min-h-11");

    const dialog = await openConfirmation();
    expect(dialog.textContent).toContain("gone-one");
    expect(dialog.textContent).toContain("gone-two");
    expect(dialog.textContent).toContain("gone-three");
    expect(dialog.textContent).toMatch(/not found or not accessible with your GitHub token/);
    expect(dialog.textContent).toContain("me/old-repo");
    expect(dialog.textContent).toContain("me/new-repo");
    expect(dialog.textContent).toMatch(/could not be checked/);
    expect(dialog.textContent).toContain("unknown");
    expect(dialog.textContent.toLowerCase()).not.toContain("deleted");

    fireEvent.click(within(dialog).getByRole("button", { name: /^cancel/i }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls("POST", "/sync/apply")).toHaveLength(0);
    expect(calls("GET")).toHaveLength(1);
  });

  it("closes the confirmation on Escape with no apply request (keyboard operable)", async () => {
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    await openConfirmation();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls("POST", "/sync/apply")).toHaveLength(0);
  });

  it("confirms once with exactly the not-found and link-change ids, reloads once, and shows the final state", async () => {
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });

    const first = await openConfirmation();
    fireEvent.click(within(first).getByRole("button", { name: /^cancel/i }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const dialog = await openConfirmation();
    fireEvent.click(within(dialog).getByRole("button", { name: /^apply/i }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const applyCalls = calls("POST", "/sync/apply");
    expect(applyCalls).toHaveLength(1);
    const body = JSON.parse(
      (applyCalls[0][1] as { body: string }).body,
    ) as { remove: string[]; relink: string[] };
    expect(body.remove).toEqual(["id-n1", "id-n2", "id-n3"]);
    expect(body.relink).toEqual(["id-link"]);
    expect(calls("POST", "/sync")).toHaveLength(2);
    expect(calls("GET")).toHaveLength(2);

    const seq = fetchMock.mock.calls.map(([url, init]) => `${methodOf(init)} ${url}`);
    const applyAt = seq.findIndex((s) => s.endsWith("/sync/apply"));
    const reloadAt = seq.findIndex((s, i) => i > applyAt && s === "GET /api/dashboard/projects");
    expect(applyAt).toBeGreaterThan(-1);
    expect(reloadAt).toBeGreaterThan(applyAt);

    // N1 removed; N2 kept (found again); N3 not checked; link change updated with new name.
    expect(screen.queryByRole("link", { name: "gone-one" })).toBeNull();
    expect(screen.getByRole("link", { name: "gone-two" })).toBeTruthy();
    const foundAgain = screen.getByText(/found again/i);
    expect(foundAgain.textContent).toContain("gone-two");
    expect(foundAgain.textContent).not.toContain("gone-three");

    expect(screen.getByRole("link", { name: "gone-three" })).toBeTruthy();
    const notChecked = screen.getByText(/could not be checked/i);
    expect(notChecked.textContent).toContain("gone-three");

    expect(screen.getByRole("link", { name: "new-name" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "renamed" })).toBeNull();
  });

  it("reloads the list after a non-OK apply answer and does not claim nothing changed", async () => {
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const target = String(url);
      if (method === "POST" && target.endsWith("/sync/apply")) {
        return { ok: false, status: 500, json: async () => ({ ok: false, error: "boom" }) };
      }
      if (method === "POST") return { ok: true, status: 200, json: async () => checkAnswer };
      const body = getListIndex === 0 ? firstList : reloadList;
      getListIndex += 1;
      return { ok: true, status: 200, json: async () => body };
    });
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    const dialog = await openConfirmation();
    fireEvent.click(within(dialog).getByRole("button", { name: /^apply/i }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/could not be confirmed/i);
    expect(alert.textContent).not.toMatch(/nothing was changed/i);
    expect(alert.textContent).not.toMatch(/reload the page/i);
    await waitFor(() => expect(calls("GET")).toHaveLength(2));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText(/not found or not accessible/)).toBeNull();
  });

  it("reloads the list after an apply network error and shows a not-confirmed message", async () => {
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const target = String(url);
      if (method === "POST" && target.endsWith("/sync/apply")) {
        throw new Error("network down");
      }
      if (method === "POST") return { ok: true, status: 200, json: async () => checkAnswer };
      const body = getListIndex === 0 ? firstList : reloadList;
      getListIndex += 1;
      return { ok: true, status: 200, json: async () => body };
    });
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    const dialog = await openConfirmation();
    fireEvent.click(within(dialog).getByRole("button", { name: /^apply/i }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/The sync result could not be confirmed/i);
    expect(alert.textContent).toMatch(/list below is current/i);
    expect(alert.textContent).not.toMatch(/nothing was changed/i);
    // Exactly one GET follows the failed apply (the reload), no more.
    await waitFor(() => expect(calls("GET")).toHaveLength(2));
    await waitFor(() => expect(calls("GET")).toHaveLength(2));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText(/not found or not accessible/)).toBeNull();
  });

  it("shows the reconnect hint with a /settings link when the apply answers 403, and reloads once", async () => {
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const target = String(url);
      if (method === "POST" && target.endsWith("/sync/apply")) {
        return {
          ok: false,
          status: 403,
          json: async () => ({ ok: false, error: "github_token_rejected" }),
        };
      }
      if (method === "POST") return { ok: true, status: 200, json: async () => checkAnswer };
      getListIndex += 1;
      return { ok: true, status: 200, json: async () => firstList };
    });
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    const dialog = await openConfirmation();
    fireEvent.click(within(dialog).getByRole("button", { name: /^apply/i }));
    const hint = await screen.findByRole("link", { name: /reconnect github/i });
    expect(hint.getAttribute("href")).toBe("/settings");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText(/not found or not accessible/)).toBeNull();
    expect(screen.queryByText(/could not be confirmed/i)).toBeNull();
    // A rejected token can still have arrived after part of the batch was applied.
    await waitFor(() => expect(getListIndex).toBe(2));
    expectOneGetAfterApply();
  });

  it("shows a try again later message when the apply answers 503, and reloads once", async () => {
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const target = String(url);
      if (method === "POST" && target.endsWith("/sync/apply")) {
        return {
          ok: false,
          status: 503,
          json: async () => ({ ok: false, error: "github_unreachable" }),
        };
      }
      if (method === "POST") return { ok: true, status: 200, json: async () => checkAnswer };
      getListIndex += 1;
      return { ok: true, status: 200, json: async () => firstList };
    });
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    const dialog = await openConfirmation();
    fireEvent.click(within(dialog).getByRole("button", { name: /^apply/i }));
    expect(await screen.findByText(/try again later/i)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText(/not found or not accessible/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(getListIndex).toBe(2));
    expectOneGetAfterApply();
  });

  it("shows the reconnect hint and reloads once when the apply answers a bare 403 with no JSON body", async () => {
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const target = String(url);
      if (method === "POST" && target.endsWith("/sync/apply")) {
        return {
          ok: false,
          status: 403,
          json: async () => {
            throw new TypeError("Unexpected token < in JSON at position 0");
          },
        };
      }
      if (method === "POST") return { ok: true, status: 200, json: async () => checkAnswer };
      getListIndex += 1;
      return { ok: true, status: 200, json: async () => firstList };
    });
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    const dialog = await openConfirmation();
    fireEvent.click(within(dialog).getByRole("button", { name: /^apply/i }));
    const hint = await screen.findByRole("link", { name: /reconnect github/i });
    expect(hint.getAttribute("href")).toBe("/settings");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText(/could not be confirmed/i)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(getListIndex).toBe(2));
    expectOneGetAfterApply();
  });

  it("shows try again later and reloads once when the apply answers a bare 503 with no JSON body", async () => {
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const target = String(url);
      if (method === "POST" && target.endsWith("/sync/apply")) {
        return {
          ok: false,
          status: 503,
          json: async () => {
            throw new TypeError("Unexpected end of JSON input");
          },
        };
      }
      if (method === "POST") return { ok: true, status: 200, json: async () => checkAnswer };
      getListIndex += 1;
      return { ok: true, status: 200, json: async () => firstList };
    });
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    const dialog = await openConfirmation();
    fireEvent.click(within(dialog).getByRole("button", { name: /^apply/i }));
    expect(await screen.findByText(/try again later/i)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText(/could not be confirmed/i)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(getListIndex).toBe(2));
    expectOneGetAfterApply();
  });
  it("starts only one check when the control is activated twice before it is disabled", async () => {
    holdCheck = true;
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    const control = syncButton();
    // Two clicks inside one act: React has not re-rendered the control as disabled yet.
    act(() => {
      control.click();
      control.click();
    });
    await waitFor(() => expect(calls("POST", "/sync")).toHaveLength(1));
    pendingCheck?.();
    await screen.findByRole("dialog");
  });

  it("sends exactly one apply even when Apply is activated twice before it is disabled", async () => {
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    const dialog = await openConfirmation();
    const applyBtn = within(dialog).getByRole("button", { name: /^apply/i });
    act(() => {
      applyBtn.click();
      applyBtn.click();
    });
    await waitFor(() => expect(calls("POST", "/sync/apply")).toHaveLength(1));
    expect(calls("GET")).toHaveLength(2);
  });

  it("shows a busy state on the control while the check is in flight", async () => {
    holdCheck = true;
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    const control = syncButton();
    fireEvent.click(control);
    await waitFor(() => expect(control.hasAttribute("disabled")).toBe(true));
    expect(control.getAttribute("aria-busy")).toBe("true");
    // A second activation while busy must not start a second check.
    fireEvent.click(control);
    await waitFor(() => expect(calls("POST", "/sync")).toHaveLength(1));
    expect(screen.queryByRole("dialog")).toBeNull();
    pendingCheck?.();
    await screen.findByRole("dialog");
  });

  it("keeps aria-busy on the control while the apply is in flight", async () => {
    holdApply = true;
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    const dialog = await openConfirmation();
    fireEvent.click(within(dialog).getByRole("button", { name: /^apply/i }));
    await waitFor(() => expect(calls("POST", "/sync/apply")).toHaveLength(1));
    await waitFor(() => expect(syncButton().getAttribute("aria-busy")).toBe("true"));
    expect(screen.queryByRole("dialog")).not.toBeNull();
    pendingApply?.();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("does not close the confirmation on Escape while the apply is in flight", async () => {
    holdApply = true;
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    const dialog = await openConfirmation();
    fireEvent.click(within(dialog).getByRole("button", { name: /^apply/i }));
    await waitFor(() => expect(calls("POST", "/sync/apply")).toHaveLength(1));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeNull();
    expect(calls("POST", "/sync/apply")).toHaveLength(1);
    pendingApply?.();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("opens the confirmation when the check reports only link changes", async () => {
    const linkOnly = { ok: true, notFound: [], linkChanges: checkAnswer.linkChanges, unchecked: [] };
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const target = String(url);
      if (method === "POST" && target.endsWith("/sync")) {
        return { ok: true, status: 200, json: async () => linkOnly };
      }
      getListIndex += 1;
      return { ok: true, status: 200, json: async () => firstList };
    });
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    fireEvent.click(syncButton());
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("me/old-repo");
    expect(dialog.textContent).toContain("me/new-repo");
    expect(screen.queryByText(/nothing to remove or relink/i)).toBeNull();
    expect(screen.queryByText(/up to date with GitHub/i)).toBeNull();
  });

  it("does not call a kept relink-list entry found again, only notes its link unchanged", async () => {
    const linkOnly = { ok: true, notFound: [], linkChanges: checkAnswer.linkChanges, unchecked: [] };
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const target = String(url);
      if (method === "POST" && target.endsWith("/sync/apply")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, results: [{ id: "id-link", status: "kept" }] }) };
      }
      if (method === "POST" && target.endsWith("/sync")) {
        return { ok: true, status: 200, json: async () => linkOnly };
      }
      getListIndex += 1;
      return { ok: true, status: 200, json: async () => firstList };
    });
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    const dialog = await openConfirmation();
    fireEvent.click(within(dialog).getByRole("button", { name: /^apply/i }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText(/found again/i)).toBeNull();
    expect(screen.getByText(/The link for renamed was not changed/i)).toBeTruthy();
  });

  it("a second sync clears the result notes of the first apply", async () => {
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    const dialog = await openConfirmation();
    fireEvent.click(within(dialog).getByRole("button", { name: /^apply/i }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText(/found again/i).textContent).toContain("gone-two");
    fireEvent.click(syncButton());
    await screen.findByRole("dialog");
    expect(screen.queryByText(/found again/i)).toBeNull();
    expect(screen.queryByText(/could not be checked on GitHub/i)).toBeNull();
  });

  it("a second sync clears the error of the first failed apply", async () => {
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const target = String(url);
      if (method === "POST" && target.endsWith("/sync/apply")) {
        return { ok: false, status: 500, json: async () => ({ ok: false, error: "boom" }) };
      }
      if (method === "POST") return { ok: true, status: 200, json: async () => checkAnswer };
      const body = getListIndex === 0 ? firstList : reloadList;
      getListIndex += 1;
      return { ok: true, status: 200, json: async () => body };
    });
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    const first = await openConfirmation();
    fireEvent.click(within(first).getByRole("button", { name: /^apply/i }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not be confirmed/i);
    fireEvent.click(syncButton());
    await screen.findByRole("dialog");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("makes the bounded list a keyboard reachable named region bounded for short viewports", async () => {
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    const dialog = await openConfirmation();
    const regions = dialog.querySelectorAll('[role="region"]');
    expect(regions).toHaveLength(1);
    const region = within(dialog).getByRole("region", { name: "Sync results" });
    expect(region.getAttribute("tabindex")).toBe("0");
    expect(region.getAttribute("aria-label")).toBe("Sync results");
    expect(region.className).toContain("overflow-y-auto");
    // 50vh on tall viewports, capped so the whole dialog fits a 390 px tall viewport.
    expect(region.className).toContain("max-h-[min(50vh,calc(100vh_-_18rem))]");
    expect(region.className).not.toMatch(/max-h-\[50vh\]/);
  });

  it("keeps the heading and the buttons reachable with a long not-found list", async () => {
    const many = {
      ok: true,
      notFound: Array.from({ length: 40 }, (_, i) => ({
        id: `id-many-${i}`,
        projectName: `gone-${i}`,
      })),
      linkChanges: [],
      unchecked: [],
    };
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const target = String(url);
      if (method === "POST" && target.endsWith("/sync")) {
        return { ok: true, status: 200, json: async () => many };
      }
      getListIndex += 1;
      return { ok: true, status: 200, json: async () => firstList };
    });
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    const dialog = await openConfirmation();
    expect(dialog.textContent).toContain("gone-39");
    const scrollers = Array.from(dialog.querySelectorAll("div")).filter((d) =>
      d.className.includes("overflow-y-auto"),
    );
    expect(scrollers).toHaveLength(1);
    expect(scrollers[0].className).toContain("max-h-[min(50vh,calc(100vh_-_18rem))]");
    expect(dialog.textContent).toContain("Sync with GitHub?");
    expect(within(dialog).getByRole("button", { name: /^apply/i })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: /^cancel/i })).toBeTruthy();
  });

  it("gives the sync dialog Cancel and Apply buttons a 44 px floor", async () => {
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    const dialog = await openConfirmation();
    expect(within(dialog).getByRole("button", { name: /^cancel/i }).className).toContain("min-h-11");
    expect(within(dialog).getByRole("button", { name: /^apply/i }).className).toContain("min-h-11");
  });

  it("states the confirm rule once in the sync dialog when there is a not-found entry", async () => {
    render(<ProjectsCard githubPatConnected={true} />);
    await screen.findByRole("link", { name: "gone-one" });
    const dialog = await openConfirmation();
    // The not-found list still names the condition; the confirm rule lives only
    // in the dialog intro, so a small screen does not repeat it.
    expect(dialog.textContent).toMatch(/not found or not accessible with your GitHub token/);
    const hits = dialog.textContent?.match(/checked on GitHub again/g) ?? [];
    expect(hits).toHaveLength(1);
  });

  describe("focus after the sync flow ends", () => {
    function expectSyncFocused() {
      const control = syncButton();
      expect(control.hasAttribute("disabled")).toBe(false);
      expect(document.activeElement).toBe(control);
    }

    it("moves focus to the Sync control after Cancel", async () => {
      render(<ProjectsCard githubPatConnected={true} />);
      await screen.findByRole("link", { name: "gone-one" });
      const dialog = await openConfirmation();
      fireEvent.click(within(dialog).getByRole("button", { name: /^cancel/i }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(expectSyncFocused);
    });

    it("moves focus to the Sync control after Escape", async () => {
      render(<ProjectsCard githubPatConnected={true} />);
      await screen.findByRole("link", { name: "gone-one" });
      const dialog = await openConfirmation();
      fireEvent.keyDown(dialog, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(expectSyncFocused);
    });

    it("moves focus to the Sync control after a successful apply", async () => {
      render(<ProjectsCard githubPatConnected={true} />);
      await screen.findByRole("link", { name: "gone-one" });
      const dialog = await openConfirmation();
      fireEvent.click(within(dialog).getByRole("button", { name: /^apply/i }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(expectSyncFocused);
    });

    it("moves focus to the Sync control after a failed apply", async () => {
      fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const target = String(url);
        if (method === "POST" && target.endsWith("/sync/apply")) throw new TypeError("network down");
        if (method === "POST") return { ok: true, status: 200, json: async () => checkAnswer };
        getListIndex += 1;
        return { ok: true, status: 200, json: async () => firstList };
      });
      render(<ProjectsCard githubPatConnected={true} />);
      await screen.findByRole("link", { name: "gone-one" });
      const dialog = await openConfirmation();
      fireEvent.click(within(dialog).getByRole("button", { name: /^apply/i }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await screen.findByText(/could not be confirmed/i);
      await waitFor(expectSyncFocused);
    });

    it("moves focus to the Sync control after a check that answers a token failure", async () => {
      fetchMock.mockImplementation(async (_url: string, init?: { method?: string }) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "POST") {
          return { ok: false, status: 403, json: async () => ({ ok: false, error: "github_token_rejected" }) };
        }
        return { ok: true, status: 200, json: async () => firstList };
      });
      render(<ProjectsCard githubPatConnected={true} />);
      await screen.findByRole("link", { name: "gone-one" });
      fireEvent.click(syncButton());
      await screen.findByRole("link", { name: /reconnect github/i });
      await waitFor(expectSyncFocused);
    });

    it("moves focus to the Sync control after a check with an empty result", async () => {
      fetchMock.mockImplementation(async (_url: string, init?: { method?: string }) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "POST") {
          return { ok: true, status: 200, json: async () => ({ ok: true, notFound: [], linkChanges: [], unchecked: [] }) };
        }
        return { ok: true, status: 200, json: async () => firstList };
      });
      render(<ProjectsCard githubPatConnected={true} />);
      await screen.findByRole("link", { name: "gone-one" });
      fireEvent.click(syncButton());
      await waitFor(expectSyncFocused);
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    describe("a check that opens no dialog and answers after the user moved on", () => {
      const emptyAnswer = { ok: true, notFound: [], linkChanges: [], unchecked: [] };
      const cases: Array<{ name: string; prepare: () => HTMLElement | null; sync: boolean }> = [
        {
          name: "another element holds the focus: it keeps it",
          prepare: () => {
            const other = screen.getByRole("link", { name: "gone-one" });
            other.focus();
            return other;
          },
          sync: false,
        },
        {
          name: "focus lost to the body: the Sync control gets it",
          prepare: () => {
            (document.activeElement as HTMLElement | null)?.blur();
            return null;
          },
          sync: true,
        },
        {
          name: "the Sync control itself holds the focus: it keeps it",
          prepare: () => {
            syncButton().focus();
            return null;
          },
          sync: true,
        },
      ];
      it.each(cases)("$name", async ({ prepare, sync }) => {
        let release: (() => void) | null = null;
        fetchMock.mockImplementation(async (_url: string, init?: { method?: string }) => {
          if (methodOf(init) === "POST") {
            await new Promise<void>((res) => {
              release = res;
            });
            return { ok: true, status: 200, json: async () => emptyAnswer };
          }
          return { ok: true, status: 200, json: async () => firstList };
        });
        render(<ProjectsCard githubPatConnected={true} />);
        await screen.findByRole("link", { name: "gone-one" });
        const control = syncButton();
        control.focus();
        fireEvent.click(control);
        await waitFor(() => expect(release).not.toBeNull());
        const kept = prepare();
        await act(async () => {
          (release as unknown as () => void)();
        });
        await waitFor(() => expect(syncButton().hasAttribute("disabled")).toBe(false));
        if (kept) expect(document.activeElement).toBe(kept);
        if (sync) expect(document.activeElement).toBe(syncButton());
      });
    });
  });
});
