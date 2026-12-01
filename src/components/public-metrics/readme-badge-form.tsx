"use client";

import Image from "next/image";
import Link from "next/link";
import { useId, useState, type ReactNode } from "react";

import { publishReadmeBadge } from "@/app/w/[workspace]/projects/[projectId]/public-metrics/actions";
import { inputClass } from "@/components/alerts/form-controls";
import { buttonClass } from "@/components/ui/button";
import { LiveRegion, OutcomeAnnouncement } from "@/components/ui/live-region";
import type { ReadmeBadgeOption, ReadmeBadgeTarget } from "@/lib/data/readme-badge";
import { PROVIDER_NAMES } from "@/lib/providers";
import { allowedRoundings, formulaPath, ROUNDING_LABELS, type PublishedMetricRounding } from "@/lib/public-metrics/definitions";
import { DELAY_CHOICES } from "@/lib/public-metrics/display";
import { badgeDataUrl, readmeBadgeValue, type ReadmeBadgeMetricId } from "@/lib/public-metrics/readme-badge";
import { badgeAltText, metricSentence, shareableMetric } from "@/lib/public-metrics/share";

import { Failure, useAnnouncedAction } from "./publication-controls";
import { BadgeMarkdownField, useCopy, type CopyTarget } from "./share-dialog";

/*
 * The README badge page's controls (#705). Before publishing: the preselected metric, its rounding
 * and timing, and the badge exactly as it will be served, redrawn in place as either changes, with
 * the project and accounts publishing would use; "Publish badge" sends everything the preview
 * showed, and the server refuses it if any of that changed. After publishing: the badge's Markdown
 * and addresses, each with a copy button.
 */

const SELECT_CLASS = `${inputClass} mt-1 border-line-strong`;

