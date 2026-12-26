import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { resolveJwtSecret } from "@zebra/core/server";
import db from "../db";

// Centralized secret resolution prevents hardcoded production fallbacks
export const JWT_SECRET = resolveJwtSecret(
  process.env.JWT_SECRET,
  process.env.NODE_ENV,
);

export interface AdminTokenPayload {
  type: "admin";
  role: "admin";
  ver: number;
}

export interface RoomTokenPayload {
  type: "online_room";
  roomId: string;
  role: "host" | "guest";
}

export type AuthenticatedRequest = Request & {
  auth?: AdminTokenPayload | RoomTokenPayload;
};

/** Read current admin token_version from SQLite for JWT revocation support. */
export function getAdminTokenVersion(): number {
  try {
    const row = db
      .prepare("SELECT value FROM system_settings WHERE key = 'token_version'")
      .get() as { value: string } | undefined;
    if (row) {
      const parsed = parseInt(row.value, 10);
      if (Number.isInteger(parsed) && parsed >= 1) return parsed;
    }
  } catch {
    /* ignore lookup errors and use baseline version */
  }
  return 1;
}

/** Atomically increment admin token_version to revoke all previously issued admin JWTs. */
export function bumpAdminTokenVersion(): number {
  const next = getAdminTokenVersion() + 1;
  db.prepare(
    `INSERT INTO system_settings (key, value) VALUES ('token_version', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(String(next));
  return next;
}

export function signAdminToken(tokenVersion?: number): string {
  const ver = tokenVersion ?? getAdminTokenVersion();
  return jwt.sign(
    { type: "admin", role: "admin", ver } satisfies AdminTokenPayload,
    JWT_SECRET,
    {
      expiresIn: "7d",
    },
  );
}

export function signRoomToken(roomId: string, role: "host" | "guest"): string {
  return jwt.sign(
    { type: "online_room", roomId, role } satisfies RoomTokenPayload,
    JWT_SECRET,
    { expiresIn: "24h" },
  );
}

export function verifyRoomToken(token: string): RoomTokenPayload {
  const decoded = jwt.verify(token, JWT_SECRET) as Partial<RoomTokenPayload>;
  if (
    decoded.type !== "online_room" ||
    typeof decoded.roomId !== "string" ||
    (decoded.role !== "host" && decoded.role !== "guest")
  ) {
    throw new Error("Invalid room token");
  }
  return decoded as RoomTokenPayload;
}

export function extractRequestToken(req: Request): string | undefined {
  if (req.cookies?.admin_token) {
    return req.cookies.admin_token as string;
  }
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.slice(7);
  }
  return undefined;
}

/** Verify an admin JWT including its active token_version claim. */
export function verifyAdminToken(token: string): AdminTokenPayload {
  const decoded = jwt.verify(token, JWT_SECRET) as Partial<AdminTokenPayload>;
  if (decoded.role !== "admin" || (decoded.type && decoded.type !== "admin")) {
    throw new Error("FORBIDDEN_ROLE");
  }
  const currentVersion = getAdminTokenVersion();
  if (typeof decoded.ver !== "number" || decoded.ver !== currentVersion) {
    throw new Error("TOKEN_REVOKED");
  }
  return { type: "admin", role: "admin", ver: decoded.ver };
}

/**
 * Middleware to protect admin routes via JWT.
 * Explicitly verifies role === "admin" and active token_version so revoked or online tokens cannot pass.
 */
export const requireAdmin = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const token = extractRequestToken(req);

  if (!token) {
    return res.status(401).json({ error: "Unauthorized: No token provided" });
  }

  try {
    const payload = verifyAdminToken(token);
    (req as AuthenticatedRequest).auth = payload;
    next();
  } catch (err) {
    if (err instanceof Error && err.message === "FORBIDDEN_ROLE") {
      return res
        .status(403)
        .json({ error: "Forbidden: Admin privileges required" });
    }
    console.warn(
      "Invalid token attempt:",
      err instanceof Error ? err.message : "unknown",
    );
    return res.status(401).json({ error: "Invalid or expired token" });
  }
};

/**
 * Allow either an authenticated admin OR a valid online roomToken (for post-game scoring/review).
 */
export const requireAdminOrRoomToken = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const token = extractRequestToken(req);
  if (!token) {
    return res.status(401).json({ error: "Unauthorized: No token provided" });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET) as Record<string, unknown>;
    if (
      decoded.role === "admin" &&
      (decoded.type === undefined || decoded.type === "admin")
    ) {
      if (
        typeof decoded.ver !== "number" ||
        decoded.ver !== getAdminTokenVersion()
      ) {
        return res.status(401).json({ error: "Token revoked or expired" });
      }
      (req as AuthenticatedRequest).auth = {
        type: "admin",
        role: "admin",
        ver: decoded.ver,
      };
      return next();
    }
    if (
      decoded.type === "online_room" &&
      typeof decoded.roomId === "string" &&
      (decoded.role === "host" || decoded.role === "guest")
    ) {
      (req as AuthenticatedRequest).auth = {
        type: "online_room",
        roomId: decoded.roomId,
        role: decoded.role,
      };
      return next();
    }
    return res.status(403).json({ error: "Forbidden" });
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
};
