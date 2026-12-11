// @vitest-environment node
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const read = (f: string) => readFileSync(path.join(root, f), "utf-8");

// js-yaml is not a direct dependency (it is pinned through `overrides` and
// arrives transitively through swagger-ui-react) and ships no types here, so it
// is loaded with a minimal local signature.
const { load } = createRequire(import.meta.url)("js-yaml") as { load: (text: string) => unknown };

type Obj = Record<string, unknown>;

// Compose files are parsed, so key order, quoting, comments and the
// `KEY: value` / `- KEY=value` forms of `environment` do not matter.
function loadCompose(file: string): Obj {
  return load(read(file)) as Obj;
}

function service(compose: Obj, name: string): Obj {
  const services = compose.services as Obj | undefined;
  return (services?.[name] ?? {}) as Obj;
}

// `environment` is either a map or a list of `KEY=value` / `KEY` entries.
function env(svc: Obj): Record<string, string | null> {
  const e = svc.environment;
  if (Array.isArray(e)) {
    return Object.fromEntries(
      e.map((entry) => {
        const s = String(entry);
        const i = s.indexOf("=");
        return i < 0 ? [s, null] : [s.slice(0, i), s.slice(i + 1)];
      }),
    );
  }
  return Object.fromEntries(
    Object.entries((e ?? {}) as Obj).map(([k, v]) => [k, v === null ? null : String(v)]),
  );
}

// Every string scalar in the parsed document (keys excluded). Comments never
// show up here.
function strings(node: unknown): string[] {
  if (typeof node === "string") return [node];
  if (Array.isArray(node)) return node.flatMap(strings);
  if (node && typeof node === "object") return Object.values(node).flatMap(strings);
  return [];
}

function buildOf(svc: Obj): Obj {
  const b = svc.build;
  return typeof b === "string" ? { context: b } : ((b ?? {}) as Obj);
}

const composeFile = "docker-compose.yml";

