import { describe, expect, it } from "vitest";
import { assertNotProduction, isProductionDatabaseUrl, ProductionDatabaseError } from "./guard.js";

const dev = "postgresql://u:p@ep-dev-1.eu-central-1.aws.neon.tech/neondb?sslmode=require";
const prod = "postgresql://u:p@ep-prod-1.eu-central-1.aws.neon.tech/neondb?sslmode=require&application_name=pm-production";

describe("production database guard", () => {
  it("recognises the tag (case-insensitive, any position) and ignores untagged URLs", () => {
    expect(isProductionDatabaseUrl(prod, {})).toBe(true);
    expect(isProductionDatabaseUrl(prod.replace("pm-production", "PM-Production"), {})).toBe(true);
    expect(isProductionDatabaseUrl("postgresql://u:p@h/db?application_name=pm-production&sslmode=require", {})).toBe(true);
    expect(isProductionDatabaseUrl(dev, {})).toBe(false);
    expect(isProductionDatabaseUrl(undefined, {})).toBe(false);
  });
  it("PM_ENV=production marks every URL production", () => {
    expect(isProductionDatabaseUrl(dev, { PM_ENV: "production" })).toBe(true);
  });
  it("a malformed URL that contains the tag is still production", () => {
    expect(isProductionDatabaseUrl("not a url application_name=pm-production", {})).toBe(true);
  });
  it("assertNotProduction throws without echoing the URL, and passes untagged URLs", () => {
    expect(() => assertNotProduction("run tests", dev, undefined)).not.toThrow();
    let err: unknown;
    try {
      assertNotProduction("run tests", dev, prod);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ProductionDatabaseError);
    expect(String((err as Error).message)).not.toContain("ep-prod-1");
    expect(String((err as Error).message)).not.toContain(":p@");
  });
});
