import { z } from "zod";
import { addDecimals, InvalidDecimalError, toMinorUnits, type Decimal } from "@/lib/money";
import { PROVIDER_NAMES } from "@/lib/providers";
import { hmacHex, isFresh, safeEqual } from "@/lib/webhooks/signature";
import type { Achievement } from "../achievements";
import {
  AccountNotCoveredError,
  AdapterTimeoutError,
  AuthRevokedError,
  fetchJson,
  InvalidResponseError,
  PermissionMissingError,
  ProviderUnavailableError,
  RateLimitedError,
} from "../errors";
import type { ActivityEvent, EventType } from "../events";
import { eventsBackfillFrom, utcDayStartMs } from "../backfill";
import type { AdapterMetric } from "../metrics";
import {
  Secret,
  type AdapterContext,
  type ExternalAccount,
  type FetchLike,
  type OAuthContext,
  type OAuthCredential,
  type ProviderAdapter,
  type SyncInput,
  type SyncResult,
  type WebhookOutcome,
  type WebhookRequest,
  type WebhookVerification,
} from "../types";
import {
  ApiErrorSchema,
  BillingChargesSchema,
  chargeCategories,
  deploymentWebhookTypes,
  DeploymentsPageSchema,
  InstallationTokenSchema,
  TeamSchema,
  TokenResponseSchema,
  UNINSTALL_WEBHOOK_TYPE,
  WebhookDeliverySchema,
  WebhookEnvelopeSchema,
  type BillingCharge,
  type Deployment,
  type InstallationToken,
} from "./schemas";

/**
 * Vercel adapter (adapter pattern over the Vercel REST API), per docs/providers/vercel.md.
 * Connects through a Vercel Integration: install URL with `state` only (no PKCE), and no
 * revocation endpoint, so disconnect is handled by the app. Access tokens expire within an hour and
 * are renewed with the client credentials grant and the installation id (`installationToken`); a
 * long-lived token, from an integration created before Vercel issued short-lived ones, is kept and
 * never renewed (#757).
 *
 * Calls only list endpoints. Never call `GET /v9/projects/{idOrName}` or any environment
 * variable endpoint: the project detail response carries environment variable records.
 *
 * Webhooks (#422): the integration's one Webhook URL is StackDash's app-level URL, and Vercel
 * signs each delivery with the integration's client secret (`x-vercel-signature`, hex HMAC SHA-1
 * of the raw body). Vercel sends no timestamp or delivery id header: both are envelope fields
 * (`createdAt`, `id`) inside the signed body. Replay posture, as docs/adapters.md asks:
 * - A captured delivery posted again carries its own signed `id`, so it is a duplicate for the
 *   30 days StackDash keeps delivery ids, and it cannot be re-sent under a new id without the
 *   secret: changing the id breaks the signature.
 * - The signed `createdAt` must be within VERCEL_WEBHOOK_TOLERANCE_SECONDS of now, which covers
 *   Vercel's 24 hours of retries, so a delivery captured more than a day ago is `stale` long
 *   before its id leaves the deduplication window.
 */

const API_ORIGIN = "https://api.vercel.com";
const TOKEN_URL = `${API_ORIGIN}/v2/oauth/access_token`;
const CHARGES_PATH = "/v1/billing/charges";
const DEPLOYMENTS_PATH = "/v7/deployments";

const SLUG_EXTRA_KEY = "integrationSlug";
const MAX_SLUG_LENGTH = 32;

// Bounded sync: at most this many deployment pages per run, reported through the cursor.
export const MAX_DEPLOYMENT_PAGES = 10;
// The maximum `limit` for GET /v7/deployments is undocumented (docs/providers/vercel.md, Unverified).
const DEPLOYMENT_PAGE_LIMIT = 100;
// Re-read deployments created up to an hour before the cursor so one still building at the last
// poll is seen again once it finishes (Vercel builds are capped below an hour). Dedupe keys make
// the re-read idempotent.
const DEPLOYMENT_OVERLAP_MS = 60 * 60 * 1000;

// No `project` scope: deployment rows already carry the project name, and that scope also reaches
// project details with environment variable records (#607).
const scopes = ["billing:read", "deployment:read", "team:read"] as const;

// Exported, like the spend vocabulary and `deploymentEvent` below, for the local simulator (#131).
export const eventTypes = [
  {
    id: "vercel.deployment.succeeded",
    label: "Deployment succeeded",
    description: "A Vercel deployment finished building and is ready.",
    shownByDefault: true,
    category: "deploy_succeeded",
    emoji: "🚀",
  },
  {
    id: "vercel.deployment.failed",
    label: "Deployment failed",
    description: "A Vercel deployment failed to build or deploy.",
    shownByDefault: true,
    category: "deploy_failed",
    emoji: "💥",
  },
] as const satisfies readonly EventType[];

// Achievements (#413). The deployment ladder is shared with Railway, DigitalOcean, and GitLab: keep the ids,
// thresholds, and wording in step with theirs (docs/adapters.md, "Achievements").
const achievements: readonly Achievement[] = [
  {
    id: "vercel.deployments.first",
    title: "First Vercel deployment recorded",
    publicTitle: "First Vercel deployment recorded",
    description: "Earned when StackDash records the first successful Vercel deployment.",
    rule: { kind: "event_count", typeIds: ["vercel.deployment.succeeded"], count: 1 },
  },
  {
    id: "vercel.deployments.10",
    title: "10 Vercel deployments recorded",
    publicTitle: "10 Vercel deployments recorded",
    description: "Earned when StackDash records the 10th successful Vercel deployment.",
    rule: { kind: "event_count", typeIds: ["vercel.deployment.succeeded"], count: 10 },
  },
  {
    id: "vercel.deployments.100",
    title: "100 Vercel deployments recorded",
    publicTitle: "100 Vercel deployments recorded",
    description: "Earned when StackDash records the 100th successful Vercel deployment.",
    rule: { kind: "event_count", typeIds: ["vercel.deployment.succeeded"], count: 100 },
  },
  {
    id: "vercel.deployments.streak_10",
    title: "10 Vercel deployments in a row",
    publicTitle: "10 Vercel deployments in a row",
    description: "Earned when StackDash records 10 successful Vercel deployments in a row, with no failed deployment between them.",
    rule: { kind: "event_streak", successTypeIds: ["vercel.deployment.succeeded"], failureTypeIds: ["vercel.deployment.failed"], count: 10 },
  },
  {
    id: "vercel.deployments.night_owl",
    title: "Night owl: a Vercel deployment between midnight and 5 am",
    publicTitle: "Night owl: a Vercel deployment between midnight and 5 am",
    description: "Earned when StackDash records a successful Vercel deployment between midnight and 5 am London time.",
    rule: { kind: "event_at_local_time", typeIds: ["vercel.deployment.succeeded"], fromHour: 0, toHour: 5 },
  },
  {
    id: "vercel.deployments.friday_ship",
    title: "Shipped on a Friday afternoon",
    publicTitle: "Shipped on a Friday afternoon",
    description: "Earned when StackDash records a successful Vercel deployment on a Friday between 4 pm and midnight London time.",
    rule: { kind: "event_at_local_time", typeIds: ["vercel.deployment.succeeded"], fromHour: 16, toHour: 24, weekdays: ["friday"] },
  },
  {
    id: "vercel.deployments.busy_day",
    title: "Busy day: 10 Vercel deployments in one day",
    publicTitle: "Busy day: 10 Vercel deployments in one day",
    description: "Earned when StackDash records 10 successful Vercel deployments on one London calendar day.",
    rule: { kind: "events_in_window", typeIds: ["vercel.deployment.succeeded"], count: 10, window: "day" },
  },
  {
    id: "vercel.deployments.weekly_rhythm",
    title: "Weekly rhythm: a Vercel deployment on 7 days in a row",
    publicTitle: "Weekly rhythm: a Vercel deployment on 7 days in a row",
    description: "Earned when StackDash records a successful Vercel deployment on each of 7 consecutive London calendar days.",
    rule: { kind: "consecutive_days", typeIds: ["vercel.deployment.succeeded"], days: 7 },
  },
];

