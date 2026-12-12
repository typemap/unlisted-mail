import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";

/** Administration routes. Always listed after `requireSession`. */
export const requireAdmin = createMiddleware<AppEnv>(async (c, next) => {
  if (c.get("session").user.role !== "admin") throw new ApiError(403, "forbidden", "Administrator role required");
  await next();
});