describe("docker-compose.yml defaults", () => {
  const compose = loadCompose(composeFile);
  const app = service(compose, "app");
  const planforge = service(compose, "planforge");

  it("finds both service blocks", () => {
    expect(buildOf(app).context).toBe(".");
    expect(buildOf(planforge).dockerfile).toBe("server/Dockerfile");
  });

  // The planforge image is built from a pinned git revision, not from a
  // sibling checkout whose contents depend on the host.
  const contextValue = String(buildOf(planforge).context ?? "");
  const defaultContext = /^\$\{PLANFORGE_CONTEXT:-([^}]+)\}$/.exec(contextValue)?.[1] ?? "";

  it("builds planforge from a git URL pinned to a tag or a full commit SHA", () => {
    expect(defaultContext).toMatch(
      /^https:\/\/github\.com\/LanNguyenSi\/agent-planforge\.git#(v\d+\.\d+\.\d+|[0-9a-f]{40})$/,
    );
  });

  it("lets PLANFORGE_CONTEXT override the context, and only through that variable", () => {
    expect(contextValue).toMatch(/^\$\{PLANFORGE_CONTEXT:-[^}]+\}$/);
  });

  it("has no sibling-checkout path in the default compose outside comments", () => {
    const values = strings(compose);
    expect(values.length).toBeGreaterThan(0);
    expect(values.filter((v) => /\.\.\/agent-planforge/.test(v))).toEqual([]);
    expect(values.filter((v) => /^\.\.?\//.test(v))).toEqual([]);
  });

  it("keeps the planforge ref in exactly one place", () => {
    expect(strings(compose).filter((v) => v.includes("agent-planforge.git#"))).toHaveLength(1);
  });

  it("gives the app a healthcheck against the health route", () => {
    const test = (app.healthcheck as Obj | undefined)?.test;
    expect(Array.isArray(test)).toBe(true);
    const parts = test as string[];
    expect(parts[0]).toBe("CMD");
    expect(parts[parts.length - 1]).toMatch(
      /^require\('http'\)\.get\('http:\/\/127\.0\.0\.1:3000\/api\/health'/,
    );
  });

  // Named volumes are prefixed with the project name; without the pin the
  // forge_db volume would follow the checkout directory (docs/deployment.md,
  // "Database location"). The name is the one the production volume already has.
  it("pins the compose project name at the top level, so forge_db does not follow the checkout directory", () => {
    expect(compose.name).toBe("project-forge");
  });

  it("probes every 2 s during the start period (start_interval), after the 60 s start_period", () => {
    const hc = app.healthcheck as Obj;
    expect(hc.start_period).toBe("60s");
    expect(hc.start_interval).toBe("2s");
  });

  it("defaults DATABASE_URL to the forge_db volume mount, overridable only through FORGE_DATABASE_URL", () => {
    expect(env(app).DATABASE_URL).toBe("${FORGE_DATABASE_URL:-file:/data/project-forge.db}");
    expect(app.volumes).toContain("forge_db:/data");
  });

  // Same pattern as DATABASE_URL: deploy tooling that runs
  // `docker compose -f docker-compose.yml` skips the override, so a
  // non-default planforge URL must come from FORGE_PLANFORGE_URL (.env or
  // the shell), never from the override and never from PLANFORGE_URL itself
  // (.env may carry http://localhost:8223 for local development, and that
  // must not reach the container).
  it("defaults PLANFORGE_URL to the planforge service, overridable only through FORGE_PLANFORGE_URL", () => {
    expect(env(app).PLANFORGE_URL).toBe("${FORGE_PLANFORGE_URL:-http://planforge:8223}");
    expect(JSON.stringify(app)).not.toMatch(/\$\{PLANFORGE_URL\b/);
  });

  it("requires PLANFORGE_SERVICE_TOKEN for both services", () => {
    const required = /^\$\{PLANFORGE_SERVICE_TOKEN:\?[^}]+\}$/;
    expect(env(app).PLANFORGE_SERVICE_TOKEN).toMatch(required);
    expect(env(planforge).PLANFORGE_SERVICE_TOKEN).toMatch(required);
  });

  it("bounds the json-file logs of both services through the shared anchor", () => {
    const shared = compose["x-logging"] as Obj;
    expect(shared.driver).toBe("json-file");
    const options = shared.options as Obj;
    expect(String(options["max-size"])).toMatch(/^\d+m$/);
    expect(String(options["max-file"])).toMatch(/^\d+$/);
    // An alias resolves to the very same object as the anchor.
    expect(app.logging).toBe(shared);
    expect(planforge.logging).toBe(shared);
  });

  // The app runs as root (the production forge_db volume is root-owned) but is
  // hardened so it keeps none of the privileges root does not need.
  it("runs the app with no-new-privileges, so no process gains privileges after start", () => {
    expect(app.security_opt).toEqual(["no-new-privileges:true"]);
  });

  it("drops every Linux capability from the app", () => {
    expect(app.cap_drop).toEqual(["ALL"]);
  });

  it("adds no capability back to the app, because root needs none of the dropped set", () => {
    expect(app).not.toHaveProperty("cap_add");
  });

  // planforge carries the same hardening as the app. Its image is built from
  // an external repository at a pinned commit, so the settings are verified
  // for that commit by the container runtime check (docs/deployment.md,
  // "Planforge version"), not by reading the image's source from this repo.
  it("runs planforge with no-new-privileges, so no process gains privileges after start", () => {
    expect(planforge.security_opt).toEqual(["no-new-privileges:true"]);
  });

  it("drops every Linux capability from planforge", () => {
    expect(planforge.cap_drop).toEqual(["ALL"]);
  });

  it("adds no capability back to planforge, verified for the pinned commit", () => {
    expect(planforge).not.toHaveProperty("cap_add");
  });
});

describe("docker-compose.override.example.yml name", () => {
  it("does not set a top-level name, so the override joins the pinned project of docker-compose.yml", () => {
    expect(loadCompose("docker-compose.override.example.yml")).not.toHaveProperty("name");
  });
});

describe("Dockerfile FROM lines", () => {
  // The three stages build on node:24-slim pinned by digest (the multi-arch
  // index digest, tag kept in front of `@` so Renovate tracks the tag and
  // opens digest pull requests): a rebuild and a rollback always get the same
  // runtime bytes (docs/deployment.md, "Base image").
  const pinned = /^FROM node:24-slim@sha256:([0-9a-f]{64}) AS ([\w-]+)$/;
  const fromLines = read("Dockerfile").split("\n").filter((l) => /^FROM /.test(l));

  it("has exactly the three stages of the build", () => {
    expect(fromLines).toHaveLength(3);
    expect(fromLines.map((l) => pinned.exec(l)?.[2])).toEqual(["builder", "deps", "runner"]);
  });

  it("pins every FROM line to node:24-slim with a full sha256 digest", () => {
    for (const line of fromLines) {
      expect(line).toMatch(/^FROM node:24-slim@sha256:[0-9a-f]{64} AS [\w-]+$/);
    }
  });

  it("uses one digest for all three stages, so no stage builds on a different runtime", () => {
    expect(new Set(fromLines.map((l) => pinned.exec(l)?.[1])).size).toBe(1);
  });
});

// docker-compose.override.yml carries the deployment secrets, and the builder
// stage of the Dockerfile does `COPY . .`: with the file in the context it
// lands in a layer of the builder stage and in the build cache (the runner
// stage copies single folders only, so the final image never held it; a
// rebuild leaves the old layer in the cache until `docker builder prune`).
// The local SQLite database reached further: `COPY --from=builder /app/prisma`
// carried prisma/db/project-forge.db into the final image whenever the image
// was built from a checkout that had that folder, so such an image must be
// rebuilt and the old one deleted. These rules are the only thing keeping
// those files out of the context.
describe(".dockerignore keeps secrets-carrying files out of the build context", () => {
  const ignoreLines = read(".dockerignore")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));

  // Minimal matcher for the documented .dockerignore semantics: patterns match
  // the context-relative path with Go filepath.Match rules (`*` stops at `/`,
  // `**/` matches zero or more folders, so `**/x` matches x in the top folder
  // and in any folder below), a pattern that matches a directory excludes
  // everything under it, a leading `!` re-includes and the last matching line
  // wins. Enough to tell these patterns apart without depending on a Docker
  // daemon in the test run.
  function excluded(target: string): boolean {
    const matches = (pattern: string, path: string): boolean => {
      const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      let source = "";
      for (let i = 0; i < escaped.length; ) {
        if (escaped.startsWith("**/", i)) {
          source += "(?:[^/]+/)*";
          i += 3;
        } else if (escaped[i] === "*") {
          source += "[^/]*";
          i += 1;
        } else if (escaped[i] === "?") {
          source += "[^/]";
          i += 1;
        } else {
          source += escaped[i];
          i += 1;
        }
      }
      const re = new RegExp(`^${source}$`);
      for (let p = path; ; p = p.slice(0, p.lastIndexOf("/"))) {
        if (re.test(p)) return true;
        if (!p.includes("/")) return false;
      }
    };
    let isExcluded = false;
    for (const line of ignoreLines) {
      const negated = line.startsWith("!");
      const pattern = (negated ? line.slice(1) : line).replace(/^\/+/, "");
      if (matches(pattern, target)) isExcluded = !negated;
    }
    return isExcluded;
  }

  // One row per excluded kind of file and per file that must stay. Every
  // exclusion depends on exactly one .dockerignore line, so deleting that line
  // fails the row (and a pattern no row needs is dead weight, to be dropped);
  // every stay row fails if a line grows too broad or re-includes.
  it.each([
    // The secrets file in every spelling, in the top folder and below.
    ["docker-compose.override.yml", true],
    ["docker-compose.override.yaml", true],
    ["compose.override.yml", true],
    ["deploy/compose.override.yaml", true],
    // Its backup copies: ~, .orig, .old, .save and .bak-<date> forms.
    ["docker-compose.override.yml~", true],
    ["docker-compose.override.yml.orig", true],
    ["deploy/docker-compose.override.yml.old", true],
    ["secrets/docker-compose.override.yml.save", true],
    ["docker-compose.override.yml.bak-20261211-091500", true],
    // .env files and *.bak copies, top folder and below.
    [".env", true],
    [".env.local", true],
    ["client/.env.production", true],
    ["secrets.bak", true],
    ["docs/notes.bak", true],
    // SQLite files, companions and copies in any folder; prisma/db/project-
    // forge.db is the local database `make dev` creates, with the password
    // hashes and API tokens.
    ["prisma/db/project-forge.db", true],
    ["backups/project-forge.db", true],
    ["project-forge.db-journal", true],
    ["prisma/project-forge.db-wal", true],
    ["prisma/project-forge.db-shm", true],
    ["prisma/project-forge.db.pre-migrate-20261027T132758Z", true],
    ["prisma/project-forge.db.restore", true],
    ["prisma/project-forge.db.manual-20261027T132758Z", true],
    // The two database folders .gitignore names.
    ["prisma/db", true],
    ["db", true],
    // Files that must stay: the committed template, the tracked compose file,
    // the schema, the migrations and the source.
    ["docker-compose.override.example.yml", false],
    ["docker-compose.yml", false],
    ["prisma/schema.prisma", false],
    ["prisma/migrations/migration_lock.toml", false],
    ["prisma/migrations/20261027000000_baseline/migration.sql", false],
    ["lib/db.ts", false],
    ["lib/ai-provider.ts", false],
    // Pre-existing rules still work.
    [".env.example", true],
    ["node_modules/openai/client.js", true],
  ])("build context path %s excluded: %s", (target, expected) => {
    expect(excluded(target)).toBe(expected);
  });
});

