import type { Metadata } from "next";
import Link from "next/link";
import { Suspense, type ReactNode } from "react";

import { PageSkeleton } from "@/components/app/page-skeleton";
import { PageHeader } from "@/components/app/page-header";
import { LockIcon } from "@/components/icons";
import { PublicationAnnouncer, UnpublishButton } from "@/components/public-metrics/publication-controls";
import { ReadmeBadgeForm, ReadmeBadgeLinks } from "@/components/public-metrics/readme-badge-form";
import { requestPublicOrigin } from "@/lib/connections/oauth-state";
import {
  loadReadmeBadge,
  type AccountsElsewhere,
  type ReadmeBadgeBlocked,
  type ReadmeBadgeOption,
  type ReadmeBadgeState,
  type ReadmeBadgeTarget,
} from "@/lib/data/readme-badge";
import type { WorkspaceRef } from "@/lib/data/workspaces";
import { formatDateTime, formatList, formatUtcDate } from "@/lib/format";
import { PROVIDER_NAMES } from "@/lib/providers";
import { publicationSummary, UNAVAILABLE_LABELS } from "@/lib/public-metrics/display";
import { HISTORY_DAYS } from "@/lib/public-metrics/history";
import { badgeAltText, badgePath, CARD_TREND_DAYS, metricSentence, metricShareLinks, shareableMetric } from "@/lib/public-metrics/share";
import { requireWorkspace } from "@/lib/workspaces/access";
import { workspacePath, type WorkspaceAddress } from "@/lib/workspaces/paths";
import { actionDeniedReason, canPerform } from "@/lib/workspaces/permissions";

export const metadata: Metadata = { title: "Add a badge to your README" };

// One heading per state takes this id, so focus lands on what replaced the control that was used:
// the published badge after publishing, the preview after unpublishing.
const STATUS_HEADING_ID = "readme-badge-status";

const LINK_CLASS = "font-medium text-foreground underline underline-offset-4";
const SECTION_CLASS = "rounded-xl border border-line bg-panel px-6 py-5 text-sm";

// Every section renders inside its own Suspense boundary so navigating between sections
// has an instant shell; access checks and data reads stream in behind it.
export default function ReadmeBadgePage(props: PageProps<"/w/[workspace]/projects/readme-badge">) {
  return (
    <Suspense fallback={<PageSkeleton label="Loading the badge preview" />}>
      <ReadmeBadgeContent {...props} />
    </Suspense>
  );
}

async function ReadmeBadgeContent({ params }: PageProps<"/w/[workspace]/projects/readme-badge">) {
  const { workspace: slug } = await params;
  const { workspace, role } = await requireWorkspace(slug, "viewer");
  const projectsPath = workspacePath(workspace.address, "projects");

  const header = (
    <>
      <p className="mb-4 text-sm">
        <Link href={projectsPath} className="text-muted underline-offset-4 hover:text-foreground hover:underline">
          All projects
        </Link>
      </p>
      <PageHeader
        title="Add a badge to your README"
        description="Publish one metric as a live badge and copy its Markdown into your README. You see exactly what becomes public before you publish, and you can unpublish it at any time."
      />
    </>
  );

  if (!canPerform(role, "publish_metrics")) {
    return (
      <>
        {header}
        <p className="mt-6 flex items-center gap-2 text-sm text-muted">
          <LockIcon className="shrink-0" />
          <span>{actionDeniedReason("publish_metrics")}</span>
        </p>
      </>
    );
  }

  // Read after the request data above, so the clock never runs during prerendering.
  const now = new Date();
  const [state, origin] = await Promise.all([loadReadmeBadge(workspace, now), requestPublicOrigin()]);

  return (
    <>
      {header}
      <PublicationAnnouncer>
        <ReadmeBadgeBody state={state} workspace={workspace} origin={origin} projectsPath={projectsPath} />
      </PublicationAnnouncer>
    </>
  );
}

