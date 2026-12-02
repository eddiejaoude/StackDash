# GitLab

Provider id: `gitlab`. Verification: documentation only. Docs checked 2026-11-05; webhooks checked 2026-11-16.

StackDash reads GitLab.com compute minutes, storage, and plan, plus pipelines, deployments, releases, and merged merge requests. It asks for the read-only `read_api` and `read_user` scopes. Project webhooks push the same activity as it happens: set up by hand they keep StackDash read-only, and automatic setup is an opt-in that adds the `api` scope (see [Webhooks](#webhooks)).

**Not yet confirmed with a real account.** Registering the OAuth application on GitLab.com is deferred, so everything below comes from GitLab's official documentation and was checked on 2026-11-05. The adapter is tested against sample responses copied from that documentation, not recorded traffic. Every claim that a real account still has to confirm is in [Unverified](#unverified). Until then, try GitLab locally with the simulator (`STACKDASH_SIMULATE_PROVIDERS=1`).

## Go or no-go

**Go, GitLab.com only, with one estimate.** An OAuth application with the read-only `read_api` and `read_user` scopes reads compute minutes per namespace and per project, namespace storage and its limit, the plan, and activity: pipelines, deployments per environment, releases, and merged merge requests. Two limits shape it:

- GitLab returns no dollar cost through these scopes, and the monthly compute quota (`shared_runners_minutes_limit`) is only returned to GitLab.com administrators. The quota is therefore derived from the plan and the pricing page, and labeled estimated.
- Compute minutes and storage are only shown to the namespace's Owner (see [Unverified](#unverified)). StackDash lists only namespaces the user owns (`owned_only=true`), so a member who is not an Owner gets no GitLab account at all. If GitLab still refuses the usage of a listed namespace, the connection lists it as unavailable and activity keeps arriving.

Self-managed GitLab instances are out of scope: each would need its own OAuth app and API origin.

## Connection

OAuth 2.0 authorization code flow with PKCE (S256), as a confidential application (StackDash keeps the secret on the server).

| Item | Value |
|---|---|
| Authorize URL | `GET https://gitlab.com/oauth/authorize` (browser navigation) |
| Token URL | `POST https://gitlab.com/oauth/token` |
| Revoke URL | `POST https://gitlab.com/oauth/revoke` |
| Callback URL | `<SITE_URL>/api/connections/gitlab/callback` |
| REST base URL | `https://gitlab.com/api/v4` |
| GraphQL URL | `POST https://gitlab.com/api/graphql` |
| Scopes | `read_api read_user`, plus `api` only when the user chooses automatic webhook setup |
| Access token | 2 hours (`expires_in: 7200`) |
| Refresh token | No documented lifetime. Rotates on every use |
| Client authentication | `client_id` and `client_secret` in the form body. Never also in a Basic header: GitLab answers `400` when both are sent |

### Authorize

Query: `client_id`, `redirect_uri`, `response_type=code`, `state`, `scope=read_api read_user`, `code_challenge`, `code_challenge_method=S256`. The scope is always sent: the guide describes `scope` as the list the app requests, and StackDash never relies on what an omitted value means. When the user chooses automatic webhook setup, the reconnect that follows asks for `scope=read_api read_user api` (the connect screen warns about write access first). `root_namespace_id` is only for groups with SAML SSO and is not sent (see [Limitations](#limitations)).

### Token exchange

`POST /oauth/token` with `client_id`, `client_secret`, `grant_type=authorization_code`, `code`, `redirect_uri`, `code_verifier`. The response holds `access_token`, `token_type` (`bearer`), `expires_in`, `refresh_token`, and `created_at`. The documented examples carry no `scope`; when GitLab sends one, StackDash stores what was granted, otherwise the requested scopes.

Then `GET /api/v4/user` (needs `read_user`) reads the user's id and username. They are kept on the stored credential, with the redirect URI, and nothing else from the profile is read.

### Token lifetimes and refresh

Access tokens expire after 2 hours. `POST /oauth/token` with `client_id`, `client_secret`, `grant_type=refresh_token`, `refresh_token`, and `redirect_uri` (the guide's example sends it and says it must match the authorize request). The refresh invalidates the old access token **and the old refresh token** and returns a new pair.

StackDash refreshes through the shared path (`refreshIfExpiring` in `src/lib/connections/credential-refresh.ts`): a token within 5 minutes of expiry is refreshed, the new pair is saved before anything else runs, and every refresh of one connection, by a sync or by automatic webhook setup and removal, runs under the connection's refresh lock, so two refreshes can never race and spend the same refresh token. `invalid_grant` on refresh means the grant is gone and the connection asks to be reconnected.

### Disconnect and revoke

- From StackDash: `POST /oauth/revoke` with `client_id`, `client_secret`, and `token` (the refresh token, or the access token when no refresh token is stored). Success is `200` with `{}`. The stored credential is deleted either way.
- From GitLab: avatar, **Edit profile**, **Access**, **Applications**, then **Revoke** next to StackDash under **Authorized applications**. StackDash finds out on the next sync, which fails with `401` and marks the connection as needing attention. GitLab sends no webhook when an application is revoked.
- Disconnecting deletes every project webhook StackDash created, before revoking, or lists every project one is still in on the disconnected connection's page (see [Webhooks](#webhooks)). A webhook added by hand stays in GitLab: the disconnect message says how to delete it.

## Permissions

| Scope | Access | Why | Also allows |
|---|---|---|---|
| `read_api` | Read | Namespaces and plan, compute minutes and storage (GraphQL), projects, pipelines, deployments, releases, merge requests | Read access to the whole API for everything the user can see: code through the API, issues, the container and package registries |
| `read_user` | Read | The user's id and username at connect time | The user's profile through `/user` (username, public email, full name) and read-only endpoints under `/users` |
| `api` | Full, opt-in | Only with automatic webhook setup: add a webhook to each project StackDash reads (`POST /projects/:id/hooks`), and delete them on disconnect (`DELETE /projects/:id/hooks/:hook_id`) | Read and write access to the whole API for everything the user can reach: push code, change settings, delete projects (see [Permission risks](#permission-risks)) |

Not requested: `read_repository`, `openid`, `profile`, `email`. **No polled activity needs a write scope.** GitLab has no read-only scope that can create a webhook, so `api` is asked for only when the user chooses automatic webhook setup, after a warning; setup by hand needs no new scope.

An `api` grant does not replace the earlier `read_api` grant: GitLab's OAuth provider (Doorkeeper with `reuse_access_token` off, [`config/initializers/doorkeeper.rb`](https://gitlab.com/gitlab-org/gitlab/-/blob/master/config/initializers/doorkeeper.rb), checked 2026-11-16) issues a new token for each authorization with the scopes that authorization asked for, and leaves earlier tokens valid until they expire or are revoked. The token response's `scope` names what the new token holds, and StackDash keeps only that newest credential. The earlier refresh token stays valid at GitLab until it is revoked; **Revoke** under **Authorized applications** ends every token of the application at once.

## Data

One external account per **top-level namespace the user owns**: the personal namespace and each top-level group listed by `GET /namespaces?owned_only=true&top_level_only=true` (paginated, 100 per page, at most 5 pages). Subgroups belong to their top-level group, where compute minutes and storage are counted.

### Plan: `GET /namespaces/:id`

`plan` (for example `free`, `premium`, `ultimate`), `kind` (`user` or `group`), `path`, `full_path`. Only the plan name is used, to pick the estimated compute quota.

### Compute minutes and storage: `POST /api/graphql`

One query per sync for the current UTC month (`$month` is the first day of the month):

```graphql
query StackDashUsage($fullPath: ID!, $namespaceId: NamespaceID!, $month: Date!, $projects: Int!) {
  namespace(fullPath: $fullPath) { actualSizeLimit rootStorageStatistics { storageSize } }
  ciMinutesUsage(namespaceId: $namespaceId, date: $month, first: 1) { nodes { monthIso8601 minutes } }
  ciMinutesProjectMonthlyUsage(namespaceId: $namespaceId, date: $month, first: $projects) {
    nodes { minutes project { id fullPath } }
  }
}
```

- `ciMinutesUsage.minutes`: compute minutes used by every project in the namespace this month. No row yet this month counts as 0.
- `ciMinutesProjectMonthlyUsage`: the same per project, for up to 20 projects. Project ids are GraphQL global ids (`gid://gitlab/Project/42`); the number keys the per project metric.
- `rootStorageStatistics.storageSize`: total storage of the namespace in bytes (repositories, LFS, artifacts, packages, registry, wiki, snippets, uploads). GitLab builds these statistics in the background, so a namespace with nothing stored yet can have none. Then the storage used and limit are left out, with no permission error.
- `actualSizeLimit`: the storage limit in bytes for the namespace, whichever kind of enforcement applies. Zero or null means no limit is shown.

`read_api` is enough for GraphQL queries. A query field the user may not read comes back `null` with no error, and a refused connection field is `null` while an allowed one with no data is `{ "nodes": [] }` ([GraphQL API, "Authorization"](https://docs.gitlab.com/api/graphql/#authorization), checked 2026-11-05). So a `null` usage field is reported as unavailable, not as zero, and only a `null` `ciMinutesUsage` is reported as a missing permission. A response that carries `errors` is not a permission answer: it means a parse, validation, complexity, or server failure, so it fails the sync with an error reference (only the number of errors is logged) and the next sync retries.

The REST `ci_minutes_usage` attribute on `GET /namespaces/:id` (GitLab 19.4) was not used: it is documented for top-level groups only, so personal namespaces would have no minutes at all.

### Activity (by polling)

Each sync reads the 10 most recently active, non-archived projects of the namespace (`GET /groups/:id/projects?include_subgroups=true&with_shared=false&archived=false&simple=true&order_by=last_activity_at&sort=desc`, or `GET /users/:username/projects` with the same filters for a personal namespace). For each project, four requests run together, one page each:

| Event | Endpoint | Rule |
|---|---|---|
| Pipeline succeeded or failed | `GET /projects/:id/pipelines?scope=finished&updated_after=<since>&order_by=updated_at&sort=desc&per_page=100` | One event per pipeline and final status. Dated by `updated_at`, the closest the list gives to the finish time. A failure on the default branch is critical, elsewhere a warning. Canceled and skipped pipelines are left out |
| Deployment succeeded or failed, per environment | `GET /projects/:id/deployments?updated_after=<since>&order_by=updated_at&sort=desc&per_page=100` | One event per deployment and final status, titled with the environment. A failure in `production` (or `prod`, or a `production/...` folder) is critical. `updated_after` without `order_by=updated_at` is a `400` |
| Release published | `GET /projects/:id/releases?order_by=released_at&sort=desc&per_page=20` | No date filter exists, so the newest page is filtered: released after `<since>` and not in the future (`upcoming_release`) |
| Merge request merged | `GET /projects/:id/merge_requests?state=merged&merged_after=<since>&order_by=merged_at&sort=desc&per_page=100` | One event per merged merge request, titled with its number. The title, description, author, and reviewers are never read |

`<since>` is the previous sync's start minus 10 minutes, or 00:00 UTC 62 days back on the first sync (see [Events](../adapters.md#events)). Dedupe keys (`gitlab.pipeline:<project>:<pipeline>:<status>` and the like) make the overlap and re-reads idempotent. A `403` or `404` from one project endpoint (for example CI/CD turned off in that project) skips that endpoint for that project only. When a first sync's page of a list is full, the cursor keeps the oldest time it read (for releases, the next page), and each later sync reads one more page of that list, from 62 days back to a second after that time (`updated_before`, or `merged_before` for merge requests), until it reaches the start. A project no longer among the 10 most recently active is read by its id, and one that is gone is left out. Once every list of every project the first sync read reaches that day, the namespace's deploys count from it, and until then from its first day. After that, a full page is logged, because older items in the window were not read.

The dashboard headline's deploys count `gitlab.deployment.succeeded` as a succeeded deploy and `gitlab.deployment.failed` as a failed one. Pipelines are CI runs that may deploy nothing, and releases and merges are not deployments, so none of them counts. GitLab reports no spend, so it declares no projected spend.

## Achievements

StackDash evaluates these for each project the GitLab accounts are assigned to, from the GitLab data it has stored, after each sync (see [Achievements](../adapters.md#achievements)). A project earns each one once, and it stays private until an owner or admin publishes it.

The deployment ladder is the same on Vercel, Railway, and DigitalOcean. It counts `gitlab.deployment.succeeded` events, and a `gitlab.deployment.failed` event breaks a run of deployments in a row. The pipeline achievements count `gitlab.pipeline.succeeded` events, broken by `gitlab.pipeline.failed`; the merge request ones count `gitlab.merge_request.merged`, and the release ones `gitlab.release.published`. Days, hours, and weekdays are London time.

| Id | Title | How it is earned |
|---|---|---|
| `gitlab.deployments.first` | First GitLab deployment recorded | Earned when StackDash records the first successful GitLab deployment. |
| `gitlab.deployments.10` | 10 GitLab deployments recorded | Earned when StackDash records the 10th successful GitLab deployment. |
| `gitlab.deployments.100` | 100 GitLab deployments recorded | Earned when StackDash records the 100th successful GitLab deployment. |
| `gitlab.deployments.streak_10` | 10 GitLab deployments in a row | Earned when StackDash records 10 successful GitLab deployments in a row, with no failed deployment between them. |
| `gitlab.deployments.night_owl` | Night owl: a GitLab deployment between midnight and 5 am | Earned when StackDash records a successful GitLab deployment between midnight and 5 am London time. |
| `gitlab.deployments.friday_ship` | Shipped on a Friday afternoon | Earned when StackDash records a successful GitLab deployment on a Friday between 4 pm and midnight London time. |
| `gitlab.deployments.busy_day` | Busy day: 10 GitLab deployments in one day | Earned when StackDash records 10 successful GitLab deployments on one London calendar day. |
| `gitlab.deployments.weekly_rhythm` | Weekly rhythm: a GitLab deployment on 7 days in a row | Earned when StackDash records a successful GitLab deployment on each of 7 consecutive London calendar days. |
| `gitlab.pipelines.100` | 100 GitLab pipelines passed | Earned when StackDash records the 100th successful GitLab pipeline. |
| `gitlab.pipelines.green_streak` | Green streak: 25 pipelines passed in a row | Earned when StackDash records 25 successful GitLab pipelines in a row, with no failed pipeline between them. |
| `gitlab.merge_requests.first` | First merge request merged | Earned when StackDash records the first merged GitLab merge request. |
| `gitlab.merge_requests.100` | 100 merge requests merged | Earned when StackDash records the 100th merged GitLab merge request. |
| `gitlab.merge_requests.marathon` | Merge marathon: 10 merge requests in one day | Earned when StackDash records 10 merged GitLab merge requests on one London calendar day. |
| `gitlab.releases.first` | First GitLab release published | Earned when StackDash records the first published GitLab release. |
| `gitlab.releases.10` | 10 GitLab releases published | Earned when StackDash records the 10th published GitLab release. |

## Verified, estimated, unavailable

| Value | Status |
|---|---|
| Compute minutes used this month, per namespace and per project | Verified (GitLab's figure), unit `minutes`, period the UTC month, resets on the 1st |
| Monthly compute quota | **Estimated** from the plan: Free 400, Premium 10,000, Ultimate 50,000 minutes ([pricing](https://about.gitlab.com/pricing/)). Trial and other plan names get no estimate |
| Compute minutes left this month | Estimated: the estimated quota minus verified use, never below zero |
| Namespace storage used | Verified, converted to GiB (2^30 bytes) |
| Storage limit | Verified when GitLab returns one (`actualSizeLimit`) |
| Pipelines, deployments, releases, merged merge requests | Verified, by polling, dated as described above |
| Dollar cost, invoices, purchased compute minutes, seats | Unavailable through these scopes |
| The real monthly quota (`shared_runners_minutes_limit`, `extra_shared_runners_minutes_limit`) | Unavailable: GitLab.com administrators only |

Every metric carries its unit, period, and retrieval time; estimated ones carry the pricing page and the date it was checked.

## Rate limits

GitLab.com allows 2,000 authenticated API requests a minute per user, 600 a minute on `GET /groups/:id/projects`, and 300 a minute on `GET /users/:user_id/projects`. A throttled request gets `429` with `Retry-After` in seconds, which StackDash honors. One hourly sync is at most 1 namespace read, 1 GraphQL query, 1 project list, and 40 project requests (10 projects, 4 each), about 43 requests an hour per namespace. GraphQL queries are limited to a complexity of 250 and 100 nodes a page; the usage query asks for at most 20 project nodes.

## Webhooks

Project webhooks, received at the connection's own URL through the shared webhook route (see [Webhooks](../adapters.md#webhooks)), with polling kept as the backfill. Compute minutes and storage stay polled. One webhook per project: group webhooks need a paid GitLab tier ([Webhooks, "Group webhooks"](https://docs.gitlab.com/user/project/integrations/webhooks/#group-webhooks)), so every project gets its own webhook, all pointing at the one URL with the one secret StackDash generates.

| Item | Value |
|---|---|
| URL | `<SITE_URL>/api/webhooks/gitlab/<endpoint id>`, one per connection |
| Triggers | Pipeline events, Deployment events, Releases events, Merge request events (`X-Gitlab-Event`: `Pipeline Hook`, `Deployment Hook`, `Release Hook`, `Merge Request Hook`). Push events off |
| Verification | Automatic setup: the secret StackDash generates (32 random bytes) as the webhook's signing token, `whsec_` and its base64. GitLab signs each delivery in `webhook-signature` (HMAC-SHA256 over `{webhook-id}.{webhook-timestamp}.{body}`, the Standard Webhooks scheme), checked in constant time against the raw body, with `webhook-timestamp` within five minutes either side of now. Setup by hand: the same secret as the webhook's secret token, sent back as plain text in `X-Gitlab-Token` and compared in constant time. A delivery carrying `webhook-signature` is judged by it alone. A missing, wrong, or stale signature or token gets `401` and is logged without the body |
| Delivery id | `webhook-id`. A delivery checked by its token falls back to `Idempotency-Key` when `webhook-id` is absent; a signed one cannot, because the signature covers `webhook-id`. A repeated id is acknowledged with `200` and dropped |
| Account | The project's top-level namespace, matched by path against the connection's accounts |

**Delivery id, settled.** GitLab documents `webhook-id` as a "unique message ID consistent across webhook retries", equal to `Idempotency-Key` (sent since GitLab 17.4; `webhook-id` since 19.0) ([Webhooks, "Delivery headers"](https://docs.gitlab.com/user/project/integrations/webhooks/#delivery-headers), checked 2026-11-16). GitLab's source agrees: `WebHookService` makes one random UUID per webhook call and passes it on to the retries of that call ([`app/services/web_hook_service.rb`](https://gitlab.com/gitlab-org/gitlab/-/blob/master/app/services/web_hook_service.rb)), and **Resend Request** in **Recent events** keeps it too. Two webhooks on one project (two StackDash workspaces) get different ids. `X-Gitlab-Event-UUID` is not used: webhooks triggered by an earlier webhook share it.

**Signed when StackDash adds the webhook, a shared secret when you do.** GitLab 19.0 added a signing token, generally available since 19.1, and calls the secret token not recommended for new webhooks ([Webhooks, "Signing tokens"](https://docs.gitlab.com/user/project/integrations/webhooks/#signing-tokens), checked 2026-11-21). The API accepts a `signing_token` StackDash supplies (`whsec_` and the base64 of a 32-byte key, never returned: [Project webhooks API, "Add a webhook to a project"](https://docs.gitlab.com/api/project_webhooks/#add-a-webhook-to-a-project)), so automatic setup sends the connection's secret that way and sends no secret token. A signature covers the body, the delivery id, and the time, so a forged body, a captured delivery under a new id, or one replayed after five minutes is refused. GitLab's form for setup by hand only offers **Generate signing token**, shown once, and a different one per webhook, while a connection holds one secret for every project, so setup by hand keeps the secret token. A token is not a signature: whoever reads one such delivery's headers can post any body under a new delivery id, bounded only by each event's dedupe key. A delivery carrying `webhook-signature` is judged by it alone, and only one without it falls back to the token, as GitLab's "Backward compatibility" section describes. So a webhook added by hand must leave **Signing token** empty: GitLab sends both headers when both tokens are set, and a signing token GitLab generated signs with a key StackDash never sees, so every delivery from that webhook is refused. Webhooks automatic setup adds never send the token. Those it added before it signed webhooks carried the secret as their secret token, so the first sync after the upgrade updates each one, once, with `PUT /projects/:id/hooks/:hook_id`: `url` (required, and the instance's public address, so a webhook set up through another address of the same instance is pointed there), `signing_token`, and an empty `token`. GitLab's answer must report `token_present: false` and `signing_token_present: true`, or the update counts as failed. The stored webhook stays marked outdated (`webhook_sources.provider_webhook_outdated`) until an update succeeds, and a failed one is tried again after the next sync. A `404` counts as a deleted webhook only when `GET /projects/:id` still reads the project; a project out of the user's reach keeps the mark, since its webhook may still send the secret. Until a connection's older webhooks are updated, the secret travels in plain text in those projects' deliveries and is also the key that signs the webhooks added since, so the connection is no stronger than its token.

**Events.** A delivery goes through the sync's own event builders, so it carries the dedupe key a poll of the same pipeline, deployment, merge, or release gives it, and the timeline shows it once whichever arrives first. Only finished pipelines (`success`, `failed`), finished deployments, merges (`action: merge`), and created or updated releases that are out become events; everything else is acknowledged and ignored. A deployment delivery carries no iid or ref, so one pushed before the poll is stored without the "Deployment #n of ref" line until the next poll, which reads deployments updated since the last one, fills it in: an event already stored gains a body it was stored without, and nothing else of it changes. No delivery names the namespace id the sync reads, only the project's `path_with_namespace`, so the account is the connection's account whose name (the namespace's full path) matches the path's first segment, ignoring case. A namespace renamed since the connection was made matches nothing until it is reconnected: its deliveries are acknowledged and dropped, and polling still brings its events. Names, emails, titles, descriptions, and commit messages in the payload are never read.

**Automatic setup (opt-in, needs `api`).** After the write access warning and GitLab's consent screen, StackDash lists the projects each included namespace's sync reads (the 10 most recently active per namespace) and adds a webhook to each with `POST /projects/:id/hooks` (`url`, `signing_token`, the four triggers, `push_events: false`, SSL verification on), five at a time. Each webhook's id is stored as soon as it exists (`webhook_sources`), at most 100 per connection, and never over one already stored: if two setups of one connection race for a project, the second webhook is deleted again. A project that fails (for example a role below Maintainer) is logged, listed on the panel as having no webhook yet, and tried again after the next sync; when every project fails, setup fails and nothing is kept. **Projects StackDash starts reading later get a webhook on the next sync.** A webhook the user deletes in GitLab is not added again. Setup, and the pass after each sync, start no project call once too little of their time is left (see [Jobs, How a tick works](../operations/jobs.md#how-a-tick-works)): a project they did not reach is listed without a webhook and gets one after the next sync. On disconnect, each stored webhook is deleted with `DELETE /projects/:id/hooks/:hook_id` (a `404` counts as deleted), five at a time, before the grant is revoked. The endpoint and its projects stay recorded until their webhooks are gone: each batch's records are removed once GitLab has deleted its webhooks, and the endpoint once none is left, so a disconnect cut off partway leaves a record of every webhook still in GitLab, and disconnecting again finishes from it. If a webhook cannot be deleted, or the disconnect runs out of time first, it still revokes the grant and keeps those records, marked as left by the disconnect. The message says how many projects a webhook is still in, and the disconnected connection's page lists them under **Webhooks left in GitLab**, with the steps to delete them there.

**Webhooks left after a disconnect.** While the connection is disconnected, every delivery to its URL is answered `404`, as one to an unknown URL is: nothing is stored or queued, and GitLab disables those webhooks after repeated failures (see **Shared delivery limit** below). Its page lists the projects under **Webhooks left in GitLab**, with the steps to delete each one. Its endpoint still counts toward the workspace's five, even after you delete those webhooks in GitLab, because a reconnect makes the endpoint live again without the limit being checked; deleting the connection frees the place, and so does a disconnect after a reconnect that deletes every webhook. A reconnect keeps asking for `api` while the records are kept, and the pass after its first sync deletes each marked webhook (a `404` counts as deleted, so one the user already deleted by hand is fine), forgets its record, and adds a new webhook to each project StackDash still reads. A connection still connected after a disconnect was cut off gets the same on its next sync. The next disconnect also deletes them.

**Setup by hand (read-only).** The panel shows the URL and the secret once, and these steps, repeated for each project (the Maintainer or Owner role is needed in the project):

1. In GitLab, open a project StackDash reads, then **Settings**, then **Webhooks**, and choose **Add new webhook**.
2. Paste the address into **URL** and the secret into **Secret token**. Leave **Signing token** empty: StackDash cannot read a token GitLab generates, so deliveries signed with one are refused.
3. Under **Trigger**, select **Pipeline events**, **Deployment events**, **Releases events**, and **Merge request events**, then choose **Add webhook**.

**Which projects have sent a delivery.** Every verified delivery from a project in one of the connection's namespaces names its project, and the panel lists each project with its last delivery, alongside the projects automatic setup added a webhook to. GitLab's **Test** button on a webhook sends a sample event, so a project shows up there as soon as its webhook is tested. A delivery from a project outside the connection's namespaces (a group the user maintains but does not own, or a namespace renamed since connecting) is acknowledged and dropped, and not listed: it can never put an event on the timeline.

**Shared delivery limit.** Every project webhook of a connection posts to the connection's one URL, so they share its limit of 50 verified deliveries a minute (`WEBHOOK_ENDPOINT_DELIVERIES_PER_MINUTE`). GitLab sends more deliveries than become events: one per pipeline status change, one per merge request update, one per deployment status. A delivery over the limit is answered `429`. GitLab does not retry a refused delivery on its own: any `4xx` or `5xx` answer counts as a failure, four in a row disable that project's webhook for a while (one minute, growing to 24 hours), and forty disable it until someone tests it ([Webhooks, "Auto-disabled webhooks"](https://docs.gitlab.com/user/project/integrations/webhooks/#auto-disabled-webhooks), checked 2026-11-16). The same counting applies to the `401` every project gets after **Make a new secret**, until its secret token is replaced. Nothing is lost for good: the hourly poll brings the events a refused delivery carried.

## Permission risks

Disclose these on the connect screen before redirecting:

- **`read_api` is broad.** It reads everything the user can see through the API: source code through the repository files API, issues, merge request contents, CI/CD job logs, and the container and package registries, across every group and project the user belongs to. StackDash calls only the endpoints listed in [Data](#data).
- **`api` (automatic webhook setup only) is read and write on everything the user can reach.** It can push code, change project and group settings, and delete projects, not only manage webhooks. StackDash calls only the three webhook endpoints in [Webhooks](#webhooks) (add, update, delete). The connect screen and the setup panel say so before GitLab's consent screen, and setup by hand is offered for anyone who wants StackDash to stay read-only. The access lasts while the automatic webhooks do: a reconnect keeps asking for it, and disconnecting deletes the webhooks and revokes the grant.
- **Setup by hand sends the webhook secret in plain text** in every delivery's headers, as GitLab's secret token. Anyone who can read such a delivery (GitLab's **Recent events** masks it) could post forged deliveries to the connection's URL until the secret is replaced. Setup by hand can make a new secret on the panel. Webhooks automatic setup adds carry only a signature, never the secret; those it added before it signed webhooks send the secret until the first sync after the upgrade updates them, as above.
- **`read_user`** reads the user's profile, including public email and full name. StackDash keeps only the user id and username.
- The access token lasts 2 hours, but the refresh token has no documented expiry, so a stored refresh token keeps access alive until it is revoked. It is encrypted at rest and rotates on every refresh.
- The client secret can exchange any code issued to the app. Store it only in the server environment, and use **Renew secret** in the application settings to rotate it.

## Limitations

- GitLab.com only. Self-managed and Dedicated instances need their own OAuth app and origin.
- No dollar cost and no real compute quota (see [Verified, estimated, unavailable](#verified-estimated-unavailable)).
- Usage needs the Owner role. Every listed namespace is one the user owns; the missing permission notice is the fallback if GitLab still refuses usage for one of them.
- Activity covers the 10 most recently active projects per namespace and one page per endpoint and project per sync, plus one page more per list while a first sync's read catches up.
- Pipeline and deployment times are `updated_at`, which can be later than the finish time if the record changes afterwards.
- Groups with SAML SSO may need `root_namespace_id` on the authorize URL; StackDash does not send it yet.
- Namespaces owned through a group where the user is an Owner but not the creator may not be listed by `owned_only` (see [Unverified](#unverified)).

## Self-hosted registration

Each deployment registers its own GitLab.com application, because the callback URL and client secret belong to one deployment.

1. On GitLab.com, select your avatar, then **Edit profile**, then **Access**, then **Applications**, then **Add new application**. To own it as a group, open the group's **Settings**, then **Applications** instead.
2. **Name**: for example `StackDash (your name)`.
3. **Redirect URI**: `<SITE_URL>/api/connections/gitlab/callback`.
4. **Confidential**: checked. StackDash keeps the secret on the server.
5. **Scopes**: `read_api`, `read_user`, and `api`. `api` is requested only from users who choose automatic webhook setup, but GitLab refuses a scope the application does not allow, so leave it out only if this instance should offer webhook setup by hand alone.
6. **Save application**. Copy the **Application ID** and, with **Copy**, the **Secret**.
7. Set the environment variables:

| Variable | Value |
|---|---|
| `GITLAB_CLIENT_ID` | Application ID |
| `GITLAB_CLIENT_SECRET` | Secret. Server only |

## Sample responses

All from GitLab's API reference (checked 2026-11-05), trimmed, with synthetic names, emails, and tokens. The test fixtures in `src/lib/adapters/gitlab/fixtures` are these samples. They are not recorded traffic (see [Unverified](#unverified)).

`POST /oauth/token` (authorization code):

```json
{
  "access_token": "synthetic-gitlab-access-token",
  "token_type": "bearer",
  "expires_in": 7200,
  "refresh_token": "synthetic-gitlab-refresh-token",
  "created_at": 1607635748
}
```

`GET /namespaces/:id` (trimmed):

```json
{
  "id": 2,
  "name": "group1",
  "path": "group1",
  "kind": "group",
  "full_path": "group1",
  "parent_id": null,
  "web_url": "https://gitlab.example.com/groups/group1",
  "plan": "free",
  "trial": false,
  "root_repository_size": 100
}
```

`POST /api/graphql` with the usage query (the reference lists fields, not samples, so the values are synthetic):

```json
{
  "data": {
    "namespace": { "actualSizeLimit": 10737418240, "rootStorageStatistics": { "storageSize": 3221225472 } },
    "ciMinutesUsage": { "nodes": [{ "monthIso8601": "2026-11-01", "minutes": 312 }] },
    "ciMinutesProjectMonthlyUsage": {
      "nodes": [{ "minutes": 250, "project": { "id": "gid://gitlab/Project/9", "fullPath": "group1/html5-boilerplate" } }]
    }
  }
}
```

`GET /projects/:id/pipelines` (one item):

```json
{
  "id": 47,
  "iid": 12,
  "project_id": 9,
  "status": "failed",
  "source": "push",
  "ref": "main",
  "web_url": "https://gitlab.example.com/group1/html5-boilerplate/-/pipelines/47",
  "created_at": "2026-11-05T09:28:34.085Z",
  "updated_at": "2026-11-05T09:32:35.169Z"
}
```

`GET /projects/:id/deployments` (one item, trimmed):

```json
{
  "id": 41,
  "iid": 1,
  "status": "success",
  "ref": "main",
  "created_at": "2026-11-05T07:36:40.222Z",
  "updated_at": "2026-11-05T07:38:12.414Z",
  "environment": { "id": 9, "name": "production", "external_url": "https://example.com" }
}
```

`GET /projects/:id/releases` (one item, trimmed):

```json
{
  "tag_name": "v0.2",
  "name": "Awesome app v0.2 beta",
  "released_at": "2026-11-05T01:56:19.539Z",
  "upcoming_release": false,
  "_links": { "self": "https://gitlab.example.com/group1/html5-boilerplate/-/releases/v0.2" }
}
```

`GET /projects/:id/merge_requests?state=merged` (one item, trimmed):

```json
{
  "iid": 1,
  "title": "test1",
  "state": "merged",
  "merged_at": "2026-11-05T11:16:17.520Z",
  "web_url": "https://gitlab.example.com/group1/html5-boilerplate/-/merge_requests/1"
}
```

## Unverified

Confirm with a real GitLab.com account and a test group once the application is registered:

- That a project webhook created through the API with `signing_token` and no `token` sends `webhook-signature` signed as documented and no `X-Gitlab-Token`, and that `name` and `description` are accepted (GitLab 17.1 and later).
- That **Resend Request** in **Recent events** and GitLab's own retries send a new `webhook-timestamp` ("when the request was generated", [Webhooks, "Delivery headers"](https://docs.gitlab.com/user/project/integrations/webhooks/#delivery-headers)). If one keeps the original, a signed delivery resent more than five minutes later is refused as stale.
- That `POST /projects/:id/hooks` with an OAuth token holding `api` works for a Maintainer, and answers `403` for a Developer.
- How many deliveries a busy group sends a minute across its projects, against the shared limit of 50, and how quickly GitLab's auto-disable reacts to `429` answers in practice.
- That the token response carries `scope`, and in which form (space separated is assumed). Without it, StackDash records the requested scopes.
- That the refresh request needs `redirect_uri` (the guide's example sends it; RFC 6749 does not require it) and that `invalid_grant` is the error for a spent or revoked refresh token.
- That revoking the refresh token also ends its access token and removes StackDash from **Authorized applications**.
- That OAuth tokens with `read_api` are accepted by the releases endpoints (their page only names personal access tokens and job tokens).
- That `owned_only=true` lists every top-level group where the user has the Owner role, and not only groups the user created.
- Who may read `ciMinutesUsage`, `ciMinutesProjectMonthlyUsage`, and `rootStorageStatistics` (Owner is assumed, from the Usage Quotas page). That a refused field is `null` with no error is documented ([GraphQL API, "Authorization"](https://docs.gitlab.com/api/graphql/#authorization)); which role GitLab checks for these three fields is not.
- That `rootStorageStatistics` is `null` for a namespace whose statistics GitLab has not built yet, and not only when the role is missing (assumed from the field being nullable).
- That the token request may send `client_secret` and `code_verifier` together. The OAuth guide shows PKCE for public clients without the secret, and the confidential flow without PKCE. Doorkeeper, which GitLab uses, is expected to accept both for a confidential application, but the guide does not show the combination.
- That a month without usage returns an empty `ciMinutesUsage` list rather than a row with `0`.
- What `actualSizeLimit` holds for a Free namespace under project limit enforcement (per project or per namespace) and on paid plans.
- The exact `plan` strings GitLab.com returns for trials and programs (`ultimate_trial`, `opensource`, and others). Only `free`, `premium`, and `ultimate` get an estimate.
- That the compute minutes month runs on UTC days.
- Whether `updated_at` of a finished pipeline or deployment matches its finish time in practice.

Settled on 2026-11-16 from GitLab's documentation and source (see [Webhooks](#webhooks) and [Permissions](#permissions)): the delivery id header and its stability across retries, and that an `api` grant and a `read_api` grant for the same user and application coexist rather than one replacing the other.

## Sources

All checked 2026-11-05; the webhook and OAuth provider sources below on 2026-11-16.

- [OAuth 2.0 identity provider API](https://docs.gitlab.com/api/oauth2/)
- [Configure GitLab as an OAuth 2.0 authentication identity provider (scopes, registering an application)](https://docs.gitlab.com/integration/oauth_provider/)
- [Namespaces API](https://docs.gitlab.com/api/namespaces/)
- [Users API (retrieve the current user)](https://docs.gitlab.com/api/users/)
- [Groups API (list a group's projects)](https://docs.gitlab.com/api/groups/)
- [Projects API (list a user's projects)](https://docs.gitlab.com/api/projects/)
- [Pipelines API](https://docs.gitlab.com/api/pipelines/)
- [Deployments API](https://docs.gitlab.com/api/deployments/)
- [Releases API](https://docs.gitlab.com/api/releases/)
- [Merge requests API](https://docs.gitlab.com/api/merge_requests/)
- [GraphQL API (authentication, token scopes, limits)](https://docs.gitlab.com/api/graphql/)
- [GraphQL API reference: queries `ciMinutesUsage`, `ciMinutesProjectMonthlyUsage`, `namespace`](https://docs.gitlab.com/api/graphql/reference/)
- [Compute minutes (quota, reset on the first of each month)](https://docs.gitlab.com/ci/pipelines/compute_minutes/)
- [GitLab.com rate limits](https://docs.gitlab.com/user/gitlab_com/rate_limits/)
- [GitLab pricing (compute minutes and storage per plan)](https://about.gitlab.com/pricing/)
- [GitLab press kit (brand color)](https://about.gitlab.com/press/press-kit/)
- [Webhooks (delivery headers, signing tokens, group webhooks)](https://docs.gitlab.com/user/project/integrations/webhooks/)
- [Webhook events and payloads](https://docs.gitlab.com/user/project/integrations/webhook_events/)
- [Project webhooks API](https://docs.gitlab.com/api/project_webhooks/)
- [GitLab source: `app/services/web_hook_service.rb` (idempotency key per call)](https://gitlab.com/gitlab-org/gitlab/-/blob/master/app/services/web_hook_service.rb)
- [GitLab source: `config/initializers/doorkeeper.rb` (`reuse_access_token` off)](https://gitlab.com/gitlab-org/gitlab/-/blob/master/config/initializers/doorkeeper.rb)
