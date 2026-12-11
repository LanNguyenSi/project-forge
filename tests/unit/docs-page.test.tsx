import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useEffect, useRef } from "react";
import { mount, unmountAll, waitFor } from "./render-helpers";

vi.mock("swagger-ui-react/swagger-ui.css", () => ({}));
vi.mock("next/dynamic", () => ({
  // Stand-in for swagger-ui: an info block with its h1 title, a tag heading,
  // and a servers container that gets the same unnamed picker (label wrapping a
  // select with no text) after mount.
  default: () =>
    function FakeSwagger() {
      const ref = useRef<HTMLDivElement | null>(null);
      useEffect(() => {
        const t = setTimeout(() => {
          const label = document.createElement("label");
          const select = document.createElement("select");
          select.id = "servers";
          label.appendChild(select);
          ref.current!.appendChild(label);
          const info = document.createElement("div");
          info.className = "info";
          const title = document.createElement("h1");
          title.className = "title";
          title.textContent = "project-forge API";
          info.appendChild(title);
          const tag = document.createElement("h3");
          tag.className = "opblock-tag";
          tag.textContent = "Projects";
          ref.current!.append(info, tag);
        }, 0);
        return () => clearTimeout(t);
      }, []);
      return <div ref={ref} className="servers" />;
    },
}));
vi.mock("next-auth/react", () => ({ useSession: () => ({ status: "unauthenticated", data: null }) }));
vi.mock("@/components/layout/PublicNav", () => ({ PublicNav: () => null }));
vi.mock("@/components/layout/AppShell", () => ({ AppShell: ({ children }: { children: React.ReactNode }) => <>{children}</> }));

import ApiDocsPage from "@/app/docs/page";

// happy-dom holds each observer's delivery callback only through a WeakRef, so
// a garbage collection can silently drop notifications. A stand-in observer
// that records its registration and is fired by hand keeps these tests
// deterministic; the page's own logic is what is under test.
class FakeMutationObserver {
  static instances: FakeMutationObserver[] = [];
  observed: { target: Node; options: MutationObserverInit }[] = [];
  disconnected = false;
  constructor(public callback: () => void) {
    FakeMutationObserver.instances.push(this);
  }
  observe(target: Node, options: MutationObserverInit) {
    this.observed.push({ target, options });
  }
  disconnect() {
    this.disconnected = true;
  }
  takeRecords() {
    return [];
  }
}

const RealMutationObserver = globalThis.MutationObserver;

beforeEach(() => {
  FakeMutationObserver.instances = [];
  globalThis.MutationObserver = FakeMutationObserver as unknown as typeof MutationObserver;
});

afterEach(() => {
  unmountAll();
  globalThis.MutationObserver = RealMutationObserver;
});

async function mountWithPicker() {
  const container = mount(<ApiDocsPage />);
  await waitFor(() => container.querySelector("#servers") !== null);
  return container;
}

