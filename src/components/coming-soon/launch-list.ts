/*
 * What the launch list form (launch-list-form.tsx) and its action (joinLaunchList in
 * src/app/actions.ts) agree on (#683). Its own module because a "use server" file may export only
 * async functions, and the action must not import the client form.
 */

export type LaunchListState =
  | Readonly<{ status: "idle" }>
  | Readonly<{ status: "invalid"; email: string }>
  | Readonly<{ status: "limited"; email: string }>
  | Readonly<{ status: "failed"; email: string; referenceId: string }>
  | Readonly<{ status: "saved" }>;

/** Resend's limit on a contact's email address. */
export const LAUNCH_LIST_EMAIL_MAX_LENGTH = 320;

/** Signups one network address may make in a minute; the next one waits for the next minute. */
export const LAUNCH_LIST_SIGNUPS_PER_MINUTE = 5;
