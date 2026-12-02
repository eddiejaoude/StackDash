import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";

import { ruleChoiceLabel, type RuleLookups } from "@/components/alerts/labels";
import { PageSkeleton } from "@/components/app/page-skeleton";
import { PageHeader } from "@/components/app/page-header";
import {
  AccountIncludedForm,
  AccountProjectForm,
  DeleteConnectionDialog,
  DisconnectDialog,
  SyncNowForm,
} from "@/components/connections/connection-controls";
import { AlertsOffer, type AlertsOfferProps } from "@/components/connections/alerts-offer";
import { ConnectionStatusBadge } from "@/components/connections/connection-status-badge";
import { cooldownRemainingSeconds, syncCooldownNotice } from "@/components/connections/cooldown";
import { FeedbackBanner } from "@/components/connections/feedback-banner";
import { SimulatedBadge } from "@/components/connections/simulated-badge";
import { WebhookSetupPanel, WebhookSourceList, type WebhookPanelView } from "@/components/connections/webhook-setup-panel";
import { LockIcon } from "@/components/icons";
import { buttonClass } from "@/components/ui/button";
import { ReferenceNote } from "@/components/ui/live-region";
import { ProviderMark } from "@/components/ui/provider-mark";
import { availableProviders, declaredCapabilities, declaredSpendCurrency } from "@/lib/adapters/registry";
import { connectAlertOffer, UNUSUAL_DAY_ON } from "@/lib/alerts/connect-offer";
import { DEFAULT_CURRENCIES, FALLBACK_CURRENCY, type ProviderId } from "@/lib/alerts/rule-schema";
import type { SessionUser } from "@/lib/auth/session";
import { isSimulatedConnection } from "@/lib/adapters/simulated/marker";
import { accountProblem } from "@/lib/connections/account-problems";
import { requestPublicOrigin } from "@/lib/connections/oauth-state";
import { reconnectTarget } from "@/lib/connections/reconnect";
import {
  automaticChoiceCopy,
  automaticSetUpCopy,
  endpointLimitCopy,
  isWebhookSetupResult,
  manualChoiceCopy,
  needsWriteAccess,
  leftoverWriteAccessCopy,
  perSourceNoun,
  pollingCopy,
  sourceListCopy,
  switchToManualCopy,
  WEBHOOK_ENDPOINTS_PER_WORKSPACE,
  WEBHOOK_PANEL_HEADING,
  webhookSetupResultCopy,
  webhooksLeftCopy,
  webhooksLeftHeading,
} from "@/lib/connections/webhook-copy";
import { connectionWebhookSetup, webhookUrl } from "@/lib/connections/webhook-setup";
import { listAlertRuleChoices, listAllowanceMetrics, listScopeTargets } from "@/lib/data/alert-rules";
import { getAnomalyControls } from "@/lib/data/anomalies";
import { listBudgetOptions, listSnapshotCurrencies } from "@/lib/data/budgets";
import { getConnection, listExternalAccounts, listProjectOptions, type ConnectionSummary } from "@/lib/data/connections";
import { countDestinations } from "@/lib/data/notification-destinations";
import { getSavedEmailFrequency } from "@/lib/data/notification-preferences";
import {
  countWorkspaceWebhookEndpoints,
  getConnectionWebhook,
  getWebhookEndpointSetup,
  listWebhookSources,
} from "@/lib/data/webhook-endpoints";
import { formatDateTime, formatRelative } from "@/lib/format";
import { MANUAL_SYNC_COOLDOWN_SECONDS } from "@/lib/jobs/queue";
import { REFERENCE_ID_PATTERN } from "@/lib/log/reference";
import { emailStatus } from "@/lib/notifications/email-status";
import { PROVIDER_NAMES } from "@/lib/providers";
import { requireWorkspace } from "@/lib/workspaces/access";
import { ALERT_SETTINGS_IDS, alertSettingsPath, workspacePath, type WorkspaceAddress } from "@/lib/workspaces/paths";
import { actionDeniedReason, canPerform } from "@/lib/workspaces/permissions";

export const metadata: Metadata = { title: "Connection" };

