"use server";

import { headers } from "next/headers";
import { Resend } from "resend";

import {
  LAUNCH_LIST_EMAIL_MAX_LENGTH,
  LAUNCH_LIST_SIGNUPS_PER_MINUTE,
  type LaunchListState,
} from "@/components/coming-soon/launch-list";
import { derivedKey } from "@/lib/crypto/credentials";
import { clientIpEnv, isComingSoon, launchListEnv, RESEND_API_URL } from "@/lib/env";
import { log, logError } from "@/lib/log/logger";
import { newReferenceId } from "@/lib/log/reference";
import { clientIp, hashClientIp } from "@/lib/public-metrics/requests";
import { createAdminClient } from "@/lib/supabase/admin";

// A person takes longer than this, from the page starting to load, to type an address and press
// the button; a script does not.
const MIN_FILL_MS = 2000;
// One @, text on both sides, and a dot in the domain. It also refuses every character that would
// change the request path, because the SDK puts the address in Resend URLs without encoding it:
// `/`, `?`, `#`, `%`, and `\`, which URL parsing reads as `/`.
const EMAIL_PATTERN = /^[^\s@/\\?#%]+@[^\s@/\\?#%]+\.[^\s@/\\?#%]+$/;
// Every outbound call has a timeout. A visitor waits on this one, and a save makes up to two
// calls, so they share one budget.
const TIMEOUT_MS = 10_000;
// The bucket for requests whose client IP the platform did not report.
const UNKNOWN_CLIENT = "unknown";

function field(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

/**
 * Counts this signup against the client's network address, in the public routes' per-minute
 * counter (bump_public_rate_limit, #149) under a key derived for the launch list alone, so its
 * rows never meet the public routes' or the webhooks'. Only a hash of the address is stored. Fails
 * open, and logs: a counter that cannot count must not be the reason nobody can sign up.
 */
async function allowedByRateLimit(): Promise<boolean> {
  try {
    const ip = clientIp(await headers(), clientIpEnv()) ?? UNKNOWN_CLIENT;
    const key = hashClientIp(ip, derivedKey("launch-list-rate-limit"));
    const { data, error } = await createAdminClient().rpc("bump_public_rate_limit", { p_ip_hash: key });
    if (error) throw new Error("Counting a launch list signup failed", { cause: error });
    return data <= LAUNCH_LIST_SIGNUPS_PER_MINUTE;
  } catch (error) {
    logError("launch_list.rate_limit_failed", error);
    return true;
  }
}

/**
 * Adds an email address to the launch list on the coming soon page (#683, first #440): a Resend
 * contact in the STACKDASH_LAUNCH_LIST_SEGMENT_ID segment. Single opt-in, so nothing is sent now.
 * A Server Action is a public endpoint whatever page posts it, so this one checks everything
 * itself: it answers only while the coming soon page is on, and allows LAUNCH_LIST_SIGNUPS_PER_MINUTE
 * signups a minute from one network address. A bot that fills the honeypot or submits too fast is
 * told it worked, so it has nothing to retry against. The address never goes in a log.
 */
export async function joinLaunchList(_previous: LaunchListState, formData: FormData): Promise<LaunchListState> {
  const email = field(formData, "email").trim();

  if (!isComingSoon()) {
    // Only a script reaches this: no page renders the form while the coming soon page is off.
    const referenceId = newReferenceId();
    log.warn("launch_list.refused_page_off", { referenceId });
    return { status: "failed", email, referenceId };
  }

  if (field(formData, "website") !== "") return { status: "saved" };
  // How long the page had been open, by the browser's own clock (launch-list-form.tsx), so a
  // device clock that is off cannot make a person look like a bot. Absent when the form posted
  // before JavaScript ran, when only the honeypot applies.
  const elapsed = field(formData, "elapsed");
  if (elapsed !== "" && !(Number(elapsed) >= MIN_FILL_MS)) return { status: "saved" };

  if (email.length > LAUNCH_LIST_EMAIL_MAX_LENGTH || !EMAIL_PATTERN.test(email)) return { status: "invalid", email };

  const failed = (event: string, error: unknown): LaunchListState => ({ status: "failed", email, referenceId: logError(event, error) });

  let env;
  try {
    env = launchListEnv();
  } catch (error) {
    return failed("launch_list.config_invalid", error);
  }
  if (env === null) {
    return failed(
      "launch_list.not_configured",
      new Error("STACKDASH_LAUNCH_LIST_RESEND_API_KEY and STACKDASH_LAUNCH_LIST_SEGMENT_ID are not set"),
    );
  }

  if (!(await allowedByRateLimit())) return { status: "limited", email };

  // baseUrl is always Resend's own, so RESEND_BASE_URL in the environment can never redirect the
  // list (the SDK reads it otherwise; see src/lib/email/send.ts). The SDK answers { data, error },
  // except that it rethrows the timeout when it fires while reading an error body, hence the catch.
  const resend = new Resend(env.apiKey, { baseUrl: RESEND_API_URL });
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const timedOut = () => (signal.aborted ? `; timed out after ${TIMEOUT_MS} ms` : "");

  try {
    // Look the address up first. An address Resend already has only joins the segment: its
    // contact, and so its unsubscribe status, is never written, so a stranger typing someone's
    // address cannot sign them back up after they left. The visitor sees the same message either
    // way, so the form never says whether an address is already on the list.
    const existing = await resend.contacts.get({ email }, { signal });
    if (existing.error === null) {
      const added = await resend.contacts.segments.add({ email, segmentId: env.segmentId }, { signal });
      // Most likely already in the segment, so the visitor is told it worked. Logged so a real
      // failure is still visible.
      if (added.error !== null) log.warn("launch_list.segment_add_failed", { error: added.error.name });
      return { status: "saved" };
    }
    // The SDK passes Resend's error body through, which names the error and carries its status.
    if (existing.error.statusCode !== 404 && existing.error.name !== "not_found") {
      return failed("launch_list.lookup_failed", new Error(`lookup: ${existing.error.name}${timedOut()}`));
    }

    const created = await resend.contacts.create({ email, unsubscribed: false, segments: [{ id: env.segmentId }] }, { signal });
    if (created.error !== null) {
      return failed("launch_list.create_failed", new Error(`create: ${created.error.name}${timedOut()}`));
    }
    return { status: "saved" };
  } catch (error) {
    return failed("launch_list.save_failed", error);
  }
}
