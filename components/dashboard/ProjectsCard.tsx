"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { DialogShell } from "@/components/DialogShell";
import { Button, Card } from "@/components/ui/primitives";

interface ProjectRow {
  id: string;
  repoUrl: string;
  projectName: string;
  createdAt: string;
}

export interface ProjectsCardProps {
  /** Whether a stored GitHub token exists (DF-3). Default: treated as not connected. */
  githubPatConnected?: boolean;
}

interface SyncNotFoundEntry {
  id: string;
  projectName: string;
}

interface SyncLinkChangeEntry {
  id: string;
  projectName: string;
  oldFullName: string;
  newFullName: string;
}

interface SyncUncheckedEntry {
  id: string;
  projectName: string;
}

interface SyncPlan {
  notFound: SyncNotFoundEntry[];
  linkChanges: SyncLinkChangeEntry[];
  unchecked: SyncUncheckedEntry[];
}

type SyncNote =
  | { kind: "rejected" }
  | { kind: "unreachable" }
  | { kind: "failed" }
  | { kind: "empty"; unchecked: SyncUncheckedEntry[] };

type State =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "ready"; projects: ProjectRow[]; total: number };

function formatDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
}

/** Only http(s) links are rendered as links; anything else shows as text. */
function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/** Loads the list and maps the answer onto a card state; never rejects. */
async function fetchProjects(): Promise<State> {
  try {
    const r = await fetch("/api/dashboard/projects");
    const data = await r.json();
    if (data?.ok && Array.isArray(data.projects)) {
      return {
        kind: "ready",
        projects: data.projects,
        total: typeof data.total === "number" ? data.total : data.projects.length,
      };
    }
  } catch {
    // falls through to the error state
  }
  return { kind: "error" };
}

