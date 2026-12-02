import type { Metadata } from "next";

import { LegalCode, LegalDocument, LegalLink, LegalSection } from "@/components/legal/legal-document";
import { listDocs } from "@/lib/docs";
import { emailEnv, isComingSoon, launchListEnv, onVercel, RESEND_API_URL } from "@/lib/env";
import { PRIVACY_UPDATED, requireOperator } from "@/lib/legal";
import { privacyLink, site } from "@/lib/site";
import { socialMetadata } from "@/lib/site-metadata";

/*
 * The privacy policy (#339). Every statement about data describes what the code does; the pull
 * request that changes this text lists the code path behind each one, and so must the next. The
 * operator comes from server configuration (`operatorEnv`), and an instance without one answers 404.
 * The processors follow this instance's own configuration too: Vercel and its Web Analytics only on
 * Vercel (`onVercel`, the same check that renders `WebAnalytics` in the root documents), and
 * Resend where alert email goes to Resend's own API (`emailEnv`) or where this instance keeps a
 * launch list there (`launchListEnv`, #683), so a self-hosted copy never lists a service it does
 * not use.
 *
 * The launch list statements follow joinLaunchList in src/app/actions.ts: an address is created
 * as a contact in the segment only when Resend has none; an address Resend already has only joins
 * the segment, its contact (and so its unsubscribe status) never written. They stay while the list
 * is configured, after launch too, because the addresses stay in Resend until the list is deleted.
 * While signups are taken, each one bumps bump_public_rate_limit under a keyed hash of its IP
 * address (allowedByRateLimit in actions.ts), a row the daily retention job deletes after a day.
 *
 * The support chat statements (#680) follow its migrations and src/lib/support: a conversation
 * belongs to its user and no workspace, and only they and super admins read it
 * (20261128120100_support_chat.sql). What a conversation stores: the messages, their subject, and
 * the page, workspace name, and role taken when it starts (support_start_thread, supportFromPage
 * in from-page.ts), images with their file name, type, and size in a private bucket shown through
 * signed links (20261128120200_support_attachments.sql, ATTACHMENT_URL_TTL_SECONDS in limits.ts),
 * and the address each support email went to (support_message_deliveries). Presence is never
 * stored: notify.ts asks it (presence.ts) to email only the side that is not online, through the
 * alert email client, so the email statements follow `emailEnv` as alert email does. Retention:
 * until the account is deleted (deleteUserAccount in src/lib/data/account.ts removes the images
 * first, and the auth user's cascade the rest); unsent images after ATTACHMENT_SWEEP_AGE_HOURS and
 * the hashed rate limit keys (rate-limit.ts) after a day, both by the daily retention job.
 *
 * Prerendered: the text, the operator, the processors, and the provider list from docs/ are all
 * known at build time. 'navigation' makes the build fail if the page ever needs request-time
 * rendering (node_modules/next/dist/docs/01-app/02-guides/keeping-pages-static.md).
 */
export const ensureStatic = "navigation";

const description = `What ${site.name} collects, why, where it is kept, who processes it, and how to delete it.`;

export function generateMetadata(): Metadata {
  requireOperator();
  return {
    title: "Privacy policy",
    description,
    ...socialMetadata({ title: "Privacy policy", description, path: privacyLink.href }),
  };
}

// What the request and server logs hold, wherever the app is hosted.
const LOGS = "Our logs record what happened and a reference id, with tokens, keys, and other secrets masked.";

// Who receives alert, digest, and support chat email: Resend by name when the client posts to its
// own API, otherwise whichever server STACKDASH_RESEND_API_URL names, which this page cannot name.
function emailProcessor(): "resend" | "other" | null {
  const email = emailEnv();
  if (email === null) return null;
  return email.apiUrl === RESEND_API_URL ? "resend" : "other";
}

