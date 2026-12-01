"use client";

import Link from "next/link";
import { useActionState, useId, useRef, useState } from "react";

import {
  addConnectAlerts,
  sendAlertEmailTest,
  type AlertActionResult,
  type ConnectAlertsResult,
} from "@/app/w/[workspace]/alerts/actions";
import { ChannelForm, TestButton } from "@/components/alerts/alert-channels";
import { ErrorSummary, SelectField, submitWithoutReset, TextField } from "@/components/alerts/form-controls";
import { FragmentHeading } from "@/components/alerts/fragment-heading";
import { defaultChannelValues, formatMajorAmount, type Option } from "@/components/alerts/labels";
import { GuardedButton } from "@/components/guarded-button";
import { buttonClass } from "@/components/ui/button";
import { LiveRegion, OutcomeAnnouncement, outcomeOf, ReferenceNote } from "@/components/ui/live-region";
import { AMOUNT_PRESETS, CUSTOM_CHOICE, SUGGESTED_PERCENTS } from "@/lib/alerts/rule-schema";
import { ALERTS_OFFER_ID } from "@/lib/workspaces/paths";

/*
 * Alerts offered on a connection page once a provider connects (#702, decision B): the rule its
 * adapter declares it can be watched with, ticked, added only when the member confirms it, then
 * "Where should alerts go?" with a test message. Nothing is created without a click (#36).
 *
 * The page renders this until the rule is covered and the workspace has somewhere to send alerts.
 * What it showed when it mounted stays on screen until the page is left, even once an action here
 * finishes the offer and the page refreshes: a channel's signing secret, which is shown once, and a
 * test's result must not disappear the moment they arrive.
 */

export type OfferedRuleView =
  | Readonly<{ kind: "allowance" }>
  /** `currency` is fixed by the adapter; null when the member picks one of `currencies`. */
  | Readonly<{ kind: "spend"; noun: "spend" | "fees"; currency: string | null; currencies: readonly string[]; defaultCurrency: string }>
  | Readonly<{ kind: "none" }>;

export type EmailChoiceView =
  | Readonly<{ kind: "ready"; address: string }>
  | Readonly<{ kind: "off" }>
  | Readonly<{ kind: "broken"; referenceId: string }>
  | Readonly<{ kind: "no_address" }>;

export type AlertsOfferProps = Readonly<{
  workspaceSlug: string;
  connectionId: string;
  providerName: string;
  /** Nothing left to do when the page rendered: the offer is not shown. */
  done: boolean;
  rule: OfferedRuleView;
  /** The existing rule that already covers the offered one, in words, or null. */
  coveredBy: string | null;
  /** The unusual day detection line while it is on; null when it is off for the workspace. */
  unusualDayLine: string | null;
  unusualSettingsHref: string;
  /** The workspace has a channel, or the member chose an alert email setting. */
  destinationChosen: boolean;
  email: EmailChoiceView;
  ruleOptions: Option[];
  settingsHref: string;
}>;

type Step = "rules" | "destination";

const PERCENT_LIST = new Intl.ListFormat("en-US", { type: "conjunction" }).format(SUGGESTED_PERCENTS.map((percent) => `${percent}%`));

export function AlertsOffer(props: AlertsOfferProps) {
  // Read once, on mount: see the file comment.
  const [visible] = useState(!props.done);
  const [destinationChosen] = useState(props.destinationChosen);
  const [step, setStep] = useState<Step>(props.rule.kind === "none" || props.coveredBy !== null ? "destination" : "rules");
  const [added, setAdded] = useState(0);
  // Set when the rules part hands over, so the destination heading takes focus as it mounts.
  const focusDestination = useRef(false);
  const destinationHeadingId = useId();

  if (!visible) return null;

  function moveOn(count: number) {
    setAdded(count);
    focusDestination.current = true;
    setStep("destination");
  }

  return (
    <section aria-labelledby={ALERTS_OFFER_ID} className="mt-6 rounded-xl border border-accent/40 bg-panel">
      <div className="border-b border-line px-6 py-4">
        <FragmentHeading id={ALERTS_OFFER_ID}>Get alerts for {props.providerName}</FragmentHeading>
        <p className="mt-1 max-w-3xl text-sm text-muted">
          {props.rule.kind === "none"
            ? `${props.providerName} reports no allowances or spend, so there is no rule to suggest.`
            : "A suggested alert for this provider. Nothing is turned on until you add it."}
        </p>
      </div>

      <div className="px-6 py-5 text-sm">
        {props.rule.kind === "none" ? null : props.coveredBy !== null ? (
          <p>
            <span className="font-medium">Covered by an existing alert rule:</span> {props.coveredBy}.
          </p>
        ) : step === "rules" ? (
          <RulesForm offer={props} rule={props.rule} onAdded={moveOn} onSkip={() => moveOn(0)} />
        ) : (
          <p>
            No alerts added. You can add them any time on{" "}
            <Link href={props.settingsHref} className="font-medium text-foreground underline underline-offset-4">
              Alert settings
            </Link>
            .
          </p>
        )}
        <UnusualDayLine line={props.unusualDayLine} settingsHref={props.unusualSettingsHref} />
        {/* Always mounted: the form above is replaced once its rules exist, and this says so. */}
        <LiveRegion tone="status">
          {added === 0 ? null : (
            <p className="mt-3 text-success">
              {added === 1 ? "1 alert" : `${added} alerts`} added. Alert settings lists {added === 1 ? "it" : "them"}.
            </p>
          )}
        </LiveRegion>
      </div>

      {step === "destination" ? (
        <div className="border-t border-line px-6 py-5 text-sm">
          <h3
            id={destinationHeadingId}
            tabIndex={-1}
            ref={(heading) => {
              if (heading === null || !focusDestination.current) return;
              focusDestination.current = false;
              heading.focus();
            }}
            className="scroll-mt-32 font-semibold"
          >
            Where should alerts go?
          </h3>
          {destinationChosen ? (
            <p className="mt-2 text-muted">This workspace already sends alerts to a channel or to your email.</p>
          ) : (
            <DestinationChoice offer={props} headingId={destinationHeadingId} />
          )}
          <p className="mt-4">
            <Link href={props.settingsHref} className="font-medium text-foreground underline underline-offset-4">
              Change alert settings
            </Link>
          </p>
        </div>
      ) : null}
    </section>
  );
}