describe("API docs page", () => {
  it("watches the swagger subtree for the server select and stops on unmount", async () => {
    const container = await mountWithPicker();
    expect(FakeMutationObserver.instances).toHaveLength(1);
    const observer = FakeMutationObserver.instances[0];
    expect(observer.observed).toHaveLength(1);
    expect(observer.observed[0].target.contains(container.querySelector("#servers"))).toBe(true);
    expect(observer.observed[0].options).toEqual({ childList: true, subtree: true });

    unmountAll();
    expect(observer.disconnected).toBe(true);
  });

  it("gives the swagger server select an accessible name once it appears", async () => {
    const container = await mountWithPicker();
    const select = container.querySelector("#servers")!;
    expect(select.hasAttribute("aria-label")).toBe(false);

    act(() => FakeMutationObserver.instances[0].callback());

    expect(select.getAttribute("aria-label")).toBe("API server");
  });

  it("titles the server select with the selected option when the observer runs", async () => {
    const container = await mountWithPicker();
    const select = container.querySelector("#servers")!;
    const option = document.createElement("option");
    option.textContent = "https://project-forge.opentriologue.ai - Production";
    select.appendChild(option);

    act(() => FakeMutationObserver.instances[0].callback());

    expect(select.getAttribute("title")).toBe("https://project-forge.opentriologue.ai - Production");
  });

  it("names a server select that swagger-ui re-creates later and keeps an existing name", async () => {
    const container = await mountWithPicker();
    const observer = FakeMutationObserver.instances[0];
    act(() => observer.callback());

    const servers = container.querySelector(".servers")!;
    servers.replaceChildren();
    const fresh = document.createElement("select");
    servers.appendChild(fresh);
    act(() => observer.callback());
    expect(fresh.getAttribute("aria-label")).toBe("API server");

    fresh.setAttribute("aria-label", "Pick a server");
    act(() => observer.callback());
    expect(fresh.getAttribute("aria-label")).toBe("Pick a server");
  });

  it("does not name selects outside the swagger server picker", async () => {
    const container = await mountWithPicker();
    const other = document.createElement("select");
    container.querySelector(".servers")!.parentElement!.appendChild(other);

    act(() => FakeMutationObserver.instances[0].callback());

    expect(other.hasAttribute("aria-label")).toBe(false);
  });

  it("announces the swagger API title as a level 2 heading and leaves the other headings alone", async () => {
    const container = await mountWithPicker();
    const title = container.querySelector(".info h1.title")!;
    const pageHeading = container.querySelector("main h1")!;
    const tag = container.querySelector("h3.opblock-tag")!;
    expect(title.hasAttribute("aria-level")).toBe(false);

    act(() => FakeMutationObserver.instances[0].callback());

    expect(title.getAttribute("aria-level")).toBe("2");
    expect(pageHeading.hasAttribute("aria-level")).toBe(false);
    expect(tag.hasAttribute("aria-level")).toBe(false);
  });

  it("sets the title level once and again on a re-created swagger title", async () => {
    const container = await mountWithPicker();
    const observer = FakeMutationObserver.instances[0];
    act(() => observer.callback());

    const setAttribute = vi.spyOn(Element.prototype, "setAttribute");
    try {
      act(() => observer.callback());
      act(() => observer.callback());
      expect(setAttribute.mock.calls.filter(([name]) => name === "aria-level")).toHaveLength(0);

      const info = container.querySelector(".info")!;
      info.replaceChildren();
      const fresh = document.createElement("h1");
      fresh.className = "title";
      info.appendChild(fresh);
      act(() => observer.callback());
      expect(fresh.getAttribute("aria-level")).toBe("2");
      expect(setAttribute.mock.calls.filter(([name]) => name === "aria-level")).toHaveLength(1);
    } finally {
      setAttribute.mockRestore();
    }
  });

  it("only levels the title inside the swagger info block", async () => {
    const container = await mountWithPicker();
    const outside = document.createElement("h1");
    outside.className = "title";
    container.querySelector(".servers")!.appendChild(outside);

    act(() => FakeMutationObserver.instances[0].callback());

    expect(outside.hasAttribute("aria-level")).toBe(false);
  });

  it("lets both code blocks scroll inside themselves and be reached by keyboard", () => {
    const container = mount(<ApiDocsPage />);
    const pres = Array.from(container.querySelectorAll("pre"));
    expect(pres.length).toBe(2);
    for (const pre of pres) {
      expect(pre.className).toContain("overflow-x-auto");
      expect(pre.getAttribute("tabindex")).toBe("0");
    }
  });

  // A scrollable code region needs an accessible name (axe aria-prohibited-attr
  // rejects aria-label on a bare pre), so it carries the group role, a
  // descriptive label and the same focus ring as the other code blocks.
  it("gives both code blocks an accessible name and a focus ring", () => {
    const container = mount(<ApiDocsPage />);
    const pres = Array.from(container.querySelectorAll("pre"));
    expect(pres.length).toBe(2);
    for (const pre of pres) {
      expect(pre.getAttribute("role")).toBe("group");
      expect(pre.getAttribute("aria-label")).toBeTruthy();
      expect(pre.className).toContain("focus-visible:ring-2");
    }
    expect(pres[0].getAttribute("aria-label")).toBe("Example curl request that creates a project");
    expect(pres[1].getAttribute("aria-label")).toBe("Example git clone command for the generated repository");
  });

  describe("Authorize dialog", () => {
    // swagger-ui's modal: plain divs with a heading, a close button and inputs,
    // opened by the Authorize button.
    function buildDialog(container: HTMLElement) {
      const servers = container.querySelector(".servers")!.parentElement!;
      const dialog = document.createElement("div");
      dialog.className = "dialog-ux";
      dialog.innerHTML =
        '<div class="backdrop-ux"></div><div class="modal-ux"><div class="modal-ux-header">' +
        '<h3>Available authorizations</h3><button type="button" class="close-modal"><svg></svg></button></div>' +
        '<input id="api_key_value" type="text"><button class="btn modal-btn auth authorize">Authorize</button>' +
        '<button class="btn modal-btn auth btn-done">Close</button></div>';
      servers.appendChild(dialog);
      return dialog;
    }

    async function setup() {
      const container = await mountWithPicker();
      const opener = document.createElement("button");
      opener.className = "authorize";
      opener.textContent = "Authorize";
      container.querySelector(".servers")!.parentElement!.appendChild(opener);
      const observer = FakeMutationObserver.instances[0];
      opener.focus();
      opener.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      const dialog = buildDialog(container);
      // swagger-ui removes the dialog when its own close button is pressed
      dialog.querySelector(".close-modal")!.addEventListener("click", () => {
        dialog.remove();
        act(() => observer.callback());
      });
      act(() => observer.callback());
      return { dialog, opener, observer };
    }

    const press = (key: string, init: KeyboardEventInit = {}) =>
      act(() => {
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
      });

    it("names the dialog, makes it modal and moves focus in", async () => {
      const { dialog } = await setup();
      expect(dialog.getAttribute("role")).toBe("dialog");
      expect(dialog.getAttribute("aria-modal")).toBe("true");
      const title = document.getElementById(dialog.getAttribute("aria-labelledby")!)!;
      expect(title.textContent).toBe("Available authorizations");
      expect(dialog.contains(document.activeElement)).toBe(true);
    });

    it("names the icon-only close button and keeps an existing name", async () => {
      const { dialog, observer } = await setup();
      const close = dialog.querySelector(".close-modal")!;
      expect(close.getAttribute("aria-label")).toBe("Close");
      close.setAttribute("aria-label", "Dismiss");
      act(() => observer.callback());
      expect(close.getAttribute("aria-label")).toBe("Dismiss");
    });

    it("closes on Escape and returns focus to the opener", async () => {
      const { dialog, opener } = await setup();
      press("Escape");
      expect(dialog.isConnected).toBe(false);
      expect(document.activeElement).toBe(opener);
    });

    it("does nothing on Escape when no dialog is open", async () => {
      const container = await mountWithPicker();
      const outside = document.createElement("button");
      container.appendChild(outside);
      outside.focus();
      press("Escape");
      expect(document.activeElement).toBe(outside);
    });

    // Last and first focusable inside the dialog wrap; focus outside is pulled in.
    it.each([
      ["Tab from the last control", false, ".btn-done", ".close-modal"],
      ["Shift+Tab from the first control", true, ".close-modal", ".btn-done"],
    ])("wraps %s", async (_name, shiftKey, from, to) => {
      const { dialog } = await setup();
      dialog.querySelector<HTMLElement>(from)!.focus();
      press("Tab", { shiftKey });
      expect(document.activeElement).toBe(dialog.querySelector(to));
    });

    it("pulls focus back in when Tab is pressed with focus outside", async () => {
      const { dialog, opener } = await setup();
      opener.focus();
      press("Tab");
      expect(dialog.contains(document.activeElement)).toBe(true);
    });

    it("leaves Tab alone with no dialog open and stops listening on unmount", async () => {
      const container = await mountWithPicker();
      const event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
      document.body.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      unmountAll();
      const after = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      document.body.dispatchEvent(after);
      expect(after.defaultPrevented).toBe(false);
      expect(container.isConnected).toBe(false);
    });

    it("does not change the markup again when the observer runs on an unchanged dialog", async () => {
      const { dialog, observer } = await setup();
      const setAttribute = vi.spyOn(Element.prototype, "setAttribute");
      try {
        act(() => observer.callback());
        act(() => observer.callback());
        expect(setAttribute.mock.calls.filter(([name]) => name === "role" || name === "aria-modal")).toHaveLength(0);
        expect(dialog.getAttribute("role")).toBe("dialog");
      } finally {
        setAttribute.mockRestore();
      }
    });
  });
});
