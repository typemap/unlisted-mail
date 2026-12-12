import { describe, expect, it } from "vitest";
import { PACKAGE_NAME } from "./index.js";

describe("@pm/validation", () => {
  it("exports its package name", () => {
    expect(PACKAGE_NAME).toBe("@pm/validation");
  });
});