function UnusualDayLine({ line, settingsHref }: { line: string | null; settingsHref: string }) {
  return line === null ? (
    <p className="mt-3 text-muted first:mt-0">
      Unusual day detection is off for this workspace.{" "}
      <Link href={settingsHref} className="font-medium text-foreground underline underline-offset-4">
        Turn it on in alert settings
      </Link>
      .
    </p>
  ) : (
    <p className="mt-3 text-muted first:mt-0">{line}</p>
  );
}

function RulesForm({
  offer,
  rule,
  onAdded,
  onSkip,
}: {
  offer: AlertsOfferProps;
  rule: Exclude<OfferedRuleView, { kind: "none" }>;
  onAdded: (count: number) => void;
  onSkip: () => void;
}) {
  const [checked, setChecked] = useState(true);
  const [amountPreset, setAmountPreset] = useState("10");
  const [amountCustom, setAmountCustom] = useState("");
  const [currency, setCurrency] = useState(rule.kind === "spend" ? (rule.currency ?? rule.defaultCurrency) : "");
  const [state, formAction, pending] = useActionState<ConnectAlertsResult | null, FormData>(async (previous, formData) => {
    const result = await addConnectAlerts(previous, formData);
    if (result.ok) onAdded(result.added);
    return result;
  }, null);
  const id = useId();
  const errors = state?.ok === false ? (state.fieldErrors ?? {}) : {};
  const fieldIds = { amountPreset: `${id}-amount`, amountCustom: `${id}-amount-custom`, currency: `${id}-currency` };

  // An allowance rule has no amount or currency, so the amount is only formatted for spend.
  const label =
    rule.kind === "allowance"
      ? `Alert at ${PERCENT_LIST} of each ${offer.providerName} allowance`
      : `Alert when ${offer.providerName} ${rule.noun === "fees" ? "fees reach" : "spend reaches"} ${
          amountPreset === CUSTOM_CHOICE ? "the amount you enter" : formatMajorAmount(Number(amountPreset), currency)
        } in a billing period`;

  return (
    <form action={formAction} onSubmit={submitWithoutReset(formAction)} aria-label={`Suggested alert for ${offer.providerName}`} className="space-y-4">
      <input type="hidden" name="workspace" value={offer.workspaceSlug} />
      <input type="hidden" name="connectionId" value={offer.connectionId} />
      <ErrorSummary state={state} title="The alert was not added" fieldIds={fieldIds} />

      <div className="flex items-start gap-3">
        <input
          id={`${id}-rule`}
          type="checkbox"
          name={rule.kind}
          checked={checked}
          onChange={(event) => setChecked(event.target.checked)}
          className="mt-0.5 size-4 shrink-0 accent-accent"
        />
        <label htmlFor={`${id}-rule`} className="cursor-pointer font-medium">
          {label}
        </label>
      </div>

      {rule.kind === "spend" ? (
        <div className="grid max-w-xl gap-4 pl-7 sm:grid-cols-2">
          <SelectField
            id={fieldIds.amountPreset}
            name="amountPreset"
            label="Amount"
            error={errors.amountPreset}
            value={amountPreset}
            onChange={setAmountPreset}
            options={[
              ...AMOUNT_PRESETS.map((preset) => ({ value: preset, label: formatMajorAmount(Number(preset), currency) })),
              { value: CUSTOM_CHOICE, label: "Custom amount" },
            ]}
          />
          {rule.currency === null ? (
            <SelectField
              id={fieldIds.currency}
              name="currency"
              label="Currency"
              hint={`Only ${currency} ${rule.noun} are counted.`}
              error={errors.currency}
              value={currency}
              onChange={setCurrency}
              options={rule.currencies.map((code) => ({ value: code, label: code }))}
            />
          ) : null}
          {amountPreset === CUSTOM_CHOICE ? (
            <TextField
              id={fieldIds.amountCustom}
              name="amountCustom"
              label="Custom amount"
              hint={`In ${currency}, as a number such as 12.50.`}
              error={errors.amountCustom}
              value={amountCustom}
              onChange={setAmountCustom}
              inputMode="decimal"
            />
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        <GuardedButton type="submit" unavailable={pending} className={buttonClass("primary")}>
          {pending ? "Adding" : "Add these alerts"}
        </GuardedButton>
        <button type="button" onClick={onSkip} className={buttonClass("raised")}>
          Skip alerts for now
        </button>
      </div>
    </form>
  );
}

function DestinationChoice({ offer, headingId }: { offer: AlertsOfferProps; headingId: string }) {
  const { email } = offer;
  const [choice, setChoice] = useState<"email" | "channel" | null>(email.kind === "ready" ? null : "channel");
  const [channels, setChannels] = useState<ReadonlyArray<{ id: string; name: string }>>([]);
  const id = useId();

  return (
    <div className="mt-3 space-y-4">
      {email.kind === "ready" ? (
        <fieldset aria-labelledby={headingId}>
          <div className="grid gap-2 sm:grid-cols-2">
            {(
              [
                { value: "email", label: "Email me", hint: `As each alert happens, to ${email.address}.` },
                { value: "channel", label: "Post to a channel", hint: "Discord, Slack, or any service that accepts a webhook." },
              ] as const
            ).map((option) => {
              const optionId = `${id}-${option.value}`;
              return (
                <label
                  key={option.value}
                  htmlFor={optionId}
                  className="flex min-h-10 cursor-pointer items-start gap-3 rounded-md border border-line-strong bg-panel-raised px-3 py-2 has-[:checked]:border-accent has-[:checked]:bg-accent-soft"
                >
                  <input
                    id={optionId}
                    type="radio"
                    name="destination"
                    value={option.value}
                    checked={choice === option.value}
                    onChange={() => setChoice(option.value)}
                    aria-describedby={`${optionId}-hint`}
                    className="mt-0.5 size-4 shrink-0 accent-accent"
                  />
                  <span>
                    <span className="block font-medium">{option.label}</span>
                    <span id={`${optionId}-hint`} className="block text-muted">
                      {option.hint}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>
      ) : (
        <EmailUnavailable email={email} />
      )}

      {choice === "email" && email.kind === "ready" ? <EmailTest workspaceSlug={offer.workspaceSlug} address={email.address} /> : null}

      {choice === "channel" ? (
        <>
          <ChannelForm
            workspaceSlug={offer.workspaceSlug}
            ruleOptions={offer.ruleOptions}
            initial={defaultChannelValues()}
            title="Add a channel"
            onAdded={(channel) => setChannels((current) => [...current, channel])}
          />
          {channels.length === 0 ? null : (
            <ul aria-label="Channels added" className="space-y-2">
              {channels.map((channel) => (
                <li key={channel.id} className="flex flex-wrap items-center gap-3">
                  <span className="font-medium">{channel.name}</span>
                  <TestButton workspaceSlug={offer.workspaceSlug} destinationId={channel.id} name={channel.name} />
                </li>
              ))}
            </ul>
          )}
        </>
      ) : null}
    </div>
  );
}

function EmailUnavailable({ email }: { email: Exclude<EmailChoiceView, { kind: "ready" }> }) {
  switch (email.kind) {
    case "off":
      return <p className="text-muted">Email is not set up on this instance, so alerts cannot be emailed. Post them to a channel instead.</p>;
    case "broken":
      return (
        <p className="text-danger">
          Email is set up incorrectly on this instance, so alerts cannot be emailed. Ask whoever runs it to check the email
          settings, and post alerts to a channel meanwhile.
          <ReferenceNote referenceId={email.referenceId} />
        </p>
      );
    case "no_address":
      return <p className="text-muted">Your account has no email address, so alerts cannot be emailed to you. Post them to a channel instead.</p>;
  }
}

function EmailTest({ workspaceSlug, address }: { workspaceSlug: string; address: string }) {
  const [state, formAction, pending] = useActionState<AlertActionResult | null, FormData>(sendAlertEmailTest, null);
  return (
    <form action={formAction} aria-label="Test alert email" className="space-y-2">
      <input type="hidden" name="workspace" value={workspaceSlug} />
      <p className="text-muted">
        Alert emails go to {address} as each alert happens. Send a test to check that they arrive.
      </p>
      <GuardedButton type="submit" unavailable={pending} className={buttonClass("raised")}>
        {pending ? "Sending" : "Send a test email"}
      </GuardedButton>
      <OutcomeAnnouncement outcome={outcomeOf(pending ? null : state, `Test email sent to ${address}.`)} className="text-sm" />
    </form>
  );
}
