# Vercel

Provider id: `vercel`. Verification: documentation only. Docs checked 2026-10-31; webhook docs checked 2026-11-16; billing charges reference checked 2026-12-01; token lifetime and renewal checked 2026-12-02.

StackDash reads your Vercel billing charges and deployments for one team or Hobby account. It installs as a Vercel Integration with three scopes, all at Read level, and billing is available on Pro and Enterprise teams only.

StackDash connects to Vercel through a **Vercel Integration** (a "connectable account" integration, external installation flow). The integration's access tokens reach one Vercel scope (a team or a Hobby account), limited to the API scopes chosen in the Integrations Console, and expire within an hour: StackDash requests a new one with the client credentials grant before the last one runs out (see [Token lifetime and renewal](#token-lifetime-and-renewal)). StackDash uses them to poll billing charges (FOCUS format) and deployments, and it receives Vercel's deployment and uninstall webhooks so a finished deployment reaches the timeline within a minute (see [Webhooks](#webhooks)).

## Connection

### Flow summary

1. StackDash sends the browser to the install URL with a `state` value it stored server side.
2. The user signs in to Vercel, picks the scope (Hobby account or a team), picks **all projects** or **selected projects**, and reviews the requested permissions.
3. Vercel redirects to the integration's Redirect URL with `code`, `configurationId`, `teamId` (teams only), `next`, `state`, and `source`.
4. StackDash's callback checks `state`, then exchanges `code` server side. When the response carries `expires_in` (an integration that issues short-lived tokens), StackDash does not use the access token it returns: it requests one with the client credentials grant for the response's `installation_id`, as Vercel says to do even for the first call after installation.
5. StackDash stores that token and its expiry, `installation_id` (same value as `configurationId`), and the id of the account against the workspace connection: `team_id` for a team, `user_id` for a Hobby account (see [When `user_id` is missing](#when-user_id-is-missing)). A response with no `expires_in` (a long-lived token) is stored as it is, with no expiry.

| Item | Value |
|---|---|
| Install (authorize) URL | `https://vercel.com/integrations/<slug>/new?state=<state>` (browser navigation). `<slug>` is the integration's URL Slug |
| Legacy OAuth entry point | `https://vercel.com/oauth/authorize?client_id=…&state=…`. Vercel tells integrations to replace it with the URL above, because only the external flow lets the user choose the scope. Do not use it |
| Token URL | `POST https://api.vercel.com/v2/oauth/access_token` |
| Token request body | `application/x-www-form-urlencoded`: `client_id`, `client_secret`, `code`, `redirect_uri` (the Redirect URL configured in the Integrations Console). All four required |
| Token response | `token_type` (`"Bearer"`), `access_token`, `installation_id` (`icfg_…`), `user_id` (shown in the documentation, not required by StackDash), `team_id` (null when installed on a Hobby account), and `expires_in` (seconds) when the integration issues short-lived tokens |
| Authorization code | Valid 30 minutes, exchangeable once |
| Access token lifetime | Within one hour on an integration that issues short-lived tokens: `expires_in` gives the seconds. Long-lived, with no `expires_in`, on an integration created before Vercel issued short-lived tokens and not moved to them yet. Whether a new integration can still be created without short-lived tokens is unverified: Vercel's two pages disagree (see [Unverified](#unverified)). Never a `refresh_token` |
| Renewal | The client credentials grant for the installation, before the token expires (see [Token lifetime and renewal](#token-lifetime-and-renewal)). A long-lived token is never renewed |
| PKCE | Not supported for integrations. The token endpoint documents no `code_verifier` parameter. CSRF protection relies on `state` |
| API base URL | `https://api.vercel.com`, `Authorization: Bearer <access_token>` |
| Client id format | `oac_…` (documented examples) |

### Callback query parameters (external flow)

| Name | Meaning | Example (from documentation) |
|---|---|---|
| `code` | Authorization code to exchange | `jMIukZ1DBCKXHje3X14BCkU0` |
| `teamId` | Team id, only when a team was selected | `team_LLHUOMOoDlqOp8wPE4kFo9pE` |
| `configurationId` | Id of this installation ("configuration") | `icfg_6uKSUQ359QCbPfECTAY9murE` |
| `next` | Encoded URL to send the user to once setup on StackDash's side is done | `https%3A%2F%2Fvercel.com%2F…` |
| `state` | The value StackDash passed to `/new` | `xyzABC123` |
| `source` | Where the install started: `external`, `marketplace`, or `deploy-button` | `external` |

Rules for the callback:

- StackDash rejects a callback whose `state` is missing, unknown, expired, or started by another user, and returns to the connections page with an error. Installs started from the Vercel side (`source=marketplace` or `deploy-button`) carry no StackDash state and cannot be tied to a workspace, so they fail the same way. The integration is unlisted (Community badge), so these should be rare.
- The installing user's scope is in `teamId` and again in the token response `team_id`. StackDash uses the token response and refuses the connection when the callback's `teamId` or `configurationId` does not match it.
- `configurationId` and `installation_id` are the same `icfg_…` id. Vercel never reuses configuration ids, and a reinstall creates a new one.
- Vercel allows one installation per scope. If the integration is already installed in the chosen scope, Vercel reuses the existing configuration. StackDash stores the `configurationId` with the token and identifies the account by its team id, or by the user id for a Hobby account. A reconnect updates the existing connection in place.
- The Redirect URL is opened in a popup during installation. StackDash sets no `Cross-Origin-Opener-Policy`, so the Vercel dashboard can watch the popup. Vercel's guidance is to finish by redirecting to `next`; StackDash redirects to the new connection's page instead.

### When `user_id` is missing

Vercel's documentation shows `user_id` in both responses: the code exchange example in [Building Integrations with Vercel REST API](https://vercel.com/docs/integrations/create-integration/vercel-api-integrations), and the client credentials example in [Migrating to Short-Lived Access Tokens](https://vercel.com/docs/integrations/create-integration/short-lived-access-tokens) (both checked 2026-12-02). Neither page shows the other response. Vercel's reference integration accepts a code exchange without it (`vercel/example-marketplace-integration` at `a06457a4`, `lib/vercel/external-api.ts`), so StackDash does not depend on it. A `user_id` that is `null` or empty counts as missing, the way Vercel writes a missing `team_id` as `null`, and never fails a response:

- A team install is identified by `team_id`. StackDash neither needs nor stores the user id for it, so a team connects and syncs with or without `user_id`. Team connections made while StackDash still required `user_id` also stored it; it is not read.
- A Hobby install (`team_id` null) is identified by its user id, from the code exchange or, when that has none, from the client credentials response StackDash requests right after it.
- A Hobby install whose responses name no user is refused as an invalid response, and nothing is stored. So is a Hobby install whose code exchange returns a long-lived token without `user_id`: StackDash makes no client credentials request just to read the id, because an integration on long-lived tokens is not guaranteed that grant, and Vercel refuses it with `400 unauthorized_client` when the integration lacks the **Access Tokens** setting.

### Team context on every request

When `team_id` is not null, StackDash appends `teamId=<team_id>` to every API call. A missing `teamId` is the most common cause of `403` for team installs.

### Token lifetime and renewal

Vercel calls long-lived integration tokens deprecated. A token from an integration that issues short-lived tokens expires within an hour, and the integration's server requests a new one with the client credentials grant whenever it needs one ([Migrating to Short-Lived Access Tokens](https://vercel.com/docs/integrations/create-integration/short-lived-access-tokens)). Vercel issues no refresh token.

| Item | Value |
|---|---|
| Renewal request | `POST https://api.vercel.com/v2/oauth/access_token`, `application/x-www-form-urlencoded`: `grant_type=client_credentials`, `installation_id` (the stored `configurationId`), `client_id`, `client_secret` |
| Client authentication | HTTP Basic, or `client_id` and `client_secret` in the form body, never both. StackDash uses the form body, as the code exchange does |
| `scope` | Not sent: Vercel refuses it (`invalid_scope`), and the token keeps the scopes the installation approved |
| Renewal response | `access_token`, `token_type` (`"Bearer"`), `expires_in` (`3600` in the documentation example; Vercel says not to assume every token lasts exactly an hour), `installation_id`, `user_id`, `team_id`, `scope` |

- StackDash stores the expiry as the time of the response plus `expires_in`. Before each sync, a token within 5 minutes of its expiry is renewed under the connection's refresh lock (`refreshIfExpiring`, `src/lib/connections/credential-refresh.ts`), and the new token is saved before any API call uses it. Syncs run hourly and tokens last an hour, so most syncs make one renewal request.
- A renewal is refused unless `token_type` is `Bearer`, `expires_in` is present, and `installation_id` is the installation asked for. `team_id` and `scope` are not read: the connection keeps the ids the code exchange recorded and the scopes the installation approved. `user_id` is read only when connecting a Hobby account whose code exchange had none, and a `null` or empty `user_id` counts as missing, so it never fails a renewal.
- The first token comes from the same request. When the code exchange carries `expires_in`, StackDash requests a token with the client credentials grant at once and never stores the exchange's own. Vercel: "Save the `installation_id` from the code exchange response, but don't use the access token it returns. Request a short-lived token with `client_credentials` whenever a call needs one, including your first call after installation."
- A code exchange without `expires_in` comes from an integration created before short-lived tokens. StackDash stores that long-lived token as it is and never renews it. Turning on **Expire Long-Lived Access Tokens** for such an integration cannot be undone: an hour after saving, every long-lived token stops working, each Vercel connection asks for a reconnect once, and the reconnect stores a short-lived token that renews from then on.

Token request errors, from a renewal or from the code exchange, arrive as `{ "error": { "code", "message" } }`. StackDash decides by allow list: only `400 invalid_grant` asks anyone to connect again. Every other refusal is logged as an invalid response whose message names the status and the code, for example `Vercel refused the token request (400 invalid_client)`, so the error reference says which setting to check.

| Status | `code` | Vercel's cause | StackDash |
|---|---|---|---|
| `400` | `invalid_grant` | On a renewal: the installation does not exist, is not this integration's, or is disabled or removed. On the code exchange: the authorization code was used, expired, or sent with another `redirect_uri` (RFC 6749 section 5.2; Vercel documents `invalid_grant` for renewals only) | Needs attention: the user is asked to connect Vercel again (`auth_revoked`) |
| `400` or `401` | `invalid_client` | The client id or secret is wrong, or the integration is disabled or deleted. HTTP Basic failures return `401`; StackDash sends the secret in the form body, so a wrong secret is a `400` [inference] | This instance's configuration, not the user's grant: the sync fails as an invalid response and is retried, and the user is not asked to reconnect. Check `VERCEL_CLIENT_SECRET`. Vercel says not to retry until the credentials are fixed; StackDash retries anyway (with backoff, then hourly), because there is no instance-wide switch to stop on, the volume is one request per connection per hour, and retrying is what lets every connection recover by itself once the corrected secret is deployed |
| `400` | `invalid_request`, `unauthorized_client`, `unsupported_grant_type`, `invalid_scope` | A malformed request, or an integration that cannot use the client credentials grant yet (`unauthorized_client`: check its **Access Tokens** setting) | An invalid response, retried |
| `401` or `403` | Any other code, or none | Not documented: Vercel's only `401` is a client authentication failure, and it documents no `403` for this endpoint | An invalid response, retried. Never a reconnect prompt: the request is authenticated with this instance's client secret, so treating it as the user's grant would take every Vercel connection to needs attention |
| `429` | `rate_limit_exceeded` | Too many token requests | Rate limited, retried after the delay |
| `5xx` | none | A temporary failure | Retried with backoff |

A failed renewal fails that sync before any API call, so an expired token is never sent. Vercel suggests going on with the cached token until it expires when a renewal hits a `5xx`. StackDash does not: when a renewal in the token's last 5 minutes fails, so does the sync, which is retried with backoff.

### Disconnect, uninstall, and revocation

- **No token revocation endpoint is documented for integration tokens.** Uninstalling the integration is the only documented way to invalidate the token. A short-lived token stops working on its own within an hour, but the client secret can request a new one for as long as the installation exists, so uninstalling is what ends StackDash's access.
- `DELETE /v1/integrations/configuration/{id}` removes an installation and all its resources, but it needs the `integration-configuration` scope at **Read/Write**. StackDash does not request that scope, so it cannot uninstall itself.
- StackDash "disconnect" therefore deletes the stored token and shows the user how to uninstall in Vercel (Dashboard, **Integrations**, **Manage** next to the integration, **Settings**, **Uninstall Integration**).
- A user can uninstall from Vercel at any time. Vercel then sends `integration-configuration.removed` (see [Webhooks](#webhooks)), and StackDash asks for a reconnect at once. Without a delivery (no public Webhook URL, or a delivery lost after Vercel's 24 hours of retries), StackDash learns about it on the next poll: renewing a short-lived token answers `invalid_grant`, which asks for a reconnect, and a long-lived token's calls start failing, with a status code that is not documented (see Unverified).
- **Disabled installations.** The token belongs to the developer who installed the integration. If that person leaves the team, the installation is disabled: API calls fail with `403` and `code: "integration_configuration_disabled"`. Team owners get 30 days to transfer ownership, then the installation is deleted. StackDash does not read the code: each sync lists deployments first, so the `403` marks the connection as needing attention, with no retry, until the user reconnects. Renewing a short-lived token for a disabled installation answers `invalid_grant`, which asks for a reconnect the same way.

## Scopes requested

Vercel integration scopes are set once in the Integrations Console (not per authorize request). Each scope has a level of `None`, `Read`, or `Read/Write`. StackDash sets everything to `None` except:

| Scope | Level | Read-only | Why StackDash needs it | Read endpoints it unlocks |
|---|---|---|---|---|
| `billing` | Read | Yes | Usage and cost charges. **Only available to Pro and Enterprise teams** | `GET /v1/billing/charges`, `GET /v1/billing/contract-commitments` |
| `deployment` | Read | Yes | Deployment events for the timeline | `GET /v6/deployments` (listed by the scopes page; the reference documents `GET /v7/deployments`), `GET /v13/deployments/{idOrUrl}`, `GET /v2/deployments/{idOrUrl}/events`, `GET /v6/deployments/{id}/files`, `GET /v2/deployments/{id}/aliases` |
| `team` | Read | Yes | Team name and slug for the connection label | `GET /v2/teams/{teamId}`, `GET /v2/teams/{teamId}/members` |

`team` only offers Read. `billing` lists only Read endpoints in the scopes table. None of the three at Read level can create, change, or delete anything.

Not requested: `project`. Deployment rows already carry the project name, and the `project` Read scope also reaches project details with environment variable records (`GET /v9/projects/{idOrName}`). Vercel applies the removal of a scope at once, with no user confirmation, and StackDash reports no missing permission for a grant that still holds `project`, so polling keeps working on an integration that was registered with it. Whether the deployment webhooks still arrive without it is not confirmed (see [Unverified](#unverified)).

Scope changes after launch: adding or upgrading a scope sends every affected user and team owner an email and needs their confirmation. Removing or downgrading a scope applies immediately with no confirmation.

## Data collected

All calls are `GET` on `https://api.vercel.com` with `Authorization: Bearer <token>` and, for team installs, `teamId`. Every call has a timeout.

### 1. Team and plan

`GET /v2/teams/{teamId}` (scope `team`)

| Field | Use |
|---|---|
| `id`, `slug`, `name` | Connection label |

The response also carries `billing.plan` (`hobby`, `pro`, or `enterprise`, nullable object) and `membership.role`, the token user's role on the team (`OWNER`, `MEMBER`, `DEVELOPER`, `SECURITY`, `BILLING`, `VIEWER`, `VIEWER_FOR_PLUS`, `CONTRIBUTOR`). StackDash reads neither: it requests billing charges for every team install and reads a `403` there as no billing access for the plan or role (see the role restriction on billing below).

For a Hobby install (`team_id` null) there is no team to read, and StackDash does not request the `user` scope. StackDash labels the connection "Vercel personal account" and identifies it by its `user_id` (see [When `user_id` is missing](#when-user_id-is-missing)).

### 2. Billing charges (FOCUS v1.3)

`GET /v1/billing/charges` (scope `billing`)

| Query param | Required | Meaning |
|---|---|---|
| `from` | Yes | Inclusive start, ISO 8601 date-time in UTC |
| `to` | Yes | Exclusive end, ISO 8601 date-time in UTC |
| `teamId` or `slug` | No | Team to read |

- Response: **`application/jsonl`**, one JSON object per line, streamed, and gzip-compressed when the request sends `Accept-Encoding: gzip`. StackDash parses it line by line; a malformed line fails the sync as an invalid response.
- Granularity: **1 day**. Maximum range per request: **1 year**. A Vercel day is not a UTC day: "Each charge covers one day starting at midnight in America/Los_Angeles, so `ChargePeriodStart` is 08:00 UTC in winter and 07:00 UTC in summer." Every day in this endpoint is offset 7 or 8 hours from the UTC day, and lasts 23 or 25 hours on the days daylight saving starts or ends. Days with no cost and no usage for a product are omitted.
- Role restriction: "only available for Owner, Member, Developer, Security, Billing, and Enterprise Viewer roles". The token acts as the installing user, so an install by a Pro `VIEWER` or a `CONTRIBUTOR` gets `403` here even with the `billing` scope. StackDash never calls billing for a Hobby account. For a Hobby account or a refused billing read, the sync records no spend and the connection lists `billing:read` as missing, while deployments still sync.
- Errors: `400` (bad query), `401`, `403`, `404` ("the endpoint is not enabled for this team, or no billing costs exist for it in the requested range"), `410`, `429`, `500`, `503` (billing data temporarily unavailable, with `Retry-After`).

Row fields (required unless noted). StackDash reads `BilledCost`, `BillingCurrency`, `ChargeCategory`, `ChargePeriodStart`, and `ChargePeriodEnd`; the rest are listed for reference:

| Field | Type | Unit and meaning |
|---|---|---|
| `BilledCost` | number | Amount invoiced, in `BillingCurrency` major units (dollars, decimal) |
| `EffectiveCost` | number | Amortized cost after discounts and commitment credits, in `BillingCurrency` |
| `BillingCurrency` | string | ISO 4217. The schema enum is `USD` only |
| `PricingCurrency` | string | Enum `USD` |
| `ChargeCategory` | string | `Usage`, `Purchase`, `Tax`, `Credit`, `Adjustment` |
| `ChargePeriodStart` | string | Inclusive start of the charge period, ISO 8601 UTC: midnight in America/Los_Angeles |
| `ChargePeriodEnd` | string | Exclusive end of the charge period, ISO 8601 UTC: the next midnight in America/Los_Angeles |
| `ConsumedQuantity` | number, nullable | Amount of the resource consumed |
| `ConsumedUnit` | string, nullable | Unit of `ConsumedQuantity` (free text; not enumerated) |
| `PricingQuantity` | number | Quantity priced |
| `PricingUnit` | string | Unit of `PricingQuantity` |
| `PricingCategory` | string | `Standard`, `Committed`, `Dynamic`, `Other` |
| `ServiceName` | string | Product display name |
| `ServiceCategory` | string, optional | FOCUS category, for example `Compute`, `Networking`, `Storage`, `AI and Machine Learning` |
| `ServiceProviderName` | string | Seller of the service |
| `SkuId` | string | Stable product id. For unmapped items it is derived from the item identifier |
| `RegionId`, `RegionName` | string, optional | Region |
| `Tags` | object of strings | Charge metadata "including the Vercel ProjectId and ProjectName". Exact key names are not documented |

Mapping to StackDash's money rules:

- StackDash parses each `BilledCost`, whether a JSON number or a string, into a decimal (never a stored float), sums the month's rows exactly per `ChargeCategory`, and rounds each sum to integer cents once, half to even. `EffectiveCost` is not read.
- It reports `vercel.spend.usage`, `vercel.spend.purchase`, and `vercel.spend.tax` (one per charge category) and `vercel.spend.total`, the net of every category including `Credit` and `Adjustment`. All four are verified spend in USD for the current month to date: the Vercel days that start in the current UTC month, up to today. A row whose charge period starts before 00:00 UTC on the month's first day is the previous month's last Vercel day, which runs into the 1st until 07:00 or 08:00 UTC: it is never counted in this month, and the previous month's final total holds it (below).
- `Credit` and `Adjustment` rows can be negative [inference from FOCUS semantics, not stated by Vercel], so they count only toward the total. A negative usage, purchase, or tax sum fails the sync as an invalid response; a negative total is left out and logged as `vercel.billing.negative_total`.
- Rows whose `BillingCurrency` is not `USD` are skipped, never summed as dollars, and counted in a `vercel.billing.non_usd_rows_skipped` log line.
- StackDash does not break spend down by service, SKU, or project.
- A `404` on the month request is read as no costs in the month so far: the month to date is 0 in every category, the sync carries on, and it is logged at `warn` with its range and the body's `error.code` when it has one (`vercel.billing.month_not_found`). This is a choice, not something Vercel documents. Its one `404` means "the endpoint is not enabled for this team, or no billing costs exist for it in the requested range", with no body or error code that tells the two apart, so a team whose billing endpoint is not enabled also shows a month to date of 0, with no missing-permission notice (see Unverified). StackDash reads it as no costs because failing the sync would drop the deployments too. Any other invalid response there fails the sync.
- A month's last Vercel day runs until 07:00 or 08:00 UTC on the next month's 1st, after the month's last read. So every later sync while Los Angeles is on one of a month's first 3 days (from 07:00 or 08:00 UTC on the 1st, when the previous month's last Vercel day ends, to the same time on the 4th, when the month's third Vercel day ends, the same 3 days GitHub reads its previous month for) reads the previous month once more, from 00:00 UTC on its first day to 00:00 UTC on this month's, and states its final total. Each of the four metrics is stored on the previous month's last day as that month's final reading, in place of the month to date its last sync stored there, or the past day a first sync stated there (a finished month, as [Past days on the first sync](../adapters.md#past-days-on-the-first-sync) describes). The month's stored total then holds all of its last Vercel day, and whatever else Vercel added to the month by then: each of those syncs replaces the final total the one before it stated, so a sync that fails or does not run in those days leaves the final total to the next. A team's first sync does not make this read, because its request for the days before the month already covers the previous month (below).
- That read follows the month's rules: a row counts when its Vercel day starts in the previous month, and a negative total is left out and logged (`vercel.billing.negative_total`). What a retry cannot change leaves the final total out, so the month keeps its last read, and the sync carries on: a `403` (`vercel.billing.previous_month_refused`), and a `400` or `410`, a row that does not parse, or a usage, purchase, or tax sum below zero, logged at `error` with the range (`vercel.billing.previous_month_invalid_response`). A `404` is read as a month of no costs, every metric 0, only when the month request answered `200`, which shows the endpoint is enabled for the team. When both answered `404`, nothing is stated, and it is logged at `warn` with its range and `error.code` (`vercel.billing.previous_month_not_found`). A rate limit, an outage, or a timeout does the same, logged at `warn` with its status, error code, and range (`vercel.billing.previous_month_unavailable`), because the next sync in those days reads the month again. A revoked token fails the sync, which is then retried.

Past days on a team's first sync:

- The first sync of a team also stores what each of the 62 days before today added to `vercel.spend.total`, so the dashboard compares this week and this month with the ones before on the day the team connects. This month's days come from the month's own request; the days before the month take one more request, from 00:00 UTC on the first day 62 days back to 00:00 UTC on the month's first day. Later syncs make the month request only, and on a month's first 3 Vercel days the previous month's request (above).
- A day is a Vercel day, midnight to midnight in Los Angeles, stored under its Los Angeles date. Los Angeles day D overlaps UTC day D for 16 or 17 of its hours, so a past day's amount is offset 7 or 8 hours from the UTC day the dashboard shows it on. Together with the month to date, every row is counted once: a past day is the Vercel day it covers, and the month to date counts only the Vercel days that start in the month.
- The previous month's last Vercel day runs until 07:00 or 08:00 UTC on the 1st. A first sync before then leaves that day out and logs it at `warn` (`vercel.billing.past_day_unfinished`): a past day is read once, and that day is not in this month's total, so nothing would add the rest of it. The windows that hold that day show no comparison, never a smaller amount, until a later sync states the previous month's final total, which holds it. A first sync after that day ends states it in full.
- Each day is the net of every category for that day, summed exactly and rounded once. A day with no rows is 0. Only the total gets past days: usage, purchase, and tax are its parts, which the dashboard never adds beside it.
- A day is left out, logged, and the sync carries on when a row's charge period is not exactly one Los Angeles day (every day it touches, `vercel.billing.non_daily_rows`), when its usage, purchase, or tax sums below zero (`vercel.billing.negative_daily_category`), or when its net is below zero (`vercel.billing.negative_daily_total`). A day left out shows as no comparison for the windows that include it, never as a smaller amount.
- When this month's net total is left out (credits exceed charges), the sync states no past day and makes no second request.
- A `404` on the request for the days before the month is read as no costs in that range, every one of those days 0, only when the month request answered `200`: that answer shows the endpoint is enabled for the team, so the `404` can only mean no costs. When the month request answered `404` and this one `200`, the endpoint is enabled too: this month's days are 0 and the earlier days are what was read. When both answered `404`, no past day is stated, this month's included, and it is logged at `warn` with its range and `error.code` (`vercel.billing.backfill_not_found`): a past day is never read again, and two `404`s cannot rule out an endpoint that is not enabled. A first sync whose past days all fall in this month makes no second request, so when the month answers `404` it states none of them.
- A `403` on the request for the days before the month keeps the month and this month's days and leaves the earlier days out (`vercel.billing.backfill_refused`). Any other invalid response (a `400` or `410`, or a row that does not parse) does the same and is logged at `error` with its status and range (`vercel.billing.backfill_invalid_response`), because a retry would fail the same way. When the month request answered `404`, either one states no past day at all, because no request answered `200`. A rate limit, an outage, a timeout, or a revoked token fails the sync, which is then retried with its past days.

Freshness: not documented. Each sync re-reads the whole current month up to the end of today, so late rows and corrections within the month are picked up. Today's day is partial. A month is read again on the next month's first 3 Vercel days, for its final total, and never after: a correction Vercel makes to it later is not read. Past days are read once, on the first sync: a correction Vercel makes later to one of them is not read into that day, though while the previous month is read for its final total, a correction to that month counts in the final total on its last day. The most recent past day can still be partial when read. When that day is in the current month, the first live reading absorbs the rest, because the month to date it re-reads includes that day. The previous month's last day is never stated partial: a first sync before it ends leaves it out.

### 3. Contract commitments

`GET /v1/billing/contract-commitments` (scope `billing`). Query: `teamId` or `slug` only. JSONL, FOCUS v1.3.

- Vercel says the endpoint "is only applicable to Enterprise Vercel customers. An empty response is returned for non-Enterprise (Pro/Flex) customers." The schema description also mentions "Pro: $20 monthly spend commitment". The two statements conflict (see Unverified).
- Fields: `BillingCurrency`, `ContractCommitmentCategory` (`Spend` or `Usage`), `ContractCommitmentCost` (number, in `BillingCurrency`, required when category is `Spend`), `ContractCommitmentQuantity`, `ContractCommitmentUnit`, `ContractCommitmentId`, `ContractCommitmentType`, `ContractCommitmentDescription`, `ContractCommitmentPeriodStart`/`End`, `ContractId`, `ContractPeriodStart`/`End`.
- StackDash does not call this endpoint, so no commitment data is shown.

### 4. Deployments

`GET /v7/deployments` (scope `deployment`)

| Query param | Meaning |
|---|---|
| `since` | Deployments created after this Unix time in **milliseconds** |
| `until` | Deployments created before this Unix time in milliseconds |
| `limit` | Page size (maximum not documented) |
| `projectId` / `projectIds` | Filter by project (mutually exclusive) |
| `target` | Environment filter, for example `production` |
| `state` | `BUILDING`, `ERROR`, `INITIALIZING`, `QUEUED`, `READY`, `CANCELED`, `BLOCKED` |
| `branch`, `sha`, `users`, `app`, `rollbackCandidate` | Other filters |
| `from`, `to` | Deprecated in the OpenAPI spec. Use `since` and `until` |
| `teamId` or `slug` | Team to read |

Response: `{ deployments: [...], pagination: { count, next, prev } }`. `pagination.next` is a millisecond timestamp ("must be used to request the next page"), null on the last page. StackDash sends `since`, `limit` (100), and, for team installs, `teamId`, and passes `pagination.next` as `until` for the next page [inference from the field descriptions].

Fields StackDash keeps (required in schema unless noted):

| Field | Meaning |
|---|---|
| `uid` | Deployment id, `dpl_…` |
| `name` | Project name used in the deployment URL |
| `readyState` | `BLOCKED`, `BUILDING`, `CANCELED`, `DELETED`, `ERROR`, `INITIALIZING`, `QUEUED`, `READY` |
| `target` (optional, nullable) | `production`, `staging`, or null (preview). Sets the event's environment and target (see [Interesting timeline events](#interesting-timeline-events)) |
| `created` | Creation time, Unix milliseconds |
| `ready` (optional) | Ready time, Unix milliseconds |
| `errorCode` (optional) | Failure code |
| `inspectorUrl` | Link to the deployment in the Vercel dashboard (nullable) |

StackDash does not read `projectId`, `readySubstate`, `createdAt`, `buildingAt`, `errorMessage`, `source`, or `url`. Fields dropped at the boundary by never being declared include `creator.email`, `creator.username`, `creator.githubLogin`, `creator.gitlabLogin`, `meta` (Git metadata such as commit messages), and `projectSettings`. They are personal or potentially sensitive and the timeline does not need them.

Freshness: live API data. A team's first sync reads deployments from 00:00 UTC 62 days back (see [Events](../adapters.md#events)). Each later sync reads from the latest `created` it has seen minus one hour, so a deployment still building at the last poll is read again once it finishes. A sync reads at most 10 pages of 100, newest first. When a first sync's pages run out before they reach 62 days back, the cursor keeps where they stopped, and each later sync goes on from there with the pages its new deployments leave, so a busy team catches up over several syncs; once the read reaches that day, the team's deploys count from it, and until then from its first day. After that, a sync whose new deployments fill all 10 pages does not read the older ones past them. Only `READY` and `ERROR` deployments become events (see [Interesting timeline events](#interesting-timeline-events)), keyed on `uid` and state, so a re-read stores nothing twice.

### 5. Projects

StackDash does not request the `project` scope and calls no project endpoint. The list is `GET /v10/projects` (scope `project`). Query: `since`, `until` (updated time, ms), `from` (continuation), `limit`, `search`, `teamId`. The body is either an array or `{ projects, pagination }`.

`GET /v9/projects/{idOrName}` returns an `env` array of environment variable records (`key`, `value`, `decrypted`, `target`, and more). StackDash never calls it, and an adapter test fails if a sync requests any project detail or environment variable path (see Permission risks).

## Achievements

StackDash evaluates these for each project the Vercel accounts are assigned to, from the Vercel data it has stored, after each sync (see [Achievements](../adapters.md#achievements)). A project earns each one once, and it stays private until an owner or admin publishes it.

The deployment ladder is the same on Railway, DigitalOcean, and GitLab. It counts `vercel.deployment.succeeded` events, and a `vercel.deployment.failed` event breaks a run of deployments in a row. Days, hours, and weekdays are London time.

| Id | Title | How it is earned |
|---|---|---|
| `vercel.deployments.first` | First Vercel deployment recorded | Earned when StackDash records the first successful Vercel deployment. |
| `vercel.deployments.10` | 10 Vercel deployments recorded | Earned when StackDash records the 10th successful Vercel deployment. |
| `vercel.deployments.100` | 100 Vercel deployments recorded | Earned when StackDash records the 100th successful Vercel deployment. |
| `vercel.deployments.streak_10` | 10 Vercel deployments in a row | Earned when StackDash records 10 successful Vercel deployments in a row, with no failed deployment between them. |
| `vercel.deployments.night_owl` | Night owl: a Vercel deployment between midnight and 5 am | Earned when StackDash records a successful Vercel deployment between midnight and 5 am London time. |
| `vercel.deployments.friday_ship` | Shipped on a Friday afternoon | Earned when StackDash records a successful Vercel deployment on a Friday between 4 pm and midnight London time. |
| `vercel.deployments.busy_day` | Busy day: 10 Vercel deployments in one day | Earned when StackDash records 10 successful Vercel deployments on one London calendar day. |
| `vercel.deployments.weekly_rhythm` | Weekly rhythm: a Vercel deployment on 7 days in a row | Earned when StackDash records a successful Vercel deployment on each of 7 consecutive London calendar days. |

## Verified vs estimated vs unavailable

| Metric | Status | Notes |
|---|---|---|
| Month-to-date billed spend per charge category (`vercel.spend.usage`, `vercel.spend.purchase`, `vercel.spend.tax`) | Verified | Sum of provider-reported `BilledCost` rows, USD, the Vercel days that start in the current UTC month. Days in an open billing period can still change |
| Month-to-date net billed spend (`vercel.spend.total`) | Verified | Every charge category, credits and adjustments included, computed by StackDash from provider values. Left out when negative |
| Daily net billed spend for the 62 days before a team's first sync (`vercel.spend.total`, one per day) | Verified | Read once, on the first sync. Each is a Vercel day (midnight to midnight in Los Angeles), stored under its Los Angeles date, 7 or 8 hours from the UTC day |
| Previous month's final billed spend per charge category and net (`vercel.spend.usage`, `vercel.spend.purchase`, `vercel.spend.tax`, `vercel.spend.total`, stored on the month's last day) | Verified | Read again on each sync while Los Angeles is on one of the next month's first 3 days, once the month's last Vercel day has ended. Replaces the month to date the month's last sync stored |
| Deployment outcomes (succeeded, failed) | Verified | From deployment states, by polling and webhooks |
| Daily charges after the first sync, per-SKU charges, `EffectiveCost`, usage quantities, spend per project | Unavailable | Vercel reports them; StackDash does not read them |
| Projected month-end spend | Estimated (StackDash's own projection) | The dashboard projects month-to-date spend to the end of the UTC month (`periodEndOf` in `src/lib/dashboard/projection.ts`) and labels it Estimate by StackDash |
| Build duration | Unavailable | StackDash does not read `buildingAt` |
| Enterprise commitment allocation | Unavailable | StackDash does not call `GET /v1/billing/contract-commitments` |
| Hobby plan usage against free limits | Unavailable | Billing scope is Pro and Enterprise only |
| Included allowance remaining, spend limits and budgets, invoices | Unavailable | No endpoint in the integration scopes table |
| Real-time spend | Unavailable | Daily granularity only |

## Rate limits

From the Limits page (per minute unless noted; scope `user` means per Vercel user, so all of one installer's connections share it):

| Limit name | Limit | Window | Scope | Applies to |
|---|---|---|---|---|
| `api-deployments-get` | 500 | 60 s | user | Listing and reading deployments |
| `api-deployments-get-enterprise` | 2000 | 60 s | user | Same, Enterprise |
| `api-teams-get` | 600 | 60 s | user | `GET /v2/teams/{teamId}` |
| `api-integrations-configuration-get` | 120 | 60 s | user | Reading one integration configuration |

- The billing charges reference says requests "are rate limited per team" and report the limit in `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset`, without numbers. A `429` says to retry after `X-RateLimit-Reset`, which StackDash does not read, and a `503` (`billing_data_rate_limited` or `billing_data_unavailable`) carries `Retry-After`.
- Limits are per endpoint: hitting one does not block others.
- On a limit, the API returns `429` with `{ "error": { "code": "rate_limited", "message", "limit": { "remaining", "reset", "resetMs", "total" } } }`. `reset` is Unix seconds, `resetMs` Unix milliseconds. StackDash does not read this body: it retries the sync after the `Retry-After` header's delay when the response has one, otherwise after its own exponential backoff.
- Token requests have their own limit: `429` with `rate_limit_exceeded`, no numbers documented. Vercel asks integrations to cache tokens rather than request one per call, which StackDash does (see [Token lifetime and renewal](#token-lifetime-and-renewal)).
- Outside billing charges, `X-RateLimit-*` response headers are documented only for the analytics API, not for the general REST API.

StackDash syncs each connection hourly with at most 13 calls (the token renewal most syncs make, up to 10 deployment pages, shared by new deployments and a first sync's catch up, one billing read, and one more billing read on some syncs), far below these limits. A team's first sync makes that second billing read for the days before the month, and a later sync makes it for the previous month while Los Angeles is on one of a month's first 3 days: about 72 more billing reads a month.

## Plan restrictions

| Vercel plan | Billing charges | Contract commitments | Deployments and projects |
|---|---|---|---|
| Hobby | Not available (`billing` scope is Pro and Enterprise only) | Not available | Available |
| Pro | Available, subject to the installer's role | Empty (per endpoint description) | Available |
| Enterprise | Available, subject to the installer's role | Available | Available |

StackDash does not read `billing.plan`. A Hobby account (no `team_id`) skips the billing read, and a team whose plan or installer role is refused gets a `403`. In both cases the connection shows no spend and lists `billing:read` as missing, while deployments still sync.

## Webhooks

Received, through the shared webhook route (see [Webhooks](../adapters.md#webhooks)), with polling kept as the backfill and the only source of spend. They need no extra access.

| Item | Value |
|---|---|
| Registration | App level: the integration's one **Webhook URL**, `<SITE_URL>/api/webhooks/vercel`, receives every installation's deliveries |
| Subscribed events | `deployment.succeeded`, `deployment.error`, `integration-configuration.removed` |
| Signature | Header `x-vercel-signature`: the lowercase **hex HMAC SHA-1** of the raw request body, keyed with the integration's client secret (`VERCEL_CLIENT_SECRET`). Compared in constant time. Rotating the client secret in the console changes the webhook key too |
| Delivery id | The envelope's `id`. Vercel sends no delivery id header, so it is read from the body once the signature matches |
| Freshness | The envelope's `createdAt` (Unix milliseconds) must be within 25 hours of now, either side: Vercel's 24 hours of retries plus an hour for a last retry's delay and clock skew. Older is `stale` |
| Account | `payload.team.id`, or `payload.user.id` when the team is null (a Hobby account): the same external account the sync reads. A delivery for an account no workspace has connected is acknowledged and dropped |
| Delivery | 30 second timeout; non-2xx responses are retried with exponential backoff for up to 24 hours, then discarded |

Envelope: `{ id, type, createdAt, region, payload }`. Deployment payloads carry `payload.team.id`, `payload.user.id`, `payload.deployment.{id,url,name,meta}`, `payload.links.{deployment,project}`, `payload.target`, `payload.project.id`, `payload.plan`, `payload.regions`. StackDash reads `team.id`, `user.id`, `deployment.id`, `deployment.name`, `links.deployment`, and `target`, and never declares `meta` (Git commit fields), `url`, or `alias`.

What each event does:

- `deployment.succeeded` and `deployment.error` become **Deployment succeeded** and **Deployment failed**, built by the same function as the sync, with the same dedupe key (`<deployment id>:READY` or `:ERROR`), so a deployment pushed and then polled shows once. The event is dated to the envelope's `createdAt`, when Vercel generated it (see Unverified for how close that is to the `ready` time a poll reads). A delivery carries no error code, so a failure stored from a delivery has no "Error code" line at first. The next poll reads the deployment again (it re-reads the hour before its cursor) and fills that line in: an event already stored gains a body it was stored without, and nothing else of it changes, so its time, title, severity, and link stay the delivery's.
- `integration-configuration.removed` marks the account's connections as needing a reconnect at once, dated to the envelope's `createdAt`. A connection reconnected after that time is left to its next sync.
- Not subscribed: `deployment.ready` fires only for an integration that registers checks, which StackDash does not; `deployment.created` and `deployment.canceled` are states the timeline never shows; `project.created` and `project.removed` change nothing, because a Vercel account in StackDash is a team or a personal account, not a project. A delivery of any of these, if a console subscribes to it anyway, is acknowledged and ignored.
- A subscribed delivery StackDash cannot read (a payload Vercel has changed, or one that names neither a team nor a user) is acknowledged, dropped, and logged as `vercel.webhook.unreadable` with the event type only. It is the one sign that the push path has gone quiet while polling carries on, so watch for it beside `webhook.rejected`.

Replay: Vercel signs no timestamp header, but the signature covers the whole body, envelope `id` and `createdAt` included. A captured delivery posted again keeps its signed `id` and is acknowledged as a duplicate, and it cannot be re-sent under a new id or a fresh `createdAt` without the secret. Once it is more than 25 hours old it is refused as `stale`, well inside the 30 days StackDash keeps delivery ids.

Disabled installations still receive `project.created`, `project.removed`, and `integration-configuration.removed`.

On a local machine or a private network no delivery arrives, and Vercel works on polling alone, hourly. A simulated Vercel connection (`STACKDASH_SIMULATE_PROVIDERS=1`) runs the same verification with `STACKDASH_SIMULATED_WEBHOOK_SECRET` in place of the client secret.

## Interesting timeline events

From polling and webhooks, the adapter records two event types:

- `vercel.deployment.succeeded` (**Deployment succeeded**): a deployment reached `READY` in any environment. The title names the environment (Production, Staging, or Preview) and the project, and the event links to the deployment in the Vercel dashboard.
- `vercel.deployment.failed` (**Deployment failed**): a deployment reached `ERROR`. Severity is critical for production and warning otherwise, and the body carries `errorCode` when Vercel gives one.

A polled event is dated to the deployment's `ready` time, or `created` when `ready` is missing; a webhook event to the delivery's `createdAt`. Both are keyed `<deployment id>:<state>`, so each is stored once.

Both event types carry two attributes that figures count by, built by the same function on both paths, so a delivery and a poll of one deployment agree:

| Attribute | Value |
|---|---|
| `environment` | `production` when `target` is `production`, otherwise `preview`: a preview, a staging deployment, or no target at all |
| `target` | Vercel's own `target` when it is `production` or `staging`. Left out for a preview, which has none, and for any other value |

Deployment events stored before StackDash recorded these have neither, and so do events an older build stores while it still serves after the upgrade or after a rollback: an event is stored once and never gains attributes later. A figure that counts production deployments counts from when the release that added them began serving.

The adapter records nothing else: canceled deployments, promotion (`readySubstate`), slow builds, and new projects are not timeline events. Webhook-only and not received (see [Webhooks](#webhooks)): instant rollback (`deployment.rollback`), promotion (`deployment.promoted`), domain events.

## Permission risks

The connection page shows each scope's description before redirecting to Vercel. The risks behind them:

- **Deployment read is broad.** Vercel describes it as retrieving deployments "including build logs, a list of files and builds, and the file structure for a specific deployment". The token can list deployed files and read build logs, which can include secrets that leak into logs. StackDash calls only the list endpoint.
- **Project read would expose environment variable records.** `GET /v9/projects/{idOrName}` is in the `project` Read scope and its response includes an `env` array with `key`, `value`, and a `decrypted` flag. StackDash does not request that scope, and an adapter test fails if a sync calls any project path.
- **Team read includes member listing** (`GET /v2/teams/{teamId}/members`), so names and emails of teammates are reachable. StackDash does not call it.
- **Billing read** covers all charges for the team, every project included, regardless of which projects the user selected at install [inference: the endpoint is team-scoped and takes no project filter].
- A token expires within an hour, so a leaked one works until it expires (a long-lived token, from an integration created before short-lived tokens, works until the user uninstalls). The client secret can request a new token for every installation until it is uninstalled, so the secret is the credential to protect: server environment only, rotated with **Rotate Secret**. StackDash encrypts the token at rest and never sends it to the browser (Vercel also warns to call the API server side only).
- The token acts as the installing developer. If that person's role changes, data access changes with it, and if they leave the team, the installation is disabled.
- StackDash reads `team` only for the team name and slug at connect. Removing a scope later applies without user confirmation; adding one later needs every user to confirm.

## API limitations

- No refresh token and no revoke endpoint for integration tokens: a token is renewed with the client credentials grant, and uninstalling is the only revocation.
- No PKCE.
- Billing is daily only, USD only (per schema), up to 1 year per request, and JSONL rather than JSON.
- No billing data for Hobby, and none for roles outside Owner, Member, Developer, Security, Billing, and Enterprise Viewer.
- Billing data freshness is undocumented.
- Endpoint version drift: the scopes page lists `/v6/deployments` and `/v9/projects`; the current reference documents `/v7/deployments` and `/v10/projects`. StackDash calls `/v7/deployments`; whether the `deployment` scope covers it is listed under Unverified.
- `GET /v7/deployments` `url` can be null for incomplete uploads even though the schema marks it required. StackDash does not read `url`.
- The integration's Redirect URL is a single field, so one integration serves one StackDash origin. Local development needs its own integration (localhost redirect URLs are allowed) [inference].
- Unlisted integrations carry a **Community** badge. Listing on the public marketplace needs at least 500 active installations and a review. StackDash does not need listing: installs work through the `/new` link.

## Self-hosted registration steps

Every StackDash deployment registers its own Vercel integration, because the client secret and Redirect URL belong to one deployment.

1. In the Vercel dashboard, pick the team that will own the integration, open **Integrations**, then **Integrations Console**, then **Create**.
2. Fill in the required profile fields: **Name** (max 64 characters), **URL Slug** (max 32), **Developer**, **Contact email**, **Support contact email** (public), **Short Description** (max 40), **Logo** (square PNG, at least 256 px, not transparent), **Category** (for example Dev Tools), **Website**, **Documentation URL**, **EULA URL**, **Privacy Policy URL**, **Support URL**, **Overview** (max 768), and at least one **Feature media** image (16:9, 1920x1080 PNG).
3. **Redirect URL**: `<SITE_URL>/api/connections/vercel/callback`, where `<SITE_URL>` is the public origin of the StackDash deployment (for local development use `http://localhost:3000/api/connections/vercel/callback` in a separate integration).
4. **API Scopes**: set `billing` to Read, `deployment` to Read, `team` to Read, everything else to None. An integration registered earlier with `project` at Read: set it to None; Vercel applies the removal to every installation at once, with no confirmation.
5. **Webhook URL**: `<SITE_URL>/api/webhooks/vercel`, with the events `deployment.succeeded`, `deployment.error`, and `integration-configuration.removed` ticked and no others. Like the Redirect URL it is a single field, so one integration serves one origin; leave it empty for a local development integration, which no delivery can reach. Leave **Configuration URL** empty.
6. **Access Tokens**: turn on **Issue Only Short-Lived Access Tokens** when the console offers it at creation. Vercel's other page says a new integration always issues short-lived tokens and the setting cannot be turned off, so it may not appear. StackDash renews each token before it expires (see [Token lifetime and renewal](#token-lifetime-and-renewal)). An integration created before short-lived tokens keeps working on long-lived ones; **Expire Long-Lived Access Tokens** moves it, cannot be undone, and makes each Vercel connection ask for a reconnect once, an hour after saving.
7. Accept the Vercel Integrations Marketplace Agreement and submit.
8. Copy the client (integration) id and the client secret from the **Credentials** section at the bottom of the integration settings. **Rotate Secret** is available there.
9. Set the environment variables:

| Variable | Value | Notes |
|---|---|---|
| `VERCEL_CLIENT_ID` | Integration client id (`oac_…`) | Server only |
| `VERCEL_CLIENT_SECRET` | Integration client secret | Server only. Requests every access token (the code exchange and each renewal) and verifies webhook deliveries (`x-vercel-signature`). After **Rotate Secret**, renewals answer `invalid_client` until the new secret is deployed [inference]: syncs fail and are retried, and no user is asked to reconnect |
| `VERCEL_INTEGRATION_SLUG` | The URL Slug from step 2 | Needed to build `https://vercel.com/integrations/<slug>/new` |

The Redirect URL used in the token exchange must equal the one in the console. StackDash builds it from `NEXT_PUBLIC_SITE_URL`, or from the request origin when that is unset, so set the console value from the same origin.

## Sample responses

All samples below are **from documentation, not recorded**. Ids are the documentation's synthetic values; tokens are shown as placeholders. Arrays are trimmed.

Token exchange, `POST /v2/oauth/access_token`:

```json
{
  "token_type": "Bearer",
  "access_token": "<access-token>",
  "installation_id": "icfg_ijgU3GzRxyz7nGpwwsSmbNkI",
  "user_id": "2tUzTmv4ljvFVHifEf9TGdpH",
  "team_id": null
}
```

The same exchange on an integration that issues short-lived tokens adds `"expires_in"`, the token's lifetime in seconds (Migrating to Short-Lived Access Tokens; the exchange example above has no such field).

Renewal, `POST /v2/oauth/access_token` with `grant_type=client_credentials` and `installation_id` (Vercel's example, with its placeholders):

```json
{
  "access_token": "<access-token>",
  "token_type": "Bearer",
  "expires_in": 3600,
  "installation_id": "icfg_your_installation_id_here",
  "user_id": "your_user_id_here",
  "team_id": "your_team_id_here",
  "scope": "read:project"
}
```

A refused token request:

```json
{
  "error": {
    "code": "invalid_grant",
    "message": "Invalid installation authorization."
  }
}
```

One JSONL line from `GET /v1/billing/charges`. The documentation example renders numbers as strings and uses placeholders; the schema types `BilledCost`, `EffectiveCost`, and the quantities as numbers, and `Tags` as an object of strings:

```json
{
  "BilledCost": "123",
  "BillingCurrency": "USD",
  "ChargeCategory": "Adjustment",
  "ChargePeriodEnd": "string",
  "ChargePeriodStart": "string",
  "ConsumedQuantity": "1",
  "ConsumedUnit": "units",
  "EffectiveCost": "123",
  "PricingCategory": "Committed",
  "PricingCurrency": "USD",
  "PricingQuantity": "1",
  "PricingUnit": "units",
  "RegionId": "example_id",
  "RegionName": "Example Name",
  "ServiceCategory": "AI and Machine Learning",
  "ServiceName": "Example Name",
  "ServiceProviderName": "Example Name",
  "SkuId": "example_id",
  "Tags": "value"
}
```

`GET /v7/deployments`, trimmed (documentation example, numeric fields shown as strings there). StackDash reads only the fields listed under Deployments above:

```json
{
  "deployments": [
    {
      "uid": "dpl_2euZBFqxYdDMDG1jTrHFnNZ2eUVa",
      "name": "docs",
      "projectId": "example_id",
      "url": "docs-9jaeg38me.vercel.app",
      "inspectorUrl": "https://vercel.com/acme/nextjs/J1hXN00qjUeoYfpEEf7dnDtpSiVq",
      "created": "1609492210000",
      "createdAt": "123",
      "buildingAt": "1609492210000",
      "ready": "1609492210000",
      "readyState": "BLOCKED",
      "readySubstate": "PROMOTED",
      "state": "READY",
      "target": "production",
      "source": "cli",
      "type": "LAMBDAS",
      "errorCode": "BUILD_FAILED",
      "errorMessage": "The Deployment has been canceled because this project was not affected"
    }
  ],
  "pagination": {
    "count": "20",
    "next": "1540095775951",
    "prev": "1540095775951"
  }
}
```

`GET /v2/teams/{teamId}`, trimmed:

```json
{
  "id": "team_nllPyCtREAqxxdyFKbbMDlxd",
  "slug": "my-team",
  "name": "My Team",
  "billing": { "plan": "enterprise" },
  "membership": { "role": "BILLING" }
}
```

Rate limit error body (from the REST API errors page):

```json
{
  "error": {
    "code": "rate_limited",
    "message": "The rate limit of 6 exceeded for 'api-www-user-update-username'. Try again in 7 days",
    "limit": {
      "remaining": 0,
      "reset": 1571432075,
      "resetMs": 1571432075563,
      "total": 6
    }
  }
}
```

Webhook delivery, `deployment.succeeded`. Vercel publishes no example body for integration webhooks, so this is assembled from the field tables of the Webhooks API reference and the envelope on the Webhooks page, with synthetic ids. It is the source of `fixtures/webhook-deployment-succeeded.json`, which adds `payload.alias` (documented for `deployment.created` only) and a second `meta` key so the tests can prove neither is read; the `deployment.error` and `integration-configuration.removed` fixtures follow the same envelope with their own documented fields:

```json
{
  "id": "evt_exampleSucceeded0001",
  "type": "deployment.succeeded",
  "createdAt": 1793444701000,
  "region": "iad1",
  "payload": {
    "team": { "id": "team_LLHUOMOoDlqOp8wPE4kFo9pE" },
    "user": { "id": "2tUzTmv4ljvFVHifEf9TGdpH" },
    "deployment": {
      "id": "dpl_2euZBFqxYdDMDG1jTrHFnNZ2eUVa",
      "meta": { "githubCommitMessage": "example commit" },
      "url": "docs-9jaeg38me.vercel.app",
      "name": "docs"
    },
    "links": {
      "deployment": "https://vercel.com/acme/docs/J1hXN00qjUeoYfpEEf7dnDtpSiVq",
      "project": "https://vercel.com/acme/docs"
    },
    "target": "production",
    "project": { "id": "prj_exampleDocs" },
    "plan": "pro",
    "regions": ["iad1"]
  }
}
```

The test fixtures in `src/lib/adapters/vercel/fixtures/` are built from these documentation samples with synthetic values; none is recorded from a real Vercel account.

## Unverified

Could not be confirmed from documentation on 2026-10-31. Check each with a test install:

- Whether the external installation flow also runs in a popup, and whether redirecting to `next` or straight to StackDash gives the better result.
- The status code and error body an API call returns for a long-lived token whose installation was uninstalled (as opposed to disabled). Renewing a short-lived token then answers `400 invalid_grant` (Migrating to Short-Lived Access Tokens, checked 2026-12-02).
- Whether a new integration's console shows **Issue Only Short-Lived Access Tokens** or issues short-lived tokens with no setting at all: Building Integrations with Vercel REST API says to turn it on at creation, and Migrating to Short-Lived Access Tokens says new integrations always issue them and it cannot be turned off (both checked 2026-12-02). Check when registering the integration.
- Whether a Hobby install's code exchange or client credentials response always names the user. StackDash no longer needs `user_id` for a team, and refuses a Hobby install only when neither response carries it (see [When `user_id` is missing](#when-user_id-is-missing)). No real code exchange has been observed yet: check a team and a Hobby install on the first test install.
- Whether any endpoint can revoke an integration token. `DELETE /v3/user/tokens/{tokenId}` exists for user tokens; its use with integration tokens is not documented.
- Whether installing with the `billing` scope on a Hobby account succeeds (with billing calls failing), or is blocked.
- Whether `team_id` is always null for Hobby installs now that Vercel calls them "Hobby teams" in places.
- Billing data freshness, and how long a past day can still change, including the days before the month a team's first sync reads once, and whether a month's last Vercel day is final once it ends: the month is read again only until the next month's third Vercel day ends.
- That every charge period is exactly one Los Angeles day, as the reference says, and whether `from` and `to` select rows by `ChargePeriodStart` or by any overlap with the range. StackDash handles either: a row that starts before the month it is read for is left out of that month, and a row that is not one Los Angeles day leaves its days out.
- Whether a `404` on a billing request ever means that the endpoint is not enabled for the team rather than no costs in that range, and whether the two carry different `error.code` values. Vercel documents one `404` for both, with no body or error code (List FOCUS billing charges and the OpenAPI spec, checked 2026-12-02). StackDash reads it as no costs, so a team whose endpoint is not enabled shows a month to date of 0 with no missing-permission notice. A team that logs `vercel.billing.month_not_found` on every sync for a whole month is likely one of them, and the logged `error.code` shows whether the two cases can be told apart.
- Whether the month request answers `200` with no rows or `404` between 00:00 UTC on the 1st and the start of the month's first Vercel day (07:00 or 08:00 UTC), when no charge period starts in the range. That depends on whether `from` and `to` select by `ChargePeriodStart` or by overlap. Either way the month to date is 0, because StackDash reads a `404` on the month request as no costs, and a `404` is logged as `vercel.billing.month_not_found`. Check the first live sync on the 1st of a month before 08:00 UTC.
- Decimal precision of `BilledCost` and `EffectiveCost` (sub-cent values or not), and whether they arrive as JSON numbers or strings in practice.
- Exact key names inside `Tags` for the project id and name.
- Whether `GET /v1/billing/contract-commitments` returns the $20 Pro commitment or an empty body for Pro.
- The numbers behind the per team rate limit on `GET /v1/billing/charges`.
- Maximum `limit` for `GET /v7/deployments`, and that `pagination.next` is meant to be passed as `until`.
- Whether the `deployment` Read scope, documented against `/v6/deployments`, also authorizes `/v7/deployments`.
- Whether deployment listing is restricted to the projects selected at install, and whether billing charges are (presumed not).
- That the `deployment.succeeded` and `deployment.error` webhooks still arrive for an integration without the `project` scope. The webhook docs tie no event to a scope.
- Whether a newly created Community integration needs a Vercel review before users outside the owning team can install it.
- Whether the installation deep link `https://vercel.com/d/dashboard/integrations/{slug}/{installationId}` (documented for native integrations) also works for connectable account integrations, which would make a better "uninstall in Vercel" link.
- That a delivery's account id (`payload.team.id`, otherwise `payload.user.id`) equals the external account the connection stored: the team id for a team install, and the user id from the token responses for a Hobby account. Check in particular that a Hobby account's deliveries send a null team (`team: null` or `team: { id: null }`, both accepted) rather than a team id the token exchange did not return; otherwise every Hobby delivery, uninstalls included, finds no connection (`webhook.no_targets`).
- Whether a `deployment.error` delivery ever carries an error code. None is documented, so a failure first seen by webhook is stored without one until the next poll adds it.
- How close a delivery's `createdAt` is to the `ready` time the deployments list reports for the same deployment. `deployment.succeeded` fires after blocking checks pass, so another integration's check can delay it.

## Alternative considered: Sign in with Vercel

Sign in with Vercel apps use a standard OAuth flow (`https://vercel.com/oauth/authorize`, token at `https://api.vercel.com/login/oauth/token`, revoke at `https://api.vercel.com/login/oauth/token/revoke`), with required PKCE (`S256`), 1 hour access tokens, refresh tokens via `offline_access`, and finer permissions such as Billing (Read Only), Deployments (Read Only), and Activity Events (Read Only). It is the narrower and safer option, but Vercel states that "permissions for issuing API requests and interacting with team resources are currently in private beta", so StackDash uses a Vercel Integration instead until it is generally available.

## Sources

All checked 2026-10-31.

- [Building Integrations with Vercel REST API](https://vercel.com/docs/integrations/create-integration/vercel-api-integrations): token exchange, response, scopes table, disabled configurations, scope changes. Checked 2026-10-31. "Use short-lived access tokens" (the **Issue Only Short-Lived Access Tokens** setting, and not using the code exchange's token) checked 2026-12-02, and the code exchange example still showing `user_id` checked 2026-12-02.
- [Migrating to Short-Lived Access Tokens](https://vercel.com/docs/integrations/create-integration/short-lived-access-tokens): token lifetime, the client credentials request and response, caching with a lock per installation, token request errors, **Expire Long-Lived Access Tokens**. Checked 2026-12-02.
- [vercel/example-marketplace-integration](https://github.com/vercel/example-marketplace-integration) at `a06457a4` (2026-11-07): Vercel's reference integration, `lib/vercel/installation-token.ts` (renewal with the client id and secret in the form body, the installation id checked) and `lib/vercel/external-api.ts` (`user_id` optional). Not documentation. Checked 2026-12-02.
- [Requirements for listing an Integration](https://vercel.com/docs/integrations/create-integration/submit-integration): Redirect URL, API scopes, webhook events, external installation flow and callback parameters, single installation per scope. Checked 2026-10-31.
- [Create an Integration](https://vercel.com/docs/integrations/create-integration): console steps, credentials and secret rotation, Community badge, listing requirements. Checked 2026-10-31.
- [Upgrade an Integration](https://vercel.com/docs/integrations/create-integration/upgrade-integration): `/integrations/:slug/new` replaces `/oauth/authorize`. Checked 2026-10-31.
- [Permissions and Access](https://vercel.com/docs/integrations/install-an-integration/manage-integrations-reference): permission descriptions, disabled integrations. Checked 2026-10-31.
- [Add a Connectable Account](https://vercel.com/docs/integrations/install-an-integration/add-a-connectable-account): install and uninstall steps. Checked 2026-10-31.
- [Using the Integrations REST API](https://vercel.com/docs/integrations/create-integration/marketplace-api): installation deep links. Checked 2026-10-31.
- [List FOCUS billing charges](https://vercel.com/docs/rest-api/billing/list-focus-billing-charges): charge periods of one Los Angeles day, one `404` for "the endpoint is not enabled for this team, or no billing costs exist for it in the requested range" with no body or error code, per team rate limits. Checked 2026-12-02 (page `last_updated` 2026-12-02).
- [List FOCUS contract commitments](https://vercel.com/docs/rest-api/billing/list-focus-contract-commitments). Checked 2026-10-31.
- [Changelog: Access billing usage and cost data via API (2026-02-19)](https://vercel.com/changelog/access-billing-usage-cost-data-api). Checked 2026-10-31.
- [vercel usage CLI](https://vercel.com/docs/cli/usage): role restriction, units. Checked 2026-10-31.
- [List deployments](https://vercel.com/docs/rest-api/deployments/list-deployments). Checked 2026-10-31.
- [Retrieve a list of projects](https://vercel.com/docs/rest-api/projects/retrieve-a-list-of-projects). Checked 2026-10-31.
- [Get a Team](https://vercel.com/docs/rest-api/teams/get-a-team). Checked 2026-10-31.
- [Retrieve an integration configuration](https://vercel.com/docs/rest-api/integrations/retrieve-an-integration-configuration) and [Delete an integration configuration](https://vercel.com/docs/rest-api/integrations/delete-an-integration-configuration). Checked 2026-10-31.
- [OpenAPI spec](https://vercel.com/openapi.json): deprecated `from`/`to` on deployments, `env` on project detail. Checked 2026-10-31. The single `404` response of `GET /v1/billing/charges`, with a description and no `content` schema, checked 2026-12-02.
- [Limits: rate limits](https://vercel.com/docs/limits#rate-limits). Checked 2026-10-31.
- [REST API errors](https://vercel.com/docs/rest-api/errors): the `{ "error": { "code", "message" } }` error body, of which StackDash logs only `error.code`. Checked 2026-12-02.
- [Make your first Vercel API request](https://vercel.com/docs/rest-api/getting-started): `teamId`, `401`/`403`/`429` handling. Checked 2026-10-31.
- [Webhooks API reference](https://vercel.com/docs/webhooks/webhooks-api): payloads, `x-vercel-signature`, retries. Checked 2026-11-16.
- [Webhooks](https://vercel.com/docs/webhooks): integration Webhook URL and event checkboxes, envelope with `createdAt` in Unix milliseconds. Checked 2026-11-16.
- [Request headers, `x-vercel-signature`](https://vercel.com/docs/headers/request-headers#x-vercel-signature): HMAC SHA-1, constant-time comparison. Checked 2026-11-16.
- [Sign in with Vercel: Authorization Server API](https://vercel.com/docs/sign-in-with-vercel/authorization-server-api) and [Scopes and Permissions](https://vercel.com/docs/sign-in-with-vercel/scopes-and-permissions). Checked 2026-10-31.
- [Vercel Community: Integration installation access token (2026-01-05)](https://community.vercel.com/t/integration-installation-access-token/30847): a Vercel staff answer that the token is long-lived, superseded by the short-lived token pages above. Checked 2026-10-31.

## Go or no-go

**Go.** StackDash connects through a Vercel Integration with three read-only scopes and access tokens that expire within an hour, renewed with the client credentials grant before they run out. It records finished deployments (succeeded and failed) from hourly polling and from webhooks, and month-to-date billed spend by charge category from the FOCUS billing charges, with each month's final total once its last Vercel day has ended, plus the net spend of each of the 62 days before a team's first sync. The limits a user can trip on: billing needs a Pro or Enterprise team and an installer with an Owner, Member, Developer, Security, Billing, or Enterprise Viewer role, so a Hobby account or a Viewer install gets deployments only; spend is USD only; Vercel's days run midnight to midnight in Los Angeles, 7 or 8 hours from the UTC days the dashboard shows; the `deployment` read scope reaches build logs and files that StackDash never calls; and the installation is disabled if the installing developer leaves the team. Nothing has been checked against a live Vercel account (see [Unverified](#unverified)).
