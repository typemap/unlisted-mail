// the registration domain list and the clean failures that need no real database.
import { describe, expect, it } from "vitest";
import type { MailContext } from "./context.js";
import { RegistrationError, registerAccount, registrationDomainsOf } from "./registration.js";

const emptyDb = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) };
const ctx = (extra: Partial<MailContext>) => ({ db: emptyDb, ...extra }) as unknown as MailContext;
const input = { username: "alice.test", password: "correct horse battery", ip: "203.0.113.9" };

describe("registrationDomainsOf", () => {
  it("lists the configured domains, lower-cased, first = default", () => {
    expect(registrationDomainsOf({ registrationDomain: "a.example", registrationDomains: ["A.example", "b.example"] })).toEqual(["a.example", "b.example"]);
  });
  it("falls back to the single domain, then to unlistd.xyz", () => {
    expect(registrationDomainsOf({ registrationDomain: "Solo.example" })).toEqual(["solo.example"]);
    expect(registrationDomainsOf({})).toEqual(["unlistd.xyz"]);
  });
});

describe("registerAccount domain handling", () => {
  it("rejects a domain outside the list with invalid_domain", async () => {
    const err = await registerAccount(ctx({ registrationDomains: ["a.example", "b.example"] }), { ...input, domain: "evil.example" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RegistrationError);
    expect((err as RegistrationError).code).toBe("invalid_domain");
  });
  it("fails cleanly (registration_unavailable, not a crash) when a listed domain is missing from the domains table", async () => {
    for (const domain of [undefined, "b.example"]) {
      const err = await registerAccount(ctx({ registrationDomains: ["a.example", "b.example"] }), { ...input, domain }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RegistrationError);
      expect((err as RegistrationError).code).toBe("registration_unavailable");
    }
  });
});
