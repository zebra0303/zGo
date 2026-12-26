import type { Request } from "express";
import type { CorsOptionsDelegate } from "cors";
import {
  createCorsDelegate as coreCreateCorsDelegate,
  isCorsOriginAllowed as coreIsCorsOriginAllowed,
  parseAllowedOrigins,
  type CorsCheckOptions,
} from "@zebra/core/server";

export { parseAllowedOrigins };

/**
 * Determine whether an incoming Origin header matches the request's own host
 * (same-origin browser requests behind a reverse proxy or direct localhost)
 * or is explicitly listed in the allowedOrigins allowlist.
 * Delegates validation to @zebra/core/server while normalizing comma-separated proxy Host headers.
 */
export function isCorsOriginAllowed(
  origin: string | undefined,
  requestHostHeader: string | undefined,
  allowedOrigins: readonly string[],
  options?: CorsCheckOptions,
): boolean {
  const firstHost = requestHostHeader?.split(",")[0]?.trim();
  return coreIsCorsOriginAllowed(origin, firstHost, allowedOrigins, options);
}

/**
 * Create a per-request CORS options delegate via @zebra/core/server.
 * Trusts proxy headers because zGo runs behind a trusted reverse proxy (`trust proxy = 1`).
 */
export function createCorsDelegate(
  allowedOrigins: readonly string[],
): CorsOptionsDelegate<Request> {
  return coreCreateCorsDelegate(allowedOrigins, {
    trustProxy: true,
    credentials: true,
  }) as CorsOptionsDelegate<Request>;
}