export function ReadmeBadgeForm({
  workspaceSlug,
  target,
  options,
  chosen,
  headingId,
  focusId,
  disclosures,
  accountsNote,
}: {
  workspaceSlug: string;
  target: ReadmeBadgeTarget;
  /** At least one. */
  options: readonly ReadmeBadgeOption[];
  /** The preselected metric, one of `options`. */
  chosen: ReadmeBadgeMetricId;
  /** The preview's heading. */
  headingId: string;
  /** Takes focus after publishing, when the published badge replaces this form. */
  focusId: string;
  /** What becomes public and what stays private under the preview, for each metric of `options`. */
  disclosures: Readonly<Partial<Record<ReadmeBadgeMetricId, ReactNode>>>;
  /** Under the accounts: those other projects hold, which are not counted. */
  accountsNote: ReactNode;
}) {
  const [state, formAction, pending] = useAnnouncedAction(publishReadmeBadge, focusId);
  const [metricId, setMetricId] = useState(chosen);
  const [chosenRounding, setRounding] = useState<PublishedMetricRounding>("exact");
  const [delayDays, setDelayDays] = useState<0 | 7>(0);
  const baseId = useId();

  // A refused publish refreshes the page with a new preview, which may no longer offer the metric
  // chosen here; the new preview's preselected one stands in for it.
  const option = options.find((candidate) => candidate.metricId === metricId) ?? options.find((candidate) => candidate.metricId === chosen);
  if (option === undefined) return null;
  const roundings = allowedRoundings(option.unit);
  const rounding = roundings.includes(chosenRounding) ? chosenRounding : "exact";
  const metric = readmeBadgeValue(option, rounding, delayDays);
  const shareable = shareableMetric(metric);
  const canPublish = metric.value.status === "available";
  const timingLabel = DELAY_CHOICES.find((choice) => choice.value === `${delayDays}`)?.label ?? "";
  const ids = { metric: `${baseId}-metric`, rounding: `${baseId}-rounding`, timing: `${baseId}-timing`, blocked: `${baseId}-blocked`, project: `${baseId}-project` };

  return (
    <form action={formAction} className="mt-6 space-y-6">
      {/* Everything the preview shows, which the server compares with a fresh read before publishing. */}
      <input type="hidden" name="workspace" value={workspaceSlug} />
      <input type="hidden" name="projectId" value={target.projectId ?? ""} />
      <input type="hidden" name="projectName" value={target.name} />
      <input type="hidden" name="pageEnabled" value={`${target.pageEnabled}`} />
      {option.accounts.map((account) => (
        <input key={account.id} type="hidden" name={account.inProject ? "projectAccountId" : "assignId"} value={account.id} />
      ))}
      {option.alsoChanges.map((changed) => (
        <input key={changed.metricId} type="hidden" name="alsoChanges" value={changed.metricId} />
      ))}

      <section aria-labelledby={headingId} className="rounded-xl border border-line bg-panel px-6 py-5 text-sm">
        <h2 id={headingId} tabIndex={-1} className="font-semibold">
          Preview
        </h2>
        <p className="mt-1 leading-6 text-muted">This is the badge exactly as your README will show it. Nothing is public until you publish.</p>
        <div className="mt-4 flex flex-wrap items-end gap-3">
          <div>
            <label htmlFor={ids.metric} className="block text-xs font-medium text-muted">
              Metric
            </label>
            <select id={ids.metric} name="metricId" value={option.metricId} onChange={(event) => setMetricId(options.find((candidate) => candidate.metricId === event.target.value)?.metricId ?? chosen)} className={SELECT_CLASS}>
              {options.map((candidate) => (
                <option key={candidate.metricId} value={candidate.metricId}>
                  {candidate.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor={ids.rounding} className="block text-xs font-medium text-muted">
              Rounding
            </label>
            <select
              id={ids.rounding}
              name="rounding"
              value={rounding}
              onChange={(event) => setRounding(roundings.find((choice) => choice === event.target.value) ?? "exact")}
              className={SELECT_CLASS}
            >
              {roundings.map((choice) => (
                <option key={choice} value={choice}>
                  {ROUNDING_LABELS[choice]}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor={ids.timing} className="block text-xs font-medium text-muted">
              Timing
            </label>
            <select id={ids.timing} name="delayDays" value={`${delayDays}`} onChange={(event) => setDelayDays(event.target.value === "7" ? 7 : 0)} className={SELECT_CLASS}>
              {DELAY_CHOICES.map((choice) => (
                <option key={choice.value} value={choice.value}>
                  {choice.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="mt-5 rounded-lg border border-line bg-background px-4 py-4">
          {/* A data: image of the SVG the badge route will serve; nothing is requested or counted. */}
          <Image src={badgeDataUrl(metric)} alt={badgeAltText(shareable)} width={160} height={20} unoptimized className="h-5 w-auto" />
        </div>
        <LiveRegion tone="status" className="mt-3 leading-6">
          <p>{metricSentence(shareable)}</p>
          {canPublish ? null : (
            <p id={ids.blocked} className="mt-1 text-muted">
              {timingLabel} has no value to publish yet. Choose another timing to publish now.
            </p>
          )}
        </LiveRegion>
        <p className="mt-2">
          <Link href={formulaPath(option.metricId)} className="text-muted underline underline-offset-4 hover:text-foreground">
            How {option.label} is counted
          </Link>
        </p>
      </section>

      {disclosures[option.metricId]}

      <section aria-labelledby={ids.project} className="rounded-xl border border-line bg-panel px-6 py-5 text-sm">
        <h2 id={ids.project} className="font-semibold">
          Project
        </h2>
        <p className="mt-2 leading-6">
          <span className="font-medium">{target.name}</span>
          <span className="text-muted">
            {target.projectId === null
              ? ". Created when you publish, to hold this badge and the accounts it counts."
              : ". An existing project, reused for this badge."}
          </span>
        </p>
        <h3 className="mt-4 font-medium">Accounts it counts</h3>
        <ul className="mt-2 divide-y divide-line rounded-lg border border-line">
          {option.accounts.map((account) => (
            <li key={account.id} className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <span className="min-w-0 break-words">
                <span className="font-medium">{account.displayName}</span>
                <span className="text-muted">
                  {`, ${PROVIDER_NAMES[account.provider]} ${account.kind}. `}
                  {account.inProject ? "Already in this project." : "Added to this project when you publish."}
                </span>
              </span>
              <span className="shrink-0 text-xs text-muted">Not shown publicly</span>
            </li>
          ))}
        </ul>
        {accountsNote}
      </section>

      <div>
        <button type="submit" disabled={pending || !canPublish} aria-describedby={canPublish ? undefined : ids.blocked} className={buttonClass("primary")}>
          {pending ? "Publishing badge" : "Publish badge"}
        </button>
        <Failure state={state} />
      </div>
    </form>
  );
}

type PublicAddress = Readonly<{ label: string; url: string; target: CopyTarget }>;

/** The published badge: its Markdown and its public addresses, each with a copy button. */
export function ReadmeBadgeLinks({
  badge,
  addresses,
}: {
  badge: Readonly<{ src: string; alt: string; markdown: string }>;
  addresses: readonly PublicAddress[];
}) {
  const { status, copy } = useCopy();
  const baseId = useId();
  return (
    <div className="mt-4 space-y-3 text-sm">
      <BadgeMarkdownField id={`${baseId}-markdown`} badge={badge} copy={copy} />
      {addresses.map((address, index) => {
        const fieldId = `${baseId}-address-${index}`;
        return (
          <div key={address.target} className="space-y-2 pt-2">
            <label htmlFor={fieldId} className="block font-medium">
              {address.label}
            </label>
            <input id={fieldId} readOnly value={address.url} className={`${inputClass} border-line-strong font-mono text-xs`} />
            <button type="button" onClick={() => copy(address.url, address.target)} className={buttonClass("raised", "xs")}>
              Copy {address.target}
            </button>
          </div>
        );
      })}
      <OutcomeAnnouncement outcome={status} />
    </div>
  );
}
