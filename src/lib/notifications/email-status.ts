import "server-only";

import { emailEnv } from "@/lib/env";
import { logError } from "@/lib/log/logger";

/*
 * Whether this instance can send alert email, for the pages that offer it: alert settings' alert
 * emails (#152) and the alerts offer on a connection page (#702).
 */

export type EmailStatus = Readonly<{ kind: "ready" } | { kind: "off" } | { kind: "broken"; referenceId: string }>;

/** Ready, not set up, or set up wrongly. A broken configuration is logged on each call, with a reference to show. */
export function emailStatus(): EmailStatus {
  try {
    return emailEnv() === null ? { kind: "off" } : { kind: "ready" };
  } catch (error) {
    return { kind: "broken", referenceId: logError("alerts.email_config_invalid", error) };
  }
}