describe(".github/workflows/ci.yml docker-build job", () => {
  // Text-level (the compose checks above parse YAML): the job block runs from its name to
  // the next top-level job key or the end of the file.
  const job =
    /^ {2}docker-build:\n([\s\S]*?)(?=^ {2}[\w-]+:\n|(?![\s\S]))/m.exec(read(".github/workflows/ci.yml"))?.[1] ?? "";
  // The smoke step alone: from its name to the end of the job block.
  const smoke = /- name: Image starts and answers \/api\/health\n([\s\S]*)$/.exec(job)?.[1] ?? "";

  it("captures the job and the smoke step, and stops at the job boundary", () => {
    expect(job).toMatch(/^ {4}runs-on: ubuntu-latest$/m);
    expect(job).not.toMatch(/^ {2}build:/m);
    expect(smoke).toMatch(/^ {8}run: \|$/m);
  });

  it("bounds the whole job with timeout-minutes", () => {
    expect(job).toMatch(/^ {4}timeout-minutes: \d+$/m);
  });

  it("finds the job and builds the image from one IMAGE variable", () => {
    expect(job).toMatch(/^ {6}IMAGE: project-forge:ci$/m);
    expect(job).toMatch(/docker build -t "\$IMAGE" \./);
  });

  it("starts the image detached and polls /api/health", () => {
    expect(job).toMatch(/Image starts and answers \/api\/health/);
    expect(job).toMatch(/docker run -d/);
    expect(job).toMatch(/\/api\/health/);
  });

  it("generates the secret in the job and sets a non-placeholder NEXTAUTH_URL", () => {
    expect(job).toMatch(/NEXTAUTH_SECRET="\$\(openssl rand -hex 32\)"/);
    expect(job).toMatch(/NEXTAUTH_URL=https:\/\/(?!your-forge\.example\.com)\S+/);
  });

  it("keeps its SQLite file on a tmpfs at the path of DATABASE_URL, so the run leaves nothing behind", () => {
    expect(smoke).toMatch(/^ {12}--tmpfs \/data \\$/m);
    expect(smoke).toMatch(/-e DATABASE_URL=file:\/data\/project-forge\.db \\$/m);
  });

  it("polls against a 90 s deadline, not a fixed number of attempts", () => {
    expect(smoke).toMatch(/^ {10}deadline=\$\(\(SECONDS \+ 90\)\)$/m);
    expect(smoke).toMatch(/^ {10}while \[ "\$SECONDS" -lt "\$deadline" \]; do$/m);
    expect(smoke).not.toMatch(/-lt 90/);
  });

  it("retries only while nothing listens (000) and gives up once the container is not running", () => {
    expect(smoke).toMatch(/^ {12}\[ "\$code" != 000 \] && break$/m);
    expect(smoke).toMatch(
      /^ {12}\[ "\$\(docker inspect -f '\{\{\.State\.Running\}\}' "\$cid"\)" = true \] \|\| break$/m,
    );
  });

  it("also fails when the status is 200 but the body is not {\"ok\":true}", () => {
    expect(smoke).toMatch(/\|\| \[ "\$\(cat "\$body"\)" != '\{"ok":true\}' \]; then$/m);
  });

  it("fails on a non-200 answer, prints the container logs and always removes the container", () => {
    expect(job).toMatch(/"\$code" != 200/);
    expect(job).toMatch(/docker logs "\$cid"/);
    expect(job).toMatch(/trap cleanup EXIT/);
    expect(job).toMatch(/docker rm -f "\$cid"/);
  });
});

