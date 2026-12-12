// Production-database guard. A database is "production" when its connection string carries the tag
// `application_name=pm-production` (a standard libpq parameter, ignored by Neon's drivers) or when the process runs with
// PM_ENV=production. Destructive tooling (tests, seeding, password resets) calls assertNotProduction() and refuses.
// Migrations and `admin:create` are the normal production operations and are NOT blocked.

export const PRODUCTION_TAG = "pm-production";

export class ProductionDatabaseError extends Error {
  constructor(action: string) {
    super(`Refusing to ${action}: the database is tagged production (application_name=${PRODUCTION_TAG} or PM_ENV=production).`);
    this.name = "ProductionDatabaseError";
  }
}

export function isProductionDatabaseUrl(url: string | undefined, env: Record<string, string | undefined> = globalThis.process?.env ?? {}): boolean {
  if (env["PM_ENV"]?.toLowerCase() === "production") return true;
  if (!url) return false;
  try {
    return new URL(url).searchParams.getAll("application_name").some((v) => v.toLowerCase() === PRODUCTION_TAG);
  } catch {
    // An unparsable string is judged by its text so a malformed production URL is never treated as safe.
    return url.toLowerCase().includes(`application_name=${PRODUCTION_TAG}`);
  }
}

/** Throws ProductionDatabaseError when any of the given URLs (or PM_ENV) marks production. Never echoes a URL. */
export function assertNotProduction(action: string, ...urls: (string | undefined)[]): void {
  const env = globalThis.process?.env ?? {};
  if (isProductionDatabaseUrl(undefined, env) || urls.some((u) => isProductionDatabaseUrl(u, {}))) throw new ProductionDatabaseError(action);
}