/**
 * Charge categories that are charges and so are never negative. FOCUS `Credit` and `Adjustment`
 * rows can be negative, which a `verified_spend` metric cannot hold, so they only count toward
 * the net total.
 */
export const spendCategories = [
  { category: "Usage", metricKey: "vercel.spend.usage", label: "Vercel usage charges, month to date" },
  { category: "Purchase", metricKey: "vercel.spend.purchase", label: "Vercel purchases, month to date" },
  { category: "Tax", metricKey: "vercel.spend.tax", label: "Vercel tax, month to date" },
] as const satisfies readonly { category: BillingCharge["ChargeCategory"]; metricKey: string; label: string }[];

export const TOTAL_METRIC_KEY = "vercel.spend.total";
const BILLING_CURRENCY = "USD";

const HttpsUrlSchema = z.url({ protocol: /^https$/ });

/**
 * The Vercel scope stored with the grant by `exchangeCode`: a team, identified by its id, or a Hobby
 * account, which has no team and is identified by its user id instead.
 */
type VercelScope = Readonly<{ configurationId: string } & ({ teamId: string } | { teamId?: undefined; userId: string })>;

/**
 * Reads the scope back from the credential metadata. A team credential stored before #799 also
 * carries `userId`; it is not read, since the team id identifies the account.
 */
function readScope(credential: OAuthCredential): VercelScope {
  const configurationId = credential.metadata?.["configurationId"];
  const teamId = credential.metadata?.["teamId"];
  const userId = credential.metadata?.["userId"];
  if (configurationId !== undefined && teamId !== undefined) return { configurationId, teamId };
  if (configurationId !== undefined && userId !== undefined) return { configurationId, userId };
  // Only a reconnection rebuilds the metadata, so the runner should ask for one.
  throw new AuthRevokedError("Vercel credential is missing its installation metadata; reconnect Vercel");
}

/**
 * The metadata `readScope` reads: the installation, and the id of the account it covers. A team is
 * its `team_id`. A Hobby account (`team_id` null) is its user, from `userId`, which is undefined
 * when neither token response named one: that install is refused rather than stored with no
 * account to sync (#799).
 */
function installationMetadata(installationId: string, teamId: string | null, userId: string | undefined): Record<string, string> {
  if (teamId !== null) return { configurationId: installationId, teamId };
  if (userId === undefined) {
    throw new InvalidResponseError("Vercel named no team or user for the installation", { endpoint: TOKEN_URL });
  }
  return { configurationId: installationId, userId };
}

function authorization(credential: OAuthCredential): Record<string, string> {
  return { Authorization: `Bearer ${credential.accessToken.reveal()}` };
}

/** Team installs must send `teamId` on every call; a missing one is the usual cause of 403. */
function apiUrl(path: string, scope: VercelScope, params: Record<string, string> = {}): URL {
  const url = new URL(path, API_ORIGIN);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  if (scope.teamId !== undefined) url.searchParams.set("teamId", scope.teamId);
  return url;
}

/**
 * One request to the token endpoint: the code exchange, or a client credentials request. Vercel
 * refuses one with `{ "error": { "code", "message" } }` (Migrating to Short-Lived Access Tokens,
 * "Handle token request errors", checked 2026-12-02). The mapping is an allow list: only `400
 * invalid_grant` is about the grant itself, and only it becomes auth revoked and asks the user to
 * connect again. On a renewal it means the installation does not exist, is not this integration's,
 * or is disabled or removed, which Vercel says to treat as an uninstall; on the code exchange it
 * means the authorization code was refused (RFC 6749 section 5.2: used, expired, or sent with
 * another `redirect_uri`).
 *
 * Every other refusal (a `4xx` other than a rate limit), whatever its status and code, becomes one
 * invalid response that names the code when Vercel sent one, so the log says which setting to check
 * (`invalid_client` for the client secret, `unauthorized_client` for the **Access Tokens** setting).
 * That includes a `401` and a `403`, which `fetchJson` alone would call auth revoked and permission
 * missing: Vercel's `401` is only ever client authentication, it documents no `403` here, and the
 * request is authenticated with this instance's client secret, so either would otherwise take every
 * Vercel connection on the instance to needs attention, one renewal at a time.
 *
 * Vercel says not to retry `invalid_client` until the credentials are fixed. StackDash retries it
 * anyway, with the job's backoff and then hourly as a failed connection: there is no instance-wide
 * switch to stop on, the volume is one request per connection per hour, and retrying is what lets
 * every connection heal by itself once the corrected secret is deployed, without asking anyone to
 * reconnect. `fetchJson` maps a `429` (or a rate limited `403`) to a rate limit and a `5xx` to an
 * outage, both retried.
 */
async function requestToken<T>(ctx: OAuthContext, form: Readonly<Record<string, string>>, schema: z.ZodType<T>): Promise<T> {
  let refusal: Readonly<{ status: number; code: string | undefined }> | undefined;
  const capturingFetch: FetchLike = async (input, init) => {
    const response = await ctx.fetch(input, init);
    if (response.status >= 400 && response.status < 500) {
      refusal = { status: response.status, code: await readApiErrorCode(response.clone()) };
    }
    return response;
  };
  try {
    return await fetchJson(
      { ...ctx, fetch: capturingFetch },
      TOKEN_URL,
      { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) },
      schema,
    );
  } catch (error) {
    const refused = error instanceof AuthRevokedError || error instanceof PermissionMissingError || error instanceof InvalidResponseError;
    if (refusal === undefined || !refused) throw error;
    const options = { cause: error, status: refusal.status, endpoint: TOKEN_URL };
    if (refusal.status === 400 && refusal.code === "invalid_grant") {
      throw new AuthRevokedError("Vercel rejected the authorization grant (invalid_grant); connect Vercel again", options);
    }
    const reason = refusal.code === undefined ? `${refusal.status}` : `${refusal.status} ${refusal.code}`;
    throw new InvalidResponseError(`Vercel refused the token request (${reason})`, options);
  }
}

/**
 * A short-lived token for the installation `configurationId` (the code exchange's
 * `installation_id`), requested with the client credentials grant (Migrating to Short-Lived Access
 * Tokens, "Request a short-lived token", checked 2026-12-02). The client id and secret go in the
 * form body, as the code exchange sends them: Vercel takes them there or in HTTP Basic, never both.
 * No `scope`, which Vercel refuses: the token keeps the scopes the installation approved. Vercel
 * issues no refresh token; renewing is this same request again.
 */