describe("docker-compose.override.example.yml", () => {
  const overrideEnv = env(service(loadCompose("docker-compose.override.example.yml"), "app"));

  it("does not set DATABASE_URL by default, so the compose default applies", () => {
    expect(overrideEnv).not.toHaveProperty("DATABASE_URL");
  });

  it("ships the NEXTAUTH_URL placeholder, not a live URL", () => {
    expect(overrideEnv.NEXTAUTH_URL).toBe("https://your-forge.example.com");
  });
});

describe(".env.example", () => {
  const lines = read(".env.example").split("\n");

  it("keeps the local development DATABASE_URL active", () => {
    expect(lines).toContain("DATABASE_URL=file:./db/project-forge.db");
  });

  it("documents FORGE_DATABASE_URL only as a commented-out example, so the volume default applies", () => {
    expect(lines.some((l) => l.startsWith("FORGE_DATABASE_URL="))).toBe(false);
    expect(lines).toContain("# FORGE_DATABASE_URL=file:/data/project-forge.db");
  });

  it("documents FORGE_PLANFORGE_URL only as a commented-out example, so the compose default applies", () => {
    expect(lines.some((l) => l.startsWith("FORGE_PLANFORGE_URL="))).toBe(false);
    expect(lines).toContain("# FORGE_PLANFORGE_URL=http://planforge:8223");
  });
});

