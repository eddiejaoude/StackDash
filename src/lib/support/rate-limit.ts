import "server-only";

import { logError } from "@/lib/log/logger";
import { countAttempt, type AttemptLimit, type RateLimitDecision } from "@/lib/rate-limit/attempts";

import {
  CLAIM_LIMIT_PER_IP,
  CLAIM_LIMIT_PER_USER,
  SEND_LIMIT_PER_IP,
  SEND_LIMIT_PER_USER,
  SEND_WINDOW_SECONDS,
} from "./limits";

/*
 * Support chat's rate limit (#680), keyed by user and by client IP (src/lib/rate-limit/attempts.ts):
 * every message sent, and every attachment claimed, counts against both.
 */

const LIMITS: Readonly<Record<"send" | "claim", AttemptLimit>> = {
  send: { perUser: SEND_LIMIT_PER_USER, perIp: SEND_LIMIT_PER_IP, windowSeconds: SEND_WINDOW_SECONDS },
  claim: { perUser: CLAIM_LIMIT_PER_USER, perIp: CLAIM_LIMIT_PER_IP, windowSeconds: SEND_WINDOW_SECONDS },
};

/**
 * Counts this attempt for the user and the request's client IP, and decides. Fails open, and logs:
 * a limiter that cannot count must not be the reason nobody can reach support.
 */
export async function checkSupportRateLimit(scope: "send" | "claim", userId: string, headers: Headers): Promise<RateLimitDecision> {
  try {
    return await countAttempt(scope, LIMITS[scope], userId, headers);
  } catch (error) {
    logError("support.rate_limit_failed", error, { scope });
    return { allowed: true };
  }
}
