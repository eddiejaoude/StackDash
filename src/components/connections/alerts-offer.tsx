"use client";

import Link from "next/link";
import { useActionState, useId, useRef, useState } from "react";

import {
  addConnectAlerts,
  sendAlertEmailTest,
  type ConnectAlertsResult,
  type EmailTestResult,
} from "@/app/w/[workspace]/alerts/actions";
import { ChannelForm, TestButton } from "@/components/alerts/alert-channels";
import { ErrorSummary, SelectField, submitWithoutReset, TextField } from "@/components/alerts/form-controls";
import { FragmentHeading } from "@/components/alerts/fragment-heading";
import { defaultChannelValues, formatMajorAmount, type Option } from "@/components/alerts/labels";
import { GuardedButton } from "@/components/guarded-button";
import { buttonClass } from "@/components/ui/button";
import { LiveRegion, OutcomeAnnouncement, outcomeOf, ReferenceNote } from "@/components/ui/live-region";
import { AMOUNT_PRESETS, CUSTOM_CHOICE, SUGGESTED_PERCENTS } from "@/lib/alerts/rule-schema";
import type { ChannelCounts } from "@/lib/data/notification-destinations";
import type { EmailFrequency } from "@/lib/notifications/model";
import { ALERTS_OFFER_ID } from "@/lib/workspaces/paths";

/*
 * Alerts offered on a connection page once a provider connects (#702, decision B): the rule its
 * adapter declares it can be watched with, ticked, added only when the member confirms it, then
 * "Where should alerts go?" with a test message. Nothing is created without a click (#36).
 *
 * The page offers this until the rule is covered and the workspace has somewhere to send alerts,
 * then sends only `{ done: true }`. What the offer showed stays on screen until the page is left,
 * even once an action here finishes it and the page refreshes: the last props with something left
 * to offer are kept, so a channel's signing secret, which is shown once, and a test's result never
 * disappear the moment they arrive.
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

/**
 * Where the workspace's alerts go, as the page found it. `choose` when nothing reaches the member:
 * no channel, and alert emails never chosen or turned off. Otherwise what was found, said as it is.
 */
export type DestinationView =
  | Readonly<{ kind: "choose"; emailsOff: boolean }>
  | Readonly<{ kind: "found"; emailFrequency: EmailFrequency | null; channels: ChannelCounts }>;

export type OpenOfferProps = Readonly<{
  done: false;
  workspaceSlug: string;
  connectionId: string;
  providerName: string;
  rule: OfferedRuleView;
  /** The existing rule that already covers the offered one, in words, or null. */
  coveredBy: string | null;
  /** The unusual day detection line while it is on; null when it is off for the workspace. */
  unusualDayLine: string | null;
  unusualSettingsHref: string;
  destination: DestinationView;
  email: EmailChoiceView;
  ruleOptions: Option[];
  settingsHref: string;
}>;

/** `done`: the rule is covered and alerts have somewhere to go, so nothing is left to offer. */
export type AlertsOfferProps = Readonly<{ done: true }> | OpenOfferProps;

type Step = "rules" | "destination";

const PERCENT_LIST = new Intl.ListFormat("en-US", { type: "conjunction" }).format(SUGGESTED_PERCENTS.map((percent) => `${percent}%`));

const EMAIL_FOUND: Readonly<Record<EmailFrequency, string>> = {
  immediate: "Your alert emails arrive as each alert happens.",
  daily: "Your alert emails arrive in a daily digest.",
  weekly: "Your alert emails arrive in a weekly digest.",
  off: "Your alert emails are off.",
};

export function AlertsOffer(props: AlertsOfferProps) {
  // The last props with something left to offer: see the file comment.
  const [open, setOpen] = useState(props.done ? null : props);
  if (!props.done && props !== open) setOpen(props);
  return open === null ? null : <Offer offer={open} />;
}

