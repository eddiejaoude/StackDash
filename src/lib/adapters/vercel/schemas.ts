import { z } from "zod";
import { InvalidDecimalError, parseDecimal } from "@/lib/money";
import { DELIVERY_ID_MAX_LENGTH } from "@/lib/webhooks/signature";

/**
 * Zod schemas for every Vercel response the adapter reads (docs/providers/vercel.md).
 * Each one names only the fields the adapter uses: personal fields such as `creator.email`,
 * `creator.username`, and Git `meta` are dropped at this boundary by never being declared.
 */

/**
 * Unix milliseconds. The OpenAPI schema types these as numbers while the documentation examples
 * render them as strings, so both are accepted.
 */
const EpochMsSchema = z
  .union([z.int(), z.string().regex(/^\d+$/).transform(Number)])
  .pipe(z.int().nonnegative());

/**
 * FOCUS amounts. Typed as numbers in the schema and rendered as strings in the documentation
 * example; the precision is unverified (docs/providers/vercel.md, Unverified), so both shapes are
 * parsed into an exact decimal and never kept as a float.
 */
const DecimalAmountSchema = z.union([z.number(), z.string()]).transform((value, ctx) => {
  try {
    return parseDecimal(value);
  } catch (error) {
    if (error instanceof InvalidDecimalError) {
      ctx.addIssue({ code: "custom", message: error.message });
      return z.NEVER;
    }
    throw error;
  }
});

/** ISO 8601 date-times. Vercel documents UTC; an explicit offset is the same instant either way. */
const isoDateTime = z.iso.datetime({ offset: true }).transform((text) => new Date(text));

/**
 * `POST /v2/oauth/access_token`, the code exchange. `expires_in` (seconds) comes from an integration
 * that issues short-lived tokens, which expire within an hour; a long-lived token, from an
 * integration created before those, has none. Never a `refresh_token`: Vercel renews a token with
 * the client credentials grant instead (Migrating to Short-Lived Access Tokens, checked 2026-12-02).
 * `user_id` is optional: Vercel's documentation shows it in both responses (the code exchange
 * example in Building Integrations with Vercel REST API, the client credentials example in
 * Migrating to Short-Lived Access Tokens, both checked 2026-12-02), but Vercel's reference
 * integration accepts a code exchange without it (vercel/example-marketplace-integration
 * `a06457a4`), and a team is identified by `team_id` anyway. A `null`, empty, or non-string
 * `user_id` counts as missing and never fails the parse, since Vercel writes a missing id as `null`
 * (`team_id`). `exchangeCode` refuses a Hobby install only when no response names its user (#799).
 */
export const TokenResponseSchema = z.object({
  token_type: z.string().min(1),
  access_token: z.string().min(1),
  installation_id: z.string().min(1),
  user_id: z.string().min(1).optional().catch(undefined),
  // Null when installed on a Hobby account.
  team_id: z.string().min(1).nullable(),
  expires_in: z.int().positive().optional(),
});

/**
 * The same endpoint with `grant_type=client_credentials`, which Vercel answers with a short-lived
 * token: the fields read from it. `expires_in` is required, since a token with no expiry could never
 * be renewed in time. `user_id` is read only when connecting a Hobby account whose code exchange
 * left it out, and as in the code exchange a `null` or empty one counts as missing, so it never
 * fails a renewal. `team_id` is left out because the code exchange already recorded it, and `scope`
 * because the token keeps the scopes the installation approved.
 */
export const InstallationTokenSchema = TokenResponseSchema.pick({
  token_type: true,
  access_token: true,
  installation_id: true,
  user_id: true,
  expires_in: true,
}).required({ expires_in: true });

export type InstallationToken = z.infer<typeof InstallationTokenSchema>;

/** `GET /v2/teams/{teamId}`. */
export const TeamSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().nullish(),
});

/**
 * The error body Vercel documents for its REST API, `{ "error": { "code", "message" } }` (REST API
 * errors, checked 2026-12-02). Only `error.code` is read, and only when it is a short identifier,
 * so the log line it goes to never carries the message or anything else from the body.
 */
