const DIALOG_SELECTOR = ".dialog-ux";
const TITLE_ID = "swagger-authorize-title";
const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "textarea:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

/**
 * Makes swagger-ui's Authorize modal behave as the dialog it looks like.
 * swagger-ui renders it as plain divs (`.dialog-ux`) that appear and vanish
 * with its own state, so, like the other swagger fixes on /docs, this is driven
 * by the page's MutationObserver instead of patching swagger-ui:
 * - `patch()` runs on every observer callback. It only sets attributes (which
 *   the observer does not watch) and moves focus, so it cannot re-trigger
 *   itself. A dialog it has not seen yet gets `role="dialog"`,
 *   `aria-modal="true"` and a name from its heading (its icon-only close button
 *   gets the name "Close"), and focus moves into it
 *   when swagger-ui has not already put it there. When the dialog is gone,
 *   focus returns to the button that opened it.
 * - Escape closes the open dialog through its own close button, and Tab wraps
 *   inside it. With no dialog open both do nothing.
 * The opener is the last button inside `root` that was clicked outside a dialog
 * (keyboard activation of a button also fires a click).
 */
export function watchAuthorizeDialog(root: HTMLElement): { patch: () => void; dispose: () => void } {
  let open: HTMLElement | null = null;
  let opener: HTMLElement | null = null;

  const rememberOpener = (event: Event) => {
    const button = (event.target as Element | null)?.closest?.("button");
    if (button instanceof HTMLElement && !button.closest(DIALOG_SELECTOR)) opener = button;
  };

  const focusables = (dialog: HTMLElement) =>
    Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));

  const onKeyDown = (event: KeyboardEvent) => {
    if (!open || !open.isConnected) return;
    if (event.key === "Escape") {
      const close = open.querySelector<HTMLElement>(".close-modal") ?? open.querySelector<HTMLElement>(".btn-done");
      if (close) {
        event.preventDefault();
        close.click();
      }
      return;
    }
    if (event.key !== "Tab") return;
    const items = focusables(open);
    if (items.length === 0) {
      event.preventDefault();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (!active || !open.contains(active)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    } else if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  root.addEventListener("click", rememberOpener, true);
  document.addEventListener("keydown", onKeyDown, true);

  const patch = () => {
    const dialog = root.querySelector<HTMLElement>(DIALOG_SELECTOR);
    if (dialog) {
      if (dialog.getAttribute("role") !== "dialog") dialog.setAttribute("role", "dialog");
      if (dialog.getAttribute("aria-modal") !== "true") dialog.setAttribute("aria-modal", "true");
      const heading = dialog.querySelector<HTMLElement>("h3, h2");
      if (heading) {
        if (!heading.id) heading.id = TITLE_ID;
        if (dialog.getAttribute("aria-labelledby") !== heading.id) {
          dialog.setAttribute("aria-labelledby", heading.id);
        }
      } else if (!dialog.hasAttribute("aria-label")) {
        dialog.setAttribute("aria-label", "Authorize");
      }
      // swagger-ui's header close button is an icon only
      const closeButton = dialog.querySelector<HTMLElement>(".close-modal");
      if (closeButton && !closeButton.textContent?.trim() && !closeButton.hasAttribute("aria-label")) {
        closeButton.setAttribute("aria-label", "Close");
      }
      if (dialog !== open) {
        open = dialog;
        if (!dialog.contains(document.activeElement)) {
          (focusables(dialog)[0] ?? dialog).focus();
        }
      }
    } else if (open) {
      open = null;
      const target = opener?.isConnected ? opener : root.querySelector<HTMLElement>("button.authorize");
      target?.focus();
    }
  };

  const dispose = () => {
    root.removeEventListener("click", rememberOpener, true);
    document.removeEventListener("keydown", onKeyDown, true);
  };

  return { patch, dispose };
}