describe("app healthcheck script", () => {
  // The probe is the inline `node -e` string of docker-compose.yml, run here
  // against a local server with the port swapped in. Pins the exit-code
  // contract: 0 only for a 200 answer, 1 for any other status and for a
  // refused connection.
  const hcTest = (service(loadCompose(composeFile), "app").healthcheck as Obj | undefined)?.test;
  const script = Array.isArray(hcTest)
    ? (hcTest as string[]).find((p) => p.startsWith("require('http').get('http://127.0.0.1:3000/api/health'"))
    : undefined;

  function probe(port: number): Promise<number | null> {
    return new Promise((resolve) => {
      const child = execFile(
        process.execPath,
        ["-e", (script ?? "").replace("127.0.0.1:3000", `127.0.0.1:${port}`)],
        { timeout: 10_000, killSignal: "SIGKILL" },
        (err) => resolve(err ? ((err as { code?: number | string }).code === 1 ? 1 : null) : 0),
      );
      child.stdin?.end();
    });
  }

  let server: Server;
  let status = 200;
  let port = 0;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.statusCode = status;
      res.end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    if (server.listening) await new Promise<void>((r) => server.close(() => r()));
  });

  it("extracts the script from the compose file", () => {
    expect(script).toContain("r.statusCode === 200");
  });

  it("exits 0 when /api/health answers 200", async () => {
    status = 200;
    expect(await probe(port)).toBe(0);
  });

  it("exits 1 when /api/health answers 500", async () => {
    status = 500;
    expect(await probe(port)).toBe(1);
  });

  it("exits 1 when the connection is refused", async () => {
    await new Promise<void>((r) => server.close(() => r()));
    expect(await probe(port)).toBe(1);
  });
});

describe("Makefile", () => {
  const recipe = (target: string) =>
    new RegExp(`^${target}:\\n((?:\\t.*\\n)+)`, "m").exec(read("Makefile"))?.[1] ?? "";

  it("rebuilds in both deploy and pull so a stale image is never started", () => {
    expect(recipe("deploy")).toContain("docker compose up -d --build");
    expect(recipe("pull")).toContain("docker compose up -d --build");
  });

  it("install-cron runs scripts/install-cron.sh (extra arguments via ARGS) and is phony", () => {
    expect(recipe("install-cron")).toContain("sh scripts/install-cron.sh $(ARGS)");
    expect(/^\.PHONY:.*\binstall-cron\b/m.test(read("Makefile"))).toBe(true);
  });
});