function Offer({ offer }: { offer: OpenOfferProps }) {
  // Read once, on mount, so a channel added here keeps its form, secret, and test on screen.
  const [destination] = useState(offer.destination);
  const [step, setStep] = useState<Step>(offer.rule.kind === "none" || offer.coveredBy !== null ? "destination" : "rules");
  const [added, setAdded] = useState(0);
  // Off until a test email here turns them on, so the line saying so never outlives the setting.
  const [emailsOff, setEmailsOff] = useState(destination.kind === "choose" && destination.emailsOff);
  // Set when the rules part hands over, so the destination heading takes focus as it mounts.
  const focusDestination = useRef(false);
  const destinationHeadingId = useId();

  function moveOn(count: number) {
    setAdded(count);
    focusDestination.current = true;
    setStep("destination");
  }

  return (
    <section aria-labelledby={ALERTS_OFFER_ID} className="mt-6 rounded-xl border border-accent/40 bg-panel">
      <div className="border-b border-line px-6 py-4">
        <FragmentHeading id={ALERTS_OFFER_ID}>Get alerts for {offer.providerName}</FragmentHeading>
        <p className="mt-1 max-w-3xl text-sm text-muted">
          {offer.rule.kind === "none"
            ? `${offer.providerName} reports no allowances or spend, so there is no rule to suggest.`
            : "A suggested alert for this provider. Nothing is turned on until you add it."}
        </p>
      </div>

      <div className="px-6 py-5 text-sm">
        {offer.rule.kind === "none" ? null : offer.coveredBy !== null ? (
          <p>
            <span className="font-medium">Covered by an existing alert rule:</span> {offer.coveredBy}.
          </p>
        ) : step === "rules" ? (
          <RulesForm offer={offer} rule={offer.rule} onAdded={moveOn} onSkip={() => moveOn(0)} />
        ) : added === 0 ? (
          <p>
            No alerts added. You can add them any time on{" "}
            <Link href={offer.settingsHref} className="font-medium text-foreground underline underline-offset-4">
              Alert settings
            </Link>
            .
          </p>
        ) : null}
        <UnusualDayLine line={offer.unusualDayLine} settingsHref={offer.unusualSettingsHref} />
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
          {destination.kind === "found" ? (
            <DestinationFound emailFrequency={destination.emailFrequency} channels={destination.channels} />
          ) : (
            <>
              {emailsOff ? <p className="mt-2 text-muted">Your alert emails are off, and this workspace has no channel.</p> : null}
              <DestinationChoice offer={offer} headingId={destinationHeadingId} emailsOff={emailsOff} onEmailsOn={() => setEmailsOff(false)} />
            </>
          )}
          <p className="mt-4">
            <Link href={offer.settingsHref} className="font-medium text-foreground underline underline-offset-4">
              Change alert settings
            </Link>
          </p>
        </div>
      ) : null}
    </section>
  );
}

/** What the page found: the member's alert emails, and the workspace's channels, said as they are. */
function DestinationFound({ emailFrequency, channels }: { emailFrequency: EmailFrequency | null; channels: ChannelCounts }) {
  const { total, allRules, needsAttention } = channels;
  const one = total === 1;
  const receiving =
    allRules === total
      ? one
        ? "This workspace has a channel, and it receives every alert rule."
        : `This workspace has ${total} channels, and each receives every alert rule.`
      : allRules === 0
        ? one
          ? "This workspace has a channel that receives only the rules chosen for it. Check that it receives the rules you need."
          : `This workspace has ${total} channels that receive only the rules chosen for them. Check that they receive the rules you need.`
        : `This workspace has ${total} channels: ${allRules} ${allRules === 1 ? "receives" : "receive"} every alert rule, and the others only the rules chosen for them.`;
  const attention =
    needsAttention === 0
      ? null
      : one
        ? "It needs attention, and gets nothing until a test message succeeds again."
        : `${needsAttention} of them ${needsAttention === 1 ? "needs" : "need"} attention, and ${needsAttention === 1 ? "gets" : "get"} nothing until a test message succeeds again.`;
  return (
    <div className="mt-2 space-y-1 text-muted">
      {emailFrequency === null ? null : <p>{EMAIL_FOUND[emailFrequency]}</p>}
      {total === 0 ? null : <p>{receiving}</p>}
      {attention === null ? null : <p className="text-danger">{attention}</p>}
    </div>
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
  offer: OpenOfferProps;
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

function DestinationChoice({
  offer,
  headingId,
  emailsOff,
  onEmailsOn,
}: {
  offer: OpenOfferProps;
  headingId: string;
  emailsOff: boolean;
  onEmailsOn: () => void;
}) {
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

      {/* Both stay mounted and only the chosen one shows, so switching back and forth never loses a
          channel's signing secret, shown once, or a test's result. */}
      {email.kind === "ready" ? (
        <div hidden={choice !== "email"}>
          <EmailTest workspaceSlug={offer.workspaceSlug} address={email.address} emailsOff={emailsOff} onEmailsOn={onEmailsOn} />
        </div>
      ) : null}

      <div hidden={choice !== "channel"} className="space-y-4">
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
      </div>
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

/** `emailsOff`: the member turned alert emails off, so the test turns them back on, and says so before and after. */
function EmailTest({
  workspaceSlug,
  address,
  emailsOff,
  onEmailsOn,
}: {
  workspaceSlug: string;
  address: string;
  emailsOff: boolean;
  onEmailsOn: () => void;
}) {
  const [state, formAction, pending] = useActionState<EmailTestResult | null, FormData>(async (previous, formData) => {
    const result = await sendAlertEmailTest(previous, formData);
    if (result.ok && result.turnedOn) onEmailsOn();
    return result;
  }, null);
  const sent =
    state?.ok === true && state.turnedOn
      ? `Test email sent to ${address}. Your alert emails are now on, as each alert happens.`
      : `Test email sent to ${address}.`;
  return (
    <form action={formAction} aria-label="Test alert email" className="space-y-2">
      <input type="hidden" name="workspace" value={workspaceSlug} />
      <p className="text-muted">
        {emailsOff
          ? `Your alert emails are off. Sending a test turns them on, as each alert happens, to ${address}.`
          : `Alert emails go to ${address} as each alert happens. Send a test to check that they arrive.`}
      </p>
      <GuardedButton type="submit" unavailable={pending} className={buttonClass("raised")}>
        {pending ? "Sending" : emailsOff ? "Turn on alert emails and send a test" : "Send a test email"}
      </GuardedButton>
      <OutcomeAnnouncement outcome={outcomeOf(pending ? null : state, sent)} className="text-sm" />
    </form>
  );
}
