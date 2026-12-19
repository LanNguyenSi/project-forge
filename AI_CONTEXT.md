# AI Context: project-forge

> Read this file before making any changes to the codebase.
> It describes the project's structure, conventions, and rules for AI agents.

## Project Overview

**project-forge** is a full-stack web application for creating new software projects using the agent toolchain. Users fill in a form, the server POSTs to the agent-planforge HTTP service (which runs both planforge and scaffoldkit in-container and returns a tarball), extracts the result into a temp directory, shows a preview of the generated structure, allows review and re-generation, then creates a GitHub repo and pushes on confirmation.

- **Language:** TypeScript (strict mode)
- **Framework:** Next.js 15 (App Router)
- **UI:** React 18, Tailwind CSS
- **Database:** SQLite via Prisma
- **Auth:** next-auth (GitHub OAuth + email/password, JWT sessions)
- **Testing:** Vitest + Testing Library
- **Deployment:** Docker (Node.js 24-slim; no Python / scaffoldkit in the project-forge image; those live inside the planforge container per ADR-0002)

## Repository Structure

```
project-forge/
├── app/                          # Next.js App Router
│   ├── (dashboard)/              # Auth-protected pages
│   │   ├── create/page.tsx       # Project creation form
│   │   ├── dashboard/page.tsx    # User dashboard
│   │   ├── login/page.tsx        # Login page
│   │   └── settings/page.tsx     # User settings / API tokens
│   ├── api/                      # API routes
│   │   ├── v1/                   # Public REST API (X-API-Key auth)
│   │   │   ├── generate/route.ts # Plan + scaffold, returns a sessionId
│   │   │   ├── ai-assist/route.ts # Magic fill for API-key callers (X-API-Key auth)
│   │   │   ├── preview/route.ts  # Read a previously generated session
│   │   │   ├── publish/route.ts  # Create GitHub repo from a session
│   │   │   └── projects/route.ts # GET list / DELETE / POST one-shot create
│   │   ├── auth/                 # NextAuth, email/password sign-up (register/), project-pilot broker
│   │   ├── generate/route.ts     # Web UI generation (preview)
│   │   ├── publish/route.ts      # GitHub repo creation & push
│   │   ├── ai-assist/route.ts    # AI form enrichment (session auth)
│   │   ├── health/route.ts       # Public liveness probe (compose healthcheck)
│   │   └── dashboard/            # profile (route.ts), API tokens (tokens/), GitHub PAT (pat/), projects (projects/: list + remove, sync/ check, sync/apply/)
│   ├── docs/page.tsx             # Swagger UI API docs
│   ├── styleguide/page.tsx       # UI primitives showcase
│   ├── page.tsx                  # Public landing page (sends signed-in users to /dashboard)
│   ├── fonts/                    # Vendored woff2 fonts loaded with next/font/local
│   ├── icon.svg                  # App Router site icon (the ember flame mark)
│   ├── layout.tsx                # Root layout
│   └── globals.css               # Global styles + Swagger dark overrides
│
├── components/                   # React components
│   ├── ui/                       # Primitives (Button, Card, Input, etc.)
│   │   ├── PageShell.tsx         # Page title/subtitle/actions wrapper
│   │   └── primitives/           # Shared primitives, re-exported via index.ts
│   │       ├── Alert.tsx         # Inline banner: error/success/warning/info
│   │       ├── Badge.tsx         # Status pill with variant styles
│   │       ├── Button.tsx        # Button: variants, sizes, loading state
│   │       ├── Card.tsx          # Card + CardHeader with tone variants
│   │       ├── Input.tsx         # Input, Textarea, Label, Field
│   │       └── index.ts          # Barrel re-export for the primitives
│   ├── layout/                   # Shell and navigation components
│   │   ├── AppShell.tsx          # Navigation & sidebar
│   │   ├── ForgeMark.tsx         # Ember-to-gold flame brand mark
│   │   ├── PublicNav.tsx         # Top nav shared by the public pages
│   │   └── SkipLink.tsx          # Skip link (WCAG 2.4.1) + MAIN_CONTENT_ID
│   ├── dashboard/                # Dashboard cards
│   │   └── ProjectsCard.tsx      # "Your projects" list (recorded API/agent publishes) with its Remove and Sync controls
│   ├── SessionProvider.tsx       # Client wrapper for the NextAuth session provider
│   ├── ProjectForm.tsx           # Main project intake form
│   ├── PreviewPanel.tsx          # Generated scaffold preview
│   ├── ConfirmModal.tsx          # Confirmation dialog
│   ├── ErrorModal.tsx            # Error dialog
│   ├── CopyButton.tsx            # 44 px copy-to-clipboard button (/create clone line, /settings token)
│   └── DialogShell.tsx           # Shared modal shell
│
├── lib/                          # Core business logic
│   ├── types.ts                  # Shared TypeScript interfaces
│   ├── db.ts                     # Prisma client, rate limiting, API tokens
│   ├── auth.ts                   # NextAuth configuration
│   ├── signin-rate-limit.ts      # Fixed-window limiter for failed sign-in attempts
│   ├── register-rate-limit.ts    # Fixed-window limiter for registration attempts
│   ├── generate-rate-limit.ts    # Per-user hourly budgets for the paid generate and magic-fill routes
│   ├── github-verified-email.ts  # Verified-email lookup (GitHub /user/emails) for sign-in
│   ├── safe-callback-url.ts      # Keeps the login callbackUrl a same-origin path
│   ├── session-cutoff.ts         # Stale session/token checks against sessionsValidAfter
│   ├── ai-provider.ts            # AI provider abstraction (Local/Groq/OpenAI)
│   ├── ai-assist.ts              # Shared magic-fill logic for /api/ai-assist and /api/v1/ai-assist
│   ├── planforge-orchestrator.ts # Intake mapping & AI enrichment
│   ├── planforge-client.ts       # HTTP client for the planforge service (SSE + tarball extract)
│   ├── planforge-output.ts       # Artifact parsing and path resolution
│   ├── post-scaffold-review.ts   # Scaffold fit assessment
│   ├── runtime-signals.ts        # Shared "real source emitted?" scaffold detection
│   ├── scaffold-attachments.ts   # Writes uploaded attachments into the scaffold (docs/context/)
│   ├── github.ts                 # Minimal GitHub /user helper for the registration broker
│   ├── dashboard-project-sync.ts # GitHub side of the dashboard project sync (token check, repo lookup, budgeted pool)
│   ├── publish-error.ts          # User-facing summaries of publish failures
│   ├── publish-git.ts            # Shared publish push: hardened git environment (no hooks, no fsmonitor), token in the push's environment only, user name in the push URL
│   ├── subprocess.ts             # Child-process runner with timeout
│   ├── v1-shared.ts              # Public v1 session helpers (generate/preview/publish, 1h TTL)
│   ├── limits.ts                 # Request-size caps shared by the API routes and the form
│   ├── read-json-body.ts         # Size-capped JSON body reader (413 above the cap)
│   ├── github-pat.ts             # AES-256-GCM encryption at rest of User.githubPat (legacy plaintext re-encrypted on use)
│   ├── scrub-secrets.ts          # Mask GitHub credentials in free text before logging or returning it
│   ├── server-error.ts           # UserFacingError + scrubbed 500 logging with a reference id
│   └── startup-checks.ts         # Production start-up guard: NEXTAUTH_SECRET missing, a placeholder or shorter than 32 characters; GITHUB_PAT_ENCRYPTION_KEY, when set, a placeholder or shorter than 32 characters; NEXTAUTH_URL missing, unparseable or the example host
│
├── types/next-auth.d.ts          # NextAuth type extensions
├── tests/                        # Integration (tests/integration/) & unit (tests/unit/) tests
├── prisma/schema.prisma          # Database schema
├── middleware.ts                 # X-API-Key presence check on /api/v1, login redirect for pages
├── instrumentation.ts            # Next.js register() hook: runs the production start-up check
├── public/openapi.json           # OpenAPI spec served at /docs
├── public/favicon.svg            # Static copy of the ember flame mark served at /favicon.svg, not linked by the app (the tab icon is app/icon.svg)
├── Dockerfile                    # Multi-stage build
├── docker-compose.yml            # Container orchestration
└── AI_CONTEXT.md                 # This file
```