describe("docs/deployment.md restore procedure", () => {
  const doc = read("docs/deployment.md");
  const section = doc.slice(
    doc.indexOf("### Restoring a backup"),
    doc.indexOf("## Upgrading to committed migrations"),
  );

  it("does not copy a host file into the volume with compose cp (the copy keeps the host uid)", () => {
    expect(section.length).toBeGreaterThan(0);
    expect(section).not.toMatch(/docker compose cp [^\n`]* app:/);
    expect(section).toMatch(/cat > \/data\/project-forge\.db\.restore/);
  });

  it("refuses an empty or foreign restore file before it replaces the live database", () => {
    expect(section).toMatch(/\[ -s \/data\/project-forge\.db\.restore \]/);
    expect(section).toMatch(/SELECT count\(\*\) > 0 FROM _prisma_migrations/);
  });

  it("proves the restored database is writable before calling it healthy", () => {
    expect(section).toMatch(/CREATE TABLE _write_check/);
  });
});

describe("Dockerfile runner stage carries next.config.mjs", () => {
  // `next start` reads next.config.mjs at start; without it the server runs on
  // Next defaults (a 10 MiB middleware body clone limit).
  const runner = /^FROM [^\n]* AS runner\n([\s\S]*)$/m.exec(read("Dockerfile"))?.[1] ?? "";

  it("captures the runner stage", () => {
    expect(runner).toMatch(/^CMD /m);
    expect(runner).not.toMatch(/AS builder/);
  });

  it("copies next.config.mjs from the builder into the working directory", () => {
    expect(runner).toMatch(/^COPY --from=builder \/app\/next\.config\.mjs \.\/next\.config\.mjs$/m);
  });
});

describe(".github/workflows/ci.yml docker-build image check", () => {
  const job =
    /^ {2}docker-build:\n([\s\S]*?)(?=^ {2}[\w-]+:\n|(?![\s\S]))/m.exec(read(".github/workflows/ci.yml"))?.[1] ?? "";
  const check = /- name: Image carries[^\n]*\n([\s\S]*?)(?=^ {6}- name: )/m.exec(job)?.[1] ?? "";

  it("captures the image check step only", () => {
    expect(check).toMatch(/docker run --rm --entrypoint sh "\$IMAGE" -c/);
    expect(check).not.toMatch(/\/api\/health/);
  });

  it("checks that next.config.mjs is in the image", () => {
    expect(check).toMatch(/test -f next\.config\.mjs/);
  });

  it("loads next.config.mjs and requires a positive middlewareClientMaxBodySize", () => {
    expect(check).toMatch(/node --input-type=module -e/);
    expect(check).toMatch(/import\(\\"\.\/next\.config\.mjs\\"\)/);
    expect(check).toMatch(/middlewareClientMaxBodySize/);
    expect(check).toMatch(/process\.exit\(1\)/);
  });
});

describe("docker-build image check: the config load script", () => {
  const job =
    /^ {2}docker-build:\n([\s\S]*?)(?=^ {2}[\w-]+:\n|(?![\s\S]))/m.exec(read(".github/workflows/ci.yml"))?.[1] ?? "";
  const check = /- name: Image carries[^\n]*\n([\s\S]*?)(?=^ {6}- name: )/m.exec(job)?.[1] ?? "";
  // The single-quoted command handed to `sh -c` in the container.
  const command = /-c\n\s+'([\s\S]*)'\n$/.exec(check)?.[1] ?? "";
  const script = (/node --input-type=module -e "(.*)"$/.exec(command)?.[1] ?? "").replace(/\\"/g, '"');

  it("extracts the command and the script", () => {
    expect(command).toMatch(/^sqlite3 --version && /);
    expect(script).toMatch(/middlewareClientMaxBodySize/);
  });

  it("joins every check with && so one failing check fails the step", () => {
    const parts = command.replace(/ -e ".*"$/, "").split(" && ");
    expect(parts).toEqual([
      "sqlite3 --version",
      "test -f scripts/start.sh",
      "test -f prisma/migrations/migration_lock.toml",
      "node_modules/.bin/prisma --version",
      "test -f next.config.mjs",
      "node --input-type=module",
    ]);
    expect(command).not.toMatch(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/);
  });

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "forge-config-load-"));
  afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

  const run = (name: string, config: string) => {
    const dir = path.join(tmpRoot, name);
    mkdirSync(dir);
    writeFileSync(path.join(dir, "next.config.mjs"), config);
    return spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: dir, timeout: 20_000 });
  };

  it("exits 0 for a positive middlewareClientMaxBodySize", () => {
    expect(run("valid", "export default { experimental: { middlewareClientMaxBodySize: 602736 } };").status).toBe(0);
  });

  it.each([
    ["no-experimental", "export default {};"],
    ["no-key", "export default { experimental: {} };"],
    ["zero", "export default { experimental: { middlewareClientMaxBodySize: 0 } };"],
    ["negative", "export default { experimental: { middlewareClientMaxBodySize: -1 } };"],
    ["string", 'export default { experimental: { middlewareClientMaxBodySize: "602736" } };'],
    ["syntax-error", "export default {"],
  ])("exits non-zero for %s", (name, config) => {
    expect(run(name, config).status).not.toBe(0);
  });

  it("exits non-zero when next.config.mjs is missing", () => {
    const dir = path.join(tmpRoot, "missing");
    mkdirSync(dir);
    expect(spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: dir, timeout: 20_000 }).status).not.toBe(0);
  });
});

// Compose memory scalars (`1g`, `512m`) are compared in bytes, never as text,
// so a reformat of the same limit keeps the test passing. A value the
// composer would refuse or read differently yields NaN and fails the compare.
function memBytes(value: unknown): number {
  const units: Record<string, number> = { b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };
  const m = /^(\d+)([bkmg])?$/i.exec(String(value ?? "").trim());
  return m ? Number(m[1]) * (m[2] ? units[m[2].toLowerCase()] : 1) : Number.NaN;
}

describe("docker-compose.yml resource limits", () => {
  const compose = loadCompose(composeFile);
  const app = service(compose, "app");
  const planforge = service(compose, "planforge");

  // The decided limits, pinned so a silent change shows as a diff here:
  // app 1 GiB / 2 CPUs / 512 processes, planforge 512 MiB / 1 CPU / 512.
  const APP_MEM_LIMIT_BYTES = 1024 ** 3;
  const APP_CPUS = 2;
  const APP_PIDS_LIMIT = 512;
  const PLANFORGE_MEM_LIMIT_BYTES = 512 * 1024 ** 2;
  const PLANFORGE_CPUS = 1;
  const PLANFORGE_PIDS_LIMIT = 512;

  // Memory peaks read in production from the cgroup memory.peak
  // counter of each container: app 177 MiB, planforge
  // 60 MiB. The deployed limits are round sizes, not multiples of those peaks:
  // 1 GiB is about 5.8x the app peak and 512 MiB about 8.5x the planforge one.
  // The check below only pins the headroom a retune must not fall under.
  const APP_PEAK_BYTES = 177 * 1024 ** 2;
  const PLANFORGE_PEAK_BYTES = 60 * 1024 ** 2;
  const MIN_HEADROOM = 1.5;

  it("caps the app memory at the decided limit (bytes, not string match)", () => {
    expect(memBytes(app.mem_limit)).toBe(APP_MEM_LIMIT_BYTES);
  });

  it("caps the app CPU share at the decided limit", () => {
    expect(Number(app.cpus)).toBe(APP_CPUS);
  });

  it("caps the app process count at a positive integer pids_limit", () => {
    expect(app.pids_limit).toBe(APP_PIDS_LIMIT);
    expect(Number.isInteger(app.pids_limit)).toBe(true);
    expect(Number(app.pids_limit)).toBeGreaterThan(0);
  });

  it("caps the planforge memory at the decided limit (bytes, not string match)", () => {
    expect(memBytes(planforge.mem_limit)).toBe(PLANFORGE_MEM_LIMIT_BYTES);
  });

  it("caps the planforge CPU share at the decided limit", () => {
    expect(Number(planforge.cpus)).toBe(PLANFORGE_CPUS);
  });

  it("caps the planforge process count at a positive integer pids_limit", () => {
    expect(planforge.pids_limit).toBe(PLANFORGE_PIDS_LIMIT);
    expect(Number.isInteger(planforge.pids_limit)).toBe(true);
    expect(Number(planforge.pids_limit)).toBeGreaterThan(0);
  });

  it("keeps the app memory limit at least 1.5x its measured production peak", () => {
    expect(memBytes(app.mem_limit)).toBeGreaterThanOrEqual(APP_PEAK_BYTES * MIN_HEADROOM);
  });

  it("keeps the planforge memory limit at least 1.5x its measured production peak", () => {
    expect(memBytes(planforge.mem_limit)).toBeGreaterThanOrEqual(PLANFORGE_PEAK_BYTES * MIN_HEADROOM);
  });
});
