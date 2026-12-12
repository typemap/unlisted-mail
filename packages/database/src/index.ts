export const PACKAGE_NAME = "@pm/database" as const;
export { createDb, pingDb, type Db } from "./client.js";
export * as schema from "./schema/index.js";
export { PRODUCTION_TAG, ProductionDatabaseError, assertNotProduction, isProductionDatabaseUrl } from "./guard.js";
