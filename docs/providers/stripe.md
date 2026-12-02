# Stripe

Provider id: `stripe`. Verification: documentation only.

StackDash reads your Stripe fees and revenue, and payment, refund, customer, and subscription events, to show them next to your costs. It installs as a Stripe App with five read-only permissions and never writes to Stripe. This is separate from StackDash billing its own customers.

All facts below come from Stripe's documentation, checked 2026-10-31. Anything not confirmed by a doc is in [Unverified](#unverified).

## Summary

| Item | Value |
|---|---|
| Authentication | Stripe App with OAuth 2.0 (`stripe_api_access_type: "oauth"`, `distribution_type: "public"`) |
| Install link | `https://marketplace.stripe.com/oauth/v2/authorize?client_id=...&redirect_uri=...&state=...` once the app is published; until then the external test link in `STRIPE_APP_EXTERNAL_TEST_LINK` (see [Install link](#install-link)) |
| Token endpoint | `POST https://api.stripe.com/v1/oauth/token`, HTTP Basic auth with the app developer account's secret key |
| Access token lifetime | 1 hour |
| Refresh token | Rotated on every refresh, expires 1 year after it was issued or last rotated |
| Account id | `stripe_user_id` in the token response (`acct_...`) |
| Permissions | `event_read`, `charge_read`, `customer_read`, `subscription_read`, `balance_read`. All read-only |
| API base | `https://api.stripe.com/v1` |
| Units | Integer amounts in the smallest currency unit, lowercase ISO 4217 currency, Unix timestamps in seconds (UTC) |
| Events history | `GET /v1/events` goes back up to 30 days, so an account's payments count from the first whole UTC day of those 30 days, not from 62 days back like its revenue and fees |
| Rate limits | 100 requests per second per account in live mode, 25 in sandboxes, 25 per endpoint by default |
| Before review | Up to 25 external testers per app |
| Webhooks | Received for live mode and test mode installs at `/api/webhooks/stripe`, each delivery reaching only connections of its mode, with polling as the backfill (see [Webhooks](#webhooks)) |

## Connection

### How a user connects

1. In StackDash, the user picks Stripe in the provider catalog and sees the permissions and what is stored (see [Disclosure copy](#disclosure-copy)).
2. StackDash redirects to the install link with a fresh `state`.
3. On Stripe, the user picks an account, reviews the permissions, and installs the app. The user needs Apps administrator rights on that account.
4. Stripe redirects to `<SITE_URL>/api/connections/stripe/callback?code=ac_...&state=...`.
5. StackDash checks `state`, then exchanges the code for tokens on the server.

### Install link

```
https://marketplace.stripe.com/oauth/v2/authorize?client_id=${clientId}&redirect_uri=${redirectUrl}&state=${state}
```

| Parameter | Notes |
|---|---|
| `client_id` | The app's client id, shown in the install links in the Dashboard |
| `redirect_uri` | Optional. Must exactly match one entry in `allowed_redirect_uris` in the manifest. If omitted, Stripe uses the first entry. Live mode requires HTTPS |
| `state` | Recommended for CSRF protection. Stripe returns it unchanged. Use a unique, unguessable value and do not put sensitive data in it |

Links differ by where the app is installed:

- External test links (the **External test** or **External testing** section of the app in the Dashboard) work before the app is published. Use these until it is. Stripe's publishing guide calls them channel install links and documents no path for them.
- Public links (the **Settings** tab) only work after the app is published to the Stripe App Marketplace. App review needs the live mode public link.
- There are separate links for live mode, the legacy test mode sandbox, and general sandboxes. Send each tester the link for the environment they will install into.

Which link **Connect Stripe** sends a user to:

| `STRIPE_APP_EXTERNAL_TEST_LINK` | Connect Stripe goes to |
|---|---|
| Not set | The public link above. Use it once Stripe has published the app, and while the app is in review |
| Set | That link, with `redirect_uri` and `state` set by StackDash exactly as for the public link. A `client_id` already on the copied link is kept: Stripe gives each environment's public link its own client id, and does not say whether an external test link carries the one of its environment ([Unverified](#unverified) item 4). A link without one, or with an empty one, gets `STRIPE_APP_CLIENT_ID` |

- The value must start with `https://marketplace.stripe.com/oauth/v2/`. That is the documented prefix of the public link and the assumed prefix of the external test link, whose path Stripe does not document ([Unverified](#unverified) item 15). Anything else is refused, and so is a path with an encoded `/` or `\` (`%2F`, `%5C`), which could leave that prefix once Stripe decodes it: **Connect Stripe** fails with a reference and logs `connections.start_failed` with a message naming the variable, and the instance overview shows Stripe as **Invalid** with the same message and counts it in its "needs attention" line. The message never shows the value.
- An instance holds one link, so it supports one environment through **Connect Stripe**: copy the **Live mode link** for production and the **Test mode link** for a development instance. The test mode key (`STRIPE_APP_TEST_SECRET_KEY`) still redeems a test mode install's code, whichever link was used.

### Code exchange

The callback receives a one-time `code` that is valid for 5 minutes.

```bash
curl -X POST https://api.stripe.com/v1/oauth/token \
  -u sk_live_***: \
  -d code=ac_*** \
  -d grant_type=authorization_code
```

- Authentication is the **app developer account's secret API key** as the Basic auth username, with an empty password. There is no separate client secret, and `client_id` is not sent to the token endpoint.
- The key must match the environment of the link the user installed from:

| Link used | Key for the exchange and refreshes |
|---|---|
| Live mode link | App developer account's live mode secret key |
| Test mode link | App developer account's test mode secret key |
| Sandbox link | The app's managed sandbox secret key |

- Stripe's docs say to carry the link type in `state`. StackDash does not: `state` stays an opaque token. StackDash exchanges the code with the live mode key and, if Stripe refuses it and `STRIPE_APP_TEST_SECRET_KEY` is set, again with the test mode key, then records the mode from `livemode` in the response.
- Stripe warns that a restricted key, an access token, or a refresh token in place of the secret key fails with a permissions error. So the exchange needs a full secret key, not a restricted key. See [Permission risks](#permission-risks).

Response fields:

| Field | Use |
|---|---|
| `access_token` | Bearer token for API calls. Stored encrypted. Never logged |
| `refresh_token` | Stored encrypted. Never logged |
| `stripe_user_id` | The connected account id (`acct_...`). The connection's external id |
| `livemode` | `true` for live mode installs. Stored with the credential. A test mode account's name in StackDash ends in "(test mode)" |
| `scope` | Documented value is `stripe_apps` |
| `token_type` | `bearer` |
| `stripe_publishable_key` | Not read or stored |

The response has no `expires_in`. StackDash sets the access token's expiry to the time of the exchange plus 1 hour.

### API calls

The access token is the API key. Stripe's own check is `curl https://api.stripe.com/v1/customers -u "{{ ACCESS_TOKEN }}"`, which is Basic auth with the token as username. StackDash sends the equivalent, `Authorization: Bearer <access_token>`. The token is already scoped to the installing account, so StackDash sends no `Stripe-Account` header.

A connection's account is the one the exchange recorded (`stripe_user_id`). A sync handed any other account, as after a reconnect that installed the app on another Stripe account, refuses it before any request. The account is then marked not covered on the connection page and skipped until a reconnect lists it again, instead of failing every hour.

StackDash pins the API version with the `Stripe-Version` header to `2026-10-28.endive`, the version the API reference examples used on 2026-10-31.

### Refresh

```bash
curl -X POST https://api.stripe.com/v1/oauth/token \
  -u sk_live_***: \
  -d refresh_token={{ REFRESH_TOKEN }} \
  -d grant_type=refresh_token
```

- Access tokens expire after 1 hour. Refresh tokens expire after 1 year.
- Every refresh returns a new refresh token and the previous one expires. The new one is valid for a year from then, so a connection that syncs at least once a year never hits refresh token expiry.
- Because the old refresh token dies on use, **refreshes for one connection are serialized**. Two workers refreshing at once would mean one of them uses a dead token and the connection looks revoked. StackDash takes the connection's refresh lock, re-reads the stored credential inside it, refreshes only if still needed, and saves the new access token, refresh token, and expiry in one write before releasing the lock.
- If the save after a successful refresh fails, the stored refresh token is already dead. StackDash logs it (`credential_refresh.not_saved`) and does not retry with the old token: the connection asks to be reconnected on its next sync.
- Refreshes use the secret key of the environment recorded at the exchange. A test mode install falls back to `STRIPE_APP_SECRET_KEY` when `STRIPE_APP_TEST_SECRET_KEY` is not set.

### Test mode, live mode, and sandboxes

- A connection is one Stripe account in one environment, and live and test data never mix. Polled data comes from each connection's own mode's key, and each webhook delivery reaches only connections of the mode its `livemode` names (see [Webhooks](#webhooks)). StackDash records a connection's mode beside it (`connections.mode`) when the grant completes.
- `livemode=false` on objects and events does not say which kind of sandbox it came from.
- Sandbox installs of a public app need `sandbox_install_compatible: true` in the manifest and use the managed sandbox keys. StackDash does not support general sandbox installs: it has no setting for a managed sandbox key. It supports live mode and, for development, the legacy test mode link.

### Disconnect and uninstall

- Users uninstall the app in the Stripe Dashboard: **Settings** > **Installed apps**, the app's menu, **Uninstall**. Only an administrator can do this.
- Stripe sends `apps.install.deleted` and `account.application.deauthorized` when an account uninstalls the app. On API versions before 2026-09-30 the install events are named `app.install.created`, `app.install.updated`, and `app.install.deleted`. StackDash receives both uninstall events (and the older name) by webhook for live mode and test mode installs, and marks the account's connections of that mode as needing a reconnect at once (see [Webhooks](#webhooks)).
- Stripe documents no token revocation endpoint for Stripe Apps OAuth. Connect's `POST https://connect.stripe.com/oauth/deauthorize` is documented for Connect OAuth only; do not use it here (see [Unverified](#unverified)).
- So "Disconnect" in StackDash deletes the stored tokens, keeps the Stripe history already synced, and tells the user to uninstall the app in the Stripe Dashboard to remove StackDash's access on Stripe's side.
- An instance without the webhook secret for a mode (`STRIPE_WEBHOOK_SECRET` for live mode, `STRIPE_WEBHOOK_TEST_SECRET` for test mode, unless the account installed the app in both modes, whose test mode events also reach the live endpoint) gets no uninstall event for that mode: the uninstall shows up as a failed refresh or a failed API call with a valid token, and the next sync marks the connection as needing reconnection and stops syncing it. Uninstalling one mode's install never marks the other mode's connection of the same account.

### External testers and review

- An unpublished public app can be installed by up to 25 external testers. External testing is for testing only.
- Testers need Apps administrator rights on their Stripe account. After install, every member of that account can use the app.
- If the published version is already installed on an account, it must be uninstalled before the test version can be installed.
- Changing the external test version updates every tester's install.
- Testers must be told the app is in development and has not been reviewed by Stripe.
- Publishing needs Stripe's app review, about 4 business days. Any change to the app or the listing needs review again.

When to set and remove `STRIPE_APP_EXTERNAL_TEST_LINK`:

1. **Before review**: set it to the external test link, so testers (at most 25 accounts) can connect Stripe from StackDash. Without it nobody can, because the public link does not work yet.
2. **Submitting for review**: remove it and redeploy. Stripe's review team installs through the live mode public link, which works for them before publication, and the publishing guide says to replace the external test link with the public link before submitting ([Publish your app](https://docs.stripe.com/stripe-apps/publish-app), "OAuth 2.0"). While it is in review, testers cannot connect new accounts; installs they already made keep syncing.
3. **Rejected**: set it again while you fix the app, and remove it before submitting again.
4. **Published**: leave it unset. The public link works for everyone.

Reaching the Connect page in review: sign-up is invite only, and sign-in is GitHub only. Create a GitHub account for Stripe's review team, invite its primary verified email with `npm run invite` ([Deploy, Invite testers](../operations/deploy.md#4-invite-testers)), and give its sign-in details under **Test credentials of test accounts** in the review submission, with the steps: **Sign in**, **Continue with GitHub**, then in the personal workspace **Connections**, **Connect Stripe**.

Turn on two-factor authentication with an authenticator app (TOTP) for that account, and put its setup key in the test credentials with the instruction: add the key to any authenticator app, and enter the 6-digit code it shows when GitHub asks after the password. Without two-factor authentication the reviewer cannot sign in: GitHub asks a new browser for a device verification code sent to the account's email, and "will not ask you to perform device verification when you have 2FA enabled" ([Verifying new devices when signing in](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/verifying-new-devices-when-signing-in)). Stripe accepts this: "Disable multi-factor authentication or provide instructions for reviewers to pass it" ([Publish your app](https://docs.stripe.com/stripe-apps/publish-app), "Test credentials of test accounts"). Its submission checklist asks for credentials that "don't require 2FA", which a GitHub account cannot meet without the email code, so the instructions are the route that works.

## Packaging the Stripe App

A Stripe App is a small project built and uploaded with the Stripe CLI and its `apps` plugin. StackDash's app only exists to request permissions and issue OAuth tokens. It has no UI in the Stripe Dashboard.

Tooling, as documented on 2026-10-31:

- Stripe CLI 1.25.0 or later (`stripe version`).
- Stripe Apps CLI plugin 1.19.0 or later: `stripe plugin install apps`, check with `stripe apps -v`.
- Node.js 22 or later, and pnpm 10 (pnpm 11 is not supported).

Commands:

```bash
stripe login
stripe apps create stackdash-connector
cd stackdash-connector
stripe apps grant permission "event_read" "Read payment, customer, subscription, and refund events to show them on your StackDash timeline"
stripe apps grant permission "charge_read" "Show succeeded, failed, and refunded payments on your StackDash timeline"
stripe apps grant permission "customer_read" "Show new customers on your StackDash timeline. StackDash does not store customer names or emails"
stripe apps grant permission "subscription_read" "Show new and canceled subscriptions on your StackDash timeline"
stripe apps grant permission "balance_read" "Read balance transactions to total Stripe fees and revenue. StackDash does not read your current balance"
stripe apps upload
```

Manifest (`stripe-app.json`, the v1 manifest that `stripe apps create` generates):

```json
{
  "id": "com.example.stackdash-connector",
  "version": "0.0.1",
  "name": "StackDash connector",
  "icon": "./icon.png",
  "distribution_type": "public",
  "stripe_api_access_type": "oauth",
  "allowed_redirect_uris": [
    "https://stackdash.example.com/api/connections/stripe/callback"
  ],
  "permissions": [
    { "permission": "event_read", "purpose": "Read payment, customer, subscription, and refund events to show them on your StackDash timeline" },
    { "permission": "charge_read", "purpose": "Show succeeded, failed, and refunded payments on your StackDash timeline" },
    { "permission": "customer_read", "purpose": "Show new customers on your StackDash timeline. StackDash does not store customer names or emails" },
    { "permission": "subscription_read", "purpose": "Show new and canceled subscriptions on your StackDash timeline" },
    { "permission": "balance_read", "purpose": "Read balance transactions to total Stripe fees and revenue. StackDash does not read your current balance" }
  ]
}
```

Manifest fields that matter:

| Field | Value | Notes |
|---|---|---|
| `id` | Globally unique slug | Validated by Stripe on first upload. Each self-hosted install picks its own |
| `name` | Display name | Public apps must not include the words "Stripe", "app", "free", or "paid" |
| `icon` | Relative path to a 300 x 300 PNG | |
| `distribution_type` | `public` | Required for OAuth and for external testers |
| `stripe_api_access_type` | `oauth` | Cannot be changed after the first upload |
| `allowed_redirect_uris` | Callback URLs | The first entry is the default redirect |
| `permissions` | Array of `{ permission, purpose }` | `purpose` is shown to the installing user |
| `sandbox_install_compatible` | Omit | Only for general sandbox installs, which StackDash does not support |

A v2 manifest (`stripe-app.yaml`) also exists. It nests the same values under `declarations` (`distribution_type`, `stripe_api_access_type`, `allowed_redirect_uris`, `stripe_api_access.permissions`). `stripe apps migrate` converts v1 to v2. Either works; keep whichever `stripe apps create` produces.

An app uploaded earlier also asked for `invoice_read` and `payout_read`, with older purposes. To match the code: run `stripe apps revoke permission "invoice_read"` and `stripe apps revoke permission "payout_read"`, set the other purposes to the ones above in the manifest, raise `version`, upload, and release the new version (or set it as the external test version). Stripe asks every installed account to reauthorize an app whose permissions changed ([Versions and releases](https://docs.stripe.com/stripe-apps/versions-and-releases)). StackDash needs no new permission, so a connection is expected to keep syncing before its account reauthorizes, but Stripe does not document what an install does in that time (item 14 in [Unverified](#unverified)).

Account restrictions for the account that owns the app:

- One public app per Stripe account. Private apps can sit alongside it.
- A Stripe account with Connect enabled cannot publish an app.
- Publishing requires an activated account.

## Permissions

| Permission | Why StackDash needs it | What it also allows |
|---|---|---|
| `event_read` | Poll `GET /v1/events` for the timeline | Lists and retrieves all event types. Event payloads embed full objects, including customer emails and billing details |
| `charge_read` | The `charge.*` payment and refund events on the timeline | Full charge objects, including `billing_details` and `receipt_email` |
| `customer_read` | Customer events for "new customer" | Full customer records: names, emails, phone numbers, addresses |
| `subscription_read` | The subscription created and ended events | Full subscription objects |
| `balance_read` | Balance transactions, for fees and revenue. StackDash does not read the current balance | Balance only |

Not requested: `invoice_read` and `payout_read`. Revenue comes from balance transactions, and StackDash shows no invoice or payout. Invoices include `customer_email` and `customer_name`, and payouts the destination bank account id, so leaving both out keeps that data out of reach.

No write permission is requested. `balance_transaction_source_read` is not requested: StackDash does not expand `source` on balance transactions.

### Permission risks

- `customer_read`, `charge_read`, and `event_read` let StackDash read personal data about the user's customers. StackDash discards it at the parse boundary (see [Privacy](#privacy)), but the access is real and must be disclosed.
- Stripe's permission model is per object type. There is no field-level restriction, so data minimization is StackDash's job.
- The code exchange and every refresh use the app developer account's full secret key. Whoever runs a StackDash instance holds a live secret key for their app's Stripe account. Use a dedicated Stripe account that only owns the app and processes no payments, so that key can move no money.

### Disclosure copy

The connect screen lists the five permissions, each with its purpose from the manifest above, then this under **Data collected**:

- Stripe fees per currency, this month and last 30 days
- Revenue net of refunds per currency, this month and last 30 days
- Payment, refund, new customer, and subscription events with Stripe ids, dates, and each payment's amount and currency
- Never customer names, emails, addresses, or card details

> Tokens are encrypted and stay on the server. You can disconnect at any time, and the provider's own settings let you revoke access too.

## Data

All list endpoints share cursor pagination: `limit` (1 to 100, default 10), `starting_after`, `ending_before`, and a `has_more` flag. Results come newest first. Most list endpoints accept `created[gt]`, `created[gte]`, `created[lt]`, `created[lte]` as Unix seconds.

| Metric or event | Endpoint | Key fields | Label |
|---|---|---|---|
| Stripe fees (`stripe.fees.<window>.<currency>`) | `GET /v1/balance_transactions` | `fee_details[].amount`, `fee_details[].currency`, `fee_details[].type`, `type`, `amount`, `currency`, `created` | Verified, spending |
| Revenue net of refunds (`stripe.revenue.<window>.<currency>`) | `GET /v1/balance_transactions` | `amount`, `type`, `currency`, `created` | Verified, revenue |
| Timeline events | `GET /v1/events` | `id`, `type`, `created`, `data.object.id`, plus the allowlisted fields of the object | Verified |

`<window>` is `month` (this calendar month, UTC) or `last_30_days`, and `<currency>` is the lowercase currency code. StackDash does not call `GET /v1/charges`, `GET /v1/invoices`, `GET /v1/subscriptions`, `GET /v1/balance`, or `GET /v1/payouts`: fees and revenue come from balance transactions alone, and customers and subscriptions appear only as timeline events.

### Fees

- `fee` is the total fee on a balance transaction in the smallest currency unit, positive when assessed. `fee_details` breaks it down: each entry has `amount`, `currency`, `type`, `application`, and `description`. Documented `type` values: `application_fee`, `payment_method_passthrough_fee`, `stripe_fee`, `tax`, `withheld_tax`.
- StackDash's "Stripe fees" is the sum of `fee_details[].amount` where `type` is `stripe_fee`, `payment_method_passthrough_fee`, or `tax`, grouped by `currency`. `application_fee` is not counted: that goes to a Connect platform, not Stripe.
- Some fees arrive as their own balance transactions with `type` `stripe_fee`, `stripe_fx_fee`, or `tax_fee` and a negative `amount`. StackDash counts those too, as `-amount`, so fees billed outside a charge are not missed. Fee credits net into the total, and a currency whose fees net to a credit gets no fee figure for that window or day, which is logged.
- Balance transactions are in the account's settlement currency. If a charge is in EUR and the account settles in USD, the balance transaction is in USD with an `exchange_rate`. StackDash does not read `exchange_rate` (a float) and never converts currencies.

### Revenue

- Revenue is the sum of balance transactions with `type` `charge` or `payment` (gross `amount`) and `refund` or `payment_refund` (negative `amount`), per settlement `currency`, for this month and the last 30 days. They line up with fees in the same currency.
- StackDash does not read charges or invoices for revenue: an invoice payment also creates a charge, so adding the sources would count it twice. Totals are never summed across currencies.

### How balance transactions are read

The account's sync cursor keeps each finished UTC day's fees and revenue per currency, for every day of this month and of the last 30 days, and for one such day a read stopped inside, the totals from the second it stopped at. A sync reads only what it does not hold yet:

1. Every transaction from 00:00 UTC on the earlier of the first of the month and the day the last 30 days start in (`created[gte]`), newest first, up to the page that reaches the newest day it keeps. When the list ends first, as for an account with up to 100 balance transactions in those days, this one request reads every day again, the kept ones too, and the sync needs no other.
2. The days it keeps nothing for before that, where an earlier read stopped short, as one range (`created[gte]` and `created[lt]`). When the newest of them is the day a read stopped inside, the range ends at the second that read stopped at, so it goes on from there.
3. The day the last 30 days start in, from the second they start to the end of that day. A whole day's total cannot give that part, so it is read whenever that day had a transaction, unless a read above already held all of it.

Each read pages newest first with `limit=100` and `starting_after`. A sync starts no page once 30 seconds of these reads have passed, or after 100 pages (10,000 transactions), and the next sync goes on from what it kept: the days it read whole and, for the day it stopped inside, the second it stopped at. A day is kept once it ended an hour before the sync: until then every sync reads it again, so a transaction Stripe lists a little after its `created` time still counts (item 16 in [Unverified](#unverified)).

A window is reported only when every one of its transactions is known, so a figure is never partial. While a read is catching up, a window it has not reached is left out of that sync, the figure the last complete sync stored stays the latest reading, and the sync logs `stripe.balance_transactions.incomplete`. A finished UTC day with more balance transactions than one sync reads (at most 10,000, fewer when Stripe answers slowly) is read over several syncs, each going on from the second the last one stopped at. A day is read in parts only once it may be kept, so while today alone holds more than that, the windows are not reported until an hour after it ends and the syncs after have read it.

### Past days on the first sync

An account's first sync stores the 62 days before it too (see [Past days on the first sync](../adapters.md#past-days-on-the-first-sync)), so the dashboard compares revenue and fees on the day Stripe connects:

- It reads balance transactions from 00:00 UTC 62 days back, within the same 30 seconds and 100 pages.
- Each UTC day from then to yesterday is stored as that day's reading of this month's keys, `stripe.revenue.month.<currency>` and `stripe.fees.month.<currency>`: the revenue and fees of that day's transactions by the rules above, per currency, zero on a day without any, and revenue below zero on a day of refunds. A currency seen on any of those days gets this month's and the last 30 days' figures too, zero when nothing happened in them.
- A day whose fees net to a credit has no fee reading, and is logged. When this month's fees net to a credit, no day has a fee reading, because a past day is stored only beside its current reading.
- A read that stops at that budget stores only the days after the oldest transaction's day. An account with more balance transactions in those 62 days than one sync reads gets the newest days its pages reach: when they stop inside the previous month, the dashboard compares the week but not the month. Only the first sync states past days, so the later syncs that complete this month and the last 30 days add none of the days it missed.
- The last 30 days have no past days: they are a rolling window, not a running total. Later syncs read as in [How balance transactions are read](#how-balance-transactions-are-read).

### Timeline events by polling

`GET /v1/events` with `types[]` set to these six (up to 20 names; `type` and `types` cannot be combined):

| Stripe event type | Timeline entry | Object fields read |
|---|---|---|
| `charge.succeeded` | Payment succeeded | `id`, `amount`, `currency` |
| `charge.failed` | Payment failed | `id`, `amount`, `currency`, `failure_code` |
| `charge.refunded` | Payment refunded, or partially refunded | `id`, `amount`, `amount_refunded`, `currency`, `refunded` |
| `customer.created` | New customer | `id` only |
| `customer.subscription.created` | Subscription created | `id`, `status` |
| `customer.subscription.deleted` | Subscription ended | `id`, `status` |

The adapter polls `charge.succeeded`, `charge.failed`, and `charge.refunded` for payments (Unverified item 1), reading `amount`, `amount_refunded`, `currency`, `refunded`, and `failure_code` from the charge. Payment titles carry the amount and its currency, formatted with the currency's own number of minor digits, one payment at a time and never summed: "Payment succeeded: $49.00", "Payment failed: ¥1,900", "Payment refunded: €49.00", and "Payment partially refunded: $9.00 of $49.00 so far". Stripe sends `charge.refunded` for every refund of a charge and `amount_refunded` is the running total, so a partial refund's title says "so far". A charge without an amount or currency gets the title alone. A failed payment's body is its `failure_code` as a plain sentence ("The card issuer declined the payment."); a code StackDash does not list reads "Stripe gave a reason StackDash does not recognize. Open the payment in your Stripe Dashboard to see it." The code itself is never shown.

Polling algorithm:

1. First sync: `created[gte]` = now minus 30 days, `limit=100`, page with `starting_after` = last id of the previous page until `has_more` is `false`. A sync reads at most 10 pages (1,000 events) and logs it when it stops there. Then the cursor keeps the oldest event's time, and each later sync reads on from it (`created[lte]`) with the pages its new events leave, down to the first sync's start or 30 days back, whichever is later, so a busy account catches up over several syncs. Once that read is done, the account's payments count from the first whole UTC day it covers (see [Events](../adapters.md#events)), and until then from its first day.
2. Later syncs: `created[gte]` = the `created` of the newest event seen. Timestamps are whole seconds, so overlap at the boundary is expected. StackDash dedupes on the Stripe event id: a workspace stores each event id once.
3. `/v1/events` only goes back 30 days. If a connection has not synced for more than 30 days, events in the gap are gone. StackDash logs the gap and reads from 30 days back. On an instance that receives webhooks for the connection's mode, an event delivered by webhook is stored when it happens, so the gap only loses what a delivery also missed.
4. Each event's `data` is rendered in the API version that was current when the event was created (`api_version`), not the pinned `Stripe-Version`. The schemas accept only the few fields above and ignore everything else, so older shapes still parse.
5. `data.object` is a full snapshot that contains personal data. StackDash parses it with an allowlist schema and drops the raw payload at once. It is never logged.

### Units, granularity, freshness

- Amounts: integers in the smallest currency unit. Zero-decimal currencies (for example JPY) have no minor unit, so `100` means 100 yen. StackDash stores `amountMinor` plus currency and formats it with the currency's exponent.
- Currency: Stripe returns lowercase three-letter ISO codes. StackDash normalizes them to uppercase ISO 4217 at the parse boundary.
- Timestamps: Unix seconds, UTC.
- Granularity: per object. StackDash totals fees and revenue per currency over two windows: this calendar month (UTC) and the last 30 days, and on an account's first sync per UTC day for the 62 days before it.
- Freshness: the API reflects objects as soon as they exist. A balance transaction has `status` `pending` until its `available_on`, but its `fee` is already set, and StackDash counts pending transactions too. StackDash syncs hourly, so fees and revenue are up to an hour old. Timeline events arrive within a minute where the instance receives webhooks for the connection's mode.

## Achievements

StackDash evaluates these for each project the Stripe accounts are assigned to, from the Stripe data it has stored, after each sync (see [Achievements](../adapters.md#achievements)). A project earns each one once, and it stays private until an owner or admin publishes it.

Counts only, never amounts. The payment and subscription ladder is the same on Polar. Payments count `stripe.charge.succeeded` events, subscriptions `stripe.customer.subscription.created`, and customers `stripe.customer.created`. Days and hours are London time.

| Id | Title | How it is earned |
|---|---|---|
| `stripe.payments.first` | First Stripe payment recorded | Earned when StackDash records the first successful Stripe payment. |
| `stripe.payments.10` | 10 Stripe payments recorded | Earned when StackDash records the 10th successful Stripe payment. |
| `stripe.payments.100` | 100 Stripe payments recorded | Earned when StackDash records the 100th successful Stripe payment. |
| `stripe.payments.1000` | 1,000 Stripe payments recorded | Earned when StackDash records the 1,000th successful Stripe payment. |
| `stripe.payments.payday` | Payday: 10 payments in one day | Earned when StackDash records 10 successful Stripe payments on one London calendar day. |
| `stripe.payments.while_you_slept` | While you slept: a payment between midnight and 5 am | Earned when StackDash records a successful Stripe payment between midnight and 5 am London time. |
| `stripe.subscriptions.first` | First Stripe subscription recorded | Earned when StackDash records the first new Stripe subscription. |
| `stripe.subscriptions.10` | 10 Stripe subscriptions recorded | Earned when StackDash records the 10th new Stripe subscription. |
| `stripe.customers.first` | First Stripe customer recorded | Earned when StackDash records the first new Stripe customer. |
| `stripe.customers.100` | 100 Stripe customers recorded | Earned when StackDash records the 100th new Stripe customer. |

## Rate limits and request budget

- Global: 100 requests per second per account in live mode, 25 in sandboxes. Most endpoints also have a limit of 25 requests per second each.
- Concurrency: about 50 in-flight requests in live mode. List requests are the expensive kind.
- Exceeded limits return `429` with a `Stripe-Rate-Limited-Reason` header: `global-rate`, `endpoint-rate`, `global-concurrency`, `endpoint-concurrency`, or `resource-specific`. A `429` without that header is a lock timeout (`code: lock_timeout`). StackDash retries the sync later for both, after `Retry-After` when Stripe sends one, otherwise with exponential backoff and full jitter.
- **Read request allocation:** an account's read requests must average no more than 500 per transaction over a rolling 30 days, with a minimum of 10,000 read requests per month. A quiet account with few payments has about 10,000 reads a month. StackDash syncs hourly, and each sync lists the balance transactions and the events, one request each while each list fits in a page of 100 (for balance transactions, those of this month and the last 30 days): 1,440 reads a month for a quiet account. An account with more balance transactions reads from now back to the page that reaches the days it keeps, plus one request for the part of the day the last 30 days start in when that day had a transaction. A busy account needs more pages, and its transactions raise its allocation. A sync that catches up, such as an account's first, which lists 62 days of balance transactions, reads up to 100 pages of them within 30 seconds. Which account this allocation is charged to for Stripe Apps OAuth calls is not documented (see [Unverified](#unverified)).
- Every outbound call times out after 15 seconds.

## Privacy

StackDash stores only:

- Connection: `stripe_user_id`, `livemode`, `scope`, encrypted `access_token` and `refresh_token`, the access token's expiry, connected at, last synced at.
- Stripe event ids (`evt_`), as the timeline's dedupe key. No other Stripe object id is stored.
- Stripe fees and revenue net of refunds, as totals in minor units per currency, for this month and the last 30 days. The account's sync cursor holds the same totals for each finished UTC day of those windows and, for a day a read stopped inside, the second it stopped at (the one after the oldest transaction it read) with that day's totals from then on, so later syncs read only what they do not hold. No balance transaction id or other balance transaction field is kept.
- Per timeline event: its type, its `created` time, and its title. A payment title carries the charge's `amount`, or for a refund `amount_refunded` and `amount`, with its currency. A failed payment's body is a fixed sentence chosen by `failure_code`, never the code itself.

Never store, never log:

- Names, emails, phone numbers, addresses: `name`, `email`, `phone`, `address`, `shipping`, `billing_details`, `receipt_email`, `customer_email`, `customer_name`, `customer_phone`, `customer_address`, `customer_shipping`.
- Card and payment method details: `payment_method_details` (brand, last 4, expiry, fingerprint, country), `payment_method`, `source`, `card`, payout `destination`.
- Free text that users or their customers can fill with anything: `description`, `metadata`, `statement_descriptor`, `failure_message`, `last_payment_error.message`, `fee_details[].description`.
- Secrets and keys: `client_secret` on payment intents, `stripe_publishable_key`, the developer secret key.
- Raw event payloads and raw API responses.
- `exchange_rate` (a float, and not needed).

A unit test syncs fixtures full of synthetic personal data and asserts that the metrics and events the adapter emits contain none of it, and none of the forbidden field names.

## Webhooks

StackDash receives Stripe's webhooks for live mode and test mode installs through the shared webhook route (see [Webhooks](../adapters.md#webhooks)), so a payment reaches the timeline within a minute instead of on the next hourly sync. Polling keeps running: it fills in fees, revenue, and any event a delivery missed. The app already holds `event_read`, so webhooks need no extra permission.

| Item | Value |
|---|---|
| Where the endpoints live | Two endpoints on the app owner's account, both at `<SITE_URL>/api/webhooks/stripe` with **Listen to events on Connected accounts**: one in live mode and one in test mode. Events from installs arrive with `account` set to the installing account, the connection's account id (`stripe_user_id`) |
| Signature | `Stripe-Signature: t=<timestamp>,v1=<signature>`: hex HMAC SHA-256 of `<t>.<raw body>` keyed with the endpoint's `whsec_` signing secret. Stripe gives each endpoint its own secret, and a different one in each mode ([Webhooks](https://docs.stripe.com/webhooks), "Retrieving your endpoint's secret"), so StackDash checks a delivery against `STRIPE_WEBHOOK_SECRET` (live mode endpoint) and `STRIPE_WEBHOOK_TEST_SECRET` (test mode endpoint), each one that is set. Every `v1` entry is compared in constant time and one must match, which covers a secret being rolled. Other schemes (`v0`, which Stripe adds to sandbox events) are ignored |
| Tolerance | 5 minutes either side of StackDash's clock, the default of Stripe's libraries. Stripe signs each delivery attempt afresh, so a retry is never stale |
| Delivery id | The Stripe event id (`evt_...`), read from the body once the signature matches. Stripe retries an event under the same id, so a retry is acknowledged as a duplicate. The id is inside the signed body, so a captured delivery cannot be sent again under a new one |
| Events | `charge.succeeded`, `charge.failed`, `charge.refunded`, `customer.created`, `customer.subscription.created`, `customer.subscription.deleted`: the six the sync polls, mapped by the same function with the same allowlists, so a pushed event and the same event polled later share a dedupe key (the event id) and show once |
| Mode | Every event and uninstall names its mode from the event's `livemode`, and reaches only connections of that mode, in every workspace that includes the account. A delivery only the test mode secret verifies must be a test mode one, or it is refused with `422`, so that secret can never reach a live connection. StackDash records a connection's mode when it is granted, and the database refuses a connected Stripe connection without one, so every connection a delivery can reach has its mode |
| Uninstall | `apps.install.deleted` (`app.install.deleted` on endpoints pinned before 2026-09-30) and `account.application.deauthorized`, in either mode. Either marks the account's connections of that mode as needing a reconnect at once. A connection granted again after the event's `created` time (a reconnect) is left to its next sync, because deliveries arrive late and out of order |
| Ignored | Events without `account` (the app owner's own account), event types the timeline does not show, and an object the allowlist rejects. Each is acknowledged so Stripe stops retrying, and none is stored. A rejected object is logged by event type only, and the next sync fails on the same event, which is where it surfaces |
| Not pushed | Fees and revenue stay polled |

The payment events are the `charge.*` ones the sync polls (Unverified item 1), not `payment_intent.*`: a payment intent event is a different Stripe event with its own id, so pushing it beside a polled charge event would show one payment twice.

**Both modes, one URL.** A public app's test mode install sends its events only to test mode endpoints, and an account that installed the app in both modes sends its test mode events to the live mode endpoint as well ([Handle different modes](https://docs.stripe.com/stripe-apps/handling-modes#webhooks), [Event behavior depends on install mode](https://docs.stripe.com/stripe-apps/build-backend#event-behavior-depends-on-install-mode)). Stripe is expected to send both copies under one event id, which makes the second a duplicate that is acknowledged and dropped, but neither page says so (Unverified item 13). A Stripe account id is the same in both modes, so StackDash routes each delivery by the mode its `livemode` names: a live payment never lands on a test mode connection, and a test mode uninstall never marks a live one. `livemode: false` does not say which kind of sandbox an event came from, and StackDash's app is not sandbox compatible, so every non-live event here is from the test mode sandbox.

Nothing is stored from a delivery but the timeline event the sync would store: `data.object` goes through the allowlists above and the raw body is dropped. Rejected deliveries are logged by reason only, never with their body.

## Self-hosted setup

Every self-hosted instance registers its own Stripe App, because the app's redirect URLs and the secret key used for the token exchange belong to one deployment.

1. Create or pick a Stripe account just for the app. It must not have Connect enabled. Activate it if you will publish. Each account can own only one public app.
2. Install the Stripe CLI (1.25.0 or later), run `stripe login` with that account, install the apps plugin (`stripe plugin install apps`, 1.19.0 or later). Node.js 22 or later and pnpm 10 are required.
3. Run `stripe apps create <your-app-name>`. Pick a globally unique app id.
4. Edit `stripe-app.json` as in [Packaging the Stripe App](#packaging-the-stripe-app). Set `allowed_redirect_uris` to `["<SITE_URL>/api/connections/stripe/callback"]`, with `<SITE_URL>` your public HTTPS origin. Add the five permissions with `stripe apps grant permission`.
5. Run `stripe apps upload` from the app directory. The authentication type is fixed after this.
6. In the Dashboard, open **Created apps** in the account's live mode, select the app, click **Set external test version**, pick the uploaded version, and set **Access** to **Anyone with the link**.
7. On the **External test** tab, under **Test OAuth**, copy the install link for the environment your users will install into (the **Live mode link** for production, the **Test mode link** for a development instance) into `STRIPE_APP_EXTERNAL_TEST_LINK`. Then, on the **Settings** tab, copy the `client_id` query parameter of the public link for the same environment (**Live mode link** for production, **Test mode link** for a development instance) into `STRIPE_APP_CLIENT_ID`. Do not take it from the external test link: while that link is set its own `client_id` is used, and `STRIPE_APP_CLIENT_ID` is first used once you remove it, which is when Stripe's review team installs through the public link. Stripe shows the public links before publication and gives each environment its own client id ([OAuth 2.0](https://docs.stripe.com/stripe-apps/api-authentication/oauth), "Publish your app").
8. Optional, for webhooks: in the Dashboard, in the account's live mode, open **Developers**, **Webhooks**, add an endpoint at `<SITE_URL>/api/webhooks/stripe`, select **Listen to events on Connected accounts**, and choose the eight events in [Webhooks](#webhooks). Copy its signing secret (`whsec_...`) into `STRIPE_WEBHOOK_SECRET`. To push test mode installs' events too, switch the Dashboard to test mode and add a second endpoint at the same URL with the same settings, and copy its signing secret into `STRIPE_WEBHOOK_TEST_SECRET`. Without either, Stripe is polled only.
9. Set the environment variables below and restart StackDash. On Vercel, redeploy after changing one.
10. To go beyond 25 testers, submit the app for review. Remove `STRIPE_APP_EXTERNAL_TEST_LINK` before you submit, and keep it removed once the app is published: see [External testers and review](#external-testers-and-review).

Environment variables (server only, never `NEXT_PUBLIC_`):

| Variable | Value | Required |
|---|---|---|
| `STRIPE_APP_CLIENT_ID` | The `client_id` of the public link on the app's **Settings** tab, from step 7: the **Live mode link** for production, the **Test mode link** for a development instance. Not the external test link's | Yes |
| `STRIPE_APP_SECRET_KEY` | Live mode secret key (`sk_live_...`) of the account that owns the app. Used as Basic auth username for code exchange and refresh of live mode installs | Yes, for live mode installs |
| `STRIPE_APP_TEST_SECRET_KEY` | Test mode secret key (`sk_test_...`) of the same account. Used for installs from the test mode link | Only to support test mode installs |
| `STRIPE_APP_EXTERNAL_TEST_LINK` | The external test install link from step 7, starting with `https://marketplace.stripe.com/oauth/v2/`. **Connect Stripe** goes there instead of the public link, which works only after publication. Any other value is refused | Until you submit the app for review. Leave it unset during review and after publication |
| `STRIPE_WEBHOOK_SECRET` | Signing secret (`whsec_...`) of the live mode webhook endpoint from step 8. Verifies live mode deliveries to `/api/webhooks/stripe`, and the test mode events of an account installed in both modes, which Stripe sends there too | Only to receive live mode webhooks. A delivery while neither webhook secret is set is answered `503` |
| `STRIPE_WEBHOOK_TEST_SECRET` | Signing secret (`whsec_...`) of the test mode webhook endpoint from step 8. Verifies test mode deliveries only: one it alone verifies that is not a test mode event is refused | Only to receive test mode webhooks |

There is no OAuth client secret for Stripe Apps; the secret key takes that role. Do not use a restricted key: Stripe documents that the exchange fails with one.

## Sample responses

All samples are from documentation, not recorded. Trimmed and synthetic.

Token exchange and refresh (same shape for both):

```json
{
  "access_token": "{{ ACCESS_TOKEN }}",
  "livemode": true,
  "refresh_token": "{{ REFRESH_TOKEN }}",
  "scope": "stripe_apps",
  "stripe_publishable_key": "pk_live_***",
  "stripe_user_id": "acct_***",
  "token_type": "bearer"
}
```

`GET /v1/balance_transactions?limit=3`:

```json
{
  "object": "list",
  "url": "/v1/balance_transactions",
  "has_more": false,
  "data": [
    {
      "id": "txn_1MiN3gLkdIwHu7ixxapQrznl",
      "object": "balance_transaction",
      "amount": -400,
      "available_on": 1678043844,
      "created": 1678043844,
      "currency": "usd",
      "description": null,
      "exchange_rate": null,
      "fee": 0,
      "fee_details": [],
      "net": -400,
      "reporting_category": "transfer",
      "source": "tr_1MiN3gLkdIwHu7ixNCZvFdgA",
      "status": "available",
      "type": "transfer"
    }
  ]
}
```

`GET /v1/events?limit=3` (the documented example is a `setup_intent.created` event; `data.object` trimmed):

```json
{
  "object": "list",
  "url": "/v1/events",
  "has_more": false,
  "data": [
    {
      "id": "evt_1NG8Du2eZvKYlo2CUI79vXWy",
      "object": "event",
      "api_version": "2019-02-19",
      "created": 1686089970,
      "data": {
        "object": {
          "id": "seti_1NG8Du2eZvKYlo2C9XMqbR0x",
          "object": "setup_intent",
          "created": 1686089970,
          "livemode": false,
          "status": "requires_confirmation"
        }
      },
      "livemode": false,
      "pending_webhooks": 0,
      "request": { "id": null, "idempotency_key": null },
      "type": "setup_intent.created"
    }
  ]
}
```

`GET /v1/balance`:

```json
{
  "object": "balance",
  "available": [{ "amount": 666670, "currency": "usd", "source_types": { "card": 666670 } }],
  "connect_reserved": [{ "amount": 0, "currency": "usd" }],
  "livemode": false,
  "pending": [{ "amount": 61414, "currency": "usd", "source_types": { "card": 61414 } }]
}
```

App install object, from the `apps.install.created` webhook event:

```json
{
  "object": "apps.install",
  "id": "appinst_1234",
  "account": "acct_1234",
  "app": "app_1234",
  "permissions_granted": [],
  "channel": "public",
  "created": 123,
  "livemode": true,
  "status": "installed"
}
```

## Unverified

Not yet confirmed with a test app and a test account:

1. **Event permissions for `payment_intent.*`.** Stripe says each event type needs at least one matching permission, but the event to permission table did not render in the docs. `payment_intent.succeeded` and `payment_intent.payment_failed` may need `payment_intent_read`, which StackDash does not request. So StackDash uses `charge.succeeded`, `charge.failed`, and `charge.refunded` for payments, which `charge_read` covers.
2. Whether `event_read` alone returns every event type from `GET /v1/events`, or only those whose object permissions are also granted.
3. Which account's read allocation (500 reads per transaction, 10,000 a month minimum) is charged for Stripe Apps OAuth calls: the installing account or the app developer account.
4. Whether an external test link carries a `client_id`, and if it does, whether it is the one on the public link of the same environment, and the format beyond the `ca_` prefix. Stripe's screenshot of the **Settings** tab on [OAuth 2.0](https://docs.stripe.com/stripe-apps/api-authentication/oauth), "Publish your app", shows a different `client_id` on each of the live mode, test mode, and sandbox public links.
5. The error returned by the token endpoint for a used, expired, or revoked refresh token (likely an OAuth `invalid_grant`), and what an API call returns after uninstall. The adapter maps both to "needs reconnection".
6. The query parameters on the callback when a user cancels or declines the install (Connect OAuth uses `error` and `error_description`; not documented for Stripe Apps).
7. Whether `http://localhost` redirect URIs are accepted for test mode installs. Only live mode is documented as requiring HTTPS.
8. Whether an uninstall immediately invalidates outstanding access tokens, and whether any API revokes a Stripe Apps OAuth grant from StackDash's side. Connect's `/oauth/deauthorize` is not documented for Stripe Apps.
9. Whether `stripe apps upload` accepts an app with no UI views. The scaffold from `stripe apps create` includes a view, and the docs say auth-only apps should remove unnecessary UI.
10. Whether external testing works from a live account that is not activated. Docs require activation for publishing only.
11. Which `fee_details[].type` values cover all Stripe processing fees for every payment method (for example whether some fees post later as separate `stripe_fee` balance transactions).
12. Whether **Listen to events on Connected accounts** is offered on an app owner account without Connect enabled. The Stripe Apps event docs say to use it and do not mention Connect.
13. Whether the two copies of a test mode event that an account installed in both modes sends, one to each endpoint, carry the same event id. [Handle different modes](https://docs.stripe.com/stripe-apps/handling-modes#webhooks) and [Event behavior depends on install mode](https://docs.stripe.com/stripe-apps/build-backend#event-behavior-depends-on-install-mode) say only that the event goes to both endpoints, and [Webhooks](https://docs.stripe.com/webhooks), "Handle duplicate events", warns that two separate Event objects can be sent for one occurrence. If the ids differ, both copies are accepted, both name test mode, and the test mode connection shows the event twice: the timeline's dedupe key is the event id, and a poll of the account's events shares only one of the two ids.
14. That an account which has not yet reauthorized after the permission change keeps working with its earlier grant. Stripe's page says users are prompted to reauthorize, not what an install does until then.
15. That the external test (channel) install link is under `https://marketplace.stripe.com/oauth/v2/`. Stripe documents the public link's path only; the **External test** tab shows the external test link as a copy button with no URL ([Test your app externally](https://docs.stripe.com/stripe-apps/test-app), [OAuth 2.0](https://docs.stripe.com/stripe-apps/api-authentication/oauth)). Third parties report `/oauth/v2/chnlink_.../authorize`. A link of another shape cannot be used with `STRIPE_APP_EXTERNAL_TEST_LINK`: it is refused as **Invalid**.
16. That a balance transaction's `amount`, `currency`, `type`, `created`, and `fee_details` never change once it is listed, and that `GET /v1/balance_transactions` lists it within an hour of its `created` time. The API reference offers only retrieve and list for balance transactions and says the list is newest first, but not how soon a new transaction appears in it. StackDash keeps a day's totals once the day ended an hour before a sync, and for a day a read stopped inside, the totals from the second it stopped at. An account whose balance transactions of this month and the last 30 days fit in one page has every day read again each sync, so its kept totals are restated. A busier account's are not read again: a transaction that changed, or appeared later than that, would be missing from them until the day leaves both windows.

## Go or no-go

Go. Self-serve OAuth with five read-only permissions. StackDash reads Stripe fees and revenue net of refunds per currency from balance transactions, and payment, refund, customer, and subscription events, by hourly polling and, where the instance has the signing secrets, by webhook. Limits a user can trip on: installing needs Apps administrator rights on the Stripe account; until the app is published, at most 25 accounts can install it from the external test link; only live mode and test mode installs work, not general sandboxes; a UTC day with more balance transactions than one sync reads (at most 10,000) holds back new fee and revenue figures for the windows that hold it until syncs have read it, over several syncs for a past day and, for today, from an hour after it ends; and events more than 30 days old cannot be read. Items 1 to 3 in [Unverified](#unverified) are still open.

## Sources

All checked 2026-10-31, except the webhook pages, checked 2026-11-16, the mode routing pages ([Handle different modes](https://docs.stripe.com/stripe-apps/handling-modes), [Event behavior depends on install mode](https://docs.stripe.com/stripe-apps/build-backend#event-behavior-depends-on-install-mode), and "Retrieving your endpoint's secret" in [Webhooks](https://docs.stripe.com/webhooks)), checked 2026-11-18, the versions and permissions pages (`stripe apps revoke permission`, reauthorization on a permission change), checked 2026-11-22, and the install link and review pages ([OAuth 2.0](https://docs.stripe.com/stripe-apps/api-authentication/oauth), "Create your OAuth install link" and "Publish your app"; [Test your app externally](https://docs.stripe.com/stripe-apps/test-app); [Publish your app](https://docs.stripe.com/stripe-apps/publish-app), "OAuth 2.0" and "Test credentials of test accounts"; GitHub's [Verifying new devices when signing in](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/verifying-new-devices-when-signing-in)), checked 2026-12-02, as was [API: list all balance transactions](https://docs.stripe.com/api/balance_transactions/list) for how a sync reads it.

- [Stripe Apps: OAuth 2.0](https://docs.stripe.com/stripe-apps/api-authentication/oauth)
- [Stripe Apps: API authentication methods](https://docs.stripe.com/stripe-apps/api-authentication)
- [Stripe Apps: permissions reference](https://docs.stripe.com/stripe-apps/reference/permissions)
- [Stripe Apps: versions and releases](https://docs.stripe.com/stripe-apps/versions-and-releases)
- [Stripe Apps: app manifest reference](https://docs.stripe.com/stripe-apps/reference/app-manifest)
- [Stripe Apps: create an app](https://docs.stripe.com/stripe-apps/create-app)
- [Stripe Apps: upload and install your app](https://docs.stripe.com/stripe-apps/upload-install-app)
- [Stripe Apps: test your app externally](https://docs.stripe.com/stripe-apps/test-app)
- [Stripe Apps: publish your app](https://docs.stripe.com/stripe-apps/publish-app)
- [Stripe Apps: migrate a plugin to an OAuth 2.0 app](https://docs.stripe.com/stripe-apps/plugins/oauth)
- [Stripe Apps: enable sandbox support](https://docs.stripe.com/stripe-apps/enable-sandbox-support)
- [Stripe Apps: server-side logic](https://docs.stripe.com/stripe-apps/build-backend)
- [Stripe Apps: listen for events](https://docs.stripe.com/stripe-apps/events)
- [Support: how can I uninstall an app](https://support.stripe.com/questions/how-can-i-uninstall-an-app)
- [API: list all events](https://docs.stripe.com/api/events/list)
- [API: the Event object](https://docs.stripe.com/api/events/object)
- [API: types of events](https://docs.stripe.com/api/events/types)
- [API: the Balance Transaction object](https://docs.stripe.com/api/balance_transactions/object)
- [API: list all balance transactions](https://docs.stripe.com/api/balance_transactions/list)
- [API: the Balance object](https://docs.stripe.com/api/balance/balance_object)
- [API: the Charge object](https://docs.stripe.com/api/charges/object)
- [API: list all charges](https://docs.stripe.com/api/charges/list)
- [API: the Invoice object](https://docs.stripe.com/api/invoices/object)
- [API: the Subscription object](https://docs.stripe.com/api/subscriptions/object)
- [API: list subscriptions](https://docs.stripe.com/api/subscriptions/list)
- [API: the Payout object](https://docs.stripe.com/api/payouts/object)
- [API: pagination](https://docs.stripe.com/api/pagination)
- [Rate limits](https://docs.stripe.com/rate-limits)
- [Webhooks](https://docs.stripe.com/webhooks), "Verify signatures manually"
- [Stripe Apps: handle different modes](https://docs.stripe.com/stripe-apps/handling-modes)
- [Stripe Apps: event behavior depends on install mode](https://docs.stripe.com/stripe-apps/build-backend#event-behavior-depends-on-install-mode)
- [Connect OAuth reference](https://docs.stripe.com/connect/oauth-reference) (for the deauthorize endpoint that does not apply here)
