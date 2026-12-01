import { createHmac, hkdfSync, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";

import { z } from "zod";

import { adminClient } from "./db";

/*
 * The rate limit by user and by client address (src/lib/rate-limit/attempts.ts) from the outside:
 * support chat's sends and claims, and the test alert email, count against it.
 */

/** The scopes src/lib/rate-limit/attempts.ts counts under (`RateLimitScope`). */
export type RateLimitScope = "send" | "claim" | "alert-email-test";

/**
 * A client address in the IPv6 documentation range, new per call. Every local request comes from
 * one address, so a context whose attempts count gets its own: no other test, and no earlier run
 * within the limit's window, shares the count. Reached directly, the app reads the client from
 * x-forwarded-for, as e2e/project-pages.spec.ts relies on too.
 */
export function clientAddress(): string {
  return `2001:db8::${randomBytes(4).toString("hex").replace(/(.{4})(.{4})/, "$1:$2")}`;
}

/**
 * The user's rate limit key for `scope`, made the way src/lib/rate-limit/attempts.ts makes it
 * (`rateLimitKey`, under `derivedKey("support-rate-limit")` from src/lib/crypto/credentials.ts),
 * both server-only modules a spec cannot import. If either changes, a seeded count lands on another
 * key and the test that relies on it fails, never silently.
 */
export function rateLimitUserKey(scope: RateLimitScope, userId: string): string {
  if (existsSync(".env.local")) process.loadEnvFile(".env.local");
  const encryptionKey = Buffer.from(z.string().min(1).parse(process.env.STACKDASH_ENCRYPTION_KEY).trim(), "base64");
  const derived = Buffer.from(hkdfSync("sha256", encryptionKey, Buffer.alloc(0), "stackdash key v1:support-rate-limit", 32));
  return createHmac("sha256", derived).update(`${scope}:user:${userId.toLowerCase()}`).digest("hex");
}

/** Clears the user's count for `scope`, for a user the tests share. Only that user's counter rows go. */
export async function clearUserAttempts(scope: RateLimitScope, userId: string): Promise<void> {
  const { error } = await adminClient().from("support_rate_limit_counters").delete().eq("key", rateLimitUserKey(scope, userId));
  if (error) throw new Error(`Clearing the ${scope} count failed (code ${error.code}).`);
}
