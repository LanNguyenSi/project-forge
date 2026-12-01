import { describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";

// The mock marks everything it renders, so a test can tell a next/link apart
// from a plain <a> in the source (both become anchors in the DOM otherwise).
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} data-next-link="true" {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: null, status: "unauthenticated" }),
}));

import LandingPage from "@/app/page";

// The hero call to action is the first thing a first-time visitor reaches, so it
// has to open the create form (middleware bounces an anonymous /create to
// /login?callbackUrl=%2Fcreate and the login page honours it); the bottom call
// to action sits under an onboarding sentence (register, connect GitHub, create
// a token) whose natural landing is the sign-in page.
describe("landing page calls to action", () => {
  it("renders the hero call to action as a plain /create anchor, not a next/link", () => {
    render(<LandingPage />);
    const hero = screen.getByRole("link", { name: /Create a project/ });
    expect(hero.tagName).toBe("A");
    expect(hero.getAttribute("href")).toBe("/create");
    // The middleware redirect to /login?callbackUrl=%2Fcreate must not go
    // through the client router: a cached redirect makes the login page's
    // router.push("/create") after sign-in land back on /login forever.
    expect(hero.getAttribute("data-next-link")).toBeNull();
  });

  it("keeps the bottom call to action on /login", () => {
    render(<LandingPage />);
    const cta = screen.getByRole("link", { name: /Get started for free/ });
    expect(cta.getAttribute("href")).toBe("/login");
  });
});