async function installationToken(ctx: OAuthContext, configurationId: string): Promise<InstallationToken> {
  const token = await requestToken(
    ctx,
    {
      grant_type: "client_credentials",
      client_id: ctx.client.clientId,
      client_secret: ctx.client.clientSecret.reveal(),
      installation_id: configurationId,
    },
    InstallationTokenSchema,
  );
  if (token.token_type.toLowerCase() !== "bearer") {
    throw new InvalidResponseError("Vercel returned a token type other than Bearer", { endpoint: TOKEN_URL });
  }
  // A token for another installation would read another account's data into this connection.
  if (token.installation_id !== configurationId) {
    throw new InvalidResponseError("Vercel returned a token for a different installation", { endpoint: TOKEN_URL });
  }
  return token;
}

/** The credential for an installation token, keeping the grant's scopes and metadata. */
function installationCredential(
  ctx: OAuthContext,
  token: InstallationToken,
  grant: Pick<OAuthCredential, "scopes" | "metadata">,
): OAuthCredential {
  return {
    accessToken: new Secret(token.access_token),
    // From `expires_in`: Vercel says not to assume every token lasts exactly an hour.
    expiresAt: new Date(ctx.now().getTime() + token.expires_in * 1000),
    scopes: grant.scopes,
    tokenType: "Bearer",
    ...(grant.metadata === undefined ? {} : { metadata: grant.metadata }),
  };
}

/**
 * Billing charges arrive as JSONL (one JSON object per line). This wraps fetch so a successful
 * body is re-served as a JSON array of its lines, which lets `fetchJson` keep owning the timeout,
 * the status mapping, and the zod parse of every line. A malformed line makes the array invalid
 * JSON, so it surfaces as `invalid_response`. Error responses pass through untouched.
 */