## Key Conventions

### API Routes

- Public API lives under `app/api/v1/` and uses `X-API-Key` header auth
- Internal routes (used by the web UI) live under `app/api/` and use session auth
- All routes return `NextResponse.json()` with appropriate status codes
- Error responses follow the shape `{ ok: false, error: string, details?: string }`, except `POST /api/auth/register-from-project-pilot`, which answers `{ ok: false, error: <code>, message }` (per `docs/ways-of-working.md`, section "Responses and status codes", and `docs/api.md`)

### Components

- UI primitives in `components/ui/primitives/` — re-exported via `index.ts`
- Page-level layout uses `<AppShell>` (sidebar) + `<PageShell>` (title/subtitle)
- All pages are client components using `"use client"` where session or interactivity is needed

### Database

- Prisma schema in `prisma/schema.prisma`
- Client singleton in `lib/db.ts` (cached in `globalThis` for dev hot-reload)
- Run `npx prisma generate` after schema changes
- Schema changes ship as committed migrations: `npx prisma migrate dev --name <what changed>` creates one and applies it locally; `npx prisma migrate deploy` applies the committed ones (what the container start does through `scripts/start.sh`, never `prisma db push`). See `docs/deployment.md`, section "Database migrations"

### External Tools

- **agent-planforge HTTP service**: `POST ${PLANFORGE_URL}/api/generate` with `Bearer ${PLANFORGE_SERVICE_TOKEN}`. The service runs both the planforge CLI and scaffoldkit in its own container and streams back an SSE `done` event with a base64 gzipped tarball that the client untars into the request tempdir. See `lib/planforge-client.ts`. scaffoldkit is NOT invoked from project-forge — it lives entirely inside the planforge container (ADR-0002).

### Styling

- Tailwind CSS 4 with the palette in the `@theme` block of `app/globals.css` (`forge-*`, `ember`, `gold`, `success`/`warning`/`danger`); `/styleguide` shows the primitives
- No light mode — the app is dark-only
- Swagger UI has custom dark-mode overrides in `globals.css`

### Testing

- Test runner: Vitest with happy-dom
- Tests in `tests/integration/` and `tests/unit/`
- Run: `npm test` or `npm run test:watch`; `npm run test:coverage` applies CI's coverage thresholds

## What NOT to Do

- Do not add dependencies without checking if an existing one covers the use case
- Do not expose internal error details (file paths, stderr) in API responses to clients
- Do not use `Math.random()` for security-sensitive values — use `crypto.randomBytes()`
- Do not hardcode filesystem paths — use environment variables
- Do not commit secrets, tokens, or `.env` files
- Do not introduce light-mode styles — the app is dark-only
- Do not skip TypeScript strict checks or use `any` without justification