function ReadmeBadgeBody({ state, workspace, origin, projectsPath }: { state: ReadmeBadgeState; workspace: WorkspaceRef; origin: string; projectsPath: string }) {
  if (state.state === "published") {
    return <PublishedBadge state={state} workspaceSlug={workspace.slug} workspaceAddress={workspace.address} origin={origin} />;
  }
  const accountsNote = <ElsewhereNote elsewhere={state.elsewhere} projectsPath={projectsPath} />;
  const otherMetrics = (
    <p className="mt-6 text-sm leading-6 text-muted">
      Every other metric can be published from a project&apos;s public metrics page, in{" "}
      <Link href={projectsPath} className={LINK_CLASS}>
        Projects
      </Link>
      .
    </p>
  );
  if (state.chosen === null) {
    return (
      <>
        <NothingToShow blocked={state.blocked} connectionsPath={workspacePath(workspace.address, "connections")} accountsNote={accountsNote} />
        {otherMetrics}
      </>
    );
  }
  const { target } = state;
  return (
    <>
      <ReadmeBadgeForm
        workspaceSlug={workspace.slug}
        target={target}
        options={state.options}
        chosen={state.chosen}
        headingId={STATUS_HEADING_ID}
        focusId={STATUS_HEADING_ID}
        disclosures={Object.fromEntries(state.options.map((option) => [option.metricId, <Disclosure key={option.metricId} target={target} option={option} />]))}
        accountsNote={accountsNote}
      />
      {otherMetrics}
    </>
  );
}

/** What publishing `option` makes public and what it keeps private, said before the owner confirms. */
function Disclosure({ target, option }: { target: ReadmeBadgeTarget; option: ReadmeBadgeOption }) {
  const dataPath = `/api/public/projects/${target.projectId ?? "<project id>"}/metrics`;
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <section aria-labelledby="readme-badge-public" className={SECTION_CLASS}>
        <h2 id="readme-badge-public" className="font-semibold">
          Becomes public when you publish
        </h2>
        <ul className="mt-2 list-disc space-y-2 pl-5 leading-6 text-muted">
          <li>The badge above, at its own address. It is live: it shows the newest value after each sync until you unpublish it.</li>
          <li>A card image of the same value, with a line of its last {CARD_TREND_DAYS} days.</li>
          <li>
            This project&apos;s public data, at <span className="break-all font-mono">{dataPath}</span>: the metric&apos;s label,
            value, provenance, rounding, timing, last synced time, and a link to how it is counted.
          </li>
          {target.pageEnabled ? (
            <li>
              This project&apos;s public page, which is on: it will show this metric with its history of the last {HISTORY_DAYS} days
              and its milestones.
            </li>
          ) : null}
          {option.alsoChanges.length > 0 ? (
            <li>
              Adding these accounts also changes values this project already publishes:{" "}
              {formatList(option.alsoChanges.map((changed) => changed.label))}.
            </li>
          ) : null}
        </ul>
      </section>
      <section aria-labelledby="readme-badge-private" className={SECTION_CLASS}>
        <h2 id="readme-badge-private" className="font-semibold">
          Stays private
        </h2>
        <ul className="mt-2 list-disc space-y-2 pl-5 leading-6 text-muted">
          {target.pageEnabled ? (
            <>
              <li>Account and repository names, spend, budgets, and alerts.</li>
              <li>The badge links to this project&apos;s public page, which is on and shows the project name.</li>
            </>
          ) : (
            <>
              <li>The project name, account and repository names, spend, budgets, and alerts.</li>
              <li>The badge links to how the metric is counted. The project page stays off.</li>
            </>
          )}
        </ul>
      </section>
    </div>
  );
}

/** "2 GitHub accounts and 1 Vercel account belong to other projects and are not counted." */
function ElsewhereNote({ elsewhere, projectsPath }: { elsewhere: AccountsElsewhere; projectsPath: string }) {
  const total = elsewhere.counts.reduce((sum, count) => sum + count.accounts, 0);
  if (total === 0) return null;
  const parts = elsewhere.counts.map(({ provider, accounts }) => `${accounts} ${PROVIDER_NAMES[provider]} ${accounts === 1 ? "account" : "accounts"}`);
  const list = formatList(parts);
  const one = total === 1 && elsewhere.complete;
  return (
    <p className="mt-3 leading-6 text-muted">
      {elsewhere.complete ? "" : "At least "}
      {list} {one ? "belongs to another project and is" : "belong to other projects and are"} not counted. Projects keep their
      accounts; manage them in{" "}
      <Link href={projectsPath} className={LINK_CLASS}>
        Projects
      </Link>
      .
    </p>
  );
}