export const ApiErrorSchema = z.object({
  error: z.object({ code: z.string().regex(/^[\w.-]{1,64}$/) }),
});

export const chargeCategories = ["Usage", "Purchase", "Tax", "Credit", "Adjustment"] as const;

/**
 * One JSONL line from `GET /v1/billing/charges` (FOCUS v1.3). The charge period is one Vercel
 * billing day, midnight to midnight in America/Los_Angeles (List FOCUS billing charges,
 * `ChargePeriodStart`, checked 2026-12-01).
 */
export const BillingChargeSchema = z.object({
  BilledCost: DecimalAmountSchema,
  BillingCurrency: z.string().min(1),
  ChargeCategory: z.enum(chargeCategories),
  ChargePeriodStart: isoDateTime,
  ChargePeriodEnd: isoDateTime,
});

export const BillingChargesSchema = z.array(BillingChargeSchema);

export type BillingCharge = z.infer<typeof BillingChargeSchema>;

export const deploymentReadyStates = [
  "BLOCKED",
  "BUILDING",
  "CANCELED",
  "DELETED",
  "ERROR",
  "INITIALIZING",
  "QUEUED",
  "READY",
] as const;

const DeploymentSchema = z.object({
  uid: z.string().min(1),
  name: z.string().min(1),
  readyState: z.enum(deploymentReadyStates),
  target: z.string().nullish(),
  created: EpochMsSchema,
  ready: EpochMsSchema.nullish(),
  errorCode: z.string().nullish(),
  inspectorUrl: z.string().nullish(),
});

/** `GET /v7/deployments`. `pagination.next` is the `until` value for the next (older) page. */
export const DeploymentsPageSchema = z.object({
  deployments: z.array(DeploymentSchema),
  pagination: z.object({
    next: EpochMsSchema.nullish(),
  }),
});

export type Deployment = z.infer<typeof DeploymentSchema>;

/*
 * Webhook deliveries (docs/providers/vercel.md, "Webhooks"). Every delivery is the envelope
 * `{ id, type, createdAt, region, payload }`: `id` is the delivery's own id and `createdAt` the
 * Unix milliseconds the event was generated. Both sit inside the signed body.
 */

/** The envelope fields `verify` reads once the signature matches. */
export const WebhookEnvelopeSchema = z.object({
  id: z.string().trim().min(1).max(DELIVERY_ID_MAX_LENGTH),
  createdAt: EpochMsSchema,
});

export const deploymentWebhookTypes = ["deployment.succeeded", "deployment.error"] as const;
export const UNINSTALL_WEBHOOK_TYPE = "integration-configuration.removed";

/**
 * The account a delivery belongs to. `team.id` is null (or `team` itself is) for a Hobby account,
 * whose deliveries name only the user. `user` is read only then, so a team delivery without one
 * (a removal Vercel performs itself has no obvious acting user) still maps.
 */
const WebhookOwnerSchema = z.object({
  team: z.object({ id: z.string().min(1).nullish() }).nullish(),
  user: z.object({ id: z.string().min(1) }).nullish(),
});

/** `deployment.succeeded` and `deployment.error`. `deployment.meta` (Git commit fields) and `url` are never declared. */
const DeploymentWebhookSchema = z.object({
  type: z.enum(deploymentWebhookTypes),
  createdAt: EpochMsSchema,
  payload: WebhookOwnerSchema.extend({
    deployment: z.object({ id: z.string().min(1), name: z.string().min(1) }),
    links: z.object({ deployment: z.string().nullish() }).nullish(),
    target: z.string().nullish(),
  }),
});

/** `integration-configuration.removed`: StackDash was uninstalled from the account. */
const UninstallWebhookSchema = z.object({
  type: z.literal(UNINSTALL_WEBHOOK_TYPE),
  createdAt: EpochMsSchema,
  payload: WebhookOwnerSchema,
});

export const WebhookDeliverySchema = z.discriminatedUnion("type", [DeploymentWebhookSchema, UninstallWebhookSchema]);
