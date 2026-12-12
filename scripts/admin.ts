// Local admin CLI (AU-01): `pnpm admin:create` and `pnpm admin:reset-password`. There is no HTTP route for either.
// Talks to Neon directly with DATABASE_URL_DIRECT (infrastructure/.secrets/dev-admin.env, loaded by the pnpm script).
// Never prints the password, hashes or connection strings. Passwords come from a no-echo prompt or --password-stdin.
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import {
  InvalidLoginError,
  LoginTakenError,
  PasswordPolicyError,
  UserNotFoundError,
  adminExists,
  createAdminUser,
  normalizeLogin,
  resetPassword,
} from "@pm/auth";
import { createDb, isProductionDatabaseUrl } from "@pm/database";

const USAGE = `Usage:
  pnpm admin:create [--login <email-like>] [--password-stdin] [--force-additional]
  pnpm admin:reset-password [--login <email-like>] [--password-stdin] [--confirm-production]`;

class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
    this.name = "CliError";
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Reads a line without echo (raw mode). Falls back to a clear error when stdin is not a TTY. */
function promptHidden(question: string): Promise<string> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) return Promise.reject(new CliError("No terminal available for a hidden prompt; use --password-stdin.", 2));
  return new Promise((resolve, reject) => {
    stdout.write(question);
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const done = (): void => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      stdout.write("\n");
    };
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          done();
          resolve(value);
          return;
        }
        if (ch === "\u0003") {
          done();
          reject(new CliError("Cancelled.", 130));
          return;
        }
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function promptLine(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command !== "create" && command !== "reset-password") throw new CliError(USAGE, 2);
  const { values } = parseArgs({
    args: rest,
    options: {
      login: { type: "string" },
      "password-stdin": { type: "boolean", default: false },
      "force-additional": { type: "boolean", default: false },
      "confirm-production": { type: "boolean", default: false },
    },
    strict: true,
  });

  const url = process.env["DATABASE_URL_DIRECT"];
  if (!url) throw new CliError("DATABASE_URL_DIRECT is not set (infrastructure/.secrets/dev-admin.env).", 2);
  // A password reset revokes every session of the account: on a production-tagged database it needs an explicit flag.
  if (command === "reset-password" && !values["confirm-production"] && isProductionDatabaseUrl(url)) {
    throw new CliError("The database is tagged production: re-run with --confirm-production to reset a password.", 2);
  }
  const db = createDb(url);

  if (command === "create" && !values["force-additional"] && (await adminExists(db))) {
    throw new CliError("An admin already exists. Pass --force-additional to create another one.");
  }

  let password: string;
  let login = values.login;
  if (values["password-stdin"]) {
    if (!login) throw new CliError("--login is required with --password-stdin.", 2);
    password = (await readStdin()).split(/\r?\n/, 1)[0] ?? "";
  } else {
    login ??= await promptLine("Login (email-like): ");
    password = await promptHidden("Password: ");
    const again = await promptHidden("Repeat password: ");
    if (password !== again) throw new CliError("Passwords do not match.");
  }

  if (command === "create") {
    const user = await createAdminUser(db, { login, password });
    console.log(`Admin created: ${user.login}`);
  } else {
    await resetPassword(db, { login, password });
    console.log(`Password reset for ${normalizeLogin(login)}; all sessions revoked.`);
  }
}

main().catch((e: unknown) => {
  if (e instanceof CliError) {
    console.error(e.message);
    process.exit(e.exitCode);
  }
  if (e instanceof PasswordPolicyError || e instanceof InvalidLoginError || e instanceof LoginTakenError || e instanceof UserNotFoundError) {
    console.error(e.message);
    process.exit(1);
  }
  // Unknown errors may carry connection details: print the class name only.
  console.error(`Failed: ${e instanceof Error ? e.name : "unknown error"}`);
  process.exit(1);
});