/** Why each badge metric has no value yet, and the next step for each. */
function NothingToShow({
  blocked,
  connectionsPath,
  accountsNote,
}: {
  blocked: readonly ReadmeBadgeBlocked[];
  connectionsPath: string;
  accountsNote: ReactNode;
}) {
  return (
    <section aria-labelledby={STATUS_HEADING_ID} className={`mt-6 ${SECTION_CLASS}`}>
      <h2 id={STATUS_HEADING_ID} tabIndex={-1} className="font-semibold">
        No metric can show yet
      </h2>
      <p className="mt-1 leading-6 text-muted">
        A badge needs one of these metrics to have a value. Here is what each one is waiting for.
      </p>
      <ul className="mt-3 divide-y divide-line rounded-lg border border-line">
        {blocked.map((metric) => (
          <li key={metric.metricId} className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <span>
              <span className="font-medium">{metric.label}</span>
              <span className="text-muted">: {blockedText(metric)}</span>
            </span>
            {metric.reason === "not_connected" || metric.reason === "stale" ? (
              <Link href={connectionsPath} className={`shrink-0 ${LINK_CLASS}`}>
                Go to Connections<span className="sr-only"> for {metric.label}</span>
              </Link>
            ) : null}
          </li>
        ))}
      </ul>
      {accountsNote}
    </section>
  );
}

function blockedText(metric: ReadmeBadgeBlocked): string {
  if (metric.reason === "not_enough_history" && metric.canShowFrom !== null) return `Can show from ${formatUtcDate(metric.canShowFrom)}`;
  if (metric.reason === "no_data") return `${UNAVAILABLE_LABELS.no_data}. The first sync has not stored a value.`;
  return UNAVAILABLE_LABELS[metric.reason];
}

/** The published badge, its Markdown and addresses, and the way to unpublish it. */
function PublishedBadge({
  state,
  workspaceSlug,
  workspaceAddress,
  origin,
}: {
  state: Extract<ReadmeBadgeState, { state: "published" }>;
  workspaceSlug: string;
  workspaceAddress: WorkspaceAddress;
  origin: string;
}) {
  const { project, projectPage, publication } = state;
  const shareable = shareableMetric(publication);
  const links = metricShareLinks({ origin, projectId: project.id, metricId: publication.metricId, formulaPath: publication.formulaPath, metric: shareable, projectPage });
  const dataPath = `/api/public/projects/${project.id}/metrics`;
  return (
    <section aria-labelledby={STATUS_HEADING_ID} className={`mt-6 ${SECTION_CLASS}`}>
      <h2 id={STATUS_HEADING_ID} tabIndex={-1} className="font-semibold">
        Your badge is public
      </h2>
      <p className="mt-2 leading-6">{metricSentence(shareable)}</p>
      <p className="mt-1 leading-6 text-muted">
        {`${publication.label} from the project ${project.name}. ${publicationSummary(publication.rounding, publication.delayDays)}, published `}
        <time dateTime={publication.publishedAt.toISOString()}>{formatDateTime(publication.publishedAt)}</time>. The badge is
        live: it shows the newest value after each sync until you unpublish it.{" "}
        {projectPage === null
          ? "It links to how the metric is counted, and the project name stays private."
          : `It links to the project page at ${projectPage.path}, which shows the project name, and this metric with its history of the last ${HISTORY_DAYS} days and its milestones.`}
      </p>
      <ReadmeBadgeLinks
        // The preview loads from this page's own origin, which img-src 'self' allows; the copied
        // addresses use the public origin.
        badge={{ src: badgePath(project.id, publication.metricId), alt: badgeAltText(shareable), markdown: links.badgeMarkdown }}
        addresses={[
          { label: "Badge URL", url: new URL(badgePath(project.id, publication.metricId), origin).href, target: "badge URL" },
          { label: "Card URL", url: links.cardUrl, target: "card URL" },
          { label: "Public data URL", url: new URL(dataPath, origin).href, target: "public data URL" },
        ]}
      />
      <div className="mt-6 flex flex-wrap items-center gap-4 border-t border-line pt-4">
        <UnpublishButton workspaceSlug={workspaceSlug} publicationId={publication.publicationId} text="Unpublish badge" focusId={STATUS_HEADING_ID} />
        <Link href={`${workspacePath(workspaceAddress, "projects")}/${project.id}/public-metrics`} className={LINK_CLASS}>
          Open the public metrics page for {project.name}
        </Link>
      </div>
    </section>
  );
}