function jsonLinesAsArray(fetch: FetchLike): FetchLike {
  return async (input, init) => {
    const response = await fetch(input, init);
    if (!response.ok) return response;
    const lines = (await response.text())
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    return new Response(`[${lines.join(",")}]`, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

const BILLING_ROLE_MESSAGE =
  "Vercel billing data needs a Pro or Enterprise team and an installer with an Owner, Member, Developer, Security, Billing, or Enterprise Viewer role";

function minorUnits(value: Decimal, endpoint: string): number {
  try {
    return toMinorUnits(value, BILLING_CURRENCY);
  } catch (error) {
    if (error instanceof InvalidDecimalError) {
      throw new InvalidResponseError(`${endpoint} returned an amount outside the storable range`, {
        cause: error,
        endpoint,
      });
    }
    throw error;
  }
}

const DAY_MS = 86_400_000;

/**
 * The month's first Vercel days on which a later sync reads the previous month once more for its
 * final total (`syncBilling`). As many as GitHub's grace for its previous month
 * (`PREVIOUS_MONTH_GRACE_DAYS` in src/lib/adapters/github/billing.ts), so both providers close a
 * month on one rule, and a sync that fails or does not run on one of those days leaves the
 * closing reading to the next.
 */
const PREVIOUS_MONTH_GRACE_DAYS = 3;

/**
 * Vercel's billing day. Every charge row covers one day from midnight in America/Los_Angeles, so
 * it starts at 07:00 or 08:00 UTC and lasts 23, 24, or 25 hours across a daylight saving change
 * (List FOCUS billing charges, `ChargePeriodStart`, checked 2026-12-01). A past day is stored under
 * its Los Angeles date: Los Angeles day D overlaps UTC day D for 16 or 17 of its hours (#707).
 */
const billingDayFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/** The Los Angeles date (`YYYY-MM-DD`) of an instant, and whether the instant is that date's midnight. */
function billingDateOf(at: Date): Readonly<{ date: string; midnight: boolean }> {
  const parts = billingDayFormat.formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)?.value ?? "";
  return {
    date: `${part("year")}-${part("month")}-${part("day")}`,
    midnight: part("hour") === "00" && part("minute") === "00" && part("second") === "00" && at.getUTCMilliseconds() === 0,
  };
}

function isoDate(atMs: number): string {
  return new Date(atMs).toISOString().slice(0, 10);
}

/** The billing date a row is for, or null when its charge period is not exactly one Vercel billing day. */
function billingDateOfCharge(charge: BillingCharge): string | null {
  const start = billingDateOf(charge.ChargePeriodStart);
  const end = billingDateOf(charge.ChargePeriodEnd);
  return start.midnight && end.midnight && end.date === isoDate(utcDayStartMs(start.date) + DAY_MS) ? start.date : null;
}

/**
 * A `404` from the billing charges endpoint, which Vercel documents as "the endpoint is not enabled
 * for this team, or no billing costs exist for it in the requested range": one response for both,
 * with no body schema or error code that tells them apart (List FOCUS billing charges and the
 * OpenAPI spec, checked 2026-12-02). `errorCode` is the body's `error.code` when it carries one,
 * read for the log line only, so live syncs can show whether the two cases differ in practice
 * (docs/providers/vercel.md, Unverified).
 */
type ChargesNotFound = Readonly<{ notFound: true; errorCode: string | undefined }>;

/** The `error.code` of a Vercel error body, or undefined when the body is not JSON or carries none. */
async function readApiErrorCode(response: Response): Promise<string | undefined> {
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const parsed = ApiErrorSchema.safeParse(body);
  return parsed.success ? parsed.data.error.code : undefined;
}

/**
 * One billing read over `[from, to)`, its JSONL lines parsed by `fetchJson` like any JSON body. A
 * `404` is returned rather than thrown: what it means depends on what the other request answered.
 */
async function readCharges(
  scope: VercelScope,
  input: SyncInput,
  ctx: OAuthContext,
  from: Date,
  to: Date,
): Promise<BillingCharge[] | ChargesNotFound> {
  const url = apiUrl(CHARGES_PATH, scope, { from: from.toISOString(), to: to.toISOString() });
  let errorCode: string | undefined;
  const capturingFetch: FetchLike = async (request, init) => {
    const response = await ctx.fetch(request, init);
    if (response.status === 404) errorCode = await readApiErrorCode(response.clone());
    return response;
  };
  try {
    return await fetchJson({ ...ctx, fetch: jsonLinesAsArray(capturingFetch) }, url, { headers: authorization(input.credential) }, BillingChargesSchema);
  } catch (error) {
    if (error instanceof InvalidResponseError && error.status === 404) return { notFound: true, errorCode };
    throw error;
  }
}

/** The USD rows; anything else is never summed as dollars (the schema enum is USD only). */
function usdCharges(charges: readonly BillingCharge[], ctx: OAuthContext): BillingCharge[] {
  const usd = charges.filter((charge) => charge.BillingCurrency === BILLING_CURRENCY);
  if (usd.length < charges.length) {
    ctx.logger.warn("vercel.billing.non_usd_rows_skipped", { count: charges.length - usd.length });
  }
  return usd;
}

type ChargesByCategory = Map<BillingCharge["ChargeCategory"], Decimal[]>;

/** The rows of each billing date, and the date spans of rows that are not one billing day. */
type BillingDays = Readonly<{
  byDate: Map<string, ChargesByCategory>;
  irregular: { first: string; last: string }[];
}>;

/**
 * Files the rows of one response by billing date, keeping only the dates in `[fromDate, toDate)`
 * that response is read for, so a row two responses both return is counted once. A row that is
 * not exactly one billing day keeps the dates its period touches, which are then left out.
 */
function fileByDate(days: BillingDays, charges: readonly BillingCharge[], fromDate: string, toDate: string): void {
  for (const charge of charges) {
    const date = billingDateOfCharge(charge);
    if (date === null) {
      const first = billingDateOf(charge.ChargePeriodStart).date;
      const last =
        charge.ChargePeriodEnd > charge.ChargePeriodStart ? billingDateOf(new Date(charge.ChargePeriodEnd.getTime() - 1)).date : first;
      if (first < toDate && last >= fromDate) days.irregular.push({ first, last });
      continue;
    }
    if (date < fromDate || date >= toDate) continue;
    let byCategory = days.byDate.get(date);
    if (byCategory === undefined) {
      byCategory = new Map();
      days.byDate.set(date, byCategory);
    }
    const amounts = byCategory.get(charge.ChargeCategory);
    if (amounts === undefined) byCategory.set(charge.ChargeCategory, [charge.BilledCost]);
    else amounts.push(charge.BilledCost);
  }
}

type BillingBase = Readonly<{
  externalAccountId: string;
  retrievedAt: Date;
  provenance: Readonly<{ source: "provider_api"; endpoint: string }>;
  currency: typeof BILLING_CURRENCY;
  kind: "verified_spend";
}>;

/** How a month's totals are stated: its period, and for a finished month the day it is stored on. */
type MonthReading = BillingBase & Readonly<{ timeframe: Readonly<{ type: "period"; start: Date; end: Date }>; forDate?: string }>;

/**
 * One daily amount of the net total for each billing date in `[fromDate, toDate)`, summed exactly
 * and rounded once as the month is. A date with no rows is 0, as an empty month is. Only the total:
 * the usage, purchase, and tax parts are breakdowns of the total the batch reports live, which
 * never get daily amounts (docs/adapters.md, "Past days on the first sync"). A date is left out,
 * logged, and never fails the first sync when one of its rows is not one billing day, or a charge
 * category or the net sums below zero: the month's rules would fail every retry of a first sync.
 */
function dailyTotals(days: BillingDays, fromDate: string, toDate: string, base: BillingBase, ctx: OAuthContext): AdapterMetric[] {
  const { endpoint } = base.provenance;
  const leftOut: Record<"nonDaily" | "negativeCategory" | "negativeTotal", string[]> = { nonDaily: [], negativeCategory: [], negativeTotal: [] };
  const metrics: AdapterMetric[] = [];
  for (let startMs = utcDayStartMs(fromDate); startMs < utcDayStartMs(toDate); startMs += DAY_MS) {
    const date = isoDate(startMs);
    if (days.irregular.some(({ first, last }) => first <= date && date <= last)) {
      leftOut.nonDaily.push(date);
      continue;
    }
    const byCategory = days.byDate.get(date);
    const sumOf = (category: BillingCharge["ChargeCategory"]) => addDecimals(byCategory?.get(category) ?? []);
    if (spendCategories.some(({ category }) => minorUnits(sumOf(category), endpoint) < 0)) {
      leftOut.negativeCategory.push(date);
      continue;
    }
    const amountMinor = minorUnits(addDecimals(chargeCategories.map(sumOf)), endpoint);
    if (amountMinor < 0) {
      leftOut.negativeTotal.push(date);
      continue;
    }
    metrics.push({
      ...base,
      metricKey: TOTAL_METRIC_KEY,
      label: "Vercel billed spend for one day",
      amountMinor,
      forDate: date,
      timeframe: { type: "period", start: new Date(startMs), end: new Date(startMs + DAY_MS) },
    });
  }
  if (leftOut.nonDaily.length > 0) {
    ctx.logger.warn("vercel.billing.non_daily_rows", { rows: days.irregular.length, dates: leftOut.nonDaily });
  }
  if (leftOut.negativeCategory.length > 0) {
    ctx.logger.warn("vercel.billing.negative_daily_category", { dates: leftOut.negativeCategory });
  }
  if (leftOut.negativeTotal.length > 0) {
    ctx.logger.warn("vercel.billing.negative_daily_total", { dates: leftOut.negativeTotal });
  }
  return metrics;
}

/**
 * Spend per charge category plus the net total of every category, over the rows of one month (the
 * caller keeps those whose billing day starts in it), stated as `reading` says: the month to date,
 * or the previous month's final total. Each is summed exactly and rounded once, half to even
 * (src/lib/money.ts). A category below zero is an invalid response. When credits exceed charges
 * the net total is left out and logged, because a spend metric cannot be negative.
 */
function monthTotals(charges: readonly BillingCharge[], reading: MonthReading, ctx: OAuthContext): AdapterMetric[] {
  const { endpoint } = reading.provenance;
  const byCategory: ChargesByCategory = new Map(chargeCategories.map((category) => [category, []]));
  for (const charge of charges) byCategory.get(charge.ChargeCategory)?.push(charge.BilledCost);
  const sumOf = (category: BillingCharge["ChargeCategory"]): Decimal => addDecimals(byCategory.get(category) ?? []);

  const metrics: AdapterMetric[] = spendCategories.map(({ category, metricKey, label }) => {
    const amountMinor = minorUnits(sumOf(category), endpoint);
    if (amountMinor < 0) {
      throw new InvalidResponseError(`${endpoint} returned a negative ${category} total`, { endpoint });
    }
    return { ...reading, metricKey, label, amountMinor };
  });

  const totalMinor = minorUnits(addDecimals(chargeCategories.map(sumOf)), endpoint);
  if (totalMinor < 0) {
    ctx.logger.warn("vercel.billing.negative_total", {
      amountMinor: totalMinor,
      from: reading.timeframe.start.toISOString(),
      to: reading.timeframe.end.toISOString(),
    });
    return metrics;
  }
  metrics.push({ ...reading, metricKey: TOTAL_METRIC_KEY, label: "Vercel billed spend, month to date", amountMinor: totalMinor });
  return metrics;
}

/**
 * A billing read beside the month's: its range, and the log events for a refusal, an invalid
 * response, and, for a read later syncs repeat, a failure a retry can clear (`unavailable`).
 */
type ReadBesideMonth = Readonly<{ from: Date; to: Date; refused: string; invalidResponse: string; unavailable?: string }>;

/**
 * One billing read beside the month's: the days before the month on an account's first sync, or
 * the previous month once more after its last Vercel day ended (`previousMonthTotals`). Null when
 * Vercel refuses it, answers with something a retry cannot change, or, for a read the next sync
 * makes again, fails in a way a retry can clear: that leaves out what it would state and keeps the
 * month that was read. A `404` is whatever `read` makes of it, against what the month request
 * answered.
 */
async function readBesideMonth<T>(ctx: OAuthContext, log: ReadBesideMonth, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof PermissionMissingError) {
      ctx.logger.warn(log.refused, { status: error.status });
      return null;
    }
    // Any other invalid response (a 400 or 410, a row the schema rejects, a charge category below
    // zero) would fail every retry, and with it the deployments and the month.
    if (error instanceof InvalidResponseError) {
      ctx.logger.error(log.invalidResponse, {
        status: error.status,
        from: log.from.toISOString(),
        to: log.to.toISOString(),
      });
      return null;
    }
    // A retry can clear a rate limit, an outage, or a timeout. A read the next sync makes again
    // (`log.unavailable`) leaves it to that sync and keeps what this one read. A read made once,
    // the days before the month, fails the sync, so it is retried with that read. A revoked token
    // fails every request, so it always fails the sync.
    if (
      log.unavailable !== undefined &&
      (error instanceof RateLimitedError || error instanceof ProviderUnavailableError || error instanceof AdapterTimeoutError)
    ) {
      ctx.logger.warn(log.unavailable, {
        status: error.status,
        code: error.code,
        from: log.from.toISOString(),
        to: log.to.toISOString(),
      });
      return null;
    }
    throw error;
  }
}

