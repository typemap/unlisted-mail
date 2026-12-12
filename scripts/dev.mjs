#!/usr/bin/env node
// `pnpm dev`: one command for the whole local stack (Docker infra + bootstrap + Worker + web).
// Never prints secret values; only checks key NAMES in .dev.vars. Override the path with DEV_VARS_PATH (tests).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEV_VARS = process.env.DEV_VARS_PATH ? path.resolve(process.env.DEV_VARS_PATH) : path.join(ROOT, ".dev.vars");
const CA_FILE = path.join(ROOT, "infrastructure", "stalwart", ".generated", "mail.localhost.crt");
const REQUIRED_KEYS = [
  "DATABASE_URL",
  "STALWART_URL",
  "STALWART_PROVISIONING_API_KEY",
  "CREDENTIAL_WRAP_KEY",
  "SESSION_SECRET",
];
const URLS = {
  web: "http://127.0.0.1:5173/",
  health: "http://127.0.0.1:8787/api/v1/health",
  mailpit: "http://127.0.0.1:18025",
};

const fail = (msg) => {
  console.error(`[dev] ${msg}`);
  process.exit(1);
};

// ---------------------------------------------------------------------------------------------
// 1. Preflight

async function preflight() {
  const problems = [];

  const dockerOk = ["docker", process.env.DOCKER_BIN, "C:/Program Files/Docker/Docker/resources/bin/docker.exe"]
    .filter(Boolean)
    .some((bin) => spawnSync(bin, ["info", "--format", "{{.ServerVersion}}"], { stdio: "ignore" }).status === 0);
  if (!dockerOk) problems.push("Docker is not reachable. Start Docker Desktop and wait until it is running (set DOCKER_BIN if the CLI is not on PATH).");

  if (!existsSync(DEV_VARS)) {
    problems.push(
      `${path.relative(ROOT, DEV_VARS) || DEV_VARS} not found. Create it from .env.example (cp .env.example .dev.vars), fill DATABASE_URL, CREDENTIAL_WRAP_KEY, SESSION_SECRET, then run: pnpm infra:bootstrap`,
    );
  } else {
    // Names only; values are never kept or printed.
    const present = new Set();
    for (const line of readFileSync(DEV_VARS, "utf8").split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
      if (m && m[2].trim() !== "") present.add(m[1]);
    }
    const missing = REQUIRED_KEYS.filter((k) => !present.has(k));
    if (missing.length > 0) {
      problems.push(
        `.dev.vars is missing or has empty values for: ${missing.join(", ")}. ` +
          "STALWART_* keys are written by `pnpm infra:bootstrap` (admin/test keys go to infrastructure/.secrets/dev-admin.env, never here); the others you set yourself (see .env.example).",
      );
    }
  }

  if (!existsSync(CA_FILE)) {
    problems.push("Stalwart dev certificate not found (infrastructure/stalwart/.generated/mail.localhost.crt). Run: pnpm infra:bootstrap");
  }

  if (problems.length > 0) {
    console.error("[dev] preflight failed:");
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------------------------
// 2. Docker + bootstrap

function bootstrap() {
  console.log("[dev] starting Docker services and running bootstrap...");
  const r = spawnSync(process.execPath, [`--env-file=${DEV_VARS}`, path.join("infrastructure", "stalwart", "bootstrap.mjs")], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const lines = `${r.stdout ?? ""}${r.stderr ?? ""}`.split(/\r?\n/).filter(Boolean);
  const quiet = r.status === 0 && lines.some((l) => l.includes("no changes"));
  if (r.status !== 0 || !quiet) for (const l of lines) console.log(`[bootstrap] ${l.replace(/^\[bootstrap\]\s*/, "")}`);
  if (r.status !== 0) fail(`bootstrap failed (exit ${r.status ?? "?"}). Fix the error above, then run pnpm dev again.`);
}

// ---------------------------------------------------------------------------------------------
// 3. Children

const children = [];
let shuttingDown = false;

function killTree(child) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const c of children) killTree(c);
  if (code === 0) console.log("[dev] stopped. Docker services keep running; stop them with: pnpm infra:down");
  process.exit(code);
}

function start(name, args, { cwd, env }) {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, ...env, FORCE_COLOR: "0", NO_COLOR: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  children.push(child);
  const pipe = (stream, out) => {
    let buf = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      buf += chunk;
      const parts = buf.split(/\r?\n/);
      buf = parts.pop() ?? "";
      for (const l of parts) if (l.trim() !== "") out.write(`[${name}] ${l}\n`);
    });
  };
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
  child.on("error", (e) => {
    console.error(`[dev] failed to start ${name}: ${e.message}`);
    shutdown(1);
  });
  child.on("exit", (code, signal) => {
    if (shuttingDown) return;
    console.error(`[dev] ${name} exited unexpectedly (${signal ?? `code ${code}`}); stopping the rest.`);
    shutdown(1);
  });
}

async function waitHealthy(timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !shuttingDown) {
    try {
      const res = await fetch(URLS.health, { signal: AbortSignal.timeout(3000) });
      if (res.ok && (await res.json()).status === "ok") return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!shuttingDown) {
    console.error(`[dev] API did not become healthy within ${timeoutMs / 1000}s. Check the [api] output above.`);
    shutdown(1);
  }
}

// ---------------------------------------------------------------------------------------------

await preflight();
bootstrap();

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
process.on("SIGBREAK", () => shutdown(0));

const wrangler = path.join(ROOT, "apps", "worker", "node_modules", "wrangler", "bin", "wrangler.js");
const vite = path.join(ROOT, "apps", "web", "node_modules", "vite", "bin", "vite.js");
if (!existsSync(wrangler) || !existsSync(vite)) fail("dependencies are not installed. Run: pnpm install");

start("api", [wrangler, "dev", "--config", path.join(ROOT, "wrangler.jsonc")], {
  cwd: path.join(ROOT, "apps", "worker"),
  // Trust exactly the pinned dev certificate for outbound fetches (same as `pnpm infra:worker`).
  env: { NODE_EXTRA_CA_CERTS: CA_FILE },
});
start("web", [vite], { cwd: path.join(ROOT, "apps", "web") });

await waitHealthy();
if (!shuttingDown) {
  console.log(`[dev] READY  web ${URLS.web}  |  api health ${URLS.health}  |  Mailpit ${URLS.mailpit}`);
  console.log("[dev] Ctrl+C stops web and api; Docker keeps running (stop it with: pnpm infra:down)");
}
