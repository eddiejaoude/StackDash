"use server";

import { Resend } from "resend";

import { LAUNCH_LIST_EMAIL_MAX_LENGTH, type LaunchListState } from "@/components/coming-soon/launch-list";
import { launchListEnv, RESEND_API_URL } from "@/lib/env";
import { log, logError } from "@/lib/log/logger";

// A person takes longer than this to type an address and press the button; a script does not.
const MIN_FILL_MS = 2000;
// One @, text on both sides, and a dot in the domain. It also refuses the characters that would
// change the request path, because the SDK puts the address in Resend URLs without encoding it.
const EMAIL_PATTERN = /^[^\s@/?#%]+@[^\s@/?#%]+\.[^\s@/?#%]+$/;
// Every outbound call has a timeout. A visitor waits on this one, and a save makes up to three
// calls, so they share one budget.
const TIMEOUT_MS = 10_000;

function field(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

/**
 * Adds an email address to the launch list on the coming soon page (#683, first #440): a Resend
 * contact in the STACKDASH_LAUNCH_LIST_SEGMENT_ID segment. Single opt-in, so nothing is sent now.
 * A bot that fills the honeypot or submits too fast is told it worked, so it has nothing to retry
 * against. The address never goes in a log. Anyone may call it, as on the placeholder: the Vercel
 * Firewall rate limit rule for POST / bounds it (docs/operations/deploy.md, Coming soon mode).
 */
export async function joinLaunchList(_previous: LaunchListState, formData: FormData): Promise<LaunchListState> {
  const email = field(formData, "email").trim();

  if (field(formData, "website") !== "") return { status: "saved" };
  // Set by the form once it hydrates; absent without JavaScript, when only the honeypot applies.
  const startedAt = Number(field(formData, "started"));
  if (startedAt > 0 && Date.now() - startedAt < MIN_FILL_MS) return { status: "saved" };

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

  // baseUrl is always Resend's own, so RESEND_BASE_URL in the environment can never redirect the
  // list (the SDK reads it otherwise; see src/lib/email/send.ts). The SDK never throws: each call
  // answers { data, error }.
  const resend = new Resend(env.apiKey, { baseUrl: RESEND_API_URL });
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const created = await resend.contacts.create({ email, unsubscribed: false, segments: [{ id: env.segmentId }] }, { signal });
  if (created.error === null) return { status: "saved" };

  // Resend does not document what creating an existing contact returns, so look the address up.
  // An existing contact joins the segment and keeps its unsubscribe status: a stranger typing
  // someone's address must not sign them back up after they left. The visitor sees the same
  // message either way, so the form never says whether an address is already on the list.
  const existing = await resend.contacts.get({ email }, { signal });
  if (existing.error !== null) {
    const timedOut = signal.aborted ? `; timed out after ${TIMEOUT_MS} ms` : "";
    return failed("launch_list.save_failed", new Error(`create: ${created.error.name}; lookup: ${existing.error.name}${timedOut}`));
  }
  const added = await resend.contacts.segments.add({ email, segmentId: env.segmentId }, { signal });
  if (added.error !== null) {
    // Most likely already in the segment, so the visitor is told it worked. Logged so a real
    // failure is still visible.
    log.warn("launch_list.segment_add_failed", { error: added.error.name });
  }
  return { status: "saved" };
}