/**
 * The previous month's final total (#731): its spend per charge category and net total, read once
 * more and stated as finished months on the month's last day (docs/adapters.md, "Past days on the
 * first sync"). Each replaces the row of that day: the month to date the month's last sync read
 * before 00:00 UTC on the 1st, while the month's last Vercel day runs until 07:00 or 08:00 UTC, or
 * the net total's daily amount a first sync stated. Read once that day has ended, the month's
 * stored total holds all of it. A `404` reads as a month of no costs only when the month request
 * answered 200, which shows the endpoint is enabled for the team; otherwise nothing is stated, and
 * the month keeps the total its last sync read. So does a rate limit, an outage, or a timeout: the
 * next sync in the month's first Vercel days reads the month again.
 */
async function previousMonthTotals(
  scope: VercelScope,
  input: SyncInput,
  ctx: OAuthContext,
  monthStart: Date,
  base: BillingBase,
  monthAnswered: boolean,
): Promise<AdapterMetric[]> {
  const from = new Date(Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() - 1, 1));
  const reading: MonthReading = {
    ...base,
    timeframe: { type: "period", start: from, end: monthStart },
    forDate: isoDate(monthStart.getTime() - DAY_MS),
  };
  const log = {
    from,
    to: monthStart,
    refused: "vercel.billing.previous_month_refused",
    invalidResponse: "vercel.billing.previous_month_invalid_response",
    unavailable: "vercel.billing.previous_month_unavailable",
  };
  const totals = await readBesideMonth(ctx, log, async () => {
    const charges = await readCharges(scope, input, ctx, from, monthStart);
    // Read by overlap, the range would also return the billing day that runs into the month's 1st.
    if (Array.isArray(charges)) return monthTotals(usdCharges(charges, ctx).filter((charge) => charge.ChargePeriodStart >= from), reading, ctx);
    if (monthAnswered) return monthTotals([], reading, ctx);
    ctx.logger.warn("vercel.billing.previous_month_not_found", {
      status: 404,
      errorCode: charges.errorCode,
      from: from.toISOString(),
      to: monthStart.toISOString(),
    });
    return [];
  });
  return totals ?? [];
}

/**
 * Month-to-date billed spend per charge category plus a net total. The window is the current UTC
 * calendar month up to the end of today: the integration scopes expose no billing cycle anchor,
 * and one month stays well inside the endpoint's one year maximum range.
 * On an account's first sync (`input.backfillFrom`) it also states a daily amount of the net
 * total for each day from `backfillFrom` to yesterday: this month's from the same response, the
 * days before it from one more request (#707).
 * A later sync on one of the month's first PREVIOUS_MONTH_GRACE_DAYS Vercel days, once the previous
 * month's last Vercel day has ended, also states that month's final total from one more request (#731).
 * Returns a `PermissionMissingError` instead of metrics when the plan or role has no billing
 * access, so deployments still sync and the gap reaches `SyncResult.partialErrors`.
 */
async function syncBilling(
  scope: VercelScope,
  input: SyncInput,
  ctx: OAuthContext,
): Promise<AdapterMetric[] | PermissionMissingError> {
  const endpoint = `${API_ORIGIN}${CHARGES_PATH}`;
  if (scope.teamId === undefined) {
    // The billing scope is Pro and Enterprise only, and those are teams. Whether a Hobby install
    // always has a null team id is unverified (docs/providers/vercel.md, Unverified).
    return new PermissionMissingError(`${BILLING_ROLE_MESSAGE}; this is a Hobby account`, ["billing:read"], {
      endpoint,
    });
  }

  // One clock read for every reading, so each past day falls before the day its live reading is
  // stored on even when the requests cross 00:00 UTC.
  const now = ctx.now();
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));

  let month: BillingCharge[] | ChargesNotFound;
  try {
    month = await readCharges(scope, input, ctx, from, to);
  } catch (error) {
    // Hobby plans and installers outside the billing roles get 403 here.
    if (error instanceof PermissionMissingError) {
      return new PermissionMissingError(BILLING_ROLE_MESSAGE, ["billing:read"], {
        cause: error,
        ...(error.status === undefined ? {} : { status: error.status }),
        endpoint,
      });
    }
    throw error;
  }

  // A `404` cannot say whether the endpoint is not enabled for the team or no costs exist in the
  // month so far (ChargesNotFound). StackDash chooses to read it as no costs, a month to date of 0,
  // because failing the sync would drop the deployments too (#729). A team whose endpoint is not
  // enabled therefore reads as 0 as well, with no partial error: that is unverified
  // (docs/providers/vercel.md, Unverified), so it is logged on every sync that gets it.
  const monthAnswered = Array.isArray(month);
  let charges: BillingCharge[] = [];
  if (Array.isArray(month)) {
    charges = usdCharges(month, ctx);
  } else {
    ctx.logger.warn("vercel.billing.month_not_found", {
      status: 404,
      errorCode: month.errorCode,
      from: from.toISOString(),
      to: to.toISOString(),
    });
  }

  // A row belongs to the month when its billing day starts in it. The previous month's last
  // billing day runs into the 1st until 07:00 or 08:00 UTC, when Los Angeles reaches the 1st, and
  // is that month's: once it has ended, a later sync counts it in that month's final total and a
  // first sync states it as that month's daily amount (#731), so this month never counts it.
  const monthCharges = charges.filter((charge) => charge.ChargePeriodStart >= from);
  const base: BillingBase = {
    externalAccountId: input.externalAccountId,
    retrievedAt: now,
    provenance: { source: "provider_api", endpoint },
    currency: BILLING_CURRENCY,
    kind: "verified_spend",
  };
  const metrics = monthTotals(monthCharges, { ...base, timeframe: { type: "period", start: from, end: to } }, ctx);

  const monthDate = isoDate(from.getTime());
  // Los Angeles reaches the month's 1st, which ends the previous month's last billing day, at
  // 07:00 or 08:00 UTC on the 1st.
  const billingToday = billingDateOf(now).date;
  if (input.backfillFrom === undefined) {
    // Every later sync of the month's first Vercel days states the previous month's final total
    // again, in place of the one before it, so what Vercel adds to that month by then is counted.
    const lastGraceDate = isoDate(from.getTime() + (PREVIOUS_MONTH_GRACE_DAYS - 1) * DAY_MS);
    if (billingToday >= monthDate && billingToday <= lastGraceDate) {
      metrics.push(...(await previousMonthTotals(scope, input, ctx, from, base, monthAnswered)));
    }
    return metrics;
  }
  // Credits exceeded charges, so the total is left out (`monthTotals`), and with it every past
  // day: a daily amount needs its key's live reading in the batch.
  if (!metrics.some((metric) => metric.metricKey === TOTAL_METRIC_KEY)) return metrics;

  const backfillStart = new Date(utcDayStartMs(input.backfillFrom));
  const earlierLog = {
    from: backfillStart,
    to: from,
    refused: "vercel.billing.backfill_refused",
    invalidResponse: "vercel.billing.backfill_invalid_response",
  };
  const earlier =
    backfillStart < from ? await readBesideMonth(ctx, earlierLog, () => readCharges(scope, input, ctx, backfillStart, from)) : undefined;
  // A past day is stored once and never corrected, so a `404` reads as days of 0 only when the
  // other request answered 200: that answer shows the endpoint is enabled for the team, which
  // leaves "no costs" as the only meaning of the `404`. With the month a `404`, the past days
  // need the request for the days before it to answer 200; otherwise, or when no earlier request was
  // needed because every past day is in this month, no past day is stated.
  if (!monthAnswered && !Array.isArray(earlier)) {
    if (earlier !== null && earlier !== undefined) {
      ctx.logger.warn("vercel.billing.backfill_not_found", {
        status: 404,
        errorCode: earlier.errorCode,
        from: backfillStart.toISOString(),
        to: from.toISOString(),
      });
    }
    return metrics;
  }

  const today = isoDate(now.getTime());
  const days: BillingDays = { byDate: new Map(), irregular: [] };
  const pastMonthFrom = input.backfillFrom > monthDate ? input.backfillFrom : monthDate;
  fileByDate(days, monthCharges, pastMonthFrom, today);
  let pastFrom = input.backfillFrom;
  if (earlier === null) pastFrom = pastMonthFrom;
  else if (Array.isArray(earlier)) fileByDate(days, usdCharges(earlier, ctx), input.backfillFrom, monthDate);
  // Otherwise either no earlier request was needed (nothing to file), or the earlier range answered
  // 404 after the month request answered 200 for the same team, so the endpoint is enabled: every
  // earlier day is 0.
  // The most recent past day can still be running when it is read, and is never read again. A day
  // of this month is in the month to date, so the first live reading's own amount absorbs the rest
  // of it. The previous month's last day is not, so until it ends it is left out: the windows that
  // hold it show no comparison, never a smaller amount, until a later sync states that month's
  // final total on it (#731).
  let pastTo = today;
  if (billingToday < monthDate) {
    pastTo = billingToday;
    if (pastFrom <= billingToday) ctx.logger.warn("vercel.billing.past_day_unfinished", { date: billingToday });
  }
  metrics.push(...dailyTotals(days, pastFrom, pastTo, base, ctx));
  return metrics;
}

