import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response, NextFunction } from "express";
import {
  ALLOWED_CONFIG_KEYS,
  validateConfigEntry,
  validatePasswordStrength,
  isCookieSecure,
} from "../src/routes/settings";
import {
  bumpAdminTokenVersion,
  getAdminTokenVersion,
  requireAdmin,
  requireAdminOrRoomToken,
  signAdminToken,
} from "../src/middleware/auth";
import db from "../src/db";

function createMockRes() {
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  };
  return res as unknown as Response & {
    status: ReturnType<typeof vi.fn>;
    json: ReturnType<typeof vi.fn>;
  };
}

describe("settings ALLOWED_CONFIG_KEYS & validation", () => {
  it("includes ai_move_delay and ai_visits_multiplier and rejects deprecated/internal keys", () => {
    expect(ALLOWED_CONFIG_KEYS.has("ai_move_delay")).toBe(true);
    expect(ALLOWED_CONFIG_KEYS.has("ai_visits_multiplier")).toBe(true);
    expect(ALLOWED_CONFIG_KEYS.has("ai_temp_multiplier")).toBe(true);
    expect(ALLOWED_CONFIG_KEYS.has("ai_delay_ms")).toBe(false);
    expect(ALLOWED_CONFIG_KEYS.has("admin_password")).toBe(false);
    expect(ALLOWED_CONFIG_KEYS.has("login_failure_state")).toBe(false);
    expect(ALLOWED_CONFIG_KEYS.has("token_version")).toBe(false);
  });

  it("validates every setting type and range accurately", () => {
    expect(validateConfigEntry("language", "ko")).toEqual({
      valid: true,
      normalized: "ko",
    });
    expect(validateConfigEntry("language", "jp").valid).toBe(false);

    expect(validateConfigEntry("theme", "dark")).toEqual({
      valid: true,
      normalized: "dark",
    });
    expect(validateConfigEntry("theme", "blue").valid).toBe(false);

    expect(validateConfigEntry("primary_color", "#3b82f6")).toEqual({
      valid: true,
      normalized: "#3b82f6",
    });
    expect(validateConfigEntry("primary_color", "red").valid).toBe(false);
    expect(validateConfigEntry("primary_color", "#fff").valid).toBe(false);

    expect(
      validateConfigEntry("font_family", "'Pretendard', sans-serif"),
    ).toEqual({
      valid: true,
      normalized: "'Pretendard', sans-serif",
    });
    expect(
      validateConfigEntry("font_family", "Comic Sans; background:url(x)").valid,
    ).toBe(false);

    expect(validateConfigEntry("ai_move_delay", "0")).toEqual({
      valid: true,
      normalized: "0",
    });
    expect(validateConfigEntry("ai_move_delay", 10000)).toEqual({
      valid: true,
      normalized: "10000",
    });
    expect(validateConfigEntry("ai_move_delay", -1).valid).toBe(false);
    expect(validateConfigEntry("ai_move_delay", 10001).valid).toBe(false);
    expect(validateConfigEntry("ai_move_delay", "abc").valid).toBe(false);

    expect(validateConfigEntry("ai_visits_multiplier", "0.1")).toEqual({
      valid: true,
      normalized: "0.1",
    });
    expect(validateConfigEntry("ai_visits_multiplier", "5.0")).toEqual({
      valid: true,
      normalized: "5",
    });
    expect(validateConfigEntry("ai_visits_multiplier", "0.05").valid).toBe(
      false,
    );
    expect(validateConfigEntry("ai_visits_multiplier", "5.1").valid).toBe(
      false,
    );
    expect(validateConfigEntry("ai_temp_multiplier", Number.NaN).valid).toBe(
      false,
    );
  });

  it("enforces password min 8 chars and max 72 UTF-8 bytes", () => {
    expect(validatePasswordStrength("short7!")).not.toBeNull();
    expect(validatePasswordStrength("validPass8")).toBeNull();
    expect(validatePasswordStrength("a".repeat(72))).toBeNull();
    expect(validatePasswordStrength("a".repeat(73))).not.toBeNull();
    // 25 Korean characters = 75 UTF-8 bytes > 72
    expect(validatePasswordStrength("가".repeat(25))).not.toBeNull();
  });

  it("honors COOKIE_SECURE=false override in production", () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevCookieSecure = process.env.COOKIE_SECURE;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.COOKIE_SECURE;
      expect(isCookieSecure()).toBe(true);

      process.env.COOKIE_SECURE = "false";
      expect(isCookieSecure()).toBe(false);

      process.env.NODE_ENV = "development";
      delete process.env.COOKIE_SECURE;
      expect(isCookieSecure()).toBe(false);
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevCookieSecure === undefined) delete process.env.COOKIE_SECURE;
      else process.env.COOKIE_SECURE = prevCookieSecure;
    }
  });
});

describe("admin token_version revocation", () => {
  beforeEach(() => {
    db.prepare("DELETE FROM system_settings WHERE key = 'token_version'").run();
  });

  it("revokes previously issued admin tokens when token_version bumps", () => {
    const v1 = getAdminTokenVersion();
    expect(v1).toBe(1);
    const oldToken = signAdminToken();

    // Valid before bump
    const reqBefore = {
      cookies: { admin_token: oldToken },
      headers: {},
    } as unknown as Request;
    const resBefore = createMockRes();
    const nextBefore = vi.fn() as unknown as NextFunction;
    requireAdmin(reqBefore, resBefore, nextBefore);
    expect(nextBefore).toHaveBeenCalledTimes(1);

    // Bump token_version (simulating password change or logout)
    const v2 = bumpAdminTokenVersion();
    expect(v2).toBe(2);

    // Old token must now be rejected with 401 on both requireAdmin and requireAdminOrRoomToken
    const resAfterAdmin = createMockRes();
    const nextAfterAdmin = vi.fn() as unknown as NextFunction;
    requireAdmin(reqBefore, resAfterAdmin, nextAfterAdmin);
    expect(nextAfterAdmin).not.toHaveBeenCalled();
    expect(resAfterAdmin.status).toHaveBeenCalledWith(401);

    const resAfterHybrid = createMockRes();
    const nextAfterHybrid = vi.fn() as unknown as NextFunction;
    requireAdminOrRoomToken(reqBefore, resAfterHybrid, nextAfterHybrid);
    expect(nextAfterHybrid).not.toHaveBeenCalled();
    expect(resAfterHybrid.status).toHaveBeenCalledWith(401);

    // Newly signed token succeeds
    const newToken = signAdminToken();
    const reqNew = {
      cookies: { admin_token: newToken },
      headers: {},
    } as unknown as Request;
    const resNew = createMockRes();
    const nextNew = vi.fn() as unknown as NextFunction;
    requireAdmin(reqNew, resNew, nextNew);
    expect(nextNew).toHaveBeenCalledTimes(1);
  });
});
