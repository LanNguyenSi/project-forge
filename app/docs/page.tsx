"use client";

import { useEffect, useRef } from "react";
import dynamic from "next/dynamic";
import { useSession } from "next-auth/react";
import "swagger-ui-react/swagger-ui.css";
import { AppShell } from "@/components/layout/AppShell";
import { PageShell } from "@/components/ui/PageShell";
import { Card, CardHeader, Alert } from "@/components/ui/primitives";
import { PublicNav } from "@/components/layout/PublicNav";
import { MAIN_CONTENT_ID } from "@/components/layout/SkipLink";
import { patchServerSelect } from "./patch-server-select";
import { watchAuthorizeDialog } from "./authorize-dialog";

const SwaggerUI = dynamic(() => import("swagger-ui-react"), { ssr: false });

/**
 * swagger-ui is third-party markup that appears after the spec loads (and can
 * be re-created), so its accessibility gaps are fixed from an observer instead
 * of by patching swagger-ui:
 * - it renders its server picker as `<label><select id="servers">` with no text
 *   in the label, so the select has no accessible name and no way to read the
 *   selected URL once the native select clips it at narrow widths;
 *   `patchServerSelect` fixes both (title plus a change listener);
 * - it renders the API title as a second `h1` and the tag groups as `h3`, so the
 *   page has two top-level headings and skips the `h2` level. The title is
 *   announced as a level 2 heading (the page's own `h1` stays the only level 1),
 *   which leaves the tag headings as the level 3 they already are;
 * - its Authorize modal is plain divs, so it is not announced as a dialog, does
 *   not take or return focus and ignores Escape; `watchAuthorizeDialog` adds
 *   the dialog role, name and modality, focus entry, a Tab wrap, Escape to close
 *   and focus return to the opener.
 */
function SwaggerWithNamedServerSelect() {
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const authorizeDialog = watchAuthorizeDialog(root);
    const fixSwaggerMarkup = () => {
      root.querySelectorAll<HTMLSelectElement>(".servers select").forEach(patchServerSelect);
      root.querySelectorAll<HTMLElement>(".info h1.title").forEach((title) => {
        if (title.getAttribute("aria-level") !== "2") title.setAttribute("aria-level", "2");
      });
      authorizeDialog.patch();
    };
    fixSwaggerMarkup();
    const observer = new MutationObserver(fixSwaggerMarkup);
    observer.observe(root, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      authorizeDialog.dispose();
    };
  }, []);

  return (
    <div ref={rootRef}>
      <SwaggerUI url="/openapi.json" />
    </div>
  );
}

function DocsContent() {
  return (
    <div className="space-y-6">
      <Card padding="none" className="overflow-hidden">
        <SwaggerWithNamedServerSelect />
      </Card>

      <Card>
        <CardHeader title="Quick Start" />
        <div className="space-y-5 text-sm">
          <div>
            <h3 className="font-semibold text-forge-mist mb-2">1. Get an API Token</h3>
            <p className="text-forge-ash">
              Sign up at{" "}
              <a href="/login" className="text-ember hover:text-ember-soft transition">/login</a>,
              configure your GitHub PAT, and create an API token in your{" "}
              <a href="/dashboard" className="text-ember hover:text-ember-soft transition">dashboard</a>.
            </p>
          </div>
          <div>
            <h3 className="font-semibold text-forge-mist mb-2">2. Make a Request</h3>
            <pre
              tabIndex={0}
              role="group"
              aria-label="Example curl request that creates a project"
              className="rounded-card bg-forge-iron px-4 py-3 font-mono text-forge-mist overflow-x-auto focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-forge-ash"
            >
{`curl -X POST https://project-forge.opentriologue.ai/api/v1/projects \\
  -H "Content-Type: application/json" \\
  -H "X-API-Key: pf_your_token_here" \\
  -d '{
    "projectName": "my-app",
    "summary": "A web application",
    "features": ["auth", "crud"],
    "constraints": ["TypeScript"]
  }'`}
            </pre>
          </div>
          <div>
            <h3 className="font-semibold text-forge-mist mb-2">3. Clone &amp; Develop</h3>
            <p className="text-forge-ash mb-2">
              The API returns a GitHub repository URL. Clone it and start developing:
            </p>
            <pre
              tabIndex={0}
              role="group"
              aria-label="Example git clone command for the generated repository"
              className="rounded-card bg-forge-iron px-4 py-3 font-mono text-forge-mist overflow-x-auto focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-forge-ash"
            >
              git clone https://github.com/username/my-app.git
            </pre>
          </div>
        </div>
      </Card>

      <Alert variant="warning">
        <strong>Rate Limits:</strong> The REST API allows <strong>10 project publishes per user in any rolling 24-hour window</strong>, shared across all of your API tokens. Generation (<code>POST /api/v1/generate</code> and <code>POST /api/v1/projects</code>, together with the web generator) is limited to <strong>20 calls per user per hour</strong>, also shared across your tokens. Preview and list/delete are unmetered.
      </Alert>
    </div>
  );
}

export default function ApiDocsPage() {
  const { status } = useSession();
  const isLoggedIn = status === "authenticated";

  if (isLoggedIn) {
    return (
      <AppShell>
        <PageShell title="API Documentation" subtitle="Interactive API reference for project-forge" maxWidth="7xl">
          <DocsContent />
        </PageShell>
      </AppShell>
    );
  }

  // Public view — standalone layout without sidebar
  return (
    <div className="min-h-screen bg-forge-void text-forge-mist">
      <PublicNav />

      {/* The skip-link target: a sibling that follows the nav, so activation
          lands on the content and the next Tab never goes back to the nav */}
      <main id={MAIN_CONTENT_ID} tabIndex={-1}>
        <div className="px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
          <div className="mx-auto max-w-7xl">
            <div className="mb-8">
              <h1 className="text-2xl sm:text-3xl font-bold">API Documentation</h1>
              <p className="text-forge-ash mt-1 text-sm sm:text-base">Interactive API reference for project-forge</p>
            </div>
            <DocsContent />
          </div>
        </div>
      </main>
    </div>
  );
}