function environmentLabel(target: string | null | undefined): string {
  if (target === "production") return "Production";
  if (target === "staging") return "Staging";
  return "Preview";
}

/**
 * A finished deployment as both read paths describe it: the deployments list (`deploymentEvent`)
 * and a webhook delivery (`parseWebhook`). One builder, so a deployment pushed by webhook and then
 * polled shares its type, title, severity, attributes, and dedupe key and is stored once.
 */
type FinishedDeployment = Readonly<{
  uid: string;
  name: string;
  readyState: "READY" | "ERROR";
  target: string | null | undefined;
  occurredAt: Date;
  errorCode: string | null | undefined;
  inspectorUrl: string | null | undefined;
}>;

function finishedDeploymentEvent(deployment: FinishedDeployment, externalAccountId: string): ActivityEvent {
  const { readyState } = deployment;
  const succeeded = readyState === "READY";
  const production = deployment.target === "production";
  // Vercel names `production`, `staging`, or no target for a preview (docs/providers/vercel.md,
  // "Deployments"). Only those names are stored as the target, so a name Vercel adds later or a team
  // chooses never travels as free text; any other value is left out rather than failing the batch.
  const target = deployment.target === "production" || deployment.target === "staging" ? deployment.target : undefined;
  const event: ActivityEvent = {
    typeId: succeeded ? "vercel.deployment.succeeded" : "vercel.deployment.failed",
    occurredAt: deployment.occurredAt,
    severity: succeeded ? "success" : production ? "critical" : "warning",
    title: `${environmentLabel(deployment.target)} deployment of ${deployment.name} ${succeeded ? "succeeded" : "failed"}`,
    externalAccountId,
    // Stable across re-polls and webhook deliveries: one event per deployment and final state.
    dedupeKey: `${deployment.uid}:${readyState}`,
    // What the boards count by (#155): every target but production is a preview, staging included,
    // and the target itself keeps staging apart.
    attributes: { environment: production ? "production" : "preview", ...(target === undefined ? {} : { target }) },
  };
  const errorCode = deployment.errorCode?.trim();
  if (!succeeded && errorCode !== undefined && errorCode.length > 0) {
    event.body = `Error code: ${errorCode}`;
  }
  const link = HttpsUrlSchema.safeParse(deployment.inspectorUrl);
  if (link.success) event.url = link.data;
  return event;
}

/** Only finished deployments become events; personal creator fields never reach here. */
export function deploymentEvent(deployment: Deployment, externalAccountId: string): ActivityEvent | undefined {
  const { readyState } = deployment;
  if (readyState !== "READY" && readyState !== "ERROR") return undefined;
  return finishedDeploymentEvent(
    {
      uid: deployment.uid,
      name: deployment.name,
      readyState,
      target: deployment.target,
      occurredAt: new Date(deployment.ready ?? deployment.created),
      errorCode: deployment.errorCode,
      inspectorUrl: deployment.inspectorUrl,
    },
    externalAccountId,
  );
}

/**
 * Where the deployment read goes on from. The cursor is the latest deployment `created` seen, in
 * Unix milliseconds. While a read from an account's backfill start that stopped at the page cap
 * catches up (#724), it is JSON instead, with the same time as `latest` and the deployments still
 * to read: from 00:00 UTC on `backfill.from` until `backfill.until`, the `pagination.next` the read
 * stopped at.
 */
const BackfillCursorSchema = z.strictObject({
  v: z.literal(2),
  latest: z.int().nonnegative(),
  backfill: z.strictObject({ from: z.iso.date(), until: z.int().nonnegative() }),
});
type DeploymentsCursor = Readonly<{ latest: number; backfill?: Readonly<{ from: string; until: number }> | undefined }>;

