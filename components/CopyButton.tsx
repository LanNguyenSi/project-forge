"use client";

import { useEffect, useRef, useState } from "react";

/**
 * One copy-to-clipboard button for every place that copies a command or a
 * secret. The hit box is 44 by 44 px (the repo floor for small buttons): the
 * glyph stays 16 px, `h-11 w-11` centres it, and the negative margins pull the
 * box back so the line it sits in barely grows (not at all for a 20 px text
 * line with room above and below, a few px for a tight `text-sm` row). A check
 * mark replaces the glyph for 2 s after the clipboard write was fulfilled. The
 * button keeps its name; the outcome is announced through a status region that
 * is in the DOM before the click. A refused write, or a browser without the
 * clipboard API, shows and announces a failure message instead of the check.
 */
type CopyState = "idle" | "copied" | "failed";

const COPIED_MESSAGE = "Copied to clipboard";
const FAILED_MESSAGE = "Copy failed";
export function CopyButton({ text }: { text: string }) {
  const [state, setState] = useState<CopyState>("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const show = (next: CopyState, ms: number) => {
    if (timer.current) clearTimeout(timer.current);
    setState(next);
    timer.current = setTimeout(() => setState("idle"), ms);
  };

  const copy = async () => {
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        throw new Error("Clipboard API unavailable");
      }
      await navigator.clipboard.writeText(text);
    } catch {
      show("failed", 5000);
      return;
    }
    show("copied", 2000);
  };

  const copied = state === "copied";
  return (
    <span className="relative inline-flex shrink-0">
      <button
        type="button"
        aria-label="Copy to clipboard"
        className="inline-flex h-11 w-11 shrink-0 items-center justify-center -my-2.5 -mr-2.5 ml-2 text-forge-ash hover:text-forge-mist focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current transition"
        onClick={copy}
      >
      {copied ? (
        <svg className="w-4 h-4 text-success" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
        </svg>
      ) : (
        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" d="M15.666 3.888A2.25 2.25 0 0013.5 2.25h-3c-1.03 0-1.9.693-2.166 1.638m7.332 0c.055.194.084.4.084.612v0a.75.75 0 01-.75.75H9.75a.75.75 0 01-.75-.75v0c0-.212.03-.418.084-.612m7.332 0c.646.049 1.288.11 1.927.184 1.1.128 1.907 1.077 1.907 2.185V19.5a2.25 2.25 0 01-2.25 2.25H6.75A2.25 2.25 0 014.5 19.5V6.257c0-1.108.806-2.057 1.907-2.185a48.208 48.208 0 011.927-.184" />
        </svg>
      )}
      </button>
      <span
        role="status"
        aria-live="polite"
        className={
          state === "failed"
            ? "absolute right-0 top-full z-10 mt-3 whitespace-nowrap rounded-btn border border-forge-steel bg-forge-void px-2 py-1 text-xs text-danger"
            : "sr-only"
        }
      >
        {state === "copied" ? COPIED_MESSAGE : state === "failed" ? FAILED_MESSAGE : ""}
      </span>
    </span>
  );
}