function syncLabel(e: { id: string; projectName: string }): string {
  return e.projectName || e.id;
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * The three result lists of a sync check, worded so a not-found entry is never
 * called deleted and an unchecked entry is always under "could not be checked".
 * Used inside the confirmation and for the "nothing changed" note.
 */
function SyncCheckLists({
  notFound,
  linkChanges,
  unchecked,
}: SyncPlan) {
  return (
    <div className="text-sm">
      {notFound.length > 0 && (
        <div className="mb-4">
          <p className="text-forge-ash mb-2">
            These projects were not found or not accessible with your GitHub token.
          </p>
          <ul className="list-disc pl-5 text-forge-mist space-y-1">
            {notFound.map((e) => (
              <li key={e.id}>{syncLabel(e)}</li>
            ))}
          </ul>
        </div>
      )}
      {linkChanges.length > 0 && (
        <div className="mb-4">
          <p className="text-forge-ash mb-2">
            These repositories were renamed or transferred. Their link is updated only after you
            confirm.
          </p>
          <ul className="text-forge-mist space-y-1">
            {linkChanges.map((e) => (
              <li key={e.id}>
                <span className="font-medium">{syncLabel(e)}</span>: {e.oldFullName} &#8594;{" "}
                {e.newFullName}
              </li>
            ))}
          </ul>
        </div>
      )}
      {unchecked.length > 0 && (
        <div className="mb-4">
          <p className="text-forge-ash mb-2">
            These could not be checked. They are never removed or relinked.
          </p>
          <ul className="text-forge-mist space-y-1">
            {unchecked.map((e) => (
              <li key={e.id}>{syncLabel(e)}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/**
 * What the card says after an apply answer: only an entry from the removal (not-found)
 * list that came back kept is said to be found again; a kept relink-list entry only gets
 * a neutral "link not changed" note. Not-checked entries stay under "could not be
 * checked" and are never called found again. Updated and removed entries follow the
 * reloaded list.
 */
function SyncResultNotes({
  foundAgain,
  linkNotChanged,
  notChecked,
}: {
  foundAgain: string[];
  linkNotChanged: string[];
  notChecked: string[];
}) {
  if (foundAgain.length === 0 && linkNotChanged.length === 0 && notChecked.length === 0) {
    return null;
  }
  return (
    <div className="mb-4 space-y-2">
      {foundAgain.length > 0 && (
        <p role="status" className="text-sm text-success">
          {joinNames(foundAgain)} {foundAgain.length === 1 ? "was" : "were"} found again on GitHub
          and kept. Nothing was changed for {foundAgain.length === 1 ? "it" : "them"}.
        </p>
      )}
      {linkNotChanged.length > 0 && (
        <p role="status" className="text-sm text-forge-ash">
          {linkNotChanged.length === 1
            ? `The link for ${joinNames(linkNotChanged)} was not changed.`
            : `The links for ${joinNames(linkNotChanged)} were not changed.`}
        </p>
      )}
      {notChecked.length > 0 && (
        <p role="status" className="text-sm text-forge-ash">
          These could not be checked on GitHub: {joinNames(notChecked)}. They are still listed and
          were not removed or relinked.
        </p>
      )}
    </div>
  );
}

export function ProjectsCard({ githubPatConnected = false }: ProjectsCardProps) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [pendingRemoval, setPendingRemoval] = useState<ProjectRow | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const mounted = useRef(true);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const dialogTitleId = useId();
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const emptyLinkRef = useRef<HTMLAnchorElement | null>(null);
  const handledFocus = useRef<{ id: string | null } | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);

  // Sync state. The confirmation reuses the same DialogShell focus handling as removal.
  const [syncing, setSyncing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [pendingSync, setPendingSync] = useState<SyncPlan | null>(null);
  const [syncNote, setSyncNote] = useState<SyncNote | null>(null);
  const [syncResult, setSyncResult] = useState<{
    foundAgain: string[];
    linkNotChanged: string[];
    notChecked: string[];
  } | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const syncingRef = useRef(false);
  const applyingRef = useRef(false);
  const cancelSyncRef = useRef<HTMLButtonElement | null>(null);
  const syncButtonRef = useRef<HTMLButtonElement | null>(null);
  // Bumped whenever the sync flow ends (dialog closed, or a check that opened none). The
  // Sync control is disabled while a check runs, so the dialog has no opener to return
  // focus to; the effect below moves focus to the control once it is enabled again,
  // unless the user has put it on another element meanwhile.
  const [syncFocusTick, setSyncFocusTick] = useState(0);
  const syncTitleId = useId();
  // Set after a successful removal: the entry whose Remove control gets focus once
  // the reloaded list is rendered (null: no neighbour, use the heading or empty link).
  const [focusAfterRemoval, setFocusAfterRemoval] = useState<{ id: string | null } | null>(null);

  /** Reloads the list from the server and renders that answer. */
  const reload = useCallback(async () => {
    const next = await fetchProjects();
    if (mounted.current) setState(next);
  }, []);

  useEffect(() => {
    mounted.current = true;
    void reload();
    return () => {
      mounted.current = false;
    };
  }, [reload]);

  useEffect(() => {
    if (syncFocusTick === 0) return;
    // Only take the focus back when it was lost (a closed dialog leaves it on the body).
    // A user who moved on during a long check keeps the focus where it is.
    const active = document.activeElement;
    if (!active || active === document.body || active === syncButtonRef.current) {
      syncButtonRef.current?.focus();
    }
  }, [syncFocusTick]);

  // Stable identity: DialogShell re-runs its focus handling when onClose changes.
  const removingRef = useRef(false);
  useEffect(() => {
    if (!focusAfterRemoval || focusAfterRemoval === handledFocus.current) return;
    // Defensive: the request and the dialog close are batched, so this rarely holds.
    if (pendingRemoval || state.kind === "loading") return;
    handledFocus.current = focusAfterRemoval;
    let target: HTMLElement | null = null;
    if (state.kind === "ready" && state.projects.length === 0) {
      target = emptyLinkRef.current;
    } else if (focusAfterRemoval.id) {
      const buttons = listRef.current?.querySelectorAll<HTMLElement>("[data-remove-id]") ?? [];
      target = Array.from(buttons).find((b) => b.dataset.removeId === focusAfterRemoval.id) ?? null;
    }
    (target ?? headingRef.current)?.focus();
  }, [focusAfterRemoval, pendingRemoval, state]);

  const closeRemoval = useCallback(() => {
    if (!removingRef.current) setPendingRemoval(null);
  }, []);

  async function confirmRemoval() {
    if (!pendingRemoval || removingRef.current) return;
    const target = pendingRemoval;
    // Neighbour for focus after the entry is gone: the next entry, else the previous one.
    let neighbourId: string | null = null;
    if (state.kind === "ready") {
      const i = state.projects.findIndex((x) => x.id === target.id);
      neighbourId = (state.projects[i + 1] ?? state.projects[i - 1])?.id ?? null;
    }
    removingRef.current = true;
    setRemoving(true);
    setRemoveError(null);
    let removed = false;
    try {
      const r = await fetch(`/api/dashboard/projects?id=${encodeURIComponent(target.id)}`, {
        method: "DELETE",
      });
      removed = r.ok;
    } catch {
      removed = false;
    }
    if (!mounted.current) return;
    if (removed) {
      await reload();
      if (!mounted.current) return;
      setFocusAfterRemoval({ id: neighbourId });
    } else {
      setRemoveError(`"${target.projectName || target.repoUrl}" could not be removed. It is still listed.`);
    }
    if (!mounted.current) return;
    removingRef.current = false;
    setRemoving(false);
    setPendingRemoval(null);
  }

  const closeSync = useCallback(() => {
    if (applyingRef.current) return;
    setPendingSync(null);
    setSyncFocusTick((t) => t + 1);
  }, []);

  /** Runs the read-only sync check and routes its answer to a note or the confirmation. */
  async function startSync() {
    if (!githubPatConnected || syncingRef.current || applyingRef.current) return;
    syncingRef.current = true;
    setSyncing(true);
    setSyncNote(null);
    setSyncResult(null);
    setSyncError(null);
    let plan: SyncPlan | null = null;
    let note: SyncNote | null = null;
    try {
      const r = await fetch("/api/dashboard/projects/sync", { method: "POST" });
      const data = await r.json().catch(() => null);
      const err = typeof data?.error === "string" ? data.error : null;
      if (err === "github_token_rejected" || r.status === 403) {
        note = { kind: "rejected" };
      } else if (err === "github_unreachable" || r.status === 503) {
        note = { kind: "unreachable" };
      } else if (r.ok && data?.ok) {
        const notFound = (Array.isArray(data.notFound) ? data.notFound : []) as SyncNotFoundEntry[];
        const linkChanges = (Array.isArray(data.linkChanges) ? data.linkChanges : []) as SyncLinkChangeEntry[];
        const unchecked = (Array.isArray(data.unchecked) ? data.unchecked : []) as SyncUncheckedEntry[];
        if (notFound.length === 0 && linkChanges.length === 0) {
          note = { kind: "empty", unchecked };
        } else {
          plan = { notFound, linkChanges, unchecked };
        }
      } else {
        note = { kind: "failed" };
      }
    } catch {
      note = { kind: "failed" };
    }
    if (!mounted.current) return;
    syncingRef.current = false;
    setSyncing(false);
    if (plan) setPendingSync(plan);
    else {
      setSyncNote(note);
      setSyncFocusTick((t) => t + 1);
    }
  }

  /**
   * Sends one apply with exactly the confirmed ids, reloads the list, then reports the
   * answer. A kept id is only called found again when it came from the removal list; a
   * kept relink id only gets a neutral note. A failed apply never claims nothing
   * changed and always reloads the list, also for a rejected token or an unreachable
   * GitHub, because part of the batch may already have been applied; the message
   * choice follows the error code or the status alone.
   */
  async function confirmSync() {
    if (!pendingSync || applyingRef.current) return;
    const plan = pendingSync;
    applyingRef.current = true;
    setApplying(true);
    setSyncNote(null);
    setSyncError(null);
    const nameById = new Map<string, string>();
    for (const e of [...plan.notFound, ...plan.linkChanges, ...plan.unchecked]) {
      nameById.set(e.id, e.projectName || e.id);
    }
    const removeIds = new Set(plan.notFound.map((e) => e.id));
    const relinkIds = new Set(plan.linkChanges.map((e) => e.id));
    let results: Array<{ id: string; status: string; projectName?: string }> | null = null;
    let failure: "rejected" | "unreachable" | "unknown" = "unknown";
    try {
      const r = await fetch("/api/dashboard/projects/sync/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          remove: plan.notFound.map((e) => e.id),
          relink: plan.linkChanges.map((e) => e.id),
        }),
      });
      const data = await r.json().catch(() => null);
      const err = typeof data?.error === "string" ? data.error : null;
      if (r.ok && data?.ok && Array.isArray(data.results)) {
        results = data.results as Array<{ id: string; status: string; projectName?: string }>;
      } else if (err === "github_token_rejected" || r.status === 403) {
        failure = "rejected";
      } else if (err === "github_unreachable" || r.status === 503) {
        failure = "unreachable";
      }
    } catch {
      results = null;
    }
    if (!mounted.current) return;
    if (results) {
      await reload();
      if (!mounted.current) return;
      const foundAgain: string[] = [];
      const linkNotChanged: string[] = [];
      const notChecked: string[] = [];
      for (const res of results) {
        const name = nameById.get(res.id) ?? res.projectName ?? res.id;
        if (res.status === "kept") {
          if (removeIds.has(res.id)) foundAgain.push(name);
          else if (relinkIds.has(res.id)) linkNotChanged.push(name);
        } else if (res.status === "not_checked") notChecked.push(name);
      }
      setSyncResult({ foundAgain, linkNotChanged, notChecked });
    } else {
      // Any apply that did not succeed reloads, also a bare 403 or a bare 503 (for
      // example a gateway timeout after part of the batch was applied): the status
      // alone picks the message, the list is reloaded because entries may have changed.
      await reload();
      if (!mounted.current) return;
      if (failure === "rejected") {
        setSyncNote({ kind: "rejected" });
      } else if (failure === "unreachable") {
        setSyncNote({ kind: "unreachable" });
      } else {
        setSyncError("The sync result could not be confirmed. The list below is current.");
      }
    }
    if (!mounted.current) return;
    applyingRef.current = false;
    setApplying(false);
    setPendingSync(null);
    setSyncFocusTick((t) => t + 1);
  }

  return (
    <section aria-labelledby="your-projects-heading">
      <h3
        ref={headingRef}
        tabIndex={-1}
        id="your-projects-heading"
        className="font-display text-lg font-semibold text-forge-mist mb-4 focus:outline-hidden"
      >
        Your projects
      </h3>
      <Card tone="muted" padding="md">
        {removeError && (
          <p role="alert" className="mb-4 text-sm text-danger">
            {removeError}
          </p>
        )}

        {state.kind !== "loading" && (
          <div className="mb-4">
            <Button
              ref={syncButtonRef}
              type="button"
              size="sm"
              variant="secondary"
              aria-label="Sync with GitHub"
              disabled={!githubPatConnected || syncing || applying}
              loading={syncing || applying}
              aria-busy={syncing || applying}
              onClick={() => void startSync()}
            >
              Sync with GitHub
            </Button>
            {!githubPatConnected && (
              <p className="mt-2 text-xs text-forge-ash">
                <Link href="/settings" className="text-ember hover:text-ember-soft transition">
                  Connect GitHub
                </Link>{" "}
                to sync this list with your repositories.
              </p>
            )}
            {syncNote?.kind === "rejected" && (
              <p role="status" className="mt-2 text-xs text-forge-ash">
                Your GitHub token was rejected.{" "}
                <Link href="/settings" className="text-ember hover:text-ember-soft transition">
                  Reconnect GitHub
                </Link>{" "}
                in Settings, then try the sync again.
              </p>
            )}
            {syncNote?.kind === "unreachable" && (
              <p role="status" className="mt-2 text-xs text-forge-ash">
                GitHub could not be reached right now. Please try again later.
              </p>
            )}
            {syncNote?.kind === "failed" && (
              <p role="status" className="mt-2 text-xs text-forge-ash">
                The sync could not be completed. Nothing was changed. Try the sync again.
              </p>
            )}
            {syncNote?.kind === "empty" && (
              <div className="mt-2">
                <p role="status" className="text-xs text-forge-ash">
                  {syncNote.unchecked.length > 0
                    ? "Nothing to remove or relink."
                    : "Your projects are up to date with GitHub. Nothing was removed or relinked."}
                </p>
                <div className="mt-2">
                  <SyncCheckLists notFound={[]} linkChanges={[]} unchecked={syncNote.unchecked} />
                </div>
              </div>
            )}
            {syncResult && (
              <div className="mt-2">
                <SyncResultNotes
                  foundAgain={syncResult.foundAgain}
                  linkNotChanged={syncResult.linkNotChanged}
                  notChecked={syncResult.notChecked}
                />
              </div>
            )}
            {syncError && (
              <p role="alert" className="mt-2 text-xs text-danger">
                {syncError}
              </p>
            )}
          </div>
        )}

        {state.kind === "loading" && (
          <p role="status" className="text-sm text-forge-ash">
            Loading your projects...
          </p>
        )}

        {state.kind === "error" && (
          <p role="alert" className="text-sm text-forge-ash">
            Your projects could not be loaded. Reload the page to try again.
          </p>
        )}

        {state.kind === "ready" && state.projects.length === 0 && (
          <div className="flex flex-col sm:flex-row sm:items-center gap-4">
            <p className="text-sm text-forge-ash flex-1">
              No projects yet. Projects published through the API or your agent appear here.
            </p>
            <Link
              ref={emptyLinkRef}
              href="/create"
              className="shrink-0 inline-flex min-h-11 items-center text-sm font-medium text-ember hover:text-ember-soft transition"
            >
              Create a Project
            </Link>
          </div>
        )}

        {state.kind === "ready" && state.projects.length > 0 && (
          <>
            <ul ref={listRef} className="divide-y divide-forge-steel">
              {state.projects.map((p) => (
                <li
                  key={p.id}
                  className="py-1 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-0 sm:gap-4"
                >
                  {isHttpUrl(p.repoUrl) ? (
                    <a
                      href={p.repoUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-11 items-center text-sm font-medium text-ember hover:text-ember-soft transition break-all"
                    >
                      {p.projectName || p.repoUrl}
                    </a>
                  ) : (
                    <span className="text-sm font-medium text-forge-mist break-all">
                      {p.projectName || p.repoUrl}
                    </span>
                  )}
                  <span className="flex items-center gap-3 shrink-0">
                    <span className="text-xs text-forge-ash">{formatDate(p.createdAt)}</span>
                    <Button
                      type="button"
                      data-remove-id={p.id}
                      size="sm"
                      variant="ghost"
                      aria-label={`Remove ${p.projectName || p.repoUrl}`}
                      onClick={() => {
                        setRemoveError(null);
                        setPendingRemoval(p);
                      }}
                    >
                      Remove
                    </Button>
                  </span>
                </li>
              ))}
            </ul>
            {state.total > state.projects.length && (
              <p className="mt-4 text-xs text-forge-ash">
                {state.total - state.projects.length} more{" "}
                {state.total - state.projects.length === 1 ? "project" : "projects"} not shown.
              </p>
            )}
            <p className="mt-4 text-xs text-forge-ash">
              Lists projects published through the API or your agent. Projects published from the web form are not recorded here.
            </p>
          </>
        )}
      </Card>
      {pendingRemoval && (
        <DialogShell
          title="Remove project?"
          titleId={dialogTitleId}
          onClose={closeRemoval}
          initialFocusRef={cancelRef}
        >
          <h2 id={dialogTitleId} className="text-xl font-semibold text-forge-mist">
            Remove project?
          </h2>
          <p className="text-forge-ash text-sm mt-2 mb-6 break-words">
            Remove <span className="font-medium text-forge-mist">{pendingRemoval.projectName || pendingRemoval.repoUrl}</span>{" "}
            from your projects? The GitHub repository is not touched.
          </p>
          <div className="flex gap-3">
            <Button ref={cancelRef} type="button" variant="secondary" block disabled={removing} onClick={closeRemoval}>
              Cancel
            </Button>
            <Button type="button" variant="danger" block loading={removing} onClick={confirmRemoval}>
              Remove project
            </Button>
          </div>
        </DialogShell>
      )}
      {pendingSync && (
        <DialogShell
          title="Sync with GitHub?"
          titleId={syncTitleId}
          onClose={closeSync}
          initialFocusRef={cancelSyncRef}
        >
          <h2 id={syncTitleId} className="text-xl font-semibold text-forge-mist">
            Sync with GitHub?
          </h2>
          <p className="text-forge-ash text-sm mt-2 mb-4">
            Nothing is removed or relinked until you confirm, and each entry is checked on GitHub
            again before anything changes.
          </p>
          {/*
            Bounded scroll area: with long lists the heading and the buttons stay visible,
            and on short viewports the whole dialog still fits. The scroll container is
            keyboard reachable and named, so the list can be scrolled without a mouse.
          */}
          <div
            className="mb-6 max-h-[min(50vh,calc(100vh_-_18rem))] overflow-y-auto"
            tabIndex={0}
            role="region"
            aria-label="Sync results"
          >
            <SyncCheckLists
              notFound={pendingSync.notFound}
              linkChanges={pendingSync.linkChanges}
              unchecked={pendingSync.unchecked}
            />
          </div>
          <div className="flex gap-3">
            <Button
              ref={cancelSyncRef}
              type="button"
              variant="secondary"
              block
              className="min-h-11"
              disabled={applying}
              onClick={closeSync}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="primary"
              block
              className="min-h-11"
              loading={applying}
              onClick={() => void confirmSync()}
            >
              Apply
            </Button>
          </div>
        </DialogShell>
      )}
    </section>
  );
}