// For this page's Server Actions (Next reads it from the page). A single webhook's disconnect or
// delete waits up to about 19 s for the credential refresh lock (#496), then refreshes, deletes the
// webhook, and revokes, up to 15 s each (the adapter timeout): about 64 s; automatic setup is the
// same order. GitLab's per-project setup and removal (#428) make up to 100 project calls, 5 at a
// time, and start none 225 s after they began (REQUEST_BUDGET_MS in
// src/lib/connections/webhook-setup.ts, #534), so with the calls in flight and the revoke they end
// within this. 300 s is Vercel's default and the Hobby maximum
// (https://vercel.com/docs/functions/limitations): stated here so a platform with a lower default
// does not cut a disconnect off partway.
export const maxDuration = 300;

// Every section renders inside its own Suspense boundary so navigating between sections
// has an instant shell; access checks and data reads stream in behind it.
export default function ConnectionPage(props: PageProps<"/w/[workspace]/connections/[connectionId]">) {
  return (
    <Suspense fallback={<PageSkeleton label="Loading the connection" />}>
      <ConnectionContent {...props} />
    </Suspense>
  );
}

async function ConnectionContent({
  params,
  searchParams,
}: PageProps<"/w/[workspace]/connections/[connectionId]">) {
  const [{ workspace: slug, connectionId }, query] = await Promise.all([params, searchParams]);
  const { workspace, role, user } = await requireWorkspace(slug, "viewer");
  const connection = await getConnection(workspace.id, connectionId);
  if (connection === null) notFound();

  const canManage = canPerform(role, "manage_connections");
  // The fake provider is absent from the registry when its flag is off; its rows still render.
  const adapter = availableProviders().find((candidate) => candidate.id === connection.provider);
  const revoked = connection.status === "revoked";
  // A disconnected connection has no webhook to set up: disconnecting deletes the endpoint, or keeps
  // it only to record webhooks per source it could not delete (#534), which are listed instead.
  const webhookSetup = adapter === undefined || revoked ? null : connectionWebhookSetup(adapter);
  const leftSetup = adapter === undefined || !revoked ? null : connectionWebhookSetup(adapter);
  const leftAutomatic = leftSetup?.automatic?.per === "source" ? leftSetup.automatic : null;
  const leftNoun = perSourceNoun(leftSetup);
  const providerName = PROVIDER_NAMES[connection.provider];
  // Alert rules need owners and admins (`manage_budgets`), as do channels and alert email.
  const offersAlerts = canPerform(role, "manage_budgets") && connection.status === "active";
  const [accounts, projects, webhook, endpointCount, origin, leftEndpoint, alertsOffer] = await Promise.all([
    listExternalAccounts(workspace.id, connection.id),
    canManage ? listProjectOptions(workspace.id) : Promise.resolve([]),
    webhookSetup === null ? Promise.resolve(null) : getConnectionWebhook(workspace.id, connection.id),
    webhookSetup === null || !canManage ? Promise.resolve(0) : countWorkspaceWebhookEndpoints(workspace.id),
    requestPublicOrigin(),
    leftNoun === null ? Promise.resolve(null) : getWebhookEndpointSetup(workspace.id, connection.id),
    offersAlerts ? alertsOfferView(workspace.id, workspace.slug, workspace.address, user, connection, providerName) : Promise.resolve(null),
  ]);
  // A provider whose deliveries name their source (#428, GitLab projects) lists them; read once
  // the endpoint is known.
  const sourceNoun = webhookSetup?.sourceNoun;
  const storedSources = webhook === null || sourceNoun === undefined ? null : await listWebhookSources(webhook.id);
  // The webhooks a disconnect could not delete: their rows name them until a reconnect's first sync
  // replaces them. A source known only from its deliveries holds none of StackDash's.
  const leftSources =
    leftEndpoint === null || !leftEndpoint.perSource
      ? []
      : (await listWebhookSources(leftEndpoint.id)).filter((source) => source.providerWebhookId !== null);
  // Read after the request data above, so the clock is safe to read now.
  const now = new Date();
  const deliveryTime = (at: Date) => ({ iso: at.toISOString(), text: `${formatRelative(at, now)} (${formatDateTime(at)})` });

  const simulated = isSimulatedConnection(connection);
  const connectionsPath = workspacePath(workspace.address, "connections");
  const reconnect = reconnectTarget({ connectionsPath, connectionId: connection.id, providerName, adapter });
  const lastSynced = connection.last_synced_at === null ? null : new Date(connection.last_synced_at);
  const remaining = cooldownRemainingSeconds(
    connection.last_sync_requested_at === null ? null : new Date(connection.last_sync_requested_at),
    MANUAL_SYNC_COOLDOWN_SECONDS,
    now,
  );
  const cooldownNotice = syncCooldownNotice(remaining);
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  // Included accounts the sync skips or could not read on its last try, named with what to do (#761).
  const accountProblems = accounts.flatMap((account) => {
    const problem = accountProblem(account, providerName);
    return problem === null ? [] : [{ account, problem }];
  });
  // Each named account's state in its row under Accounts, beside whether it counts in totals.
  const problemNoteOf = new Map(
    accountProblems.map(({ account, problem }) => [account.id, problem.kind === "not_covered" ? "Not covered by the grant" : "Last sync could not read it"]),
  );
  // Write access StackDash holds for automatic webhook setup, listed while the grant has it.
  const heldWriteAccess = (webhookSetup?.automatic?.extraPermissions ?? []).filter((permission) =>
    connection.granted_scopes.includes(permission.scope),
  );
  const webhookResult = isWebhookSetupResult(query.webhook) ? webhookSetupResultCopy(query.webhook, providerName, webhookSetup) : null;
  const webhookRef = typeof query.ref === "string" && REFERENCE_ID_PATTERN.test(query.ref) ? query.ref : undefined;
  // Write access left by an automatic setup that ended without a webhook (it failed after the
  // consent): the panel must not claim read-only, and says how to give the access up.
  const leftoverWriteAccess = heldWriteAccess.length > 0 && webhook?.setupMode !== "automatic";
  const webhookView: WebhookPanelView | null =
    webhookSetup === null
      ? null
      : {
          workspaceSlug: workspace.slug,
          connectionId: connection.id,
          providerName,
          pollingNote: pollingCopy(providerName),
          choices: {
            automatic:
              webhookSetup.automatic === undefined ? null : automaticChoiceCopy(providerName, webhookSetup, leftoverWriteAccess),
            manual: manualChoiceCopy(providerName, webhookSetup, leftoverWriteAccess),
          },
          writeAccess: needsWriteAccess(webhookSetup),
          // Unreachable without an adapter (webhookSetup is null then), checked so the link never outlives one.
          leftoverWriteAccess:
            leftoverWriteAccess && reconnect.kind === "available"
              ? { note: leftoverWriteAccessCopy(providerName), reconnectHref: reconnect.href }
              : null,
          secretSource: webhookSetup.secretSource,
          manualSteps: webhookSetup.manualSteps,
          removalSteps: webhookSetup.removalSteps,
          switchNote: switchToManualCopy(providerName, webhookSetup),
          automaticNote: automaticSetUpCopy(providerName, webhookSetup),
          limitMessage: webhook === null && endpointCount >= WEBHOOK_ENDPOINTS_PER_WORKSPACE ? endpointLimitCopy(providerName) : null,
          endpoint:
            webhook === null
              ? null
              : {
                  mode: webhook.setupMode,
                  url: webhookUrl(origin, connection.provider, webhook.id),
                  awaitingProviderSecret: webhook.awaitingProviderSecret,
                  lastDelivery: webhook.lastDeliveryAt === null ? null : deliveryTime(webhook.lastDeliveryAt),
                  sources:
                    storedSources === null || sourceNoun === undefined
                      ? null
                      : {
                          ...sourceListCopy(providerName, sourceNoun, webhook.setupMode),
                          items: storedSources.map((source) => ({
                            id: source.sourceId,
                            name: source.name,
                            addedByStackDash: source.providerWebhookId !== null,
                            missingWebhook: webhook.setupMode === "automatic" && source.providerWebhookId === null,
                            lastDelivery: source.lastDeliveryAt === null ? null : deliveryTime(source.lastDeliveryAt),
                          })),
                        },
                },
        };

  return (
    <>
      <p className="mb-4 text-sm">
        <Link href={connectionsPath} className="text-muted underline-offset-4 hover:text-foreground hover:underline">
          All connections
        </Link>
      </p>
      <PageHeader
        title={connection.display_name}
        description={
          simulated
            ? `Simulated ${providerName} connection for this workspace. Its data is made up on this computer; no ${providerName} account is connected.`
            : `${providerName} connection for this workspace.`
        }
      />

      {query.connected === "1" ? (
        connection.status === "needs_attention" ? null : (
          <FeedbackBanner tone="success" title={`${providerName} connected`}>
            <p>
              The first sync is queued. Its events appear on the timeline as they arrive, and its numbers on the dashboard
              within a few minutes.
            </p>
            <p className="mt-2">
              <Link
                href={workspacePath(workspace.address, "timeline")}
                className="font-medium text-foreground underline underline-offset-4"
              >
                Open the timeline
              </Link>
            </p>
          </FeedbackBanner>
        )
      ) : null}

      {alertsOffer === null ? null : <AlertsOffer key={connection.id} {...alertsOffer} />}

      {webhookResult === null ? null : (
        <FeedbackBanner tone={webhookResult.tone} title={webhookResult.title}>
          <p>
            {webhookResult.body}
            <ReferenceNote referenceId={webhookRef} />
          </p>
        </FeedbackBanner>
      )}

      {connection.status === "needs_attention" && connection.missing_scopes.length > 0 ? (
        <section
          aria-labelledby="attention-title"
          className="mt-6 rounded-xl border border-warning/50 bg-panel px-5 py-4 text-sm"
        >
          <h2 id="attention-title" className="font-semibold text-warning">
            {providerName} did not grant every permission StackDash needs
          </h2>
          <p className="mt-1 leading-6 text-muted">
            Missing: <span className="font-medium text-foreground">{connection.missing_scopes.join(", ")}</span>. The
            data that needs it cannot sync
            {reconnect.kind === "available" ? " until you reconnect and approve it" : null}.
          </p>
          {!canManage ? null : reconnect.kind === "available" ? (
            <Link href={reconnect.href} className={`mt-3 ${buttonClass("primary")}`}>
              Reconnect {providerName}
            </Link>
          ) : (
            <p className="mt-3 flex items-center gap-2 text-muted">
              <LockIcon className="shrink-0" />
              <span>{reconnect.reason}</span>
            </p>
          )}
        </section>
      ) : null}

      {accountProblems.length === 0 ? null : (
        <section
          aria-labelledby="account-problems-title"
          className="mt-6 rounded-xl border border-warning/50 bg-panel px-5 py-4 text-sm"
        >
          <h2 id="account-problems-title" className="font-semibold text-warning">
            {accountProblems.length === 1 ? "1 account is not syncing" : `${accountProblems.length} accounts are not syncing`}
          </h2>
          {accounts.some((account) => account.included && !problemNoteOf.has(account.id)) ? (
            <p className="mt-1 leading-6 text-muted">The other accounts of this connection keep syncing.</p>
          ) : null}
          <ul aria-label="Accounts not syncing" className="mt-3 space-y-3">
            {accountProblems.map(({ account, problem }) => (
              <li key={account.id} className="leading-6">
                <span className="font-medium break-words">{account.display_name}</span>
                {problem.kind === "not_covered" ? (
                  <>
                    : not covered by the {providerName} grant since{" "}
                    <time dateTime={problem.since.toISOString()}>{formatDateTime(problem.since)}</time>, so StackDash
                    skips it. Its last readings still count in totals until you exclude it under Accounts. To sync it
                    again, reconnect {providerName} and grant access to it.
                  </>
                ) : (
                  <>
                    : the last sync could not read it. {problem.reason} StackDash tries again on every sync. If the
                    account was deleted or you no longer use it, exclude it under Accounts.
                    <ReferenceNote referenceId={problem.reference ?? undefined} />
                  </>
                )}
              </li>
            ))}
          </ul>
          {canManage && accountProblems.some(({ problem }) => problem.kind === "not_covered") ? (
            reconnect.kind === "available" ? (
              <Link href={reconnect.href} className={`mt-3 ${buttonClass("primary")}`}>
                Reconnect {providerName}
              </Link>
            ) : (
              <p className="mt-3 flex items-center gap-2 text-muted">
                <LockIcon className="shrink-0" />
                <span>{reconnect.reason}</span>
              </p>
            )
          ) : null}
        </section>
      )}

      <section aria-labelledby="status-title" className="mt-6 rounded-xl border border-line bg-panel">
        <div className="flex items-center gap-3 border-b border-line px-6 py-4">
          <ProviderMark provider={connection.provider} />
          <h2 id="status-title" className="text-sm font-semibold">
            Status
          </h2>
          <ConnectionStatusBadge status={connection.status} />
          {simulated ? <SimulatedBadge /> : null}
        </div>
        <dl className="grid gap-x-6 gap-y-2 px-6 py-4 text-sm sm:grid-cols-[auto_1fr]">
          <dt className="text-muted">Authorized by</dt>
          <dd className="break-words">{connection.authorized_account_label ?? "Not reported by the provider"}</dd>
          <dt className="text-muted">Last synced</dt>
          <dd>
            {lastSynced === null ? (
              "Not synced yet"
            ) : (
              <time dateTime={lastSynced.toISOString()}>
                {formatRelative(lastSynced, now)} ({formatDateTime(lastSynced)})
              </time>
            )}
          </dd>
          <dt className="text-muted">Missing permissions</dt>
          <dd>{connection.missing_scopes.length === 0 ? "None" : connection.missing_scopes.join(", ")}</dd>
        </dl>
      </section>

      {leftAutomatic === null || leftNoun === null || leftSources.length === 0 ? null : (
        <section aria-labelledby="webhooks-left-title" className="mt-6 rounded-xl border border-warning/50 bg-panel">
          <h2 id="webhooks-left-title" className="border-b border-line px-6 py-4 text-sm font-semibold text-warning">
            {webhooksLeftHeading(providerName)}
          </h2>
          <div className="px-6 py-4 text-sm">
            <p className="leading-6">{webhooksLeftCopy(providerName, leftAutomatic.removalSteps)}</p>
            <WebhookSourceList
              sources={{
                ...sourceListCopy(providerName, leftNoun, "automatic"),
                items: leftSources.map((source) => ({
                  id: source.sourceId,
                  name: source.name,
                  addedByStackDash: true,
                  missingWebhook: false,
                  lastDelivery: source.lastDeliveryAt === null ? null : deliveryTime(source.lastDeliveryAt),
                })),
              }}
            />
          </div>
        </section>
      )}

      {webhookView === null ? null : (
        <section aria-labelledby="webhook-title" className="mt-6 rounded-xl border border-line bg-panel">
          <h2 id="webhook-title" className="border-b border-line px-6 py-4 text-sm font-semibold">
            {WEBHOOK_PANEL_HEADING}
          </h2>
          {heldWriteAccess.length === 0 ? null : (
            <div className="border-b border-line px-6 py-4 text-sm">
              <h3 className="font-semibold text-warning">Write access StackDash holds in {providerName}</h3>
              <ul className="mt-2 space-y-3">
                {heldWriteAccess.map((permission) => (
                  <li key={permission.scope}>
                    <div className="flex flex-wrap items-center gap-2">
                      <code className="font-mono text-xs">{permission.scope}</code>
                      <span className="rounded-full border border-warning/50 px-2 py-0.5 text-xs font-medium text-warning">
                        Full access
                      </span>
                    </div>
                    <p className="mt-1 leading-6">{permission.description}</p>
                    <p className="mt-1 leading-6 text-muted">
                      <span className="font-medium text-foreground">Why full access: </span>
                      {permission.fullAccessReason}
                    </p>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {canManage ? (
            <WebhookSetupPanel view={webhookView} />
          ) : (
            <div className="px-6 py-4 text-sm leading-6">
              {webhookView.endpoint === null ? (
                <p className="text-muted">{webhookView.pollingNote}</p>
              ) : (
                <>
                  <p>{webhookView.endpoint.mode === "automatic" ? "Set up automatically." : "Set up by hand."}</p>
                  <p className="mt-1">
                    <span className="font-medium">Last delivery: </span>
                    {webhookView.endpoint.lastDelivery === null ? (
                      "None in the last 30 days."
                    ) : (
                      <time dateTime={webhookView.endpoint.lastDelivery.iso}>{webhookView.endpoint.lastDelivery.text}</time>
                    )}
                  </p>
                  {webhookView.endpoint.sources === null ? null : <WebhookSourceList sources={webhookView.endpoint.sources} />}
                </>
              )}
            </div>
          )}
        </section>
      )}

      <section aria-labelledby="accounts-title" className="mt-6 rounded-xl border border-line bg-panel">
        <h2 id="accounts-title" className="border-b border-line px-6 py-4 text-sm font-semibold">
          Accounts
        </h2>
        {accounts.length === 0 ? (
          <p className="px-6 py-4 text-sm text-muted">
            {providerName} reported no accounts for this grant.{" "}
            {canManage && reconnect.kind === "available" ? "Reconnect and choose at least one account on the consent screen." : null}
          </p>
        ) : (
          <ul aria-label="Accounts" className="divide-y divide-line">
            {accounts.map((account) => (
              <li key={account.id} className="flex flex-col gap-4 px-6 py-4 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0 text-sm">
                  <p className="font-medium break-words">{account.display_name}</p>
                  <p className="mt-1 text-muted">
                    <span className="capitalize">{account.kind}</span>
                    {" · "}
                    {account.included ? "Included in totals" : "Excluded from totals"}
                    {problemNoteOf.has(account.id) ? (
                      <>
                        {" · "}
                        <span className="text-warning">{problemNoteOf.get(account.id)}</span>
                      </>
                    ) : null}
                    {canManage ? null : (
                      <>
                        {" · "}
                        {account.project_id === null ? "No project" : "Assigned to a project"}
                      </>
                    )}
                  </p>
                </div>
                {canManage ? (
                  // Three shared rows (label, controls, status) that both forms join as a subgrid, so
                  // Exclude lines up with the project dropdown whatever the label or messages hold.
                  <div className="flex flex-col items-start gap-4 sm:grid sm:grid-cols-[auto_auto] sm:grid-rows-[auto_auto_auto] sm:gap-x-4 sm:gap-y-2">
                    <AccountProjectForm
                      workspaceSlug={workspace.slug}
                      accountId={account.id}
                      accountName={account.display_name}
                      projectId={account.project_id !== null && projectNames.has(account.project_id) ? account.project_id : null}
                      projects={projects}
                    />
                    <AccountIncludedForm
                      workspaceSlug={workspace.slug}
                      accountId={account.id}
                      accountName={account.display_name}
                      included={account.included}
                    />
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="manage-title" className="mt-6 rounded-xl border border-line bg-panel px-6 py-4">
        <h2 id="manage-title" className="text-sm font-semibold">
          Manage
        </h2>
        {canManage ? (
          <div className="mt-4 flex flex-wrap items-start gap-4">
            {/* Without an adapter a sync can only fail (#570); the lock note below says why. */}
            {revoked || adapter === undefined ? null : (
              <SyncNowForm workspaceSlug={workspace.slug} connectionIds={[connection.id]} cooldownNotice={cooldownNotice} />
            )}
            {reconnect.kind === "available" ? (
              <Link href={reconnect.href} className={buttonClass("outline")}>
                Reconnect
              </Link>
            ) : null}
            <DisconnectDialog
              workspaceSlug={workspace.slug}
              connectionId={connection.id}
              providerName={providerName}
              canRevoke={adapter?.revoke !== undefined}
              revoked={revoked}
              canReconnect={reconnect.kind === "available"}
              webhook={
                webhook === null || webhookSetup === null
                  ? null
                  : { mode: webhook.setupMode, perSource: webhook.perSource, removalSteps: webhookSetup.removalSteps.join(" ") }
              }
            />
            <DeleteConnectionDialog workspaceSlug={workspace.slug} connectionId={connection.id} providerName={providerName} />
            {reconnect.kind === "available" ? null : (
              <p className="flex basis-full items-center gap-2 text-sm text-muted">
                <LockIcon className="shrink-0" />
                <span>{reconnect.reason}</span>
              </p>
            )}
          </div>
        ) : (
          <p className="mt-3 flex items-center gap-2 text-sm text-muted">
            <LockIcon className="shrink-0" />
            <span>{actionDeniedReason("manage_connections")}</span>
          </p>
        )}
      </section>
    </>
  );
}

// What the offer calls a provider's spend where it is not spend on the provider: Stripe's spend
// metrics are its processing fees (`stripe.fees.<window>.<currency>`, docs/providers/stripe.md).
const SPEND_NOUN: Partial<Record<ProviderId, "fees">> = { stripe: "fees" };

/**
 * The alerts offered on an active connection to an owner or admin (#702): the rule its adapter
 * declares, whether a rule already covers it, unusual day detection, and where alerts go. What
 * decides whether anything is left to offer is read first, beside the page's other reads; once
 * nothing is, only `{ done: true }` is returned and the rest is never read, so an offer already on
 * screen stays there (it keeps the last props that were not done) when an action in it finishes it.
 */
async function alertsOfferView(
  workspaceId: string,
  workspaceSlug: string,
  workspaceAddress: WorkspaceAddress,
  user: SessionUser,
  connection: ConnectionSummary,
  providerName: string,
): Promise<AlertsOfferProps> {
  const { provider } = connection;
  const capabilities = declaredCapabilities(provider);
  const spendCurrency = declaredSpendCurrency(provider);
  const [rules, budgets, channels, savedFrequency] = await Promise.all([
    listAlertRuleChoices(workspaceId),
    listBudgetOptions(workspaceId),
    countDestinations(workspaceId),
    getSavedEmailFrequency(workspaceId, user.id),
  ]);
  const offer = connectAlertOffer({ provider, connectionId: connection.id, capabilities, spendCurrency, rules, budgets });
  // The step rule the setup checklist uses too: a channel, or an alert email setting chosen.
  if ((offer.rule === "none" || offer.coveredBy !== null) && (channels.total > 0 || savedFrequency !== null)) return { done: true };

  const [anomaly, snapshotCurrencies, targets, metrics] = await Promise.all([
    getAnomalyControls(workspaceId),
    capabilities.spending && spendCurrency === null ? listSnapshotCurrencies(workspaceId) : Promise.resolve([]),
    // Names for the rules a channel can pick, and for the rule that covers the offer.
    listScopeTargets(workspaceId),
    listAllowanceMetrics(workspaceId),
  ]);
  const lookups: RuleLookups = {
    projectNames: new Map(targets.projects.map((project) => [project.id, project.name])),
    connectionLabels: new Map(targets.connections.map((target) => [target.id, `${target.display_name} (${PROVIDER_NAMES[target.provider]})`])),
    metricLabels: new Map(metrics.map((metric) => [metric.metricKey, metric.label])),
    budgetNames: new Map(budgets.map((budget) => [budget.id, budget.name])),
  };
  const email = emailStatus();
  return {
    done: false,
    workspaceSlug,
    connectionId: connection.id,
    providerName,
    rule:
      offer.rule === "spend"
        ? {
            kind: "spend",
            noun: SPEND_NOUN[provider] ?? "spend",
            currency: offer.currency,
            currencies: [...new Set([...snapshotCurrencies, ...DEFAULT_CURRENCIES])].sort(),
            defaultCurrency: snapshotCurrencies[0] ?? FALLBACK_CURRENCY,
          }
        : { kind: offer.rule },
    // A paused rule never fires (`evaluateAlerts`), so the member is told why nothing will arrive.
    coveredBy:
      offer.coveredBy === null ? null : `${ruleChoiceLabel(offer.coveredBy, lookups)}${offer.coveredBy.paused ? " (paused)" : ""}`,
    unusualDayLine: anomaly.enabled ? UNUSUAL_DAY_ON : null,
    unusualSettingsHref: alertSettingsPath(workspaceAddress, ALERT_SETTINGS_IDS.unusual),
    // Nothing reaches the member with no channel and alert emails never chosen or off: offer the choice.
    destination:
      channels.total === 0 && (savedFrequency === null || savedFrequency === "off")
        ? { kind: "choose", emailsOff: savedFrequency === "off" }
        : { kind: "found", emailFrequency: savedFrequency, channels },
    email:
      email.kind !== "ready"
        ? email
        : user.email === null
          ? { kind: "no_address" }
          : { kind: "ready", address: user.email },
    ruleOptions: rules.map((rule) => ({ value: rule.id, label: ruleChoiceLabel(rule, lookups) })),
    settingsHref: alertSettingsPath(workspaceAddress),
  };
}
