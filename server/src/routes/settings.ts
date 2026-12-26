import { Router, Request, Response } from "express";
import bcrypt from "bcrypt";
import { rateLimit } from "express-rate-limit";
import db from "../db";
import {
  bumpAdminTokenVersion,
  extractRequestToken,
  requireAdmin,
  signAdminToken,
  verifyAdminToken,
} from "../middleware/auth";

const router = Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many login attempts, please try again later." },
});

const LOGIN_MAX_FAILURES = 5;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;
const COOKIE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_BYTES = 72;

// Strict allowlist prevents overwriting login_failure_state, token_version, or arbitrary internal DB keys
export const ALLOWED_CONFIG_KEYS = new Set([
  "language",
  "theme",
  "primary_color",
  "font_family",
  "ai_move_delay",
  "ai_visits_multiplier",
  "ai_temp_multiplier",
  "default_board_size",
]);

export const ALLOWED_FONTS = new Set([
  'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  "'Pretendard', sans-serif",
  "'NanumSquareNeo', sans-serif",
  "'Noto Sans KR', sans-serif",
  "'Nanum Myeongjo', serif",
]);

/** Validate and normalize a single allowlisted setting value before writing to SQLite. */
export function validateConfigEntry(
  key: string,
  value: unknown,
): { valid: true; normalized: string } | { valid: false; error: string } {
  if (!ALLOWED_CONFIG_KEYS.has(key)) {
    return { valid: false, error: `Disallowed setting key: ${key}` };
  }

  switch (key) {
    case "language":
      if (value === "ko" || value === "en") {
        return { valid: true, normalized: value };
      }
      return { valid: false, error: "language must be 'ko' or 'en'" };

    case "theme":
      if (value === "light" || value === "dark") {
        return { valid: true, normalized: value };
      }
      return { valid: false, error: "theme must be 'light' or 'dark'" };

    case "primary_color":
      if (typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value)) {
        return { valid: true, normalized: value };
      }
      return {
        valid: false,
        error: "primary_color must be a 6-digit hex color",
      };

    case "font_family":
      if (typeof value === "string" && ALLOWED_FONTS.has(value)) {
        return { valid: true, normalized: value };
      }
      return { valid: false, error: "font_family is not in the allowlist" };

    case "ai_move_delay": {
      const parsed = typeof value === "number" ? value : Number(value);
      if (
        !Number.isFinite(parsed) ||
        !Number.isInteger(parsed) ||
        parsed < 0 ||
        parsed > 10_000
      ) {
        return {
          valid: false,
          error: "ai_move_delay must be an integer between 0 and 10000",
        };
      }
      return { valid: true, normalized: String(parsed) };
    }

    case "ai_visits_multiplier":
    case "ai_temp_multiplier": {
      const parsed = typeof value === "number" ? value : Number(value);
      if (!Number.isFinite(parsed) || parsed < 0.1 || parsed > 5.0) {
        return {
          valid: false,
          error: `${key} must be a number between 0.1 and 5.0`,
        };
      }
      return { valid: true, normalized: String(parsed) };
    }

    case "default_board_size": {
      const parsed = typeof value === "number" ? value : Number(value);
      if (
        !Number.isFinite(parsed) ||
        !Number.isInteger(parsed) ||
        parsed < 5 ||
        parsed > 19
      ) {
        return {
          valid: false,
          error: "default_board_size must be an integer between 5 and 19",
        };
      }
      return { valid: true, normalized: String(parsed) };
    }

    default:
      return { valid: false, error: `Unsupported setting key: ${key}` };
  }
}

