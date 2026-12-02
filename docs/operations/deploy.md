# Deploy to Vercel and Supabase

This page takes you from empty Vercel and Supabase accounts to a production deployment of your own StackDash that the people you invite can sign in to.

Placeholders in angle brackets (`<project-ref>`, `<production-host>`) stand for your own values. `<production-host>` is always the production address described in [The production address](#the-production-address); for the hosted instance it is `www.stackda.sh`. No secret, key, or project ref belongs in this file or in the repository.

Related pages:

- [Self-host StackDash](self-hosting.md): what you need, the order of these steps, alert email, and how to upgrade.
- [OAuth apps](oauth-apps.md): register the sign-in OAuth app and one app per provider.
- [Jobs](jobs.md): the sync scheduler, the tick route, and the `pg_cron` registration.
- `.env.example`: one line per variable, what it is for and where to get it.

## Overview

| Piece | Where it runs |
|---|---|
| Next.js app (pages, Server Actions, `/api/connections/*`, `/api/jobs/tick`, `/api/health`) | One Vercel project, built from this repository |
| Postgres, Auth, the invite hook, `pg_cron`, `pg_net` | One production Supabase project |
| Scheduler | `pg_cron` in the Supabase project calls `POST /api/jobs/tick` every minute through `pg_net`. No Vercel Cron, no separate worker |
| Auth email | None in this setup. A custom SMTP sender in Supabase Auth only if you turn on a feature that emails people |

Order matters: the Supabase project must exist before the Vercel environment variables can be filled in, and the production address must answer before the OAuth apps and the cron job can point at it.

### The production address

Pick one production address before step 3 and use it everywhere: the host that answers requests itself, not one that redirects to it. For the hosted instance that is `https://www.stackda.sh`, because `https://stackda.sh` answers `308` with `location: https://www.stackda.sh/`. A domain added in Vercel under **Settings, Domains** with one host redirecting to the other, as stackda.sh is, has one address that answers: the one the redirect points at.

Step 3 only stores the address in Supabase, so it need not answer yet. You add the domain to the Vercel project in step 5, once the project exists. Once the first production deployment is live, and before you register any provider app or schedule syncs (step 7), check that the address answers itself:

```bash
curl -sI https://<production-host>/
```

The first line must be `HTTP/2 200` and there must be no `location` header. A `301`, `302`, `307`, or `308` means the address redirects: use the host its `location` header names, and check again. Step 8 repeats this check.

Without a domain of your own, the project's production domain on `vercel.app` is the production address: it answers itself. It is `<project name>.vercel.app` unless that name is taken, so check it under **Settings, Domains** in step 5 and correct step 3's **Site URL** and redirect list if it differs. Never use a deployment's own URL or a preview URL, which change with every deployment. If a domain is coming, wait for it rather than starting on the `vercel.app` domain: every registration below would have to change when it arrives, and some of them cannot be changed in place.

Use the production address, with `https://` and no trailing slash, for every one of these:

- `NEXT_PUBLIC_SITE_URL` for Production ([Environment variables](#environment-variables)).
- The Supabase Auth **Site URL** and the redirect list ([URL configuration](#url-configuration)).
- Every provider callback and webhook URL, and `POSTHOG_OAUTH_CLIENT_ID` ([OAuth apps](oauth-apps.md)).
- The Vault secret `stackdash_app_url` that the scheduler calls ([Jobs, register the pg_cron job](jobs.md#register-the-pg_cron-job)).

A redirect is not good enough for any of them:

- **The scheduler.** pg_net follows a redirect, but libcurl does not send the `Authorization` header on to another host, so a tick registered on an address that redirects reaches the app with no bearer and answers `401`. After a `301`, `302`, or `303` it also arrives as a `GET`, and the tick route answers `405`.
- **PostHog** fetches its client ID metadata document without following redirects, and its client id is that document's address, so it must be the address that answers.
- **One-click unsubscribe.** Mail clients post to the unsubscribe address in every alert email, and RFC 8058 says that address must not answer with a redirect.
- **Provider registrations** compare callback URLs byte for byte, and some are costly to move: a Vercel Integration has a single Redirect URL, a Resend OAuth client cannot be updated, and a new PostHog client id is a new client. See [OAuth apps](oauth-apps.md#the-production-address-comes-first).

## 1. Create the production Supabase project

1. In the [Supabase dashboard](https://supabase.com/dashboard), create a project in the organization that will own StackDash. Pick the region closest to the Vercel functions region (Vercel defaults to Washington, D.C., `iad1`, unless you change it in the project's Functions settings).
2. Save the database password in your password manager. A connection string needs it (step 2), and it is never stored in the repository or in Vercel.
3. Note the project ref (the subdomain of `https://<project-ref>.supabase.co`, also under Project Settings, General).
4. Check **Max rows** in the project's [Data API settings](https://supabase.com/dashboard/project/_/integrations/data_api/settings) (**Integrations, Data API, Settings**): it must stay `1000`, the hosted default and the value in `supabase/config.toml`. StackDash reads long lists in pages of 1000 rows (`MAX_ROWS_PER_REQUEST` in `src/lib/supabase/paging.ts`) and takes a page shorter than that as the last one, because the Data API cuts a longer read without an error. With a lower value every such read stops after its first page, and lists and totals come up short with nothing in the logs.

### Turn off public Realtime channels

Live refresh uses one private Realtime channel per workspace, `workspace-live:<workspace id>`, which only that workspace's members can join ([Database schema, Realtime](../architecture/schema.md#realtime)). StackDash needs no public channel. Supabase allows them by default, and anyone holding the publishable key, which every page ships, can join a public channel and send on it. Those messages count toward the project's Realtime message limits, the same limits live refresh uses.

In the Supabase dashboard, **Realtime, Settings**: turn off **Allow public access to channels** and save. Realtime then checks every channel join against the row level security policies on `realtime.messages`, and a client that does not join with `private: true` is refused: `PrivateOnly: This project only allows private channels`. That includes a Postgres Changes subscription made on a channel joined without `private: true`, as builds before the private topic made them. It does not cover Realtime's Broadcast REST API, which anyone with the publishable key can still use to stop live refresh for a minute at a time: see [What the setting does not stop](#what-the-setting-does-not-stop).

When to turn it off:

- **A new project**: right away. No older build has run against it.
- **An existing project**: once step 2 has applied `supabase/migrations/20261123085405_live_refresh_broadcast_contract.sql`. From that migration on, a build without `supabase/migrations/20261122210934_live_refresh_broadcast.sql` gets no live updates whatever this setting says, because the tables it listened to are no longer published, so no build or rollback target needs public channels. Before it, such a build subscribes to Postgres Changes on channels joined without `private: true`, which Realtime refuses once the setting is off.

Saving any setting on that page disconnects every connected client, as Supabase's [Realtime settings](https://supabase.com/docs/guides/realtime/settings) page warns. Open pages rejoin on their own within seconds, then refresh once for anything written while they were disconnected.

Check the setting with the Management API field `private_only`. This guide changes it in the dashboard and only reads it through the API. The request needs `jq` and an access token: create a fine-grained token from **Account, Access Tokens** in the dashboard, limited to this project with read access to the Realtime config (the `realtime_config_read` permission), rather than using a full-access token. Keep it in its own variable, not `SUPABASE_ACCESS_TOKEN`: the Supabase CLI reads that one in place of `supabase login`, so a token limited to the Realtime config left there makes step 2's `supabase link` fail.

```bash
curl -fsS -H "Authorization: Bearer $STACKDASH_REALTIME_READ_TOKEN" \
  https://api.supabase.com/v1/projects/<project-ref>/config/realtime | jq .private_only
```

It prints `true` once public channels are off; `false` or `null` means they are still allowed, and a failed request prints an error and no value. Export the token from your password manager rather than typing it on the command line, so it stays out of shell history.

#### What the setting does not stop

Realtime checks the setting only when a channel joins. Its Broadcast REST API (`/realtime/v1/api/broadcast`), which StackDash never calls, still accepts messages for public topics from anyone holding the publishable key. Nobody receives them, but each one counts toward the project's **Max events per second**, a rolling average over the last minute, and Supabase bills each one as a Realtime message ([Manage Realtime Messages usage](https://supabase.com/docs/guides/platform/manage-your-usage/realtime-messages)). When the average reaches the limit, Realtime drops every broadcast the database sends, live refresh's included, until the average falls back, which takes up to a minute. A page open meanwhile stays joined and still says it is live, the dropped messages are never delivered, and the page shows those changes with the next change that reaches it, or on navigation or reload. A higher limit does not prevent this. Turning public channels off is still worth it: it closes the public channels themselves, whose messages count toward the same limit.

Nothing in StackDash or in the project's settings closes this path: Realtime's settings have no switch for the REST API alone, its policies on `realtime.messages` apply only to messages marked private, a hosted project's API gateway cannot block a path, and the publishable key has to stay in the pages because the browser opens its Realtime connection with it.

What you can do:

- **Watch the logs.** In the Supabase dashboard, **Logs**, log type **Realtime**: `MessagePerSecondRateLimitReached: Too many messages per second` marks each time the limit trips, and each live message dropped until the average falls back logs `UnableToBroadcastChanges: :too_many_requests`. Log type **API Gateway**, filtered on the pathname `/realtime/v1/api/broadcast`, lists the sender's requests and where they came from, since StackDash makes none.
- **Rotate the publishable key in an emergency.** In **Project Settings, API Keys**, create a new publishable key, set it as `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` in Vercel, and deploy, because the value is built into the pages. Then delete the old publishable key. A sender that holds the old key is refused from then on. One that reads the key from the new pages is not, so this buys time rather than closing the path. Pages opened before the deploy still use the old key, so their live updates stop until they are reloaded.

## 2. Apply the migrations, forward only

Schema changes are migrations in the repository, migrations are forward only and applied with `supabase migration up`, and there is **no `supabase db push` to a remote** and no schema change made by hand in the dashboard. A bad migration is fixed with a new migration. Never run `supabase db reset` against a remote, and never load `supabase/seed.sql` into production (it creates local test users).

From a clean checkout of the commit you are deploying:

```bash
supabase login
supabase link <project-ref>         # --remote now means this project
supabase migration list --remote    # shows which migrations the remote has
supabase migration up --remote      # lists the missing ones, asks, then applies them in order
supabase migration list --remote    # local and remote columns now match
```

Use Supabase CLI 3.2 or later, as [What you need](self-hosting.md#what-you-need) says: CLI 2 has no `--remote` flag. `--remote` targets the linked project; without it, these commands act on your local stack instead. `supabase link` does not ask for the database password: with `--remote`, the CLI connects as a temporary database role that it creates with the access token from `supabase login`. `migration up` lists the migrations it is about to apply and asks before it applies them, and the default answer is no.

If you cannot link (for example from a CI runner), the same commands take a connection string instead: `supabase migration up --remote="<connection string>"`. Give it as a `postgresql://` URL, as the Connect panel shows it, with any special characters in the password percent-encoded. A CI runner has no terminal to answer the question, so add `--yes` there; without it, `migration up` stops before it applies anything. Use the **direct connection** or the **session pooler** string from the project's Connect panel (session mode, port 5432). The transaction pooler (port 6543) does not support everything a migration session needs. Keep the string out of shell history and out of the repository.

The app itself never connects to Postgres with a connection string: it talks to Supabase over HTTPS with the keys in step 5, so Vercel needs no `DATABASE_URL` and no pooler setting.

The migrations create everything the deployment relies on, including:

- `public.hook_before_user_created(jsonb)`, the invite gate, with execute granted only to `supabase_auth_admin` (`20261031090300_jobs_and_invites.sql`).
- The `pg_cron` extension (schema `pg_catalog`) and the `pg_net` extension (schema `extensions`). The cron job itself is not a migration because it carries the production address and `CRON_SECRET`; see step 7.

One thing they assume rather than create: `pgcrypto`. The first migration calls `extensions.gen_random_bytes` (`20261031090000_tenancy.sql`), and no migration creates the extension, because a project on supabase.com has it in the `extensions` schema from the start. Before the first `migration up` on a new project, check it in the SQL editor:

```sql
select extnamespace::regnamespace as schema from pg_extension where extname = 'pgcrypto';
```

It must print `extensions`. No row: enable **pgcrypto** under **Database, Extensions**, in the schema `extensions`, then apply the migrations.

Every later release repeats `supabase migration list --remote` and `supabase migration up --remote` **before** promoting the matching deployment. Migrations follow expand then contract, so the previous deployment keeps working against the new schema.

### Check who owns the functions

After every `migration up`, check that `postgres` owns every function in `public`:

```sql
select p.oid::regprocedure as function, pg_get_userbyid(p.proowner) as owner
from pg_proc p
where p.pronamespace = 'public'::regnamespace
  and pg_get_userbyid(p.proowner) <> 'postgres';
```

It must return no rows. Most of StackDash's functions are `security definer`, so they run with their owner's rights, and later migrations replace them as `postgres`. A function owned by another role, such as one created by a session that did not run as `postgres`, or by hand, runs with that role's rights instead, and the next migration that replaces it fails. If a row comes back, do not promote the deployment: find out how that function was created, and fix it with a new migration.

## 3. Configure Supabase Auth

All in the Supabase dashboard, under **Authentication**. Do not use `supabase config push`: `supabase/config.toml` holds local settings (localhost URLs, the local SMTP catcher) and would overwrite production.

### URL configuration

**Authentication, URL Configuration**:

- **Site URL**: `https://<production-host>`, the production address ([The production address](#the-production-address)).
- **Redirect URLs**: add
  - `https://<production-host>/**`
  - the preview wildcard, only on the Supabase project that previews use (see step 5): `https://*-<vercel-team-slug>.vercel.app/**`

The sign-in page sends Supabase a `redirectTo` of `<origin>/auth/callback`; Supabase refuses any origin that does not match this list.

### GitHub sign-in provider

1. Register a **GitHub OAuth app** for sign-in (not the GitHub App that reads billing). Settings are in [OAuth apps, GitHub OAuth app for sign-in](oauth-apps.md#github-oauth-app-for-sign-in). Its callback URL is `https://<project-ref>.supabase.co/auth/v1/callback`.
2. **Authentication, Sign In / Providers, GitHub**: enable it and paste the client ID and client secret. These live only in Supabase. `SUPABASE_AUTH_EXTERNAL_GITHUB_CLIENT_ID` and `SUPABASE_AUTH_EXTERNAL_GITHUB_SECRET` are read by the local Supabase CLI only and are never set in Vercel.

### Disable the email provider

**Authentication, Sign In / Providers, Email**: turn it off. Email and password users exist only in the local seed and the end-to-end fixtures; production sign-in is GitHub only. Leave **Allow new users to sign up** on: the invite hook below decides who may sign up.

### Anonymous sign-ins and manual linking

**Authentication, Sign In / Providers**: leave **Allow anonymous sign-ins** and **Allow manual linking** off. StackDash uses neither: an anonymous user has no invited email, and manual linking lets a signed-in user attach another identity to their account. This mirrors `enable_anonymous_sign_ins = false` and `enable_manual_linking = false` in `supabase/config.toml`.

### Before user created hook

**Authentication, Auth Hooks, Add hook, Before User Created**:

- Hook type: **Postgres function**.
- Schema `public`, function `hook_before_user_created`.

This mirrors `[auth.hook.before_user_created]` in `supabase/config.toml` (`pg-functions://postgres/public/hook_before_user_created`). With it enabled, Supabase creates a user only when their GitHub email is in `public.access_invites`; everyone else is sent back to the sign-in page with "This GitHub account's email has not been invited to StackDash. Ask for an invite, then try again."

### Custom SMTP sender

Optional for this setup: with GitHub as the only sign-in provider and the email provider turned off, Supabase Auth sends no email, and the app never asks it to send a link, an invite, or a reset. Configure a sender if you turn on a Supabase Auth feature that emails people, such as email sign-in, because Supabase's built-in sender is rate limited and only meant for testing.

**Authentication, Emails, SMTP Settings**: enable custom SMTP and enter the sender address, sender name, host, port, username, and password from your email provider (for example a Resend domain you have verified). The SMTP password stays in Supabase.

### JWT signing keys

The app verifies every session with `supabase.auth.getClaims()`, in `src/proxy.ts` and in `src/lib/auth/session.ts`. When Auth signs access tokens with an asymmetric key, `getClaims()` checks them against the project's public keys, which supabase-js fetches from `https://<project-ref>.supabase.co/auth/v1/.well-known/jwks.json` and keeps in memory for 10 minutes, so a page request makes no Auth call. With the legacy JWT secret (HS256) it cannot check the signature itself and calls the Auth server instead: twice per signed-in app page, once in the proxy and once on render (measured on the local stack). The local stack already signs with an ES256 key; a hosted project that still shows **Migrate JWT secret** does not.

On the **JWT signing keys** page (`https://supabase.com/dashboard/project/<project-ref>/settings/jwt`), following Supabase's [JWT signing keys guide](https://supabase.com/docs/guides/auth/signing-keys#getting-started):

1. Select **Migrate JWT secret**. The legacy secret becomes the current key and Supabase creates an ECC (P-256) key on standby. Nothing changes for signed-in users yet.
2. Select **Rotate keys**. Auth signs new access tokens with the ECC key. Tokens signed with the legacy secret stay valid until they expire, so nobody is signed out.
3. Leave the legacy secret under **Previously used**. Revoking it is not needed for this. The dashboard only lets you revoke it once the legacy `anon` and `service_role` keys are disabled, so first make sure `SUPABASE_SERVICE_ROLE_KEY` holds a secret key (`sb_secret_...`), disable the legacy keys, and revoke no sooner than 1 hour 15 minutes after rotating, so every token the legacy secret signed has expired.

Supabase throttles key changes to about one every 5 minutes. No variable in the app or in Vercel holds a signing key or the JWT secret, and the private key never leaves Supabase.

What the rotation trades away: on the legacy secret, Auth checks the session on every app page, so a session ended on the server (a sign-out of all devices, an account deleted from another device, a ban) is refused on the next request. With the asymmetric key the app checks only the signature and the expiry, so the proxy and the pages keep accepting such a session until its access token expires: up to the project's JWT expiry, 3600 seconds by default. Supabase names the same trade-off in its guide ("To ensure secure revocation, Auth server is in the hot path of your application").

### Audit logs

Supabase Auth logs every sign-up, sign-in, session renewal, sign-out, and account deletion, and each entry names the person's email address. On a project hosted on supabase.com, it always keeps this log in Supabase's own log storage, for as long as your Supabase plan keeps logs, where neither you nor StackDash can delete it. It also writes a copy to the `auth.audit_log_entries` table in your database while **Write audit logs to the database** is on ([Auth audit logs](https://supabase.com/docs/guides/auth/audit-logs)). StackDash never reads that table and nothing in StackDash deletes from it, so deleting an account on the account page leaves the person's entries there.

**Authentication, Audit Logs** (under **Configuration**): turn off **Write audit logs to the database** and save. From then on Auth writes no row to the table, and the events still appear in the dashboard's Auth logs. Do it on a new project right away, and on an existing project at any time: nothing in StackDash depends on the table. The switch belongs to each project, so turn it off on the staging project that previews use too (see step 5).

#### Remove the rows written before the switch

Turning the switch off deletes nothing: the dashboard warns that existing rows stay in the table and that backing them up is up to you. Remove them once, by hand, in the Supabase SQL editor, after the switch is off.

Read this before running anything: the delete is permanent. It removes every account's entries, yours included, not only those of deleted accounts. The table is the only sign-in history you can query for as long as you like, so afterwards the history of who signed in and when exists only in Supabase's log storage, for as long as your plan keeps Auth logs: 1 hour on the Free plan ([Supabase](../providers/supabase.md#summary)).

1. **Count the rows** written before the switch:

   ```sql
   select count(*) from auth.audit_log_entries;
   ```

2. **Export them first, if you need the history**, for an incident you are investigating, say. Skip this step if you do not. In the SQL editor, set the row limit to **No limit**, run the query below, and download the result as CSV. The editor caps what a `select` returns at its row limit, and Supabase Studio's source sets that limit to 100 rows for each editor session ([`sql-editor-session-state.ts`](https://github.com/supabase/supabase/blob/master/apps/studio/state/sql-editor/sql-editor-session-state.ts)); this guide has not checked the default on a hosted project. Before going on, check that the file holds as many rows as the count from step 1, not counting its header line.

   ```sql
   select * from auth.audit_log_entries;
   ```

   The export is a new copy of the same personal data, including the entries of accounts already deleted. Keep it where only the people who need it can read it, and delete it when you no longer need it. It does not answer someone's removal request until their entries are taken out of it too.

3. **Delete them**, on its own, then run the count from step 1 again: it returns `0`.

   ```sql
   delete from auth.audit_log_entries;
   ```

`auth.audit_log_entries` is Supabase Auth's table, not StackDash's. Supabase documents the switch but not deleting rows from the table, and its [User Management](https://supabase.com/docs/guides/auth/managing-user-data) guide warns that the database objects Supabase manages "may change at any time". That is why this is a one-off step you run by hand rather than something StackDash's migrations or jobs do. Supabase forbids writes to `auth.schema_migrations` but not to this table ([Restricting access on auth, storage, and realtime schemas](https://supabase.com/changelog/34270-restricting-access-on-auth-storage-and-realtime-schemas-on-april-21-2025)), and the SQL editor runs as `postgres`, which may delete from it.

Then sign in to StackDash once and run the count again: it stays at `0` while the switch is off. The privacy policy tells people who delete their account that any copy of this log in the database stays until the operator deletes it, and to email the operator to have it removed. With the switch off and the old rows deleted there is no such copy; on a project where the switch is still on, the count and the delete are how you answer that request.

#### Self-hosted Supabase and the local stack

Supabase's Docker setup writes rows to `auth.audit_log_entries` until you set the variable below, and the local stack always writes them:

- **Supabase you run yourself** with Supabase's Docker setup, rather than a project on supabase.com: Auth takes the switch from `GOTRUE_AUDIT_LOG_DISABLE_POSTGRES`, which defaults to `false` ([Supabase's self-hosting configuration reference](https://github.com/supabase/supabase/blob/master/docker/CONFIG.md)). Supabase's `docker/docker-compose.yml` does not pass that variable to the Auth container, so setting it in `docker/.env` alone does nothing. Add `GOTRUE_AUDIT_LOG_DISABLE_POSTGRES: "true"` under the `auth` service's `environment:` in `docker/docker-compose.yml`, then recreate that container with `sh run.sh recreate auth` (Supabase's script in `docker/`). Then remove the earlier rows as above. On this setup the log storage described above is not Supabase's: Auth's log goes to the container's output, and to your own stack's Logflare service if you run Supabase's optional logs setup (`docker/docker-compose.logs.yml`), so how long it is kept, and deleting it, are up to you.
- **The local stack** (`supabase start`) always writes them: `supabase/config.toml` has no setting for the switch, so nothing in this repository can turn it off. Its entries name whoever signed in to it: the seed's and the end-to-end suite's synthetic users, and your own email if you sign in with GitHub locally. The same `delete` clears them.

## 4. Invite testers

The invite list lives in `public.access_invites`, which only the service role can write. Run the invite script with the **production** variables in the environment. It reads `.env.local` when that file exists, so run it from a directory where `.env.local` does not point at production by accident, or export the variables in a shell that has no `.env.local` to pick up. The `Invited` and `Removed` lines end with the Supabase project host and whether the URL came from `.env.local` or the shell, for example `Invited tester@example.com on project <project-ref>.supabase.co (URL from the shell environment)`; check it names production:

```bash
NEXT_PUBLIC_SUPABASE_URL=https://<project-ref>.supabase.co \
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=<production publishable key> \
SUPABASE_SERVICE_ROLE_KEY=<production service role key> \
npm run invite -- tester@example.com

NEXT_PUBLIC_SUPABASE_URL=https://<project-ref>.supabase.co \
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=<production publishable key> \
SUPABASE_SERVICE_ROLE_KEY=<production service role key> \
npm run invite -- tester@example.com --remove     # stops new sign-ups only
```

Start the line with a space if your shell is set to skip such lines in history, or export the key from your password manager instead of typing it. Invite the email that the tester's GitHub account exposes as its primary verified email, because that is what Supabase passes to the hook. Removing an invite does not delete an account that already signed up. Deleting an account on the account page removes its invite, so a tester who deletes their account needs a new invite to come back.

## 5. Create the Vercel project

1. In Vercel, **Add New, Project**, and import your fork of the StackDash repository.
2. **Framework Preset**: Next.js. Root directory: the repository root. Keep the default install command, build command (`npm run build`), and output directory.
3. **Settings, General, Node.js Version**: 22.x, the version CI uses.
4. **Settings, Git**: production branch `main`. Every other branch and every pull request gets a preview deployment automatically. Keep **Git Fork Protection** on, so a pull request from a fork never builds with the project's secrets until someone approves it.
5. **Settings, Domains**: add the domain of the production address you picked before step 3, and set the other host (the apex or `www`) to redirect to it if you add that too ([The production address](#the-production-address)). Without a domain of your own, note the project's production `vercel.app` domain listed here instead. The first production deployment can go out without the provider variables below, since a provider whose variables are missing is shown as not configured: once the address answers, register the provider apps ([OAuth apps](oauth-apps.md)), set their variables, and deploy again.
6. Do not add `crons` to a `vercel.json`: scheduling is `pg_cron` (step 7).
7. **Analytics** in the project sidebar, then **Enable**, and deploy again. That turns on Vercel Web Analytics, which counts page views and sets no cookies. The app loads its script only when it sees `VERCEL=1` (see the environment variables below), so a self-hosted install loads no analytics script and sends nothing. Each page address goes to Vercel without its query string or fragment, which can carry an unsubscribe token or an OAuth `code` and `state`, and the **Routes** panel groups addresses by route, such as `/w/[workspace]/timeline`. Until analytics is enabled, the script fails to load and nothing is counted.

### Preview deployments and their Supabase project

Preview deployments run unreviewed branch code. Point the **Preview** environment at a separate staging Supabase project (repeat steps 1 to 4 for it, with its own keys) rather than at production, so preview code never holds the production service role key. Add the preview wildcard redirect URL to that project. Provider connections do not complete on previews: each provider app has a fixed callback URL on the production origin (see [OAuth apps](oauth-apps.md#hosted-and-self-hosted)).

### Environment variables

Set them in **Settings, Environment Variables**, per environment. `NEXT_PUBLIC_` variables are inlined into the browser bundle at build time, so changing one needs a new deployment. Every other variable is read on the server at runtime, except the inputs of the prerendered home page and legal pages, which are read at build time: the three operator variables, `STACKDASH_COMING_SOON` (which page the home page is), `VERCEL` (for the privacy policy's list of processors and for Vercel Web Analytics), and for the list of processors also the email variables (`STACKDASH_RESEND_API_KEY`, `STACKDASH_EMAIL_FROM`, `STACKDASH_RESEND_API_URL`) and the launch list variables (`STACKDASH_LAUNCH_LIST_RESEND_API_KEY`, `STACKDASH_LAUNCH_LIST_SEGMENT_ID`), which also decide whether the policy describes the launch list. So the policy names Resend only after a deployment that was built with the email variables or the launch list variables set, and with the operator variables set, a half-set email or launch list configuration (a key without `STACKDASH_EMAIL_FROM`, or one launch list variable without the other) fails `next build` instead of only showing a notice. A secret must never get a `NEXT_PUBLIC_` name. Vercel applies a changed variable only to the next deployment anyway.

| Variable | Kind | Production | Preview | Where it comes from |
|---|---|---|---|---|
| `NEXT_PUBLIC_SITE_URL` | Public | `https://<production-host>` | Leave unset (the app falls back to the request origin), unless the preview sends alert emails or channel messages: then the preview URL | The production address ([The production address](#the-production-address)), with no trailing slash. Also the origin of every provider callback URL, of the `formulaUrl` links in the public metrics route, of the addresses in the sitemap and robots.txt, of the canonical address, `og:url`, and preview image of the landing page, the docs, the privacy policy and terms of use, and public project pages (left out while it is unset), and of the links in alert messages, which a production build will not send without it |
| `NEXT_PUBLIC_SUPABASE_URL` | Public | `https://<project-ref>.supabase.co` | Staging project URL | Supabase, Project Settings, API |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Public | Publishable key (`sb_publishable_...`) | Staging publishable key | Supabase, Project Settings, API Keys |
| `SUPABASE_SERVICE_ROLE_KEY` | Secret | Service role (secret) key | Staging key | Supabase, Project Settings, API Keys. Bypasses row level security |
| `STACKDASH_ENCRYPTION_KEY` | Secret | Own key | Different key | `openssl rand -base64 32` (step 6) |
| `STACKDASH_ENCRYPTION_KEYS_PREVIOUS` | Secret | Unset except during rotation | Unset | See [key rotation](#key-rotation) |
| `CRON_SECRET` | Secret | Own value | Different value, or unset if staging runs no cron job | Step 6. The same value goes into the `pg_cron` job |
| `STACKDASH_SUPER_ADMIN_EMAILS` | Server only | The operators' sign-in emails | Optional | Who can open the instance overview at `/app/admin`, comma separated, matched without regard to case. Empty means nobody |
| `STACKDASH_EMAIL_FROM` | Server only | `StackDash alerts <alerts@<verified-domain>>` | Optional | Sender of alert emails, an address on a domain verified in the Resend account |
| `STACKDASH_RESEND_API_KEY` | Secret | Yes, for alert email | Optional, a separate key | Resend, API Keys, with sending access. Alert email goes only through Resend, so a self-hosted install needs a Resend account and a verified sending domain; without this key email is off |
| `STACKDASH_RESEND_API_URL` | Server only | Unset (sends to `https://api.resend.com`) | Unset | Another server that answers like Resend's API: https, or plain http only to the same computer. Locally `http://127.0.0.1:55430`, the fake that `npm run email:fake` starts |
| `STACKDASH_ALLOW_PRIVATE_WEBHOOKS` | Server only | **Must be unset** | **Unset** | `1` lets webhook channels reach plain http and private addresses, whether written in the URL or resolved from its host name. Checked each time a message is posted, so unsetting it stops posts to such channels at once. Only for a self-hosted instance on its own network, and the e2e run |
| `STACKDASH_TRUSTED_PROXY_COUNT` | Server only | Unset | Unset | Self-hosted only: how many proxies in front of the app append to `x-forwarded-for` (1 when unset), for the per IP rate limit of the public routes. Ignored on Vercel: with `VERCEL=1` (a system environment variable) the app reads the client from `x-vercel-forwarded-for`. Without system variables it reads `x-forwarded-for`, which Vercel overwrites with the client alone, so unset is right there too |
| `STACKDASH_OPERATOR_NAME` | Server only | `<your name or organization>` | Optional: unset keeps `/privacy` and `/terms` off previews | Who runs the instance, named on the privacy policy and terms of use. Set all three operator variables or none: with none, both pages answer 404 and nothing links to them; with only some, the build fails and names the missing one. The policy names Vercel and Vercel Web Analytics only when the build sees `VERCEL=1`, which Vercel sets only while **Settings, Environment Variables, Enable access to System Environment Variables** is checked ([system environment variables](https://vercel.com/docs/environment-variables/system-environment-variables)), so keep it checked: without it the policy says "Hosting", no page counts views, and nothing fails. After the first production deployment built with these and the email variables, check that `/privacy` lists Vercel, Vercel Web Analytics, and Resend |
| `STACKDASH_OPERATOR_EMAIL` | Server only | `<privacy contact address>` | Optional, with the name | The address for privacy and data requests, shown on both pages |
| `STACKDASH_GOVERNING_LAW` | Server only | `<jurisdiction>`, for example `England and Wales` | Optional, with the name | The law the terms of use are governed by, as it reads after "the law of" |
| `STACKDASH_COMING_SOON` | Server only | `1` on the hosted instance until launch, unset after | Unset | `1` makes the home page the coming soon page and moves the landing page to `/launch-preview`. See [Coming soon mode](#coming-soon-mode) |
| `STACKDASH_LAUNCH_LIST_RESEND_API_KEY` | Secret | From turning the coming soon page on until the launch list is deleted in Resend | Unset | Resend, API Keys, with **Full access**: the launch list creates contacts, which a sending key cannot. Not the alert email key |
| `STACKDASH_LAUNCH_LIST_SEGMENT_ID` | Server only | Yes, with the key | Unset | Resend, Audience, Segments, then Copy ID on the launch list segment |
| `GITHUB_APP_ID` | Server only | Yes | Optional | [OAuth apps, GitHub App](oauth-apps.md#github-app) |
| `GITHUB_APP_SLUG` | Server only | Yes | Optional | Same |
| `GITHUB_APP_CLIENT_ID` | Server only | Yes | Optional | Same |
| `GITHUB_APP_CLIENT_SECRET` | Secret | Yes | Optional | Same |
| `GITHUB_APP_PRIVATE_KEY` | Secret | Yes | Optional | Same. Paste the PEM; `\n` escapes are accepted |
| `GITHUB_APP_WEBHOOK_SECRET` | Secret | Yes | Optional | Same. The webhook secret on the GitHub App; the webhook URL is `<SITE_URL>/api/webhooks/github`. Unset, GitHub's deliveries are refused with `503`: pull requests, issues, and releases still arrive by the hourly sync, single stars do not, and an uninstall or suspension is noticed on the next failed sync |
| `VERCEL_CLIENT_ID` | Server only | Yes | Optional | [OAuth apps, Vercel Integration](oauth-apps.md#vercel-integration) |
| `VERCEL_CLIENT_SECRET` | Secret | Yes | Optional | Same |
| `VERCEL_INTEGRATION_SLUG` | Server only | Yes | Optional | Same |
| `STRIPE_APP_CLIENT_ID` | Server only | Yes | Optional | [OAuth apps, Stripe App](oauth-apps.md#stripe-app) |
| `STRIPE_APP_SECRET_KEY` | Secret | Yes | Optional | Same (`sk_live_...` of the app's account) |
| `STRIPE_APP_TEST_SECRET_KEY` | Secret | Only to accept test mode installs | Optional | Same (`sk_test_...`) |
| `STRIPE_APP_EXTERNAL_TEST_LINK` | Server only | Until the Stripe App is submitted for review; unset during review and after publication | Optional | Same (the external test install link, under `https://marketplace.stripe.com/oauth/v2/`) |
| `STRIPE_WEBHOOK_SECRET` | Secret | Only to receive Stripe webhooks for live mode installs | Optional | Same (`whsec_...` of the live mode webhook endpoint) |
| `STRIPE_WEBHOOK_TEST_SECRET` | Secret | Only to receive Stripe webhooks for test mode installs | Optional | Same (`whsec_...` of the test mode webhook endpoint at the same URL) |
| `SUPABASE_OAUTH_CLIENT_ID` | Server only | Yes | Optional | [OAuth apps, Supabase OAuth app](oauth-apps.md#supabase-oauth-app) |
| `SUPABASE_OAUTH_CLIENT_SECRET` | Secret | Yes | Optional | Same |
| `RESEND_CLIENT_ID` | Server only | Yes | Optional | [OAuth apps, Resend OAuth client](oauth-apps.md#resend-oauth-client) |
| `RESEND_CLIENT_SECRET` | Secret | Yes | Optional | Same |
| `DIGITALOCEAN_CLIENT_ID` | Server only | Yes | Optional | [OAuth apps, DigitalOcean OAuth app](oauth-apps.md#digitalocean-oauth-app) |
| `DIGITALOCEAN_CLIENT_SECRET` | Secret | Yes | Optional | Same |
| `POSTHOG_OAUTH_CLIENT_ID` | Server only | Yes, exactly `<SITE_URL>/oauth/posthog/client-metadata` | Optional | [OAuth apps, PostHog client ID metadata document](oauth-apps.md#posthog-client-id-metadata-document) |
| `POSTHOG_OAUTH_PRIVATE_KEY` | Secret | Yes | Optional | Same. Paste the PEM; `\n` escapes are accepted |
| `POLAR_CLIENT_ID` | Server only | Yes | Optional | [OAuth apps, Polar OAuth client](oauth-apps.md#polar-oauth-client) |
| `POLAR_CLIENT_SECRET` | Secret | Yes | Optional | Same |
| `SENTRY_CLIENT_ID` | Server only | Yes | Optional | [OAuth apps, Sentry integration](oauth-apps.md#sentry-integration) |
| `SENTRY_CLIENT_SECRET` | Secret | Yes | Optional | Same. Also signs the token refresh and verifies webhook deliveries |
| `SENTRY_INTEGRATION_SLUG` | Server only | Yes | Optional | Same |
| `RAILWAY_CLIENT_ID` | Server only | Yes | Optional | [OAuth apps, Railway OAuth app](oauth-apps.md#railway-oauth-app) |
| `RAILWAY_CLIENT_SECRET` | Secret | Yes | Optional | Same |
| `GITLAB_CLIENT_ID` | Server only | Yes | Optional | [OAuth apps, GitLab OAuth application](oauth-apps.md#gitlab-oauth-application) |
| `GITLAB_CLIENT_SECRET` | Secret | Yes | Optional | Same |
| `STACKDASH_ENABLE_FAKE_PROVIDER` | Test only | **Must be unset** | **Unset** | Only local development and end-to-end runs set it to `1` |
| `FAKE_PROVIDER_CLIENT_ID`, `FAKE_PROVIDER_CLIENT_SECRET` | Test only | Unset | Unset | Fake provider used by tests |
| `STACKDASH_FAKE_WEBHOOK_SECRET` | Test only | **Must be unset** | **Unset** | Signs the fake provider's webhook deliveries in local development and end-to-end runs; `playwright.config.ts` sets a synthetic value. Unused while `STACKDASH_ENABLE_FAKE_PROVIDER` is unset |
| `STACKDASH_SIMULATE_PROVIDERS` | Local only | **Must be unset** (refused there even if set) | **Unset** | Only local development and end-to-end runs set it to `1` to simulate the live providers |
| `STACKDASH_SIMULATED_WEBHOOK_SECRET` | Local only | **Must be unset** | **Unset** | Signs the webhook deliveries of every simulated provider whose live adapter receives them on its app registration, in local development and end-to-end runs, in place of that provider's own webhook secret; `playwright.config.ts` sets a synthetic value. Unused while `STACKDASH_SIMULATE_PROVIDERS` is unset |
| `SUPABASE_AUTH_EXTERNAL_GITHUB_CLIENT_ID`, `SUPABASE_AUTH_EXTERNAL_GITHUB_SECRET` | Local CLI only | Not in Vercel | Not in Vercel | Hosted: entered in the Supabase dashboard (step 3) |
| `E2E_PORT` | Test only | Not in Vercel | Not in Vercel | Port of the dev server Playwright starts for `npm run test:e2e` (3100 when unset). Read from the shell when the Playwright config loads, not from `.env.local`: `E2E_PORT=3200 npm run test:e2e` |
| `E2E_RESEND_PORT` | Test only | Not in Vercel | Not in Vercel | Port of the fake Resend API that Playwright starts for the alert email spec (`E2E_PORT` plus one when unset). Read from the shell like `E2E_PORT` |

"Server only" values are not secret on their own (a client ID appears in authorize URLs anyway), but they are still set without a `NEXT_PUBLIC_` prefix because only the server uses them. Mark every "Secret" row as **Sensitive** in Vercel so its value cannot be read back from the dashboard. A provider whose variables are missing is shown as not configured; the rest of the app still works.

## 6. Generate the deployment secrets

Generate each value on your own machine, paste it straight into Vercel, and keep a copy in your password manager. Generate separate values per environment.

```bash
openssl rand -base64 32    # STACKDASH_ENCRYPTION_KEY: exactly 32 random bytes, base64
openssl rand -hex 32       # CRON_SECRET: 64 hex characters (at least 32 are required)
```

Losing `STACKDASH_ENCRYPTION_KEY` makes every stored provider credential unreadable, and every connection must reconnect. `CRON_SECRET` uses hex so it can sit in an HTTP header and in SQL without quoting trouble.

### Key rotation

Rotate `STACKDASH_ENCRYPTION_KEY` without downtime with `npm run keys:rotate`, which re-encrypts every stored secret sealed with it under the current key. Run it with the production variables in the environment, the same way as `npm run invite`. The full procedure is also in the header comment of `scripts/rotate-encryption-key.ts`.

The tables sealed with the key, and what happens to each:

| Table | What it holds | On rotation |
| --- | --- | --- |
| `connection_credentials` | Provider tokens and keys of each connection | Re-encrypted by `npm run keys:rotate` |
| `notification_destination_secrets` | Webhook URLs of alert channels | Re-encrypted by `npm run keys:rotate` |
| `webhook_endpoints` | The secret that verifies deliveries to a connection's own webhook URL (GitLab, Polar, Resend) | Re-encrypted by `npm run keys:rotate` |
| `oauth_states` | The PKCE code verifier of a sign-in to a provider still in progress | Not re-encrypted: each row expires 10 minutes after it is written, so step 5 waits for them |

`sealedTables` in `src/lib/crypto/rotation.ts` is the list the script rotates. A new table sealed with the key belongs there and in this table, or its rows stay on the old key while the script reports nothing remaining.

The procedure:

1. Generate a new key with `openssl rand -base64 32`.
2. Work out the id of the key in use now, the first 8 hex characters of its SHA-256: `printf '%s' "$OLD_KEY" | openssl base64 -d -A | shasum -a 256 | cut -c1-8` (the script also prints the current key id on every run).
3. Set `STACKDASH_ENCRYPTION_KEY` to the new key, add the old one to `STACKDASH_ENCRYPTION_KEYS_PREVIOUS` as `oldKeyId:oldBase64Key`, and deploy. New credentials use the new key and old rows still decrypt.
4. Once every running instance has the new configuration, run `npm run keys:rotate` with that environment's variables. It prints counts only, each line ending with the Supabase project host it wrote to, and is safe to re-run; repeat until "remaining" is 0 for every table.
5. After pending OAuth states sealed with the old key have expired, remove the old entry from `STACKDASH_ENCRYPTION_KEYS_PREVIOUS` and deploy again. The unsubscribe links in alert emails are signed with a key derived from the encryption key, so links in emails sent before the rotation stop working at this step; every newer email works.

Rows that cannot be decrypted are counted as unreadable and left untouched (exit code 1). Those connections need reconnecting, and those alert channels need removing and adding again with their URL (alert settings marks them as needing attention after their next message). Those connections' webhooks need their secret again, because every delivery to them is refused with `404` until then:

- Set up by hand, GitLab: choose **Make a new secret** on the connection's webhook panel and replace the secret in GitLab.
- Set up by hand, Polar or Resend: copy the webhook's signing secret from the provider, paste it into **Signing secret from Polar** (or **Signing secret from Resend**) on the connection's webhook panel, and choose **Save signing secret**.
- Set up automatically: the panel has no control that replaces an automatic webhook's secret, and a reconnect alone leaves the webhook as it is. If the connection's credential was unreadable too, reconnect it first, so StackDash can delete its webhooks in the provider. Then disconnect it, which deletes them, reconnect it, and set up the webhook again.

To rotate `CRON_SECRET`, set the new value in Vercel, deploy, then update the cron job as described in [Jobs](jobs.md#register-the-pg_cron-job). Ticks fail with `401` between the two steps, and the next tick after the update catches up.

To rotate `POSTHOG_OAUTH_PRIVATE_KEY`, generate a new key, set it, and deploy. It is a cutover: PostHog token calls can fail for up to a minute until PostHog fetches the new JWKS, and the affected syncs are retried. Details in [PostHog, Permission risks](../providers/posthog.md#permission-risks).

## 7. Schedule syncs

After the production deployment answers on the production address and `CRON_SECRET` is set, register the `pg_cron` job in the production Supabase project (SQL editor). The SQL, the payload, how to change or remove the job, and how to read failed runs are in [Jobs, register the pg_cron job](jobs.md#register-the-pg_cron-job). Do not copy it here; keep one source.

The cron job is environment configuration, not a migration, because it carries the production address and the secret. Register it only on the production project (and on staging only if staging should sync).

### Provider webhooks

Providers that push signed events deliver them to the production address, and the tick applies them, so they reach the timeline within a minute. A provider registered once for the whole instance posts to `https://<production-host>/api/webhooks/<provider>`, verified with the secret in the environment variable its adapter names. A provider set up per connection posts to `https://<production-host>/api/webhooks/<provider>/<endpoint id>`, verified with a secret stored encrypted for that connection. [Webhooks](../adapters.md#webhooks) in the adapter guide describes both.

Without a public URL, on a local machine or a self-hosted install on a private network, no delivery arrives and every provider works on polling alone, at its poll interval. The route's answers and log lines are in [Jobs, a webhook job](jobs.md#a-webhook-job).

## 8. Verify the production deployment

Run every check against the production address, not a deployment's own URL or a preview URL, and write down the deployment URL you checked.

- [ ] **The production address answers itself.** `curl -sI https://<production-host>/` prints `HTTP/2 200` and no `location` header ([The production address](#the-production-address)).
- [ ] **Auth settings match step 3.** In the production Supabase project, under **Authentication**:
  - **URL Configuration**: **Site URL** is `https://<production-host>`, and the redirect list holds `https://<production-host>/**` and no preview wildcard.
  - **Sign In / Providers**: **Email** is off, **GitHub** is on, **Allow new users to sign up** is on, and **Allow anonymous sign-ins** and **Allow manual linking** are off.
  - **Auth Hooks**: **Before User Created** is enabled, as a Postgres function, `public.hook_before_user_created` (`pg-functions://postgres/public/hook_before_user_created`).
  - **Emails, SMTP Settings**: custom SMTP off, unless you turned on a Supabase Auth feature that emails people ([Custom SMTP sender](#custom-smtp-sender)).
  - **Audit Logs**: **Write audit logs to the database** is off ([Audit logs](#audit-logs)).
- [ ] **An invited address cannot sign up with a password.** Ask Supabase Auth for a password sign-up with an address that is invited but has no account, so only the email provider setting can refuse it. Never use a tester's address: when the address already has an account, the sign-up creates nothing, and the only user under it is that person's real account. Invite a check address nobody signs in with first, with the production variables as in step 4:

  ```bash
  NEXT_PUBLIC_SUPABASE_URL=https://<project-ref>.supabase.co \
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=<production publishable key> \
  SUPABASE_SERVICE_ROLE_KEY=<production service role key> \
  npm run invite -- signup-check@example.com
  curl -s -w '\n%{http_code}\n' -X POST https://<project-ref>.supabase.co/auth/v1/signup \
    -H 'apikey: <publishable key>' -H 'Content-Type: application/json' \
    -d '{"email":"signup-check@example.com","password":"<a long random value>"}'
  NEXT_PUBLIC_SUPABASE_URL=https://<project-ref>.supabase.co \
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=<production publishable key> \
  SUPABASE_SERVICE_ROLE_KEY=<production service role key> \
  npm run invite -- signup-check@example.com --remove
  ```

  It must print `email_provider_disabled` and `400`.

  - `200`, `422` with `user_already_exists`, or `403` with the invite hook's "has not been invited" message mean the email provider is on: someone who does not own an invited address can register it with a password, and with **Confirm email** off that account can sign in at once. Turn the provider off ([Disable the email provider](#disable-the-email-provider)), then under **Authentication, Users** delete the user whose email is `signup-check@example.com` and whose only provider is **Email**. If there is none, the check created nothing.
  - `400` with `email_address_not_authorized` or `email_address_invalid` also means the email provider is on: the request passed the provider setting and was refused later, by Supabase's email sender or its address check, and created no user. Turn the provider off ([Disable the email provider](#disable-the-email-provider)); there is no user to delete.
  - `422` with `weak_password`, `401` for a wrong `apikey`, or `429` with `over_request_rate_limit` mean the request never reached the provider setting and the check did not run: fix the request and run it again.
  - `429` with `over_email_send_rate_limit`, or any other answer: treat the provider as on, and check **Authentication, Sign In / Providers** that **Email** is off.
- [ ] **Invited tester signs in.** Invite a tester (step 4), open `https://<production-host>/sign-in` in a private window, choose GitHub, and land on the timeline of their personal workspace. Then try a GitHub account that is not invited: sign-in must be refused with the "not been invited" message.
- [ ] **No secret in the client bundle.** Download every script the sign-in page loads and search it:

  ```bash
  SITE=https://<production-host>
  curl -s "$SITE/sign-in" | grep -oE '/_next/static/[^"]+\.js' | sort -u \
    | while read -r path; do curl -s "$SITE$path"; done \
    | grep -cE 'sb_secret_|sk_live_|sk_test_|PRIVATE KEY|SERVICE_ROLE|ENCRYPTION_KEY|CLIENT_SECRET|CRON_SECRET'
  ```

  The count must be `0`. Repeat with a signed-in page path if you want the app chunks too (copy the page's HTML from the browser, since `curl` is signed out). Also confirm in Vercel that no variable whose name starts with `NEXT_PUBLIC_` holds a secret.
- [ ] **Tick refuses unauthenticated calls.**

  ```bash
  curl -s -o /dev/null -w '%{http_code}\n' -X POST https://<production-host>/api/jobs/tick
  curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'Authorization: Bearer wrong' https://<production-host>/api/jobs/tick
  ```

  Both must print `401`.
- [ ] **The scheduler runs.** In the Supabase SQL editor, recent `pg_cron` runs succeed and ticks get `200` responses; [Jobs](jobs.md) lists the queries. Then the health route answers for it:

  ```bash
  curl -s -w '\n%{http_code}\n' https://<production-host>/api/health
  ```

  It must print `{"database":"ok","scheduler":"running"}` and `200`: a tick started in the last 5 minutes, and ticks finish. `"scheduler":"stopped"` with `503` means no tick has started in that time, so check the cron job again; `"scheduler":"failing"` with `503` means ticks start but none finished in the 5 minutes before the last one started, so search the server logs for `jobs.tick.failed` ([Jobs, health check](jobs.md#health-check)). This is the address an uptime monitor checks: it answers `503` whenever the database does not answer, ticks stop arriving, or ticks stop finishing.
- [ ] **A sync runs.** Connect one provider in a test workspace (needs that provider's app from [OAuth apps](oauth-apps.md)), then select **Sync now** or wait for the schedule. The connection shows a recent "last synced" time and `public.sync_jobs` has a `succeeded` row for it.
- [ ] **Live updates are sent.** After that sync, in the Supabase SQL editor, `select count(*) from realtime.messages where topic like 'workspace-live:%' and inserted_at > now() - interval '1 hour';` returns more than `0`. If it returns `0`, look for a `realtime.send` warning in the database logs: a failed send is only a warning there, so open pages stop updating live and nothing in the app reports it.
- [ ] **Realtime is private only.** The check in [Turn off public Realtime channels](#turn-off-public-realtime-channels) prints `true` (anything else means public channels are still allowed), and a timeline open in a second tab updates without a reload when a **Sync now** finishes.
- [ ] **Fake and simulated providers are off.** The provider catalog shows no fake provider and no "Simulated" label, and `https://<production-host>/api/dev/fake-provider/authorize` and `https://<production-host>/api/dev/fake-provider/authorize?provider=vercel` both answer `404`.
- [ ] **Instance overview.** Sign in as an address in `STACKDASH_SUPER_ADMIN_EMAILS` and open `https://<production-host>/app/admin`: it says nothing needs attention, the **Scheduler** is running (its last tick started less than 5 minutes ago, and ticks finish), the **Job queue** is keeping up, and the database migrations are up to date. Signed in as anyone else, the same address answers page not found.
- [ ] **Preview deployments.** A pull request gets a preview URL from Vercel.
- [ ] **Page views are counted.** In a normal browser window, open the home page and a workspace timeline, then **Analytics** in the Vercel project: both views arrive, the timeline is listed under **Routes** as `/w/[workspace]/timeline`, and no address under **Pages** has a query string. An automated or headless browser shows nothing there: the script sends no views when the browser reports itself as automated. On both pages the browser console shows no Content Security Policy error, and the site's cookies in the developer tools are only the `sb-` ones, as the privacy policy says.
- [ ] **Sessions are verified without Auth.** The **JWT signing keys** page lists the ECC (P-256) key as the current key. Checking the JWKS endpoint is not enough: it also lists a key that is only on standby.
- [ ] **Link previews and crawl rules.** `curl -s https://<production-host>/docs | grep -oE '<(meta property="og:(title|url|image)"|link rel="canonical")[^>]*>'` prints the page's own title and production addresses, the `og:image` address answers `200` with a PNG, and `curl -s https://<production-host>/robots.txt` names `https://<production-host>/sitemap.xml` and disallows `/w/`, `/app`, `/api/`, `/auth/`, `/account`, and `/oauth`.
- [ ] **Support chat.** Signed in as a tester, select **Message support** on a workspace page and send a message. Signed in as a super admin in another browser, `https://<production-host>/app/admin/inbox` lists it without a reload, with the page and workspace it came from; a reply appears in the tester's panel without a reload. Signed in as the tester, the same inbox address answers page not found.
- [ ] **Coming soon mode, while it is on.** `https://<production-host>/` shows the coming soon page and its signup form adds a test address to the launch list segment in Resend; `curl -s https://<production-host>/launch-preview | grep -o '<meta name="robots"[^>]*>'` prints a tag whose content is `noindex, nofollow`; `https://<production-host>/sitemap.xml` does not list `/launch-preview`. After launch, `/launch-preview` answers `404`.

## Coming soon mode

Until launch, the hosted instance at www.stackda.sh shows a coming soon page at `/` instead of the landing page. Everything else is the full app: sign-in (invite only), `/docs`, `/privacy`, `/terms`, the provider callbacks, and the webhooks all work, so provider apps are registered once, against the production address, and tested there before launch.

- **Turn it on**: set `STACKDASH_COMING_SOON=1`, `STACKDASH_LAUNCH_LIST_RESEND_API_KEY`, and `STACKDASH_LAUNCH_LIST_SEGMENT_ID` for Production, then deploy. The home page is prerendered, so the change shows only in a deployment built after it.
- **The landing page** stays at `https://<production-host>/launch-preview` for review. Nothing links to it, the sitemap leaves it out, and the page asks search engines not to index it. It is unlisted, not secret: the repository is public, and who can sign up is still decided by the invite list.
- **Signups are rate limited by the app**: the form's Server Action allows 5 signups a minute from one network address, counted in the database like the public routes' limit, with only a hash of the address stored. A Vercel Firewall rule cannot do this job: a Server Action can be posted to any page path, so a rule on `POST /` would not cover it. The action also refuses every request while `STACKDASH_COMING_SOON` is not `1`.
- **The privacy policy** describes the launch list and names Resend as the processor that keeps it while both launch list variables are set, whether or not the coming soon page is on: the addresses stay in Resend after launch.
- **Launch**: remove `STACKDASH_COMING_SOON` and deploy. `/` is the landing page again and `/launch-preview` answers `404`. Keep the two launch list variables while the list still exists in Resend, so the privacy policy keeps describing it; remove them and deploy again once the list is deleted.

## Instance overview

`/app/admin` shows a super admin how this server is configured and used: whether each variable in [Environment variables](#environment-variables) is set (never its value) and what that means, which provider OAuth apps are registered and how many workspaces use each provider, whether the scheduler's ticks arrive and finish (from the heartbeat every tick records, by the rule in [Jobs, health check](jobs.md#health-check)), the background job queue and its failures in the last 24 hours, users, activation, workspaces with their members and timeline events, and whether the database has this build's migrations. Super admins are the addresses in `STACKDASH_SUPER_ADMIN_EMAILS`; anyone else gets page not found.

**Activation** covers the people who signed up in the last 7, 30, or 90 days (30 by default): how many reached a first connection and a first alert rule, how many did within 24 hours, and the median, 75th, and 90th percentile time it took. It reads rows the database already holds, so nothing is recorded for it and nothing leaves the instance, and it shows counts and times with no email, name, or user id. Signing up is the first sign-in. A first connection is the first one the person made that is neither pending nor a simulated provider's, so sample data does not count, and a disconnected one still does. A first alert rule is the first moment the person was a member of a workspace with both an alert rule and such a connection, so an invited member counts from the day they joined. Super admins and the local demo account are left out. A connection or rule deleted since leaves no trace and is not counted, a super admin who has not opened an admin page since `public.super_admins` was added (see [Super admins in the database](#super-admins-in-the-database)) is counted until they do, and someone who signed up recently may still get there, so a short period reads low. With one person reached, each percentile is that person's own time, and the Workspaces panel on the same page lists personal workspaces newest first, so you can tell whose time it is; with two, the 75th and 90th percentiles lie between their two times. Nothing is held back below a minimum number of people.

A super admin reaches it from the Admin link in the workspace header on wider screens (the `lg` breakpoint, 1024 pixels, and up), or from the Admin command in the command palette at every width, which is the way in on a phone. Neither is sent to anyone else. Each view is logged with the viewer's user id (`admin.viewed`). Locally, add your GitHub email to `STACKDASH_SUPER_ADMIN_EMAILS` in `.env.local` and restart `npm run dev`.

### Support inbox

`/app/admin/inbox` is where super admins answer support chat ([Contact support](../getting-started.md#7-contact-support) is the user's side): every user's conversations, unread first, each with the page, workspace, and role it was written from, and whether the user is online now. Open it from **Open the support inbox** on the instance overview, from the Admin link (whose badge counts conversations with unread messages), or from the **Support inbox** command in the command palette. Anyone else gets page not found, as for the overview. Both kinds of view are logged as `admin.viewed` with the viewer's user id: each view of the list with `page: "support_inbox"`, and each read of a conversation (opening it, and every live reload of it) with `page: "support_conversation"`, the conversation's id, and the user id of the person who wrote it, so the log says who read whose conversation and when. Neither line carries an email address or a message. Every super admin has their own unread state, so one reading a conversation leaves it unread for the others. **Close conversation** moves it under **Closed** until the user writes again.

A user's message is emailed to every super admin who is not online, meaning they have no workspace page and no inbox open; a reply is emailed to the user when they have no workspace, Account, or Messages page open. Each recipient's emails about one conversation arrive as one email thread.

### Super admins in the database

Support chat needs the database itself to know who the super admins are: Realtime and Storage authorize through row level security, which cannot read an environment variable. So `public.super_admins` mirrors `STACKDASH_SUPER_ADMIN_EMAILS`, and the variable stays the one place to add or remove a super admin:

- At every server start, each row whose account email is not in the list is deleted (`admin.mirror_reconciled` in the log says how many). An empty or invalid list empties the table. If the database cannot be reached at start, the server still starts and logs `admin.mirror_reconcile_failed`.
- Every super admin check (the admin pages, the header's Admin link) writes the row for a listed account whose email GitHub has confirmed, and deletes the row of an account that is no longer listed.
- A row only counts while it still matches the account's current email, so changing the email on an account ends its access at once.

To remove a super admin, take the address out of `STACKDASH_SUPER_ADMIN_EMAILS` and redeploy. A Realtime channel they already joined keeps receiving hints until their access token expires, at most an hour. To check by hand, `select user_id, email from public.super_admins;` in the SQL editor lists who the database treats as one.

Every deployment that shares a database must carry the same list. The mirror follows whichever server started or checked last, so two deployments with different lists (a preview and production, or a local `.env.local` pointed at a hosted project) undo each other: each start deletes the rows only the other lists, and each admin check writes its own back. So a deployment still running with the old list keeps treating a removed address as a super admin, and writes that row back the next time the person opens an admin page on it, until it is stopped or redeployed with the new list.

### Support chat storage and retention

Image attachments live in the private Storage bucket `support-attachments`, which the migrations create: 10 MiB a file, PNG, JPEG, GIF, and WebP only, read through 10 minute signed links. Nothing to configure. The browser uploads an image straight to the bucket with the user's own session, and the bucket's policies admit only an object the app claimed for that user first, so the app server never handles the bytes. Conversations, their messages, and their images are kept until the user deletes their account; deleting it removes them, the images first. The daily retention job deletes images that were attached but never sent, and images no conversation refers to, after 24 hours, and deletes support chat's rate limit counters, which hold only keyed hashes of user ids and client addresses, after a day. Support email uses the alert email settings (`STACKDASH_RESEND_API_KEY`); without them, conversations still work in the app and nobody is emailed. Locally, `npm run email:fake` receives the email instead of a real inbox.
