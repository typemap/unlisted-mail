#!/usr/bin/env node
// Local infrastructure CLI (dev only). Usage: node infrastructure/infra.mjs <command>
//   up         start the stack and wait until healthy
//   down       stop and remove containers (data volumes are kept)
//   reset --yes   DESTRUCTIVE (local test data only): remove containers AND volumes, then bootstrap again with `bootstrap`
//   bootstrap  run the idempotent Stalwart bootstrap (writes Worker keys to .dev.vars, admin/test keys to infrastructure/.secrets/dev-admin.env; never prints them)
//   unban      remove Stalwart auto-bans for the docker gateway / loopback (local dev only)
//   ps         show container status
//   worker     run `wrangler dev` with the dev TLS certificate trusted (NODE_EXTRA_CA_CERTS)
import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { CA_FILE, GENERATED_DIR, ROOT, compose } from "./stalwart/common.mjs";

const [cmd, ...rest] = process.argv.slice(2);

function run(file, args, opts = {}) {
  const child = spawn(file, args, { stdio: "inherit", ...opts });
  child.on("exit", (code) => process.exit(code ?? 1));
  child.on("error", (e) => {
    console.error(`failed to start ${file}: ${e.message}`);
    process.exit(1);
  });
}

switch (cmd) {
  case "up":
    compose(["up", "-d", "--wait"]);
    console.log(compose(["ps", "--format", "{{.Name}}\t{{.Status}}"]).stdout.toString("utf8"));
    break;
  case "down":
    compose(["down"]);
    break;
  case "ps":
    console.log(compose(["ps"]).stdout.toString("utf8"));
    break;
  case "reset":
    if (!rest.includes("--yes")) {
      console.error(
        "reset removes the Stalwart and Mailpit data volumes: ALL local test mailboxes, mail and keys are lost.\n" +
          "It affects local Docker data only. Re-run with --yes to confirm, then run the bootstrap again.",
      );
      process.exit(1);
    }
    compose(["down", "-v"]);
    rmSync(GENERATED_DIR, { recursive: true, force: true });
    console.log("volumes removed. Run: pnpm infra:up && pnpm infra:bootstrap");
    break;
  case "bootstrap":
    run(process.execPath, ["--env-file-if-exists=.dev.vars", path.join("infrastructure", "stalwart", "bootstrap.mjs")], {
      cwd: ROOT,
    });
    break;
  case "unban":
    run(process.execPath, [path.join("infrastructure", "stalwart", "unban.mjs")], { cwd: ROOT });
    break;
  case "worker": {
    const wrangler = path.join(ROOT, "apps", "worker", "node_modules", "wrangler", "bin", "wrangler.js");
    if (!existsSync(wrangler)) {
      console.error("wrangler not installed: run pnpm install");
      process.exit(1);
    }
    run(process.execPath, [wrangler, "dev", "--config", path.join(ROOT, "wrangler.jsonc"), ...rest], {
      cwd: path.join(ROOT, "apps", "worker"),
      // Trust exactly the pinned dev certificate for outbound fetches (miniflare reads NODE_EXTRA_CA_CERTS).
      env: { ...process.env, NODE_EXTRA_CA_CERTS: CA_FILE },
    });
    break;
  }
  default:
    console.error("usage: node infrastructure/infra.mjs <up|down|ps|reset --yes|bootstrap|unban|worker>");
    process.exit(2);
}