function parseCursor(cursor: string | undefined, ctx: OAuthContext): DeploymentsCursor | undefined {
  if (cursor === undefined) return undefined;
  if (/^\d+$/.test(cursor) && Number.isSafeInteger(Number(cursor))) return { latest: Number(cursor) };
  let json: unknown;
  try {
    json = JSON.parse(cursor);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const parsed = BackfillCursorSchema.safeParse(json);
  if (parsed.success) return parsed.data;
  ctx.logger.warn("vercel.deployments.cursor_ignored", { reason: "not a millisecond timestamp or a backfill position" });
  return undefined;
}

type DeploymentRead = Readonly<{
  latestCreated: number | undefined;
  // The `until` the next page would have been read with when the pages ran out first; undefined
  // when the read reached `since`.
  stoppedAt: number | undefined;
  pages: number;
}>;

/** Deployments created from `since`, and before `until` when set, newest first, into `events`. */
async function readDeployments(
  scope: VercelScope,
  input: SyncInput,
  ctx: OAuthContext,
  range: Readonly<{ since: number; until?: number | undefined }>,
  maxPages: number,
  events: Map<string, ActivityEvent>,
): Promise<DeploymentRead> {
  let latestCreated: number | undefined;
  let until = range.until;
  for (let page = 1; page <= maxPages; page += 1) {
    const params: Record<string, string> = { since: String(range.since), limit: String(DEPLOYMENT_PAGE_LIMIT) };
    // Passing `pagination.next` as `until` is inferred from the field descriptions
    // (docs/providers/vercel.md, Unverified).
    if (until !== undefined) params["until"] = String(until);
    const body = await fetchJson(
      ctx,
      apiUrl(DEPLOYMENTS_PATH, scope, params),
      { headers: authorization(input.credential) },
      DeploymentsPageSchema,
    );

    for (const deployment of body.deployments) {
      latestCreated = Math.max(latestCreated ?? deployment.created, deployment.created);
      const event = deploymentEvent(deployment, input.externalAccountId);
      if (event !== undefined) events.set(event.dedupeKey, event);
    }

    const next = body.pagination.next;
    if (next === null || next === undefined || body.deployments.length === 0) return { latestCreated, stoppedAt: undefined, pages: page };
    until = next;
  }
  ctx.logger.warn("vercel.deployments.page_cap_reached", { pages: MAX_DEPLOYMENT_PAGES });
  return { latestCreated, stoppedAt: until, pages: maxPages };
}

type DeploymentsSync = Readonly<{ events: ActivityEvent[]; cursor: string | undefined; coveredFrom: string | undefined }>;

/**
 * At most MAX_DEPLOYMENT_PAGES pages per sync, newest first. An account's first sync, or one whose
 * cursor came back unreadable, reads from its backfill start (#724), and its events are covered
 * from that day once the read reaches it. A read that stops at the page cap keeps where it stopped
 * in the cursor: each later sync reads the deployments since its cursor first, so new ones are not
 * held back, then goes on with the backfill in the pages left.
 */
async function syncDeployments(scope: VercelScope, input: SyncInput, ctx: OAuthContext): Promise<DeploymentsSync> {
  const previous = parseCursor(input.cursor, ctx);
  const events = new Map<string, ActivityEvent>();
  const done = (latest: number | undefined, backfill: DeploymentsCursor["backfill"], coveredFrom?: string): DeploymentsSync => ({
    events: [...events.values()],
    cursor: latest === undefined ? undefined : backfill === undefined ? String(latest) : JSON.stringify({ v: 2, latest, backfill }),
    coveredFrom,
  });

  if (previous === undefined) {
    const from = eventsBackfillFrom(input.backfillFrom, ctx.now());
    const read = await readDeployments(scope, input, ctx, { since: utcDayStartMs(from) }, MAX_DEPLOYMENT_PAGES, events);
    return read.stoppedAt === undefined
      ? done(read.latestCreated, undefined, from)
      : done(read.latestCreated, { from, until: read.stoppedAt });
  }

  const since = Math.max(0, previous.latest - DEPLOYMENT_OVERLAP_MS);
  const forward = await readDeployments(scope, input, ctx, { since }, MAX_DEPLOYMENT_PAGES, events);
  const latest = Math.max(previous.latest, forward.latestCreated ?? previous.latest);
  const { backfill } = previous;
  if (backfill === undefined) return done(latest, undefined);
  // New deployments filled every page: the backfill goes on from where they stopped instead, so
  // none between there and the cursor is skipped.
  if (forward.stoppedAt !== undefined) return done(latest, { from: backfill.from, until: forward.stoppedAt });
  const pagesLeft = MAX_DEPLOYMENT_PAGES - forward.pages;
  if (pagesLeft === 0) return done(latest, backfill);
  const rest = await readDeployments(scope, input, ctx, { since: utcDayStartMs(backfill.from), until: backfill.until }, pagesLeft, events);
  return rest.stoppedAt === undefined
    ? done(latest, undefined, backfill.from)
    : done(latest, { from: backfill.from, until: rest.stoppedAt });
}

/* Webhook -------------------------------------------------------------------------------------- */

export const VERCEL_SIGNATURE_HEADER = "x-vercel-signature";
// Vercel documents no signature tolerance, but it retries a failed delivery with backoff for up to
// 24 hours and then discards it (docs/providers/vercel.md, "Webhooks"). One hour more absorbs a
// last retry's own delay and clock skew; nothing older is a delivery Vercel would still send.
export const VERCEL_WEBHOOK_TOLERANCE_SECONDS = 25 * 60 * 60;

// The events StackDash maps. `deployment.ready` fires only for an integration that registers
// checks, which StackDash does not; `deployment.created` and `deployment.canceled` are states the
// sync never shows; project events are ignored because a Vercel account in StackDash is a team or
// a personal account, never a project (#422, plan step 5).
const WEBHOOK_SUBSCRIPTIONS = [...deploymentWebhookTypes, UNINSTALL_WEBHOOK_TYPE] as const;
const mappedWebhookTypes: ReadonlySet<string> = new Set(WEBHOOK_SUBSCRIPTIONS);
const WebhookTypeSchema = z.object({ type: z.string() });

/** The decoded JSON body, or undefined when it is not JSON. Only read once the signature matches. */
function readJsonBody(rawBody: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(rawBody));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

/**
 * The signature first, over the raw bytes and in constant time; then the envelope, which carries
 * the delivery id and the timestamp inside the signed body (see the header comment for what that
 * means for replay).
 */
function verifyWebhook({ headers, rawBody }: WebhookRequest, secret: Secret, now: Date): WebhookVerification {
  const signature = headers.get(VERCEL_SIGNATURE_HEADER);
  if (!signature) return { ok: false, reason: "missing_signature" };
  if (!safeEqual(signature, hmacHex("sha1", secret, rawBody))) return { ok: false, reason: "bad_signature" };
  const envelope = WebhookEnvelopeSchema.safeParse(readJsonBody(rawBody));
  if (!envelope.success) return { ok: false, reason: "malformed" };
  if (!isFresh(envelope.data.createdAt / 1000, now, VERCEL_WEBHOOK_TOLERANCE_SECONDS)) return { ok: false, reason: "stale" };
  return { ok: true, deliveryId: envelope.data.id };
}

/**
 * Maps a verified delivery. A deployment goes through the sync's own builder, dated to when Vercel
 * generated the event. A delivery carries no error code, so a failed deployment pushed first is
 * stored without the "Error code" line; the next poll that reads the deployment's `errorCode`
 * fills it in, since a stored event gains a body it lacks and nothing else (#499).
 */
function parseWebhook({ rawBody }: WebhookRequest, ctx: AdapterContext): WebhookOutcome {
  const raw = readJsonBody(rawBody);
  const typed = WebhookTypeSchema.safeParse(raw);
  if (!typed.success) return { kind: "ignored", reason: "not a Vercel webhook delivery" };
  const { type } = typed.data;
  if (!mappedWebhookTypes.has(type)) return { kind: "ignored", reason: "event type is not on the timeline" };
  const parsed = WebhookDeliverySchema.safeParse(raw);
  // The team, or the user for a Hobby account: the external account `sync` reads.
  const externalAccountId = parsed.success ? (parsed.data.payload.team?.id ?? parsed.data.payload.user?.id) : undefined;
  if (!parsed.success || externalAccountId === undefined) {
    // A subscribed event StackDash cannot read means Vercel changed the payload: every such
    // delivery is acknowledged and dropped, so say so. `type` is one of the subscribed names and
    // quotes nothing else from the body.
    ctx.logger.warn("vercel.webhook.unreadable", { type });
    return { kind: "ignored", reason: "not a delivery Vercel maps" };
  }
  const delivery = parsed.data;
  const occurredAt = new Date(delivery.createdAt);
  if (delivery.type === UNINSTALL_WEBHOOK_TYPE) return { kind: "uninstalled", externalAccountId, occurredAt };
  const { deployment, links, target } = delivery.payload;
  const event = finishedDeploymentEvent(
    {
      uid: deployment.id,
      name: deployment.name,
      readyState: delivery.type === "deployment.succeeded" ? "READY" : "ERROR",
      target,
      occurredAt,
      errorCode: undefined,
      inspectorUrl: links?.deployment,
    },
    externalAccountId,
  );
  return { kind: "events", externalAccountId, events: [event] };
}

export const vercelAdapter: ProviderAdapter = {
  id: "vercel",
  displayName: PROVIDER_NAMES.vercel,
  spendCurrency: BILLING_CURRENCY,
  capabilities: {
    oauth: true,
    polling: true,
    usage: false,
    spending: true,
    allowance: false,
    credits: false,
    revenue: false,
    events: true,
  },
  permissions: [
    {
      scope: "billing:read",
      access: "read",
      description:
        "Usage and cost charges for the whole team, every project included. Pro and Enterprise teams only.",
    },
    {
      scope: "deployment:read",
      access: "read",
      description:
        "Deployments, which on Vercel also includes build logs, file lists, and the file structure of each deployment. Build logs can contain secrets. StackDash only lists deployments.",
    },
    {
      scope: "team:read",
      access: "read",
      description:
        "Team name. Also allows reading the team's plan and listing its members; StackDash reads only the team name and slug.",
    },
  ],
  dataCollected: [
    "Month-to-date billed spend by charge category (Pro and Enterprise teams)",
    "Deployment outcomes (succeeded or failed) with project name and environment",
  ],
  eventTypes,
  achievements,
  oauth: {
    authorizeUrl: "https://vercel.com/integrations/{slug}/new",
    tokenUrl: TOKEN_URL,
    // Integration scopes are set in the Integrations Console, not sent with the install URL.
    scopes,
    pkce: false,
    clientIdEnv: "VERCEL_CLIENT_ID",
    clientSecretEnv: "VERCEL_CLIENT_SECRET",
    extraEnv: { [SLUG_EXTRA_KEY]: "VERCEL_INTEGRATION_SLUG" },
  },
  pollIntervalSeconds: 3600,
  // App-level: the integration has one Webhook URL for every installation, signed with the client
  // secret the OAuth exchange already uses, so no new setting is needed.
  webhooks: {
    registration: { kind: "app", secretEnv: "VERCEL_CLIENT_SECRET" },
    subscriptions: WEBHOOK_SUBSCRIPTIONS,
    verify: verifyWebhook,
    parse: parseWebhook,
  },

  buildAuthorizeUrl({ client, state }) {
    const slug = client.extra[SLUG_EXTRA_KEY]?.reveal().trim();
    if (slug === undefined || slug.length === 0 || slug.length > MAX_SLUG_LENGTH) {
      throw new TypeError("VERCEL_INTEGRATION_SLUG must be set to the integration's URL slug");
    }
    // The Redirect URL is fixed in the Integrations Console, so it is not a parameter here.
    const url = new URL(`https://vercel.com/integrations/${encodeURIComponent(slug)}/new`);
    url.searchParams.set("state", state);
    return url;
  },

  async exchangeCode(input, ctx) {
    const token = await requestToken(
      ctx,
      {
        client_id: ctx.client.clientId,
        client_secret: ctx.client.clientSecret.reveal(),
        code: input.code,
        redirect_uri: input.redirectUri,
      },
      TokenResponseSchema,
    );

    if (token.token_type.toLowerCase() !== "bearer") {
      throw new InvalidResponseError("Vercel returned a token type other than Bearer", { endpoint: TOKEN_URL });
    }
    // Callback parameters are untrusted: they must agree with the token response, which wins.
    const callbackConfigurationId = input.callbackParams["configurationId"];
    if (callbackConfigurationId !== undefined && callbackConfigurationId !== token.installation_id) {
      throw new InvalidResponseError("Vercel callback configurationId does not match the installation", {
        endpoint: TOKEN_URL,
      });
    }
    if ((input.callbackParams["teamId"] ?? null) !== token.team_id) {
      throw new InvalidResponseError("Vercel callback teamId does not match the installation", {
        endpoint: TOKEN_URL,
      });
    }

    // The token response lists no scopes, so the grant is recorded as the scopes the adapter
    // requests. An integration still registered with `project` grants that too; StackDash never
    // uses it.
    if (token.expires_in === undefined) {
      // A long-lived token, from an integration created before Vercel issued short-lived ones:
      // stored as it is, with no `expiresAt`, so it is never renewed. A Hobby install whose code
      // exchange has no `user_id` is refused here by `installationMetadata`, with no client
      // credentials request made only to read the id: an integration on long-lived tokens is not
      // guaranteed that grant, and Vercel answers one without the Access Tokens setting with
      // `400 unauthorized_client` (Migrating to Short-Lived Access Tokens, checked 2026-12-02).
      return {
        accessToken: new Secret(token.access_token),
        tokenType: "Bearer",
        scopes: [...scopes],
        metadata: installationMetadata(token.installation_id, token.team_id, token.user_id),
      };
    }
    // Vercel says not to use the token the code exchange returns, "including your first call after
    // installation", but to request one with the client credentials grant (Building Integrations
    // with Vercel REST API, "Use short-lived access tokens", checked 2026-12-02). Its response also
    // names the user, for a Hobby install whose code exchange did not.
    const installation = await installationToken(ctx, token.installation_id);
    const metadata = installationMetadata(token.installation_id, token.team_id, token.user_id ?? installation.user_id);
    return installationCredential(ctx, installation, { scopes: [...scopes], metadata });
  },

  /**
   * A new short-lived token for the credential's installation. StackDash calls this through
   * `refreshIfExpiring` (src/lib/connections/credential-refresh.ts) once the token is within 5
   * minutes of `expiresAt`, under the connection's refresh lock, so one connection never renews
   * twice at once. A long-lived token has no `expiresAt` and never comes here.
   */
  async refreshTokens(credential, ctx) {
    return installationCredential(ctx, await installationToken(ctx, readScope(credential).configurationId), credential);
  },

  async listAccounts(credential, ctx): Promise<ExternalAccount[]> {
    const scope = readScope(credential);
    if (scope.teamId === undefined) {
      // Hobby install: StackDash does not request the `user` scope, so there is no name to read.
      return [{ externalId: scope.userId, displayName: "Vercel personal account", kind: "user" }];
    }
    const team = await fetchJson(
      ctx,
      apiUrl(`/v2/teams/${encodeURIComponent(scope.teamId)}`, scope),
      { headers: authorization(credential) },
      TeamSchema,
    );
    const name = team.name?.trim();
    return [
      {
        externalId: team.id,
        displayName: name !== undefined && name.length > 0 ? name : team.slug,
        kind: "team",
      },
    ];
  },

  detectMissingPermissions(grant) {
    return scopes.filter((scope) => !grant.scopes.includes(scope));
  },

  async sync(input, ctx) {
    const scope = readScope(input.credential);
    const accountId = scope.teamId === undefined ? scope.userId : scope.teamId;
    // The grant is for one team or personal account; after a reconnect to another, the account the
    // old grant listed is refused before any request, and the sync job marks it not covered (#761).
    if (input.externalAccountId !== accountId) {
      throw new AccountNotCoveredError("Vercel sync was handed an external account the credential does not cover");
    }
    // Deployments first: a disabled installation fails here with 403 instead of being read as a
    // billing permission gap.
    const { events, cursor, coveredFrom } = await syncDeployments(scope, input, ctx);
    const billing = await syncBilling(scope, input, ctx);
    const result: SyncResult =
      billing instanceof PermissionMissingError
        ? { metrics: [], events, partialErrors: [billing] }
        : { metrics: billing, events };
    if (cursor !== undefined) result.cursor = cursor;
    if (coveredFrom !== undefined) result.eventsCoveredFrom = coveredFrom;
    return result;
  },
};