/** Validate admin password length (min 8 chars, max 72 UTF-8 bytes for bcrypt). */
export function validatePasswordStrength(password: unknown): string | null {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters`;
  }
  if (Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES) {
    return `Password must not exceed ${MAX_PASSWORD_BYTES} bytes`;
  }
  return null;
}

/** Honor COOKIE_SECURE=false override for non-TLS staging/localhost while defaulting secure in production. */
export function isCookieSecure(): boolean {
  return (
    process.env.COOKIE_SECURE !== "false" &&
    process.env.NODE_ENV === "production"
  );
}

function setAdminCookie(res: Response, tokenVersion?: number): void {
  const token = signAdminToken(tokenVersion);
  res.cookie("admin_token", token, {
    httpOnly: true,
    secure: isCookieSecure(),
    sameSite: "strict",
    maxAge: COOKIE_MAX_AGE_MS,
  });
}

function getLoginFailureState(): { count: number; lockedUntil: number } {
  try {
    const row = db
      .prepare(
        "SELECT value FROM system_settings WHERE key = 'login_failure_state'",
      )
      .get() as { value: string } | undefined;
    if (row) return JSON.parse(row.value);
  } catch {
    /* ignore parse errors */
  }
  return { count: 0, lockedUntil: 0 };
}

function setLoginFailureState(count: number, lockedUntil: number): void {
  const value = JSON.stringify({ count, lockedUntil });
  db.prepare(
    `INSERT INTO system_settings (key, value) VALUES ('login_failure_state', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(value);
}

function resetLoginFailureState(): void {
  setLoginFailureState(0, 0);
}

const recordLoginFailureTx = db.transaction(
  (): {
    locked: boolean;
    remainingMs: number;
    count: number;
  } => {
    const state = getLoginFailureState();
    const newCount = state.count + 1;
    if (newCount >= LOGIN_MAX_FAILURES) {
      const lockedUntil = Date.now() + LOGIN_LOCKOUT_MS;
      setLoginFailureState(newCount, lockedUntil);
      return { locked: true, remainingMs: LOGIN_LOCKOUT_MS, count: newCount };
    }
    setLoginFailureState(newCount, 0);
    return { locked: false, remainingMs: 0, count: newCount };
  },
);

function checkAccountLocked(): { locked: boolean; remainingMs: number } {
  const state = getLoginFailureState();
  if (state.lockedUntil > 0) {
    const remaining = state.lockedUntil - Date.now();
    if (remaining > 0) {
      return { locked: true, remainingMs: remaining };
    }
    resetLoginFailureState();
  }
  return { locked: false, remainingMs: 0 };
}

// 1. Check if admin password is set up
router.get("/status", (_req: Request, res: Response) => {
  try {
    const row = db
      .prepare("SELECT value FROM system_settings WHERE key = 'admin_password'")
      .get() as { value: string } | undefined;
    res.json({ isSetup: !!row });
  } catch {
    res.status(500).json({ error: "Failed to check admin status" });
  }
});

// 2. Initial password setup (atomic INSERT OR IGNORE prevents concurrent setup race)
router.post("/setup", authLimiter, async (req: Request, res: Response) => {
  const { password } = req.body ?? {};
  const passwordError = validatePasswordStrength(password);
  if (passwordError) {
    return res.status(400).json({ error: passwordError });
  }

  try {
    const hash = await bcrypt.hash(password as string, 10);
    const result = db
      .prepare(
        "INSERT OR IGNORE INTO system_settings (key, value) VALUES ('admin_password', ?)",
      )
      .run(hash);

    if (result.changes !== 1) {
      return res.status(400).json({ error: "Admin already set up" });
    }

    db.prepare(
      "INSERT OR IGNORE INTO system_settings (key, value) VALUES ('language', 'ko')",
    ).run();
    db.prepare(
      "INSERT OR IGNORE INTO system_settings (key, value) VALUES ('token_version', '1')",
    ).run();

    setAdminCookie(res);
    res.json({ message: "Admin setup successful" });
  } catch {
    res.status(500).json({ error: "Failed to complete admin setup" });
  }
});

// 3. Login
router.post("/login", authLimiter, async (req: Request, res: Response) => {
  const { password } = req.body ?? {};
  if (typeof password !== "string" || !password) {
    return res.status(400).json({ error: "Password is required" });
  }
  if (Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES) {
    return res.status(401).json({ error: "Incorrect password." });
  }

  try {
    const lockStatus = checkAccountLocked();
    if (lockStatus.locked) {
      const remainingMin = Math.ceil(lockStatus.remainingMs / 60000);
      return res.status(429).json({
        error: `Account locked due to too many failed attempts. Try again in ${remainingMin} minute(s).`,
      });
    }

    const row = db
      .prepare("SELECT value FROM system_settings WHERE key = 'admin_password'")
      .get() as { value: string } | undefined;
    if (!row) return res.status(400).json({ error: "Admin not set up yet" });

    const match = await bcrypt.compare(password, row.value);
    if (!match) {
      const result = recordLoginFailureTx();
      if (result.locked) {
        const remainingMin = Math.ceil(result.remainingMs / 60000);
        return res.status(429).json({
          error: `Account locked after ${LOGIN_MAX_FAILURES} failed attempts. Try again in ${remainingMin} minute(s).`,
        });
      }
      const attemptsLeft = Math.max(0, LOGIN_MAX_FAILURES - result.count);
      return res.status(401).json({
        error: `Incorrect password. ${attemptsLeft} attempt(s) remaining before lockout.`,
      });
    }

    resetLoginFailureState();
    setAdminCookie(res);
    res.json({ message: "Login successful" });
  } catch {
    res.status(500).json({ error: "Login failed" });
  }
});

// 4. Refresh token
router.post("/refresh", requireAdmin, (_req: Request, res: Response) => {
  setAdminCookie(res);
  res.json({ message: "Token refreshed successfully" });
});

// 5. Change password (bumps token_version to revoke all other sessions)
router.put(
  "/password",
  requireAdmin,
  authLimiter,
  async (req: Request, res: Response) => {
    const { currentPassword, newPassword } = req.body ?? {};
    if (
      typeof currentPassword !== "string" ||
      typeof newPassword !== "string"
    ) {
      return res
        .status(400)
        .json({ error: "Current password and new password are required" });
    }
    const passwordError = validatePasswordStrength(newPassword);
    if (passwordError) {
      return res.status(400).json({ error: passwordError });
    }

    try {
      const row = db
        .prepare(
          "SELECT value FROM system_settings WHERE key = 'admin_password'",
        )
        .get() as { value: string } | undefined;
      if (!row) return res.status(400).json({ error: "Admin not set up yet" });

      const match = await bcrypt.compare(currentPassword, row.value);
      if (!match) {
        return res.status(401).json({ error: "Current password is incorrect" });
      }

      const hash = await bcrypt.hash(newPassword, 10);
      const nextVersion = db.transaction(() => {
        db.prepare(
          "UPDATE system_settings SET value = ? WHERE key = 'admin_password'",
        ).run(hash);
        return bumpAdminTokenVersion();
      })();

      setAdminCookie(res, nextVersion);
      res.json({ message: "Password changed successfully" });
    } catch {
      res.status(500).json({ error: "Failed to change password" });
    }
  },
);

// 5-2. Logout (revokes active admin JWTs when called with a valid admin token)
router.post("/logout", (req: Request, res: Response) => {
  const token = extractRequestToken(req);
  if (token) {
    try {
      verifyAdminToken(token);
      bumpAdminTokenVersion();
    } catch {
      // Ignore invalid/expired token on logout while still clearing cookie
    }
  }
  res.clearCookie("admin_token", {
    httpOnly: true,
    secure: isCookieSecure(),
    sameSite: "strict",
  });
  res.json({ message: "Logged out" });
});

// 6. Get public config (strictly allowlisted UI/gameplay settings)
router.get("/config", (_req: Request, res: Response) => {
  try {
    const rows = db.prepare("SELECT key, value FROM system_settings").all() as {
      key: string;
      value: string;
    }[];

    const config: Record<string, string> = {};
    for (const row of rows) {
      if (ALLOWED_CONFIG_KEYS.has(row.key)) {
        config[row.key] = row.value;
      }
    }
    if (!config.language) config.language = "ko";

    res.json(config);
  } catch {
    res.status(500).json({ error: "Failed to load settings" });
  }
});

// 7. Update config (admin only, strict allowlist + per-key value validation)
router.put("/config", requireAdmin, (req: Request, res: Response) => {
  const updates = req.body;
  if (!updates || typeof updates !== "object" || Array.isArray(updates)) {
    return res.status(400).json({ error: "Invalid settings payload" });
  }

  const rawEntries = Object.entries(updates as Record<string, unknown>).filter(
    ([key]) => ALLOWED_CONFIG_KEYS.has(key),
  );
  if (rawEntries.length === 0) {
    return res.json({ message: "No updates provided" });
  }

  const validatedEntries: [string, string][] = [];
  for (const [key, value] of rawEntries) {
    const check = validateConfigEntry(key, value);
    if (!check.valid) {
      return res.status(400).json({ error: check.error });
    }
    validatedEntries.push([key, check.normalized]);
  }

  try {
    const stmt = db.prepare(`
      INSERT INTO system_settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);

    const upsertMany = db.transaction((items: [string, string][]) => {
      for (const [key, value] of items) {
        stmt.run(key, value);
      }
    });
    upsertMany(validatedEntries);

    res.json({ message: "Settings updated successfully" });
  } catch {
    res.status(500).json({ error: "Failed to update settings" });
  }
});

export default router;
