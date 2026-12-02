# GitHub

Provider id: `github`. Verification: documentation only. Docs checked 2026-11-16.

StackDash reads your GitHub billing usage by product, including Actions minutes, storage, and Copilot, plus star counts and new forks, and puts pull requests merged, issues opened, releases published, and new stars on the timeline. It installs as a GitHub App with six read-only permissions, and receives GitHub's webhooks so that pull requests, issues, stars, an uninstall, a suspension, or a revoked authorization reach StackDash within a minute. Releases arrive by the hourly sync.

## Go or no-go

**Go.** A GitHub App with six read-only permissions covers everything StackDash reads: billing usage by product and SKU (Actions minutes, storage, Copilot, and every other metered product), star counts, new forks, merged pull requests, opened issues, and published releases, plus the check that whoever connects an organization is one of its owners. Organization data uses short-lived installation access tokens. Personal account billing is only readable with a user access token, so a personal account connection keeps the user's refresh token.

The limits a user can trip on: billing needs the enhanced billing platform, so an account still on legacy billing gets stars, forks, and activity but no spend. An organization install needs an organization owner; a member's install becomes a request the owner approves. Connecting needs the account's owner too: an organization owner, or the personal account itself. Only the first 100 repositories of an installation are read. Enterprise accounts are out of scope. Since 2026-06-01 every Copilot plan is billed in GitHub AI Credits, not premium requests ([changelog](https://github.blog/changelog/2026-06-01-updates-to-github-copilot-billing-and-plans/)); premium requests now only apply to Copilot Pro and Pro+ annual plans that stayed on legacy billing. So StackDash reads `GET /organizations/{org}/settings/billing/ai_credit/usage` for Copilot spend, and `premium_request/usage` only for a month with no AI credit rows.

Releases come from each repository's events feed, which needs only Metadata read. The `release` webhook and the release list need Contents read, which also reads every covered repository's code, and an installer cannot leave out one permission ("Choosing permissions for a GitHub App": they "see and grant the repository and organization permissions that the app requested"). So StackDash does not ask for it, and releases reach the timeline within about an hour, or up to about 7 hours when GitHub's feed lags. Pull requests read and Issues read are optional for an installation made before they were added: it keeps syncing billing, stars, forks, and releases, and the connection lists the permissions it lacks until the owner accepts them on GitHub.

## Connection

GitHub App, installed on a user or organization account, plus a one-time user authorization (web application flow) that proves the authorizing user owns the installation's account: an active owner of the organization, or the personal account itself.

| Item | Value |
|---|---|
| Install URL | `https://github.com/apps/<GITHUB_APP_SLUG>/installations/new?state=<state>` (browser navigation) |
| Setup URL | `<SITE_URL>/api/connections/github/callback`. GitHub redirects here after install with `installation_id` |
| User authorize URL | `GET https://github.com/login/oauth/authorize` (browser navigation) |
| User token URL | `POST https://github.com/login/oauth/access_token` |
| Callback URL (user authorization) | `<SITE_URL>/api/connections/github/callback` (same route as the setup URL) |
| API base URL | `https://api.github.com` |
| API version header | `X-GitHub-Api-Version: 2026-03-10` (latest). `2022-11-28` is supported until 2028-03-10. Requests without the header get `2022-11-28` |
| App JWT | RS256, signed with the app private key. `iat` 60 seconds in the past, `exp` at most 10 minutes ahead (StackDash uses 9), `iss` = client ID (recommended) or app ID. StackDash sends the App ID |
| Installation access token | 1 hour. Minted with the JWT. Starts with `ghs` and an underscore. Since 2026-04-27 new tokens roll out in a longer stateless format (that prefix, the app ID, an underscore, then a JWT), so never assume 40 characters |
| User access token | 8 hours (`expires_in: 28800`), starts with `ghu` and an underscore. Only when "Expire user authorization tokens" is on (the default) |
| Refresh token | 6 months (`refresh_token_expires_in: 15897600`), starts with `ghr` and an underscore, rotates on every use |
| Private key | PEM, PKCS#1 (`BEGIN RSA PRIVATE KEY`). Never expires. Up to 25 keys per app, for rotation |

### Install

1. A workspace owner or admin clicks Connect GitHub. StackDash creates a random `state` bound to the session and workspace (short TTL, single use) and redirects to the install URL. "Sharing your GitHub App" documents `state` on the install URL as a way to correlate an installation to a user.
2. On GitHub the user picks the account (personal or organization), chooses all or selected repositories, and approves the permissions.
3. GitHub redirects to the setup URL with `installation_id`. In practice it also sends `setup_action` (`install` or `update`) and the `state`, but `setup_action` is not in the official docs (see Unverified).
4. **Never trust `installation_id` from the query string.** The setup URL docs warn that it can be spoofed and say to generate a user access token and check that the installation belongs to that user. So the callback does not save anything yet. It starts the web application flow below.

If an organization member without owner rights installs, GitHub sends the owner a request instead of installing ([requesting a GitHub App](https://docs.github.com/en/apps/using-github-apps/requesting-a-github-app-from-your-organization-owner)). The callback then shows "Waiting for an organization owner to approve the StackDash GitHub App" and creates no connection. Whether the redirect carries `setup_action=request` and no `installation_id` is unverified. Once the owner approves it, only an organization owner can connect the organization (see [User authorization](#user-authorization-verifies-the-installation)), and connecting in StackDash takes a workspace owner or admin, so the message asks the member for an organization owner who is also an owner or admin of the workspace.

### User authorization (verifies the installation)

Do **not** enable "Request user authorization (OAuth) during installation": when it is on, GitHub disables the setup URL and always uses the first callback URL. Run the flow explicitly instead.

Authorize query: `client_id`, `redirect_uri` (must exactly match a registered callback URL), `state` (new value, bound to the pending `installation_id`), `code_challenge` and `code_challenge_method=S256` (PKCE, `plain` is not supported). StackDash sends no `scope`: GitHub Apps have no scopes; the only accepted value is `offline_access`, which forces expiring tokens, and that is already the default.

Exchange: `POST https://github.com/login/oauth/access_token` with `client_id`, `client_secret`, `code`, `redirect_uri`, `code_verifier`. Response fields: `access_token`, `expires_in`, `refresh_token`, `refresh_token_expires_in`, `scope` (always empty), `token_type` (`bearer`). A mismatched `state` means abort.

Then:

1. `GET /user/installations` with the user token (`per_page=100`, at most 10 pages). StackDash rejects the connection unless the `installation_id` is in the list. The list holds every installation the user "has explicit permission (:read, :write, or :admin) to access", which includes one reached through a single repository the user collaborates on or sees as an organization member, so being in it does not make the user the account's owner.
2. The user must own the installation's account, checked with the same user token before anything is stored:
   - Organization (`account.type = Organization`): `GET /user/memberships/orgs/{org}` with the installation's `account.login`, the user's own membership in that organization. It must have `state` `active` and `role` `admin`, an organization owner, and its `organization.id` must be the installation's `account.id`, because the login only finds the organization and a login can be renamed. A member, a billing manager, and a pending invitation are refused. GitHub answers `404` when the user "is not affiliated with the organization", an outside collaborator included, and `403` "if the request is made by a GitHub App that is blocked by the organization". StackDash refuses the connection on either answer. It logs a `403` as `github.owner_check_forbidden`, because an installation that has not accepted Members read gets one too (see Unverified), and then its owners are refused as well (see [Limitations](#limitations)).
   - Personal account (`account.type = User`): `GET /user`, whose `id` must be the installation's `account.id`. A collaborator on one of the account's repositories is refused.
   - A refused user gets the same answer as an `installation_id` missing from the list, so the answer never tells a made-up id from an installation the user can see. For the same reason the check runs before StackDash looks at whether the installation is suspended. The connections page says "Only an owner of that GitHub account can connect it, so nothing was saved" and asks the user to have an organization owner who is also an owner or admin of the workspace connect it, or to sign in to GitHub as the account's owner.
3. `GET /app/installations/{installation_id}` with the app JWT, when listing the account and on every sync. StackDash reads `account.login`, `account.id`, `account.type` (`User` or `Organization`), `permissions`, and `suspended_at`.
4. StackDash persists the connection: installation id, account id, login, and type. The account **id** is the stable key; logins can be renamed.
5. Personal account (`account.type = User`): StackDash keeps the user refresh token, encrypted, because the user billing endpoints only accept user access tokens. Organization: the user token is not needed after step 2, so StackDash revokes it with `DELETE /applications/{client_id}/token` and keeps no working user token. When step 1 or 2 refuses the connection or fails, or the installation is suspended, StackDash revokes the user token the same way for either account type, since nothing stores it.

A user access token only has permissions both the app and the user hold. For personal billing that is fine: the account holder can always read their own billing. `GET /user/installations` and `GET /user` need no app permission with a user access token. `GET /user/memberships/orgs/{org}` needs Organization "Members" read, which is why the app requests it (see [Permissions](#permissions)). The list of the user's memberships, `GET /user/memberships/orgs`, needs none, but users report that with a GitHub App user token it leaves out every organization where the app does not hold Members read ([GitHub community](https://github.com/orgs/community/discussions/74804), [Octokit](https://github.com/octokit/octokit.js/discussions/2139)), so reading it instead would refuse organization owners unless the app asked for the permission anyway.

### Installation access tokens (every sync)

1. StackDash builds the JWT in memory from `GITHUB_APP_PRIVATE_KEY`, with the App ID as `iss`.
2. `POST /app/installations/{installation_id}/access_tokens` with `Authorization: Bearer <JWT>`. StackDash narrows the token with the body: `{"permissions": {"metadata": "read"}}`, plus `organization_administration` at `read` for an organization (it has no effect on a personal account), and `pull_requests` and `issues` at `read` for each the installation holds (a token "cannot be granted permissions that the app was not granted", so an installation that has not accepted them yet asks for fewer). It never asks for `members`: only the owner check needs Members read, with the user's own token at connect. It sends no `repositories` or `repository_ids` (up to 500), so the token covers every repository the installation does.
3. StackDash mints a new token on every sync run and never persists it. Expired tokens return `401`.

### User token refresh (personal accounts only)

`POST https://github.com/login/oauth/access_token` with `client_id`, `client_secret`, `grant_type=refresh_token`, `refresh_token`. The response holds a new access token **and a new refresh token**; the old pair stops working at once. StackDash serializes refreshes per connection with a refresh lock and stores the new pair before use. `bad_refresh_token` means the user must authorize again. A refresh token unused for 6 months expires, so regular syncs keep it alive.

### Disconnect and revoke

- From StackDash: disconnecting deletes the stored tokens. It does not uninstall the app or revoke the user grant, so StackDash then asks the user to uninstall the StackDash GitHub App on GitHub: at github.com/settings/installations, or for an organization in the organization's settings under GitHub Apps.
- From GitHub: the user can uninstall or suspend the app in account or organization settings, or revoke the user authorization. StackDash hears of it from the webhook within a minute (see [Webhooks](#webhooks)) and asks for a reconnect; when a delivery is missed, it finds out on the next sync instead: token minting or API calls fail. StackDash treats `401` on any token, and `404` or `403` when reading the installation or minting its token, as "needs reconnection" and stops retrying. Exact status codes for uninstalled and suspended installations are unverified.
- Revoking the user authorization does not uninstall the app.

## Permissions

All read-only. Nothing in this list can write.

| Permission (GitHub UI group) | Level | Why | Token types |
|---|---|---|---|
| Repository: Metadata | Read | The list of installed repositories with their star counts, each repository's star history on an account's first sync, new forks, the `star` webhook, and published releases from the repository events feed (`GET /repos/{owner}/{repo}/events`). Mandatory for every GitHub App | Installation, user |
| Organization: Administration | Read | Organization billing usage, usage summary, AI credit usage, premium request usage | Installation, user |
| Organization: Members | Read | The owner check when an organization is connected: the connecting user's own membership (`GET /user/memberships/orgs/{org}`). Syncs never use it | User only |
| Account: Plan | Read | Personal account billing usage, usage summary, AI credit usage, premium request usage | User only |
| Repository: Pull requests | Read | The `pull_request` webhook and `GET /repos/{owner}/{repo}/pulls`, for merged pull requests on the timeline. Optional | Installation |
| Repository: Issues | Read | The `issues` webhook and `GET /repos/{owner}/{repo}/issues`, for opened issues on the timeline. Optional | Installation |

The `star` webhook needs only Metadata read. `installation` and `github_app_authorization` deliveries reach every GitHub App without a permission.

Not requested: Contents, Organization: Plan (personal billing uses Account: Plan read, above), Actions. `GET /installation/repositories` needs no permission beyond the installation token. Contents read would allow the `release` and `fork` webhooks and the release list, but it also reads every covered repository's code, so releases come from the events feed (Metadata read) and forks stay polled.

"Optional" means an installation without it still connects and syncs. Each sync checks the installation's permissions and reports the missing ones as partial errors, which the connection page lists as missing permissions until the account owner approves the app's new permissions on GitHub (GitHub asks the owners of every installation to review an app's added permissions); the next sync then clears them.

Organization owners approve "Administration: read" and "Members: read" at install time. On a personal account install, the organization permissions have no effect.

## Data

### Which repositories

`GET /installation/repositories` (installation token, `per_page=100`, first page only). Returns the repositories the owner granted, so a "selected" install shows only the chosen repositories. StackDash reads it on every sync, because users add and remove repositories. An installation with more than 100 repositories has only the first 100 read, logged as `github.sync.repositories_truncated`. Each repository carries `stargazers_count`, a required integer in GitHub's reference for this endpoint ([List repositories accessible to the app installation](https://docs.github.com/en/rest/apps/installations#list-repositories-accessible-to-the-app-installation)) and the number of users who starred it ([REST API endpoints for starring](https://docs.github.com/en/rest/activity/starring)). It is StackDash's star count for every repository, with no request per repository.

### Repositories and StackDash projects

A GitHub connection represents the user or organization account where the GitHub App is installed, not an individual repository. StackDash assigns that account to one StackDash project, so every repository selected for the installation follows the same project assignment.

| Goal | Supported | Setup |
|---|---|---|
| Put several repositories in one StackDash project | Yes | Select those repositories for one or more GitHub account installations, then assign each resulting GitHub account to the same StackDash project |
| Put one repository in each StackDash project | Yes, when each repository belongs to a different GitHub user or organization | Install the app once per GitHub account, select the repository, and assign each resulting account to its StackDash project |
| Split repositories from the same GitHub user or organization across different StackDash projects | No | GitHub allows one installation per account, and StackDash assigns that account as one unit |

### Billing usage, organization: `GET /organizations/{org}/settings/billing/usage`

Daily line items for every metered product. **Only for organizations on the enhanced billing platform**; others get an error (see Unverified for the exact code).

| Query | Meaning |
|---|---|
| `year` | Four digit year, default current year |
| `month` | 1 to 12. No default documented: omitting it returns the whole year |
| `day` | 1 to 31 |

Each `usageItems[]` entry: `date` (string, the day of the line item, for example `2023-08-01`; StackDash reads it as a UTC day, which the reference does not state: see [Unverified](#unverified)), `product` (for example `Actions`), `sku` (for example `Actions Linux`), `quantity` (integer, in `unitType`), `unitType` (for example `minutes`), `pricePerUnit` (USD number), `grossAmount`, `discountAmount`, `netAmount` (USD numbers), `organizationName`, `repositoryName` (optional, `owner/repo`).

Granularity: per day, product, SKU, and repository where the product has one. `netAmount = grossAmount - discountAmount` is what GitHub bills; `discountAmount` covers included usage and free usage (for example standard runners in public repositories). StackDash requests `year` and `month` for the current month on each sync, and the previous month too during the first 3 days of a new month to pick up late usage. An account's first sync also requests every earlier month back to the one 62 days before it falls in, each month once (see [Past days on the first sync](#past-days-on-the-first-sync)). It keeps each item's `date`, `product`, and `netAmount`: the daily spend per product.

### Billing usage summary, organization: `GET /organizations/{org}/settings/billing/usage/summary`

Public preview, subject to change. Aggregated over the requested period (default: current month). Extra filters: `repository` (`owner/repo`), `product`, `sku`. Response: `timePeriod` (`year`, `month`, `day`), `organization`, and `usageItems[]` with `product`, `sku`, `unitType`, `pricePerUnit`, `grossQuantity`, `grossAmount`, `discountQuantity`, `discountAmount`, `netQuantity`, `netAmount`. Only the last 24 months are available. StackDash reads it for the month-to-date net spend per product and SKU and the gross quantity per product and unit (`github.usage.<product>.<unit>`), and `/usage` for daily spend. It skips Copilot rows here, because Copilot comes from the AI credit endpoint.

StackDash stores the same money at three levels: month to date per product (`github.spend.<product>`), per SKU (`github.spend.<product>.<sku>`), and per product per UTC day (`github.daily_spend.<product>`). Spend totals, alerts, and the daily summary count only the month to date per product. A SKU row is a breakdown of its product, and a day row lies inside the month, so neither is added again (`countedSnapshots` in `src/lib/dashboard/aggregate.ts`).

During a month's first 3 days a sync also reads the previous month again, for usage GitHub bills late. That month has ended, so what the sync reads for it is its final reading: its net spend per product and SKU, its gross quantity per product and unit, and Copilot's spend and quantity (below) are each stated on the month's last day, a finished month as `docs/adapters.md` ("Past days on the first sync") describes. Each replaces the row the month's last sync stored on that day, so the month's stored total gains what GitHub bills late up to the 3rd, and it never shares a day with the new month's readings, of which storage would keep only one. It never counts as the new month's spend, because its period has ended (`isCurrentPeriod` in `src/lib/dashboard/aggregate.ts`). What GitHub bills for the month after the 3rd is not read. A sync that begins on a month's last day and reads that month's summary after 00:00 UTC reads it the same way, as a finished month, and reads the new month as well, as a sync begun after 00:00 does. A sync whose summary is read before 00:00 UTC and whose Copilot report is read after it states Copilot as a finished month on the last day too, beside the month's summary rows, which it still states as a live reading; it does not read the new month, which the next sync reads.

Each day of `github.daily_spend.<product>` has its own row, stored on the UTC day after it, once the day has ended: a finished day, as `docs/adapters.md` ("Past days on the first sync") describes. Yesterday's spend is the sync's live reading. Every earlier day of the months a sync reads is stated again on every sync, as that day's own row (`forDate`), so late usage for a day replaces its row instead of being lost, and a second sync on the same day replaces the rows the first one stored. Today's spend is still running, so it is first stored tomorrow; the month to date already counts it. Unusual day checks read a day's row only where no month to date of the same month is stored beside it and no first sync's daily amount holds the same day (below): days before a first sync that stated none, days no sync ran, and a month's last day, stored on the 1st beside the new month. On any other day the row lies inside the month to date stored beside it, or is the day a daily amount already holds, which they read instead.

### Past days on the first sync

An account's first sync states what each product's month to date gained on each of the 62 UTC days before it, so the spend cards can compare the week and the month on the day the account connects (`docs/adapters.md`, "Past days on the first sync"). It reads `/usage` for every month from the one 62 days back falls in to the current one, each month once: 2 more requests than a usual sync on most days, 1 more when the previous month is read anyway (a month's first 3 days) and 62 days back falls in the month before it. The summary, AI credit, and premium request reads cover the months a usual sync reads. Star counts and new stars per day have past days too, from each repository's star history (see [Star history](#star-history-get-reposownerrepostargazershistory)).

- **Daily amounts.** For each product and UTC day from 62 days back to yesterday, the day's `netAmount`s are summed exactly and rounded once, and stated under the product's month to date key `github.spend.<product>` as one day of it ("GitHub Actions spend for one day"). A day without a line item of a product that has a month to date in the sync (this month's, or the 0 below) is stated as 0, as Stripe's and Vercel's past days are, so a product that does not bill every day still covers every day of the window. Zero is stated only where GitHub answered: a day of a month GitHub refused has no daily amount. The days are decided against the UTC day this month's summary was read, so a first sync that crosses 00:00 UTC never states a past day on its month to date's own day.
- **A product with no spend this month** gets a month to date of 0, which is true, so its past days have their running total. The dashboard's current spend is unchanged.
- **Credits.** A product's day whose net is a credit is left out and logged (`github.billing.negative_net_spend`, with the day), and so is every day of a product whose month is a net credit, which has no month to date (`github.billing.past_days_without_month_to_date`). A window holding such a day is unavailable for the account, never a smaller amount.
- **An earlier month GitHub refuses** leaves its days out and is logged (`github.billing.past_month_unavailable`), without a partial error: this month's reads report a missing permission as they always do.
- **A first sync in a month's first 3 days** states the previous month's final per product total, on that month's last day, only for a product with no daily amount on that day: a sync states one row per key and day, so a product's daily amounts stand in for its total, and the next sync in the month's first 3 days replaces the last day's daily amount with the final total. When no daily amount is stated at all (Copilot, below), every product's final total is stated, as on a later sync. Its per SKU, usage, and Copilot readings are final readings on the month's last day, as on any sync in a month's first 3 days.
- **Copilot** has no daily amounts. The AI credit report has no per item date, and whether the Copilot line items of `/usage` add up to it has not been checked against an organization (see [Unverified](#unverified)). This month's Copilot month to date spans every day since the 1st, so no window of this month counts a day without it: an account with a Copilot reading this month cannot report the week it connects in, and compares weeks once the previous week starts after its first sync, as before past days. Its month compares on the day it connects, because the month holds Copilot's whole span. When Copilot billed on a day before this month (a Copilot `/usage` line item with a net amount), no daily amount is stated at all, logged as `github.billing.past_days_skipped_for_copilot`, because every earlier window would count every product but Copilot: that account's spend cards show "Comparison from" a date, as before past days.
- **Not stated for past days:** SKU breakdowns (`github.spend.<product>.<sku>`, whose product total is reported live), usage quantities (`github.usage.*`), and daily spend (`github.daily_spend.*`), beyond the previous month's final readings and the finished days every sync states.
- **Unusual day checks.** A daily amount holds its whole day for its account, kind, and currency, as a month to date holds the days inside it: once any product has a daily amount on a day, the daily spend row of that day (stored the day after it) is not checked for any product of the account, Copilot included. One unusual day is named once, by the product's month to date. A held day whose own product has no daily amount (Copilot's daily spend, or a product's net credit day) is checked by no series; that costs only days before the first sync, never a day checked after it.

### AI credits, organization: `GET /organizations/{org}/settings/billing/ai_credit/usage`

Copilot usage since 2026-06-01. Filters: `year`, `month`, `day`, `user`, `model`, `product`. Response: `timePeriod`, `organization`, and `usageItems[]` with `product`, `sku`, `model`, `unitType`, `pricePerUnit`, `grossQuantity`, `grossAmount`, `discountQuantity`, `discountAmount`, `netQuantity`, `netAmount`. Included credits are pooled across the organization; `discountAmount` is the part covered by the pool, `netAmount` the billed overage. Last 24 months only. No per-item date. StackDash reads it by month for Copilot's month-to-date net spend (`github.spend.copilot`, with no SKU breakdown) and gross quantity (`github.usage.copilot.<unit>`).

### Premium requests, organization: `GET /organizations/{org}/settings/billing/premium_request/usage`

Same parameters and schema as AI credits, with `unitType: "requests"`. Legacy since 2026-06-01. StackDash reads it only for a month in which the AI credit endpoint returns no rows or answers `400`, `403`, or `404`, so months before June 2026 still show, as does an account that still has premium request rows. Any other AI credit failure fails the sync. Last 24 months only.

### Budgets, organization: `GET /organizations/{org}/settings/billing/budgets`

StackDash does not read budgets. The endpoint needs the same Administration read permission. Each budget has `budget_type`, `budget_product_skus` or `budget_product_sku`, `budget_scope`, `budget_amount` (**whole US dollars**, or a license count for license products), `prevent_further_usage`, `budget_alerting`. Paginated (`per_page` max 100, default 10, `has_next_page`).

### Personal account equivalents (user access token, Account: Plan read)

| Endpoint | Notes |
|---|---|
| `GET /users/{username}/settings/billing/usage` | Same item schema as the organization report without `organizationName`. Enhanced billing platform only |
| `GET /users/{username}/settings/billing/usage/summary` | Public preview. Filters `repository`, `product`, `sku` |
| `GET /users/{username}/settings/billing/ai_credit/usage` | Filters `model`, `product` |
| `GET /users/{username}/settings/billing/premium_request/usage` | Legacy, filters `model`, `product` |

Installation tokens do **not** work on these. They only cover usage billed to the personal account: Copilot seats paid by an organization show up in that organization's report, not the user's. There is no personal account budgets endpoint in the billing reference.

### Repository: `GET /repos/{owner}/{repo}`

StackDash does not call it: the repository list already carries each repository's star count (see Which repositories). The response holds `stargazers_count`, `forks_count`, `watchers_count` (equals stars, legacy naming), `subscribers_count` (actual watchers), `private`, `visibility`, `fork`, `archived`, `pushed_at`, and can contain `temp_clone_token`, a 5 minute read credential.

### Star count: `GET /repos/{owner}/{repo}/stargazers/count`

Returns `{ "count": 42 }`. Current stars; users who unstarred are not included. StackDash does not call it: the repository list already carries each repository's count (`stargazers_count`, see Which repositories), so a request per repository would only slow the sync.

### Star history: `GET /repos/{owner}/{repo}/stargazers/history`

Metadata read. Stars grouped by calendar week, newest first, at most 30 weeks a page (`per_page`, default and maximum 30), each page further back toward the repository's creation week; a week without stars holds zeros. `days` holds 7 integers, Sunday first: "the number of stars created on each day of the week". `week` is a Unix time in seconds, which the reference does not describe further; its sample's (`1754784000`) is 2025-08-10T00:00:00Z, a Sunday at 00:00 UTC. **Week and day boundaries are not guaranteed to align with UTC.** The reference lists `200` and `422` ("Validation failed, or the endpoint has been spammed").

StackDash reads it on an account's first sync only: one page per repository with stars (30 weeks, more than the 63 days it needs), within the star history budget (see [Time budget](#time-budget)), the most starred repositories first. A repository with no stars is not read, and each of its past days is 0. A history is used only when the response itself shows UTC days, because a star day never covers more than one UTC day (see [New stars per day](#new-stars-per-day-githubstarsgaineddaily)):

- every `week` is a Sunday at 00:00 UTC, and the weeks follow one another without a gap;
- each week's `days` add up to its `total`;
- the newest week is current: it starts within the week before the day the repository list was read, and not after the UTC day the history was read on, and no star falls on a day after that one. Stars on a day that has not started in UTC are the one sign a response can give of days kept in a zone ahead of UTC. The day the history was read on is the later one when a sync crosses 00:00 UTC, so a history that already holds the new day is used;
- the star count on the repository list holds every star the history says was created after the first past day.

Thirty weeks from a current week reach 203 days back, so a page holds every day the first sync needs, or holds fewer weeks and ends at the repository's first week, before which it has no stars.

Any other history is logged as `github.sync.star_history_unusable`, naming the check it failed, and its repository gets no past days. So is a `2xx` whose body is not JSON or not that shape (`unexpected_shape`, for example a week with 6 `days`): reading it again on a retry would give the same body. A `403`, `404`, `410`, or `422` is logged as `github.sync.star_history_unavailable` with the status, and a read that times out with the time limit; the repository gets no past days. A history read's time is not measured, so a history that always takes too long must not fail every retry of the first sync. A `5xx` or a rate limit fails the sync, as the other reads do: a retry can heal it, and the history is read on the first sync only, so a retried first sync is its one chance.

From the histories it used, the first sync states (`docs/adapters.md`, "Past days on the first sync"):

- **Each repository's star count** (`github.stars.repo_<id>`) at the end of each of the 62 UTC days before today: its count now less the stars created after that day, as a point at the day's last millisecond. The days are counted back from the UTC day the repository list was read, so a sync that crosses 00:00 UTC never states a past day on the day its live count is stored, and a star created on a later UTC day than the list was read is never taken off. A star created between the list read and the history read on the same UTC day is in the history's day but not in the count, so it lowers every past day of its repository by one. A star since removed is not in the history, so the days before its removal count one star fewer than they had: a past count can be lower than it was.
- **The total** (`github.stars.total`) of those counts, only when every repository's history was read and used: a sum of some would understate the others.
- **New stars per day** (`github.stars.gained.daily`) for each UTC day from the one before the first past day to yesterday: the stars each history says were created that day, added up, again only when every repository's history was used. Each is stored on the day after it, as a day close stores it, and yesterday's is stored today, as the day close of yesterday would have been.
- **A `github.stars.daily` event** for each repository and each of the last 7 UTC days on which it gained stars, with the dedupe key, date, and title a day close gives that day, so a day is stored once. Older days get no event: 7 days is how far back the first sync reads GitHub's other lists.

A repository StackDash already follows (the cursor holds it, so the sync is not its first) keeps its own baseline and is not read. The backfill does not continue on later syncs: a repository the first sync did not reach, or whose history it could not use, has no past days, and neither does the total.

A past day is stored as read when the first sync ran, after its day, so the public "GitHub stars gained in 7 days" and "in 30 days" metrics take one as their baseline only once a later sync has read the count again, from the account's second sync an hour later (see [Public metrics](../architecture/public-metrics.md#github-stars-gained-7d)).

### Stargazer list: avoid

`GET /repos/{owner}/{repo}/stargazers` with `Accept: application/vnd.github.star+json` adds `starred_at` per user. Since July 2026 GitHub limits this endpoint to admins and collaborators and may return empty results or `403` ([changelog](https://github.blog/changelog/2026-06-30-upcoming-access-restrictions-to-public-api-endpoints-and-ui-views/)). It also returns personal data (logins, avatars) StackDash does not need. StackDash does not call it and reads only the star count from the repository list.

### Forks: `GET /repos/{owner}/{repo}/forks`

`sort=newest` (default), `per_page` max 100. Each item is a repository: `id`, `full_name`, `owner.login`, `created_at` (when the fork was made), `private`. On each sync that reaches the repository within the fork budget (see [Time budget](#time-budget)), StackDash reads the first page (`per_page=100`) and reports each fork made since the newest one it saw before. It keeps only the fork `id` and `created_at`, never the owner or name. It does not read `forks_count`, the repository's total.

### Merged pull requests: `GET /repos/{owner}/{repo}/pulls`

Pull requests read. `state=closed&sort=updated&direction=desc&per_page=30`: a merge updates the pull request, so the newest merges are on the first page. There is no `since` filter, so an active repository returns a full page every hour whether or not anything merged; a page of 100 is 2 to 3 MB, a page of 30 (GitHub's default) about 0.7 MB. StackDash keeps `number`, `merged_at` (null when closed without merging), `updated_at` (to see whether the page reached back far enough), and `html_url`. The title, body, and author are never parsed.

### Opened issues: `GET /repos/{owner}/{repo}/issues`

Issues read. `state=all&sort=created&direction=desc&since=<read start>&per_page=100`. `since` filters by last update, which opening an issue sets. The list holds pull requests too, marked by a `pull_request` key; StackDash skips them, because a pull request is counted when it is merged. It keeps `number`, `created_at`, and `html_url`; the title, body, labels, and author are never parsed, since anyone can open an issue on a public repository.

### Published releases: `GET /repos/{owner}/{repo}/events`

Metadata read. The repository events feed, every event type, `per_page=100`, roughly newest first: an event days old can sit among this hour's. GitHub keeps at most 300 events from the last 30 days in it, and a fourth page answers `422`. StackDash reads `ReleaseEvent` entries (action `published`) and keeps the release's `id`, `tag_name`, `draft`, `published_at`, and `html_url`, the release object "GitHub event types" documents in its payload. It never reads `actor` (the person who published) or any other event's payload. A release event whose payload lacks those fields fails the page's schema, and so the sync, rather than losing releases silently. `GET /repos/{owner}/{repo}/releases` is not used: it needs Contents read.

GitHub's events documentation says the feed "is not built to serve real-time use cases. Depending on the time of day, event latency can be anywhere from 30s to 6h." The feed is therefore read back 6 hours further than the other lists. It is read a page at a time, at most 3 pages (all 300 events), and a page ends the read only when it is empty, or when even the newest of its last five events is past that window. A short page does not end it: GitHub answers fewer than 100 events while more pages follow (97, 99, and 92 on `kubernetes/kubernetes`, measured in November 2026), and one stray old event at the end of a page must not end it either.

### Activity read window

The pull request and issue lists are the backfill for the webhooks: they catch a delivery that was missed. The events feed is the only source of releases. Each sync reads one page of each list per repository (the feed up to three), each list from its own previous read less one poll interval (so an item GitHub listed late is still caught; the dedupe key absorbs the overlap), and at most 7 days back on a first sync, after a long gap, or once a list's permission is granted. The events feed reads 6 hours further back, as above. Each repository's read times are kept per list in the cursor (`activity`), and a list's time moves on only when it was read, not when its permission is missing or GitHub refused it. A full page whose last item is still inside the window is logged as `github.sync.activity_truncated` with its page size, by path template only. For the events feed, the signal is three pages that did not reach back to the feed's own previous read (or the backfill start on a first read): events may have been missed between two reads. Three pages that reach back that far but not through the 6 hour allowance are normal on a busy repository and are not logged. A `403` on a list becomes a partial error naming its permission, and a `404` or `410` (the repository went away, or issues are turned off) gives that repository no events for the list; neither stops the rest of the sync.

The activity reads run within their own time budget; see [Time budget](#time-budget).

### Time budget

A sync has about 70 seconds: a job starts at most 50 seconds into a tick (`TICK_BUDGET_MS`) and holds its claim for 120 (`TICK_LEASE_SECONDS`, `src/lib/jobs/runner.ts`). A sync still running after that is cut off by a hosted function's time limit, losing everything it read, or, self-hosted, overlaps the next tick's run of the same connection. Star counts need no time of their own: they come with the repository list, so every repository's star count, baseline, milestones, and day close run on every sync. The per-repository reads run within two 20 second budgets, both kept by one mechanism (`readWithinBudget` in `src/lib/adapters/github/repositories.ts`):

- Forks (`FORKS_BUDGET_MS`): no repository's fork read starts more than 20 seconds into them. A busy repository's first page of forks took 1.1 to 5.8 s (`supabase/supabase` 1.11 s, `vercel/next.js` 5.83 s, measured on 2026-11-16), so the fork reads take at most about 26 seconds with the repository in progress, and reach about 4 busy repositories a sync.
- Star history (`STAR_HISTORY_BUDGET_MS`), on an account's first sync only, in place of the fork reads: no repository's history read starts more than 20 seconds into them. The first sync reads no forks, and loses nothing by it: a repository's first fork read only sets its fork baseline and reports no fork, and a repository whose forks are not read takes the sync's time as that baseline. The second sync reads them, never read first. How long a history read takes is not measured (see [Unverified](#unverified)); the unit tests give it the slowest fork read, 5.83 s, which reaches about 4 busy repositories. The repositories not reached are logged as `github.sync.star_history_deferred` with how many were deferred and read, and get no past days.
- Activity (`ACTIVITY_BUDGET_MS`): no repository's reads start more than 20 seconds into them, so they take at most about 29 seconds with the repository in progress (a busy repository's activity is about 6 to 8 s, see Rate limits).

That leaves about 15 seconds for the installation, token, and repository list reads before them and the billing reads after. With every request taking the measured times (and 1 s for the others), a sync of 100 busy repositories takes about 55 seconds, inside its claim; reading every repository's star count and forks with no budget took over 700. The unit tests in `src/lib/adapters/github/index.test.ts` ("sync: fork read budget") model it with a clock moved on by each request. An account's first sync reads 1 or 2 more `/usage` months within those 15 seconds (see [Past days on the first sync](#past-days-on-the-first-sync)); how long they take for a large organization is not measured (see [Unverified](#unverified)).

The fork and activity budgets read the repositories read longest ago first, never read first, and leave the rest for a later sync, logged as `github.sync.forks_deferred` or `github.sync.activity_deferred` with how many were deferred and read. A busy installation therefore catches up over several syncs: the forks of 100 busy repositories in about a day, their activity in about a day and a half.

- Forks are ordered by when they were last read (`forksReadAt`). A repository not reached keeps its newest fork seen, so the sync that reads it reports each fork made since, once. A repository new to the installation and not reached on its first sync takes that sync's time as its fork baseline (`forksSeenAt`), so its first fork read reports every fork made after StackDash first listed it, and none from before. The baseline compares this host's clock with GitHub's `created_at`, so a fork made within the clock difference of that first sync can fall either side.
- Activity is ordered by when each repository's activity was last attempted (`activityAttemptedAt`), never-attempted first, so a list that is never read (a permission not accepted, a list refused) cannot keep a repository at the front or the back. A repository not reached keeps its read times and is read from where it left off.

### New stars per day: `github.stars.gained.daily`

A usage metric StackDash derives from the star count snapshots (`stargazers_count` on the repository list), declared in the adapter's `dailyTotals`. Each repository keeps a baseline: its star count at the first sync of a UTC day. The first sync of the next day closes that day, and the reading is the sum of each repository's net change over it, counting a repository that lost stars as 0, so an unstar never cancels another repository's new stars. Its timeframe is the closed day (00:00 to 00:00 UTC), and it is stored in that sync's daily row.

- A repository on its first sync, including one just added to the installation, only sets its baseline: its existing stars are never counted as new.
- A repository whose baseline is older than yesterday (syncs were missed) adds nothing, because its change spans several days.
- A repository adds to the day only when the sync that closes it runs within two poll intervals (2 hours) of the day's end, by 02:00 UTC. A later first sync (a connection waiting for attention, a job runner down across midnight) would take in the next day's stars too, so the repository adds nothing to that day, and no reading is written when no repository closed the day in time. A reading therefore runs from the first sync of its day to at most 02:00 UTC the next day, never more than 26 hours: a late day is undercounted, never overclaimed. The `github.stars.daily` event follows the same bound (see Timeline events).
- When repositories closed the day without new stars, the reading is 0. When no repository closed a day on a sync (every later sync that day), no reading is written, so the first sync's reading stands.
- An account's first sync also states each day's reading from the star history, from 63 days back to yesterday, when it could use every repository's history (see [Star history](#star-history-get-reposownerrepostargazershistory)). A history day counts the stars created on that UTC day, so an older star removed the same day does not reduce it as it reduces a day close's net change.
- It is an achievement input, not usage to watch: the unusual spend and usage checks never read it, and alert settings does not offer it to mute (see `dailyTotals` in [Adapters](../adapters.md#the-adapter-interface)).

### Units, freshness, retention

- Money: every amount is a JSON number in US dollars, with sub-cent prices (`pricePerUnit: 0.008`). No currency field is returned; USD is the inference from GitHub's billing docs, which price everything in USD. StackDash parses each amount to an exact decimal at the parse boundary, sums each metric at full precision, and rounds once to integer cents (`currency: "USD"`), never by multiplying floats, so its totals can differ from GitHub's by rounding.
- Quantities: `minutes`, `requests`, `credits` or `ai-credits`, and storage in GB-hours for Actions storage (GitHub's GB is 2^30 bytes). StackDash keeps the `unitType` as the usage metric's unit.
- Dates: StackDash reads billing `date` as a UTC day. GitHub's reference gives no time zone (see [Unverified](#unverified)).
- Freshness: not documented for the REST endpoints. Actions artifact storage usage updates "within 6 to 12 hours". StackDash reads the whole month again on every sync, so each finished day's row is updated as GitHub adds usage to it, and the month to date carries the current day.
- Retention: summary, AI credit, and premium request endpoints return the last 24 months only.

### Timeline events

Pull requests, issues, and single stars arrive by webhook within a minute; the polled rows are the backfill and the only source of the rest, releases included. A delivered event and the same event polled later share a dedupe key, so the timeline stores it once.

| Event | Source | Rule |
|---|---|---|
| New stars | Daily snapshot of `stargazers_count` | One event per UTC day with the net change, if positive. Unstars reduce it, so it is net, not gross. Only when the first sync of the next day runs by 02:00 UTC: a later close would report up to two days as one, so that day gets no event. Its stars still show in the star counts (`github.stars.total` and each repository's). An account's first sync also states each of the last 7 days from the star history, with the same dedupe key and date (see [Star history](#star-history-get-reposownerrepostargazershistory)) |
| Star milestone | `stargazers_count` | When the count first reaches 100, 500, 1,000, then every further 1,000. Fires once per milestone per repository, even if the count dips and rises again. Polled only: only the cursor knows which milestones already fired |
| Repository starred | `star` webhook, `created` | One event per star, at `starred_at`, keyed by repository and `starred_at`. Who starred is never read. Webhook only: the stargazer list that could backfill it is restricted and personal (see [Stargazer list](#stargazer-list-avoid)), so a missed delivery shows only in the daily net and the counts. An unstar (`deleted`) is ignored: the daily net counts it |
| New fork | `/forks` (newest first) | One event per new fork id, at its `created_at` |
| Pull request merged | `pull_request` webhook (`closed` with `merged: true`), then `/pulls` | One event per merge, at `merged_at`, keyed `github.pull_request.merged:<repository id>:<number>`. Only the number and the repository |
| Issue opened | `issues` webhook (`opened`), then `/issues` | One event per issue, at `created_at`, keyed `github.issue.opened:<repository id>:<number>`. Only the number and the repository |
| Release published | `/events` (`ReleaseEvent`, `published`), polled only | One event per published release, at `published_at`, keyed `github.release.published:<repository id>:<release id>`, titled with its tag. Within about an hour, or up to about 7 hours when the feed lags |

## Achievements

StackDash evaluates these for each project the GitHub accounts are assigned to, from the GitHub data it has stored, after each sync (see [Achievements](../adapters.md#achievements)). A project earns each one once, and it stays private until an owner or admin publishes it.

The star thresholds read the stored `github.stars.total` snapshots, the past days an account's first sync states from the star history included. When the first snapshot StackDash stored is already at or above a threshold, the achievement says "Recorded at least" that many, because StackDash did not see the crossing. A past day's count is a lower bound (a star removed later is missing from the days before its removal), so it never shows the count was below a threshold either: a threshold reached on the day after a past day, the connect day's live count included, says "Recorded at least" that many too, never "Earned". One proved by a past day is dated to that UTC day, never to a time, because the count is worked out for the end of the day. Trending reads `github.stars.gained.daily` (see [New stars per day](#new-stars-per-day-githubstarsgaineddaily)): the new stars of the connected repositories over one UTC day, added across the GitHub accounts, and dated to that day. A repository added to the installation never counts its existing stars as new, and a day close counts a day only when the first sync after it runs by 02:00 UTC, so a reading never covers more than 26 hours (from the day's first sync to 02:00 UTC the next day) and a late or missed sync leaves the day uncounted rather than counting two days as one. One UTC day is the London day in winter, 01:00 to 01:00 London time in summer. The fork achievements count `github.forks.new` events, and Steady glow and Weekend stargazers read `github.stars.daily`, which is emitted for a repository with new stars over a UTC day: a positive net change at a day close, or stars the star history dates to that day on an account's first sync (a day with neither has no event).

An account's first sync can therefore earn star achievements dated up to 62 days before it connected: the days its star history proves. Each is recorded at that date, its timeline event is dated there too rather than at the top of the timeline, and earning one sends no email or other notification.

`github.stars.daily` is dated to the end of its UTC day: 00:00 UTC the next day, which is always the next London date. Saturday's and Sunday's stars therefore arrive as Sunday and Monday events, so Weekend stargazers looks for a two-day run that starts on a Sunday. Steady glow needs no such change: every day moves by one, so 7 consecutive days stay consecutive.

| Id | Title | How it is earned |
|---|---|---|
| `github.stars.10` | 10 GitHub stars | Earned when StackDash records 10 or more stars across the connected GitHub repositories. |
| `github.stars.100` | 100 GitHub stars | Earned when StackDash records 100 or more stars across the connected GitHub repositories. |
| `github.stars.1000` | 1,000 GitHub stars | Earned when StackDash records 1,000 or more stars across the connected GitHub repositories. |
| `github.stars.10000` | 10,000 GitHub stars | Earned when StackDash records 10,000 or more stars across the connected GitHub repositories. |
| `github.stars.777` | Lucky sevens: 777 GitHub stars | Earned when StackDash records 777 or more stars across the connected GitHub repositories. |
| `github.stars.1024` | Kilostar: 1,024 GitHub stars | Earned when StackDash records 1,024 or more stars across the connected GitHub repositories. |
| `github.stars.hot_day` | Trending: 10 new stars in one day | Earned when the connected GitHub repositories gain 10 or more new stars between them over one UTC day. |
| `github.stars.steady_glow` | Steady glow: new stars on 7 days in a row | Earned when StackDash records new stars on a connected GitHub repository on each of 7 consecutive days. |
| `github.stars.weekend` | Weekend stargazers: new stars on a Saturday and the Sunday after it | Earned when StackDash records new stars on a connected GitHub repository on a Saturday and on the Sunday after it. |
| `github.forks.first` | First fork recorded | Earned when StackDash records the first new fork of a connected GitHub repository. |
| `github.forks.10` | 10 forks recorded | Earned when StackDash records the 10th new fork of a connected GitHub repository. |
| `github.forks.100` | 100 forks recorded | Earned when StackDash records the 100th new fork of a connected GitHub repository. |
| `github.forks.party` | Fork party: 5 forks in one day | Earned when StackDash records 5 new forks of the connected GitHub repositories on one London calendar day. |

## Verified, estimated, unavailable

| Value | Status |
|---|---|
| Net amounts per product and SKU for the month, and per product per day (org and personal) | Verified (GitHub's billed figures; the current month is provisional until invoiced) |
| AI credit and premium request quantities and amounts | Verified |
| Budgets and their amounts | Not read: StackDash does not call the budgets endpoint |
| Star count, new fork ids and times | Verified |
| Daily new stars from count snapshots | Verified net change at poll time; gross stars per day unavailable |
| Star counts and new stars per day before an account's first sync | From GitHub's star history, used only when its weeks are UTC weeks. A past count is today's count less the stars created since, so a star since removed lowers the days it counted on, and so does a star created on the day of the sync between the list read and the history read |
| Pull requests merged, issues opened, releases published, single stars | Verified: GitHub's own event, by webhook or from its list or events feed |
| Month-end spend projection | Estimated (StackDash extrapolation) |
| Included allowance remaining (for example "$12 of Actions compute left") | Unavailable: `discountAmount` is returned, the plan allowance is not, and StackDash does not estimate it |
| Invoices, payment history, plan name | Unavailable through these permissions |
| Per user and per workflow usage | Unavailable (detailed report is web only; AI credit `user` filter exists for orgs) |
| Billing for organizations not on the enhanced billing platform | Unavailable |
| Enterprise billing | Unavailable (GitHub App access to enterprise billing is not generally available) |
| Who starred, and when (per user) | Unavailable in practice (restricted since July 2026, and not wanted) |

## Rate limits

- Installation tokens: 5,000 requests per hour per installation, plus 50 per hour per repository above 20 and 50 per hour per organization user above 20, capped at 12,500. GitHub Enterprise Cloud organizations: 15,000.
- User access tokens: share the user's 5,000 per hour with every other app and personal token the user runs.
- Secondary limits: at most 100 concurrent requests, 900 points per minute for REST (`GET` costs 1), 90 seconds of CPU per minute, and 2,000 OAuth token requests per hour per app. Some endpoints cost more, undisclosed.
- Headers: `x-ratelimit-limit`, `x-ratelimit-remaining`, `x-ratelimit-used`, `x-ratelimit-reset` (UTC epoch seconds), `x-ratelimit-resource`. Values can vary between responses because of multiple regions. StackDash reads only `x-ratelimit-remaining`, to tell a rate limited `403` from a missing permission.
- Exceeded: `403` or `429`. StackDash treats a `403` with `retry-after` or `x-ratelimit-remaining: 0` as rate limited. It retries the sync after `retry-after` (at most a day) when present, otherwise with exponential backoff from one minute up to an hour, and gives up after a fixed number of tries. It does not read `x-ratelimit-reset`. Continuing while limited can get the app banned.
- Budget: per repository per sync 1 request for forks within their 20 second budget (star counts come with the repository list), plus the activity reads within theirs (see [Time budget](#time-budget)): one page each of pull requests and issues and one to three pages of the events feed. 3 or 4 billing calls per account per month read (summary, usage, AI credit, and premium request when AI credit has no rows or answers `400`, `403`, or `404`), for two months during the first 3 days of a month. An account's first sync also reads `/usage` for each earlier month back to 62 days before it: 1 or 2 more requests, once per account, and one page of star history per repository with stars in place of its forks, within the same 20 seconds. Measured on 2026-11-16 against three busy public repositories (`vercel/next.js`, `supabase/supabase`, `eddiejaoude/StackDash`), one authenticated request per page: pull requests (30) 0.66 to 0.81 MB in 0.9 to 1.3 s, issues since an hour ago 0.03 to 0.25 MB in 0.5 to 0.8 s, and the events feed read the way the code reads it (back to 8 hours ago, an hourly sync's window with its 6 hour allowance): 3 pages on all three, 1.4 to 2.1 MB in 4.4 to 6.6 s. So a busy repository's activity is about 6 to 8 s and 2.2 to 3 MB a sync, the budget reads about 3 busy repositories, or about 20 quiet ones, per sync, and 100 busy repositories cycle in about a day and a half. Its first page of forks took 1.1 to 5.8 s, so the fork budget reads about 4 busy repositories a sync. Webhook deliveries cost no requests. StackDash sends requests serially per installation.

## Webhooks

StackDash receives the GitHub App's webhooks at `POST <SITE_URL>/api/webhooks/github`, through the shared webhook route (see [Webhooks](../adapters.md#webhooks)), with polling kept as the backfill and the only source of billing, star counts, and forks. The code is `src/lib/adapters/github/webhooks.ts`.

- **One URL and one secret** on the app registration receive every installation's deliveries. The secret is `GITHUB_APP_WEBHOOK_SECRET`; without it the route answers `503` and logs `webhook.secret_missing` by variable name.
- **Signature.** Each delivery carries `X-Hub-Signature-256: sha256=<hex>`, an HMAC SHA-256 of the raw request body keyed with the secret. StackDash computes it over the raw bytes before parsing anything and compares in constant time. The legacy SHA-1 `X-Hub-Signature` is ignored. GitHub's test vector (secret `It's a Secret to Everybody`, payload `Hello, World!`, signature `sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17`) is a unit test. A delivery without the header is `missing_signature`, a wrong one `bad_signature`, both answered `401` and logged without the body.
- **Deduplication.** `X-GitHub-Delivery` is the delivery id, and a redelivery keeps it, so a repeat is answered `200` as a duplicate and not applied again. GitHub does not retry a failed delivery on its own; the app's owner can redeliver recent ones from the app's settings, and the hourly sync reads the same lists.
- **Replay.** GitHub signs no timestamp and not the delivery id, so a captured delivery posted again under a new delivery id verifies. For timeline events that changes nothing: the event's dedupe key is the one already stored. A suspension is dated by the signed `suspended_at`, so a replay after a reconnect is stale. An uninstall and a revoked authorization carry no time, so they are dated when they arrive, and a replay of one marks the connection as needing a reconnect again. It reveals and changes no data, and capturing a delivery takes the TLS traffic to StackDash or the app's delivery log, which only the app's owner sees.
- **Event name.** `X-GitHub-Event` names the event and is not signed, but each event's body must match that event's shape, so a signed body sent under another name is ignored.

| Event | Actions used | What StackDash does |
|---|---|---|
| `pull_request` | `closed` with `merged: true` | Pull request merged. Other actions are ignored |
| `issues` | `opened` | Issue opened. Other actions are ignored |
| `star` | `created` | Repository starred, at `starred_at`. `deleted` is ignored: the daily net counts an unstar |
| `installation` | `deleted`, `suspend` | The account's connections need a reconnect at once (an uninstall for `installation.account.id`). `unsuspend`, `created`, and `new_permissions_accepted` are ignored: the reconnect a suspension asked for, or the next sync, picks them up |
| `github_app_authorization` | `revoked` | The revoking user's personal account connection needs a reconnect (see below) |

Every delivery for a repository names its account by `repository.owner.id`: an installation covers one account's repositories, and that account's id is the connection's external account. A delivery reaches every workspace that includes that account and nothing else, and only from repositories the installation covers, the ones the owner selected.

**Revoked authorization, organization or personal account.** `github_app_authorization` says only who revoked (`sender.id`), not for which installation, and revoking does not uninstall the app. StackDash treats it as an uninstall of the account whose id is the sender's:

- A personal account connection keeps the user's token, because personal billing accepts nothing else, and its external account is that user's own account id. The revocation kills the token, so the connection asks for a reconnect at once rather than when the next token refresh fails.
- An organization connection revoked its user token right after connecting and syncs with installation tokens, which a revoked authorization does not touch. Its external account is the organization's id, and users and organizations share one account id space, so a user's revocation never matches it, which is right: it keeps working.
- Only the account itself can connect a personal installation (see [User authorization](#user-authorization-verifies-the-installation)), so the revoking user's id is the connection's external account. A connection someone else made before that check existed does not match their revocation, and asks for a reconnect when its next token refresh fails, as it did before webhooks.

**Uninstall timing.** An uninstall is applied unless the connection's credential was saved after it (by a reconnect or a personal account's token refresh). Since a `deleted` delivery has no removal time, an uninstall of an old installation redelivered by hand after the account reinstalled the app would mark the new connection too; the reconnect it asks for restores it.

No billing webhooks exist in the docs checked. Spend stays polled.

## Permission risks

The connect screen lists each permission and what it can read before redirecting. The risks:

- **Organization Administration read** is broader than billing. It also reads organization Actions settings and permissions, hosted runner details, code security configurations, security managers, secret scanning custom patterns, interaction limits, the organization's app installations, and Copilot seat assignments (`/orgs/{org}/copilot/billing/seats`, which lists members). StackDash calls only the billing endpoints, but the token can read the rest.
- **Organization Members read** also reads the organization's members, teams, outside collaborators, and pending invitations. StackDash reads only the connecting user's own membership, once, with the user token it revokes right after; the installation tokens it mints for syncs leave the permission out. A personal account connection keeps its user token, which can use the permission in any organization the user belongs to where the app is installed; StackDash never calls those endpoints.
- **Repository Metadata read** on private repositories also exposes the collaborator list and permissions, contributors, commit comments, and languages, and on every covered repository the events feed: who pushed, opened, commented, or released what. StackDash reads only repository details, stars, forks, and the feed's `ReleaseEvent` entries, and of those only the release's id, tag, time, and link.
- **Repository Pull requests read** reads pull request titles, descriptions, comments, and reviews. StackDash keeps only the number, merge time, and link.
- **Repository Issues read** reads issue titles, bodies, comments, and labels. StackDash keeps only the number, opening time, and link.
- **Account Plan read** (personal accounts) reads that user's billing usage and plan. It is held through a refresh token valid for 6 months, the longest-lived secret in this adapter. StackDash stores it encrypted.
- The **private key** can mint tokens for every installation of the app. It never expires. Store it only in the server environment, never in the database or logs; rotate by adding a new key, deploying, then deleting the old one.
- The **webhook secret** signs every installation's deliveries: anyone holding it can post events to every workspace's timeline and mark connections as needing a reconnect. Server environment only; rotate by changing it on the app registration and in the environment together.
- Installation tokens default to every permission and repository the installation has. StackDash narrows `permissions` when minting (see [Installation access tokens](#installation-access-tokens-every-sync)), not repositories.
- Org installs need an organization owner; the connect screen says so under Organization administration. Connecting one needs an owner too: a member, a billing manager, or an outside collaborator who sees the installation through one repository is refused, because the connection would read the whole organization's billing and every repository the installation covers (see [User authorization](#user-authorization-verifies-the-installation)).
- **Private repository names** appear in the timeline titles of their events, which only the workspaces that connected that account can read. A verified delivery holds its parsed events, titles included, until the next job tick applies them, normally within a minute; the row then keeps the delivery id for 30 days to deduplicate redeliveries, with the events cleared (`webhook_deliveries.outcome`, set to null once applied). StackDash never logs the names: a failed repository read names the path template (`/repos/{owner}/{repo}/pulls`), never the repository, and webhook logs name only the provider, the delivery id, and the outcome.

## Limitations

- The billing usage report requires the enhanced billing platform. Organizations still on legacy billing get no billing data; stars and forks still work.
- Copilot moved to AI credits on 2026-06-01. Premium request data before that date is in the premium request endpoint; after it, in the AI credit endpoint. StackDash reports both as Copilot spend (`github.spend.copilot`), with usage by `unitType`.
- The usage summary endpoints are in public preview and may change. StackDash validates every response and fails the sync on schema drift instead of guessing.
- No per-workflow or per-user detail through the API (organization owners cannot see per-user AI usage in the UI either; the API `user` filter exists).
- Only 24 months of history for summary, AI credit, and premium request data.
- Daily star events from a day close come from count snapshots and are net. Star counts, new stars per day, and star events before an account's first sync come from GitHub's star history, only for the repositories its 20 second budget reaches and only when GitHub's weeks are UTC weeks; the total and new stars per day need every repository. Star events from it reach back 7 days and count the stars created that day, not the net change, and the backfill does not continue on later syncs.
- The stargazer list is restricted; StackDash never knows who starred.
- Single star events come only by webhook. A missed `star` delivery shows in the daily net and the star counts, not as its own event.
- Activity is read one page per list per repository per sync (the events feed up to three), within a 20 second budget. A repository with more than 30 merges or 100 new issues since its list was last read, and a missed webhook among them, can miss some; the truncation is logged. A repository the budget defers is read first on the next sync, from where it left off.
- Forks are read within a 20 second budget too. In an installation with more busy repositories than one sync reaches, each repository's forks are read every several hours rather than every hour: a new fork is reported that much later, and when more than 100 forks are made between two of its reads, the oldest of them are not reported.
- Releases are polled only, from the events feed: within about an hour, or up to about 7 hours when GitHub's feed lags. A repository with more than 300 events since its feed was last read (the feed's cap) can miss a release, and that is logged as `github.sync.activity_truncated`. On an hourly read that takes more than 300 events an hour. A repository the budget defers is read less often, so in an installation with more busy repositories than one sync reaches, releases published between two of its turns can be missed, and each such turn logs it.
- One installation per account. A user with a personal account and two organizations installs three times and gets three connections.
- Only the first 100 repositories of an installation are read; the rest are logged as `github.sync.repositories_truncated`.
- Enterprise accounts are out of scope.
- Connecting an organization needs one of its owners, which StackDash reads with Organization Members read. An installation that has not accepted that permission, such as one made before StackDash asked for it, cannot be connected or reconnected until an owner accepts the app's new permissions on GitHub: its owners are refused as a member would be, and StackDash logs `github.owner_check_forbidden` when GitHub answers `403` (see Unverified), with `membersRead` `false` for this case. Its existing connections keep syncing, because syncs never use the permission.
- An owner of an organization with SAML single sign-on who connects without an active SAML session may be refused with "Only an owner of that GitHub account can connect it", the answer a member gets; StackDash logs `github.owner_check_forbidden` when GitHub answers `403` (see Unverified), with `membersRead` `true`, since the installation holds Members read. GitHub's advice: start a SAML session at `https://github.com/orgs/<org>/sso`, revoke StackDash's authorization under **Settings**, **Applications**, **Authorized GitHub Apps**, then connect again.

## Self-hosted registration

Each deployment registers its own GitHub App, because the private key, client secret, and URLs belong to one deployment.

1. GitHub, profile picture, **Settings**, **Developer settings**, **GitHub Apps**, **New GitHub App**. To own it as an organization, use the organization's **Settings**, **Developer settings** instead.
2. **GitHub App name**: for example `StackDash (your name)`. The URL-safe form shown on the app's public page (`https://github.com/apps/<slug>`) is `GITHUB_APP_SLUG`.
3. **Homepage URL**: `<SITE_URL>`.
4. **Callback URL**: `<SITE_URL>/api/connections/github/callback`.
5. Leave **Expire user authorization tokens** checked. Leave **Request user authorization (OAuth) during installation** unchecked (it disables the setup URL). Leave **Enable Device Flow** unchecked.
6. **Setup URL**: `<SITE_URL>/api/connections/github/callback`. Check **Redirect on update**, so adding or removing repositories returns to StackDash.
7. **Webhook**: check **Active**. **Webhook URL**: `<SITE_URL>/api/webhooks/github`. **Webhook secret**: a long random value (for example `openssl rand -hex 32`), the same value as `GITHUB_APP_WEBHOOK_SECRET`. GitHub Apps send JSON. SSL verification stays enabled. A local instance that GitHub cannot reach leaves the webhook inactive. Polling then still brings merged pull requests and opened issues within an hour and releases within about 7 hours, but single star events never arrive (they come only by webhook), and an uninstall, a suspension, or a revoked authorization is noticed on the next failed sync instead of at once.
8. **Permissions**: Repository, Metadata: Read-only (preselected). Repository, Issues: Read-only. Repository, Pull requests: Read-only. Organization, Administration: Read-only. Organization, Members: Read-only. Account, Plan: Read-only. Leave everything else at No access, Contents included. **Subscribe to events**: **Issues**, **Pull request**, and **Star** (`installation` and `github_app_authorization` need no box; **Release** needs Contents read, so it stays unchecked).
9. **Where can this GitHub App be installed?**: **Any account** for a shared deployment, **Only on this account** for a single-user self-host.
10. **Create GitHub App**. On the settings page note the **App ID** and **Client ID**, click **Generate a new client secret**, and under **Private keys** click **Generate a private key** (downloads a PEM file).
11. Set the environment variables:

| Variable | Value |
|---|---|
| `GITHUB_APP_ID` | Numeric App ID. StackDash uses it as the JWT `iss`; GitHub recommends the client ID instead |
| `GITHUB_APP_SLUG` | Slug from the app's public page URL. Builds the install URL |
| `GITHUB_APP_PRIVATE_KEY` | Full PEM contents, PKCS#1. If your host cannot store multiline values, store it with `\n` escapes and convert back when loading |
| `GITHUB_APP_CLIENT_ID` | Client ID (different from the App ID). Used in the user authorization flow |
| `GITHUB_APP_CLIENT_SECRET` | Client secret. Shown once |
| `GITHUB_APP_WEBHOOK_SECRET` | The webhook secret from step 7. Leave it unset while the webhook is inactive |

An app registered before StackDash received webhooks keeps working: in its settings set step 7, add the two repository permissions and the three events from step 8, and save. GitHub then asks the owner of every installation to accept the new permissions; until they do, their connections list the missing ones and keep syncing billing, stars, forks, and releases. An app that already requested Contents read for releases can remove it: StackDash no longer uses it.

Check the key with GitHub's fingerprint command and compare to the settings page: `openssl rsa -in key.pem -pubout -outform DER | openssl sha256 -binary | openssl base64`.

## Sample responses

All samples are from documentation, not recorded, trimmed, and synthetic. The adapter's tests use synthetic fixtures in the same shapes (`src/lib/adapters/github/fixtures/`).

Setup URL redirect after install (from documentation, not recorded; `setup_action` and `state` assumed, see Unverified):

```
<SITE_URL>/api/connections/github/callback?installation_id=12345678&setup_action=install&state=AB12t
```

`POST /app/installations/{installation_id}/access_tokens` (from documentation, not recorded; the token is shown as a placeholder):

```json
{
  "token": "<installation-token>",
  "expires_at": "2016-07-11T22:14:10Z",
  "permissions": { "metadata": "read", "organization_administration": "read" },
  "repository_selection": "selected"
}
```

`POST https://github.com/login/oauth/access_token` (from documentation, not recorded; the tokens are shown as placeholders):

```json
{
  "access_token": "<user-access-token>",
  "expires_in": 28800,
  "refresh_token": "<refresh-token>",
  "refresh_token_expires_in": 15897600,
  "scope": "",
  "token_type": "bearer"
}
```

`GET /user/installations` (from documentation, not recorded):

```json
{
  "total_count": 1,
  "installations": [
    {
      "id": 1,
      "account": { "login": "octocat", "id": 1, "type": "User" },
      "repository_selection": "all",
      "target_type": "User",
      "suspended_at": null
    }
  ]
}
```

`GET /user/memberships/orgs/{org}` (from documentation, not recorded; trimmed to the membership, its organization, and its user). The reference answers with the schema of "Get organization membership for a user", whose example for an active owner this is. A user who is not affiliated with the organization gets `404` instead:

```json
{
  "url": "https://api.github.com/orgs/octocat/memberships/defunkt",
  "state": "active",
  "role": "admin",
  "organization_url": "https://api.github.com/orgs/octocat",
  "direct_membership": true,
  "organization": { "login": "github", "id": 1, "description": "A great organization" },
  "user": { "login": "octocat", "id": 1, "type": "User", "site_admin": false }
}
```

`GET /user` (from documentation, not recorded; trimmed):

```json
{ "login": "octocat", "id": 1, "type": "User", "site_admin": false }
```

`GET /organizations/{org}/settings/billing/usage` (from documentation, not recorded):

```json
{
  "usageItems": [
    {
      "date": "2023-08-01",
      "product": "Actions",
      "sku": "Actions Linux",
      "quantity": 100,
      "unitType": "minutes",
      "pricePerUnit": 0.008,
      "grossAmount": 0.8,
      "discountAmount": 0,
      "netAmount": 0.8,
      "organizationName": "GitHub",
      "repositoryName": "github/example"
    }
  ]
}
```

`GET /organizations/{org}/settings/billing/usage/summary` (from documentation, not recorded):

```json
{
  "timePeriod": { "year": 2025 },
  "organization": "GitHub",
  "usageItems": [
    {
      "product": "Actions",
      "sku": "actions_linux",
      "unitType": "minutes",
      "pricePerUnit": 0.008,
      "grossQuantity": 1000,
      "grossAmount": 8,
      "discountQuantity": 0,
      "discountAmount": 0,
      "netQuantity": 1000,
      "netAmount": 8
    }
  ]
}
```

Note the SKU spelling differs between the two documented examples (`Actions Linux` and `actions_linux`). StackDash takes SKUs from the usage summary only and never joins SKU strings across endpoints.

`GET /organizations/{org}/settings/billing/ai_credit/usage` (from documentation, not recorded):

```json
{
  "timePeriod": { "year": 2025 },
  "organization": "GitHub",
  "usageItems": [
    {
      "product": "Copilot",
      "sku": "Copilot AI Credits",
      "model": "GPT-5",
      "unitType": "credits",
      "pricePerUnit": 0.01,
      "grossQuantity": 100,
      "grossAmount": 1,
      "discountQuantity": 0,
      "discountAmount": 0,
      "netQuantity": 100,
      "netAmount": 1
    }
  ]
}
```

The user-level documented example uses `"unitType": "ai-credits"` and `"product": "Copilot AI Credits"`. StackDash files every row from the AI credit and premium request endpoints under Copilot, whatever its `product` spelling.

`GET /organizations/{org}/settings/billing/premium_request/usage` (from documentation, not recorded):

```json
{
  "timePeriod": { "year": 2025 },
  "organization": "GitHub",
  "usageItems": [
    {
      "product": "Copilot",
      "sku": "Copilot Premium Request",
      "model": "GPT-5",
      "unitType": "requests",
      "pricePerUnit": 0.04,
      "grossQuantity": 100,
      "grossAmount": 4,
      "discountQuantity": 0,
      "discountAmount": 0,
      "netQuantity": 100,
      "netAmount": 4
    }
  ]
}
```

`GET /organizations/{org}/settings/billing/budgets` (from documentation, not recorded; trimmed):

```json
{
  "budgets": [
    {
      "id": "f47ac10b-58cc-4372-a567-0e02b2c3d479",
      "budget_type": "SkuPricing",
      "budget_product_skus": ["actions_linux"],
      "budget_scope": "organization",
      "budget_amount": 500,
      "prevent_further_usage": false,
      "budget_alerting": { "will_alert": true, "alert_recipients": ["org-owner"] }
    }
  ],
  "has_next_page": false
}
```

`GET /repos/{owner}/{repo}` (from documentation, not recorded; trimmed):

```json
{
  "id": 1296269,
  "full_name": "octocat/Hello-World",
  "private": false,
  "visibility": "public",
  "fork": false,
  "forks_count": 9,
  "stargazers_count": 80,
  "watchers_count": 80,
  "subscribers_count": 42,
  "pushed_at": "2011-01-26T19:06:43Z"
}
```

`GET /repos/{owner}/{repo}/stargazers/count` (from documentation, not recorded):

```json
{ "count": 42 }
```

`GET /repos/{owner}/{repo}/stargazers/history` (from documentation, not recorded):

```json
[
  { "week": 1754784000, "total": 19, "days": [0, 12, 7, 0, 0, 0, 0] }
]
```

`GET /repos/{owner}/{repo}/forks` (from documentation, not recorded; trimmed):

```json
[
  {
    "id": 1296269,
    "full_name": "octocat/Hello-World",
    "owner": { "login": "octocat", "id": 1, "type": "User" },
    "private": false,
    "fork": true,
    "created_at": "2011-01-26T19:01:12Z"
  }
]
```

`GET /repos/{owner}/{repo}/pulls?state=closed&sort=updated&direction=desc` (from documentation, not recorded; trimmed to the fields read plus the title and author StackDash drops):

```json
[
  {
    "number": 1347,
    "title": "Amazing new feature",
    "user": { "login": "octocat", "id": 1 },
    "merged_at": "2011-01-26T19:01:12Z",
    "updated_at": "2011-01-26T19:01:12Z",
    "html_url": "https://github.com/octocat/Hello-World/pull/1347"
  }
]
```

`GET /repos/{owner}/{repo}/events` (from documentation, not recorded; trimmed; "GitHub event types" documents the common properties and that a `ReleaseEvent` payload holds the release object):

```json
[
  {
    "id": "22249084964",
    "type": "ReleaseEvent",
    "actor": { "id": 1, "login": "octocat" },
    "repo": { "id": 1296269, "name": "octocat/Hello-World" },
    "payload": {
      "action": "published",
      "release": {
        "id": 1,
        "tag_name": "v1.0.0",
        "draft": false,
        "published_at": "2013-02-27T19:35:32Z",
        "html_url": "https://github.com/octocat/Hello-World/releases/v1.0.0"
      }
    },
    "public": true,
    "created_at": "2013-02-27T19:35:33Z"
  }
]
```

A `pull_request` delivery (from documentation, not recorded; headers from "Delivery headers", body trimmed). The signature is GitHub's documented example, not a signature of this trimmed body:

```text
POST /api/webhooks/github
X-GitHub-Delivery: 72d3162e-cc78-11e3-81ab-4c9367dc0958
X-GitHub-Event: pull_request
X-Hub-Signature-256: sha256=d57c68ca6f92289e6987922ff26938930f6e66a2d161ef06abdf1859230aa23c
Content-Type: application/json
```

```json
{
  "action": "closed",
  "pull_request": { "number": 2, "merged": true, "merged_at": "2019-05-15T15:21:18Z", "html_url": "https://github.com/Codertocat/Hello-World/pull/2" },
  "repository": { "id": 186853002, "full_name": "Codertocat/Hello-World", "html_url": "https://github.com/Codertocat/Hello-World", "owner": { "id": 21031067 } },
  "installation": { "id": 1 }
}
```

A `github_app_authorization` delivery body, complete apart from the sender's profile links:

```json
{ "action": "revoked", "sender": { "login": "octocat", "id": 1, "type": "User" } }
```

## Unverified

Not yet confirmed with a test organization and a test personal account:

- `setup_action` (`install`, `update`, `request`) on the setup URL redirect is not in the official docs, and neither is the exact form of `state` passthrough. StackDash does not read `setup_action`, and a redirect without `state` returns to the last workspace's connections page.
- What the redirect looks like when a non-owner requests an org install (no `installation_id` expected).
- The status code from `/settings/billing/usage` for an account not on the enhanced billing platform (the docs list `400` and `403`).
- Whether `/usage` without `month` returns the whole year (no default documented for `month`, unlike the other endpoints).
- The automation tutorial says billing usage endpoints do not support fine-grained personal access tokens and asks for a classic token, while the endpoint reference lists installation, user, and fine-grained tokens with Administration read. That an installation token gets `200`.
- That the organization AI credit endpoint returns data for Copilot Business and Enterprise orgs, and whether the premium request endpoint still returns rows for months after 2026-06-01.
- Real `product`, `sku`, and `unitType` strings (documented examples disagree).
- Whether a month's Copilot line items in `/usage` add up to the AI credit report's `netAmount` for the same month. Until a test organization with Copilot shows they do, Copilot gets no past days. StackDash does read them to tell whether Copilot billed before this month: the reference says `/usage` holds daily line items for every metered product.
- How long an account's first sync takes with its 1 or 2 extra `/usage` months on a large organization: each response holds every item of its month, per day, SKU, and repository. Not measured against the sync's 70 seconds.
- That billing `date` is a UTC day (the reference says only "Date of the usage line item"), and how long after a day ends GitHub can still change its items. StackDash leaves today out of daily spend as still running and stores each day on the UTC day after it, so a `date` in another time zone would shift each day's row.
- Whether amounts can carry more than two decimal places in `netAmount`, and that all amounts are USD for accounts billed through Azure.
- Freshness of billing usage (how long after usage it appears) and of star counts.
- Status codes when minting a token for a deleted or suspended installation.
- Whether the user token exchange returns JSON by default or needs `Accept: application/json` (documented for OAuth apps; the GitHub App page does not say).
- Whether an installation token counts as "admin or collaborator" for the restricted stargazer list. StackDash does not call it, so this only matters if that changes.
- Whether star history weeks and days are UTC ones in practice. GitHub says they are "not guaranteed to align with UTC", so StackDash uses a history only when every `week` is a Sunday at 00:00 UTC, and reads its `days` as the seven UTC days from there. A history whose `week` is stamped at 00:00 UTC while its days follow another time zone would pass that check.
- Whether a star history day counts stars removed since (gross) or only the stars that remain. StackDash refuses a history with more stars since the first past day than the repository has now; a past count is today's count less the stars created since, so either way it is never higher than the true count, unless the history lags (below). That is why a past count never proves a star threshold was crossed, only reached.
- How soon a new star appears in the star history. A star in the repository list's count that the history does not hold yet would make the days before it one star higher than they were: with a count of 100 whose hundredth star the history has not caught up with, every past day reads 100, and "Recorded at least 100" is dated to the first past day. It cannot be told from one response.
- How long a star history read takes for a busy repository: not measured against the first sync's 20 second budget.
- What `GET /repos/{owner}/{repo}/issues` answers for a repository with issues turned off (the list documents `404` and `422`, not `410`). StackDash treats `404` and `410` the same: no issues for that repository.
- That every `installation` delivery carries `installation.account` (an enterprise installation may name no user or organization), and that `suspended_at` is set on `suspend`.
- That `GET /user/memberships/orgs/{org}` with a user access token answers an owner's membership with `state` `active` and `role` `admin`, a member's with `role` `member`, and `404` for an outside collaborator, as the reference says, and that an installation that has not accepted Members read answers `403` ("Resource not accessible by integration"). Not yet run against a test organization with an owner, a member, and an outside collaborator. StackDash refuses on any `403` or `404`, so an answer it does not expect fails closed.
- What `GET /user/memberships/orgs/{org}` answers for an owner of an organization with SAML single sign-on who authorized StackDash without an active SAML session. StackDash refuses on a `403` or `404`, so that owner would see `owner_required` ("Only an owner of that GitHub account can connect it"), which tells a real owner that only an owner can connect. GitHub's advice for organization resources a user cannot see after authorizing an app has three steps: start a SAML session for the organization, revoke the authorization of the app, then authorize it again, because "a credential authorization is created for each organization that you have an SSO session for" when the user signs in to the app ([SAML and GitHub Apps](https://docs.github.com/en/enterprise-cloud@latest/apps/using-github-apps/saml-and-github-apps)). Whether connecting again after starting a session is enough without the revoke is unverified too.
- How long the events feed lags today. The REST page still says 30 seconds to 6 hours; GitHub's 2025 changelog says events would appear "almost immediately". StackDash reads back the documented 6 hours either way.
- That an installation token with Metadata read lists a private repository's events, and that a private repository's `ReleaseEvent` carries the same release fields. The public half is checked (below).

Checked on a public repository on 2026-11-16: `GET /repos/vercel/next.js/events?per_page=100` (authenticated) honors `per_page=100`, answers `422` for page 4, and holds a `ReleaseEvent` (created 2026-11-15T23:49:25Z, action `published`) whose `payload.release` carries `id` (446440896), `tag_name` (`v16.5.0-canary.52`), `draft` (false), `published_at`, and `html_url`: the five fields `ReleaseSchema` reads.

## Sources

Checked 2026-10-31, except the webhook and activity pages, rechecked or first read 2026-11-16, and the user and organization membership pages, first read 2026-12-02.

- [REST API: billing usage](https://docs.github.com/en/rest/billing/usage)
- [REST API: budgets](https://docs.github.com/en/rest/billing/budgets)
- [Automating usage reporting with the REST API](https://docs.github.com/en/billing/tutorials/automate-usage-reporting)
- [Billing reports reference](https://docs.github.com/en/billing/reference/billing-reports)
- [Viewing your usage of metered products and licenses](https://docs.github.com/en/billing/how-tos/products/view-productlicense-use)
- [Introduction to billing (enhanced billing platform)](https://docs.github.com/en/billing/using-the-new-billing-platform/about-the-new-billing-platform)
- [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
- [Premium requests (legacy)](https://docs.github.com/en/billing/concepts/product-billing/github-copilot-premium-requests)
- [Usage-based billing for organizations and enterprises](https://docs.github.com/en/copilot/concepts/billing/usage-based-billing-for-organizations-and-enterprises)
- [Changelog: updates to GitHub Copilot billing and plans (2026-06-01)](https://github.blog/changelog/2026-06-01-updates-to-github-copilot-billing-and-plans/)
- [REST API: starring](https://docs.github.com/en/rest/activity/starring); "Get repository star history" rechecked 2026-12-01: weeks newest first, `per_page` up to 30, `days` Sunday first, boundaries not guaranteed to be UTC
- [Changelog: upcoming access restrictions to public API endpoints (2026-06-30)](https://github.blog/changelog/2026-06-30-upcoming-access-restrictions-to-public-api-endpoints-and-ui-views/)
- [REST API: forks](https://docs.github.com/en/rest/repos/forks)
- [REST API: repositories](https://docs.github.com/en/rest/repos/repos)
- [Permissions required for GitHub Apps](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps)
- [Generating a JWT for a GitHub App](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app)
- [Generating an installation access token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)
- [Generating a user access token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)
- [Refreshing user access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)
- [Managing private keys for GitHub Apps](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps)
- [About the setup URL](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-setup-url)
- [Registering a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app)
- [Sharing your GitHub App (install URL and `state`)](https://docs.github.com/en/apps/sharing-github-apps/sharing-your-github-app)
- [Requesting a GitHub App from your organization owner](https://docs.github.com/en/apps/using-github-apps/requesting-a-github-app-from-your-organization-owner)
- [REST API: GitHub Apps](https://docs.github.com/en/rest/apps/apps)
- [REST API: installations](https://docs.github.com/en/rest/apps/installations); rechecked 2026-12-02: `GET /user/installations` lists every installation the user reaches through a repository they own, collaborate on, or reach through an organization membership, and needs no permission with a user access token
- [REST API: OAuth authorizations (revoke grant and token)](https://docs.github.com/en/rest/apps/oauth-applications)
- [Rate limits for the REST API](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)
- [API versions](https://docs.github.com/en/rest/about-the-rest-api/api-versions)
- [Validating webhook deliveries](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries) (2026-11-16)
- [Webhook events and payloads](https://docs.github.com/en/webhooks/webhook-events-and-payloads) (2026-11-16): `pull_request` and `issues` need Pull requests and Issues read, `release` needs Contents read (not subscribed); `star` needs Metadata read; `installation` and `github_app_authorization` reach every app
- [Best practices for using webhooks](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks) (2026-11-16): answer within 10 seconds, check the event and action, `X-GitHub-Delivery` against replays and kept on redelivery
- [Handling failed webhook deliveries](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries) (2026-11-16): GitHub does not redeliver on its own
- [Permissions required for GitHub Apps](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps) (2026-11-16): list pull requests (Pull requests), list repository issues (Issues), list repository events (Metadata), list releases (Contents, not used); rechecked 2026-12-01: get repository star history (Metadata); rechecked 2026-12-02: `GET /user/memberships/orgs/{org}` needs Organization "Members" read, with a user access token only, and `GET /user` is under no permission
- [Choosing permissions for a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app) (2026-11-16): an installer grants the permissions the app requested, all of them; an existing installation keeps its old permissions until the owner approves new ones
- [REST API: pull requests](https://docs.github.com/en/rest/pulls/pulls#list-pull-requests) (2026-11-16)
- [REST API: issues](https://docs.github.com/en/rest/issues/issues#list-repository-issues) (2026-11-16)
- [REST API: events](https://docs.github.com/en/rest/activity/events#list-repository-events) (2026-11-16): the feed's 300 events and 30 days, and its latency
- [GitHub event types](https://docs.github.com/en/rest/using-the-rest-api/github-event-types) (2026-11-16): common properties and the `ReleaseEvent` payload
- [Changelog: upcoming changes to GitHub Events API payloads (2025-08-08)](https://github.blog/changelog/2025-08-08-upcoming-changes-to-github-events-api-payloads/) (2026-11-16): which payloads were trimmed
- [REST API: create an installation access token](https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app) (2026-11-16): a token cannot be granted permissions the app was not granted
- [octokit/webhooks payload examples](https://github.com/octokit/webhooks/tree/main/payload-examples/api.github.com) (2026-11-16): the example bodies the documentation is generated from, the source of the webhook fixtures
- [REST API: organization members](https://docs.github.com/en/rest/orgs/members#get-an-organization-membership-for-the-authenticated-user) (2026-12-02): "Get an organization membership for the authenticated user" answers with the membership of an active or pending member, `404` for a user "not affiliated with the organization", and `403` for a GitHub App the organization blocks, and needs Members read; a membership's `state` is `active` or `pending`, and its `role` is `admin`, `member`, or `billing_manager`. "List organization memberships for the authenticated user" needs no permission
- [REST API: users](https://docs.github.com/en/rest/users/users#get-the-authenticated-user) (2026-12-02): "Get the authenticated user" needs no permission with a user access token
- [Authenticating with a GitHub App on behalf of a user](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user) (2026-12-02): a user token reaches only accounts the app is installed on, and an organization with SAML single sign-on can hide its resources until the user starts a SAML session
- [SAML and GitHub Apps](https://docs.github.com/en/enterprise-cloud@latest/apps/using-github-apps/saml-and-github-apps) (2026-12-02): a user who cannot see organization resources after authorizing an app starts a SAML session, revokes the app's authorization, and authorizes it again; "a credential authorization is created for each organization that you have an SSO session for"
- [Reviewing and revoking authorization of GitHub Apps](https://docs.github.com/en/apps/using-github-apps/reviewing-and-revoking-authorization-of-github-apps) (2026-12-02): **Settings**, **Applications**, **Authorized GitHub Apps**, then **Revoke**
- [Troubleshooting the REST API](https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api#resource-not-accessible) (2026-12-02): a GitHub App token without a permission the endpoint needs gets "Resource not accessible by integration"
- Reports, not documentation, that a GitHub App user token lists only organizations where the app holds Members read: [GitHub community discussion on `/user/memberships/orgs`](https://github.com/orgs/community/discussions/74804) and [Octokit discussion on user-to-server tokens](https://github.com/octokit/octokit.js/discussions/2139) (both read 2026-12-02)