export default function PrivacyPage() {
  const operator = requireOperator();
  const email = emailProcessor();
  // The launch list (#683) lives in Resend whatever alert email uses, for as long as it is
  // configured: the form takes addresses only while the coming soon page is on.
  const launchList = launchListEnv() !== null;
  const collecting = isComingSoon();
  const providers = listDocs().filter((doc) => doc.group === "providers");
  const contact = <LegalLink href={`mailto:${operator.email}`}>{operator.email}</LegalLink>;

  return (
    <LegalDocument
      title="Privacy policy"
      updated={PRIVACY_UPDATED}
      intro={
        <>
          {operator.name} runs {site.name} at this address and is responsible for the personal data it holds. This
          policy says what {site.name} collects, why, where it is kept, who processes it for us, and how to have it
          deleted. {site.name} is open source and anyone can run their own copy: this policy covers only this one.
          Questions and requests go to {contact}.
        </>
      }
    >
      <LegalSection id="sign-in" title="What we collect when you sign in">
        <p>
          You sign in with GitHub. {site.name} asks GitHub for the <LegalCode>read:user</LegalCode> and{" "}
          <LegalCode>user:email</LegalCode> permissions: read access to your profile and to your email addresses.
          Signing in gives {site.name} no access to your repositories.
        </p>
        <ul>
          <li>
            Your account holds your email address and the GitHub details GitHub returns at each sign-in: your GitHub
            user id, username, display name, and avatar address.
          </li>
          <li>
            {site.name} creates a profile with your display name and a personal workspace for you, and remembers the
            workspace you last opened.
          </li>
          <li>
            While {site.name} is invite only, your email address is checked against the list of invited email
            addresses before your account is created. An address that is not on the list gets no account. Your address
            stays on the list until we remove it or you delete your account. Coming back after deleting your account
            needs a new invite.
          </li>
          <li>
            Supabase Auth keeps a record of each session you are signed in on, with the IP address and browser details
            of the most recent request that signed you in or renewed the session. That request comes from your browser
            or from the server that runs {site.name} on your behalf, so the record holds the address and details of
            one or the other. Signing out deletes the record of that session.
          </li>
          <li>
            Supabase Auth also keeps a log of sign-in events, such as signing up, signing in, renewing a session,
            signing out, and deleting an account. Each entry names your email address.
          </li>
          <li>Your avatar image loads from GitHub, so GitHub sees that your browser asked for it.</li>
        </ul>
      </LegalSection>

      <LegalSection id="connected-services" title="What we collect from the services you connect">
        <p>
          When you connect a service, {site.name} keeps the access token or key the service gives it. Tokens are
          encrypted on the server with AES-256-GCM before they are stored, are never sent to your browser, and are
          never written to logs. Disconnecting a service deletes its token.
        </p>
        <p>
          {site.name} then reads the service on a schedule and stores daily usage and spend figures and timeline
          events in your workspace. What it reads from each service, and the permissions it asks for, is on that
          service&apos;s page:
        </p>
        <ul>
          {providers.map((doc) => (
            <li key={doc.href}>
              <LegalLink href={doc.href}>{doc.title}</LegalLink>
            </li>
          ))}
        </ul>
        <p>
          Some services can only grant access that includes personal data about your own customers or users, such as
          Stripe and Polar customer records and Supabase auth logs. {site.name} drops that data as soon as it reads a
          response and keeps only amounts, currencies, counts, dates, statuses, and the service&apos;s own ids. It
          never stores your customers&apos; names, email addresses, postal addresses, or card details.
        </p>
      </LegalSection>

      <LegalSection id="alerts" title="Alerts, email, and API keys">
        <ul>
          <li>
            Alert and digest emails go to the email address on your account, when you are an owner or admin of the
            workspace and your alert email setting is on. Every email carries a link that turns them off.
          </li>
          <li>
            Owners and admins can send alerts to Slack, Discord, or a webhook. The address of each channel is stored
            encrypted, and alert messages about the workspace are posted to it.
          </li>
          <li>
            Owners and admins can create API keys for the REST API and the MCP server. {site.name} stores only a hash
            of each key. The key itself is shown once, when it is created.
          </li>
        </ul>
      </LegalSection>

      <LegalSection id="support" title="Support chat">
        <p>
          You can write to us from the support chat in {site.name}. A conversation belongs to you, not to a
          workspace: only you and the people who answer support for us can read it, and nobody else in your
          workspaces sees it.
        </p>
        <ul>
          <li>
            Each conversation keeps what you write and what we write back, with the time of each message. The first
            line of your first message becomes the conversation&apos;s subject.
          </li>
          <li>
            When you start a conversation, {site.name} records the address of the page you were on, without anything
            after a <LegalCode>?</LegalCode> or <LegalCode>#</LegalCode>, and, from a workspace page, the
            workspace&apos;s name and your role in it. These stay as they were when the conversation started, even if
            the workspace is later renamed or deleted.
          </li>
          <li>
            Images you attach are kept in private storage with their file name, type, and size, and are shown through
            links that stop working after 10 minutes. An image you attach and never send is deleted by the daily
            cleanup once it is 24 hours old.
          </li>
          <li>
            {site.name} keeps whether each conversation is open, answered, or closed, and when you last read it.
          </li>
          <li>
            While you have a signed-in page of {site.name} open, the people who answer support can see that you are
            online. This is not stored.
          </li>
          <li>
            To limit how many messages and images come from one account or network, each one is counted under a keyed
            hash of your account id and of your IP address, never the address itself, and the counts are deleted after
            one day.
          </li>
        </ul>
        {email !== null && (
          <p>
            When you write, each person who answers support and is not online gets an email with your message, your
            name and email address, how many images you attached, and the page, workspace, and role recorded when the
            conversation started. When we reply and you are not online, the reply is emailed to the address on your
            account. Images are never attached to these emails.{" "}
            {email === "resend" ? "Resend, our email provider, sends them" : "Our email service sends them"}, and{" "}
            {site.name} records the address each one went to, so the next email about the same conversation joins the
            same email thread.
          </p>
        )}
        <p>
          Conversations, their messages and images
          {email !== null && ", and the record of the emails sent about them,"} are kept until you delete your
          account, and deleting it removes them, the images first. If an image cannot be deleted at that moment, the
          daily cleanup deletes it within two days.
          {email !== null &&
            " Emails already sent are not removed: they stay in the inboxes they reached, and with the email service for the period its service sets."}{" "}
          To have a conversation deleted without deleting your account, email {contact}.
        </p>
      </LegalSection>

      {launchList && (
        <LegalSection id="launch-list" title="The launch list">
          <p>
            {collecting
              ? `Until ${site.name} launches, the home page takes email addresses for a launch list.`
              : `Before ${site.name} launched, the home page took email addresses for a launch list.`}{" "}
            An address entered there is kept as a contact with Resend, our email provider, and used only for the
            launch email and occasional progress updates. Every email has an unsubscribe link. Entering an address
            that is already on the list never changes it, so an address that unsubscribed is not signed back up. To
            have your address removed from the list, email {contact}.
            {collecting &&
              " To limit how many signups come from one network, each signup stores a keyed hash of the IP address it came from for that minute, never the address itself, and the hash is deleted after one day."}
          </p>
        </LegalSection>
      )}

      <LegalSection id="public" title="What becomes public">
        <p>
          Nothing in a workspace is public until an owner or admin publishes it. Publishing a metric for a project
          makes its value readable by anyone as a badge, a card, JSON, or a public project page, and a project page
          address shows the workspace handle. Spend, budgets, and alert thresholds cannot be published. Unpublishing
          a metric or turning a page off removes it from public view.
        </p>
        <ul>
          <li>
            To limit how often one visitor can load public pages and images, {site.name} stores a keyed hash of the
            visitor&apos;s IP address for each minute, never the address itself, and deletes it after one day.
          </li>
          <li>
            {site.name} counts how many times each published badge or card image was served each day, without
            recording who asked for it.
          </li>
        </ul>
      </LegalSection>

      <LegalSection id="cookies" title="Cookies">
        <p>
          {site.name} uses cookies only to sign you in and keep you signed in. Supabase Auth sets them, and their
          names start with <LegalCode>sb-</LegalCode>: your session, and while sign-in is in progress, a code that
          proves the sign-in started in your browser. Signing out or deleting your account removes them. The home
          page, the docs, these legal pages, and public project pages, badges, and cards set no cookies.
        </p>
        {onVercel() ? (
          <p>
            {site.name} counts page views with Vercel Web Analytics, which sets no cookies. For each page you open, it
            records the page address without anything after a <LegalCode>?</LegalCode> or <LegalCode>#</LegalCode>,
            so the address of a page inside a workspace includes the workspace handle. With it, Vercel records your
            country, region, and city, which it works out from your IP address, and your browser, operating system,
            and type of device. When you arrive from another site, it also records the address of the page that linked
            you here, as much of it as your browser reports. Vercel tells one visitor from another by a hash of the
            request and discards that hash after 24 hours. {site.name} runs no advertising or other tracking scripts,
            and serves its fonts itself, so your browser sends no requests to a font service.
          </p>
        ) : (
          <p>
            {site.name} runs no analytics, advertising, or tracking scripts, and serves its fonts itself, so your
            browser sends no requests to a font service.
          </p>
        )}
      </LegalSection>

      <LegalSection id="processors" title="Who processes data for us">
        <p>These services run parts of {site.name} and process data on our behalf, each under its own terms:</p>
        <ul>
          <li>
            <strong>Supabase</strong>: the database and file storage that hold everything above, sign-in, and live
            updates in the app.
          </li>
          {onVercel() ? (
            <>
              <li>
                <strong>Vercel</strong>: hosts the app and keeps its request and server logs. {LOGS}
              </li>
              <li>
                <strong>Vercel Web Analytics</strong>: counts page views, as the cookies section above describes.
              </li>
            </>
          ) : (
            <li>
              <strong>Hosting</strong>: the servers that run the app keep its request and server logs. {LOGS}
            </li>
          )}
          <li>
            <strong>GitHub</strong>: confirms who you are when you sign in, and serves your avatar.
          </li>
          {email === "resend" && (
            <li>
              <strong>Resend</strong>: sends alert, digest, and support chat emails, so it receives your email address
              and the message.{launchList && " It also keeps the launch list, as the launch list section above says."}
            </li>
          )}
          {email !== "resend" && launchList && (
            <li>
              <strong>Resend</strong>: keeps the launch list, as the launch list section above says.
            </li>
          )}
          {email === "other" && (
            <li>
              <strong>Email</strong>: the service that sends alert, digest, and support chat emails receives your
              email address and the message.
            </li>
          )}
        </ul>
        <p>
          The services you connect are yours, not our processors: {site.name} reads from them with the access you
          grant, and you can remove that access at any time.
        </p>
      </LegalSection>

      <LegalSection id="retention" title="How long we keep it">
        <ul>
          <li>Daily usage and spend figures and timeline events: 13 months.</li>
          <li>Records of finished syncs and of sent digests: 30 days.</li>
          <li>Counts of served badge and card images: 13 months.</li>
          {onVercel() && <li>Page view counts: Vercel keeps them for the period its service sets.</li>}
          <li>Hashed visitor addresses and account ids for rate limits: one day.</li>
          <li>A support chat image you attached and never sent: 24 hours, then the next daily cleanup deletes it.</li>
          <li>A connect attempt you did not finish: until it expires, then the next daily cleanup deletes it.</li>
          <li>Triggered alerts: for as long as the alert rule that raised them exists.</li>
          <li>Your account, workspaces, connections, and settings: until you delete them.</li>
          <li>Your support chat conversations, their messages, and their images: until you delete your account.</li>
          <li>The record of a signed-in session: until you sign out of it or delete your account.</li>
          <li>Your email address on the invite list: until we remove it or you delete your account.</li>
          {launchList && (
            <li>
              Your email address on the launch list: until we remove it. Unsubscribing stops the emails and keeps the
              address, marked as unsubscribed, so it cannot be signed up again.
            </li>
          )}
          <li>
            The log of sign-in events: Supabase keeps it in its own logs for the period its service sets. Any copy in
            the database stays until we delete it: nothing in {site.name} deletes it, and deleting your account does
            not.
          </li>
          {email !== null && (
            <li>
              Alert, digest, and support chat emails already sent: the email service keeps its record of them for the
              period its service sets. Deleting your account does not remove them.
            </li>
          )}
        </ul>
      </LegalSection>

      <LegalSection id="delete" title="Deleting your account">
        <p>
          You can delete your account at any time on the <LegalLink href="/account">account page</LegalLink>. Deleting
          it removes your sign-in, every signed-in session, your profile, your email address on the invite list, your
          support chat conversations with their messages and images, the metrics you published, and every workspace
          only you belong to, with its connections, tokens, and history.
          Before deleting a connection, {site.name} asks the service to revoke its access where the service allows
          that, and then lists any service where you need to remove the access yourself. If you are the only owner
          of a workspace other people belong to, transfer ownership or delete that workspace first.
        </p>
        <p>
          The log of sign-in events names your email address, and deleting your account does not remove it: Supabase
          keeps it in its own logs for the period its service sets, and any copy in our database stays until we delete
          it. To have a copy removed from our database, email {contact}.
          {email !== null && (
            <>
              {" "}
              The service that sends alert, digest, and support chat emails also keeps its own record of the emails it
              already sent you, as the list above says.
            </>
          )}
        </p>
      </LegalSection>

      <LegalSection id="requests" title="Your requests">
        <p>
          To ask what data we hold about you, for a copy of it, or for it to be corrected or deleted, email {contact}.
          We answer from that address.
        </p>
      </LegalSection>

      <LegalSection id="changes" title="Changes to this policy">
        <p>
          When this policy changes, the date at the top changes with it. The current version is always at this
          address.
        </p>
      </LegalSection>
    </LegalDocument>
  );
}
