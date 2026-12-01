"use client";

import Image from "next/image";
import { useId, useState } from "react";

import { inputClass } from "@/components/alerts/form-controls";
import { buttonClass } from "@/components/ui/button";
import { OutcomeAnnouncement, type Outcome } from "@/components/ui/live-region";
import { DialogCloseButton, ModalDialog, useModalDialog } from "@/components/ui/modal-dialog";

const SMALL_BUTTON = buttonClass("raised", "xs");

/*
 * The share dialog for milestone cards and badges (#149) and the yearly card (#151). Everything in
 * it is user-initiated: copying text, downloading the card, and "Share to X" and "Share to
 * LinkedIn", which open the network's prefilled post in a new tab for the person to edit and send.
 * Nothing is posted automatically.
 *
 * A `ModalDialog` like the confirmations in the app: Close takes focus on open, Escape or Close
 * closes it, and focus returns to the button that opened it. Its content mounts on first open
 * only, so the page never loads the badge or card images (or counts them as served) until someone
 * asks to share.
 */

export type ShareDialogProps = Readonly<{
  /** The dialog's heading, for example "Share GitHub stars". */
  title: string;
  /** Visible trigger text; the accessible name adds `subject`. */
  triggerText: string;
  subject: string;
  card: Readonly<{
    src: string;
    alt: string;
    width: number;
    height: number;
    /** Anyone may open it: offer "Copy card URL". */
    publicUrl?: string;
    /** Members only: offer "Download card" with this file name instead. */
    downloadName?: string;
  }>;
  badge?: Readonly<{ src: string; alt: string; markdown: string }>;
  xIntentUrl: string;
  /** The public link a post carries (#255): offers "Copy link" and "Share to LinkedIn". A private card has none. */
  link?: Readonly<{ url: string; linkedInUrl: string }>;
  /** Extra lines under the heading: who can see this, how often it was served. */
  notes: readonly string[];
}>;

export type CopyTarget = "badge Markdown" | "card URL" | "alt text" | "link" | "badge URL" | "public data URL";

export type Copy = (text: string, target: CopyTarget) => Promise<void>;

/** Copies text to the clipboard and says how it went, for one `OutcomeAnnouncement` beside the buttons. */
export function useCopy(): Readonly<{ status: Outcome | null; copy: Copy; clear: () => void }> {
  const [status, setStatus] = useState<Outcome | null>(null);
  async function copy(text: string, target: CopyTarget) {
    try {
      await navigator.clipboard.writeText(text);
      setStatus({ tone: "info", message: `Copied the ${target}.` });
    } catch {
      // The clipboard needs permission and a secure context; the text stays selectable instead.
      setStatus({ tone: "error", message: `Could not copy the ${target}. Select the text in its field and copy it yourself.` });
    }
  }
  return { status, copy, clear: () => setStatus(null) };
}

/**
 * A published badge, its Markdown for a README in a labelled read-only field, and "Copy badge
 * Markdown": the share dialog's badge section and the README badge page (#705) say it one way.
 */
export function BadgeMarkdownField({ id, badge, copy }: { id: string; badge: Readonly<{ src: string; alt: string; markdown: string }>; copy: Copy }) {
  return (
    <>
      {/* Unoptimized: the badge is a live SVG; the optimizer would cache and rasterize it. */}
      <Image src={badge.src} alt={badge.alt} width={160} height={20} unoptimized className="h-5 w-auto" />
      <label htmlFor={id} className="block font-medium">
        Badge Markdown for a README
      </label>
      <textarea id={id} readOnly rows={2} value={badge.markdown} className={`${inputClass} border-line-strong font-mono text-xs`} />
      <button type="button" onClick={() => copy(badge.markdown, "badge Markdown")} className={SMALL_BUTTON}>
        Copy badge Markdown
      </button>
    </>
  );
}

export function ShareDialog({ title, triggerText, subject, card, badge, xIntentUrl, link, notes }: ShareDialogProps) {
  const dialog = useModalDialog();
  const { status, copy, clear } = useCopy();
  const baseId = useId();

  return (
    <>
      <button
        type="button"
        onClick={(event) => {
          clear();
          dialog.open(event.currentTarget);
        }}
        className={SMALL_BUTTON}
      >
        {triggerText}
        <span className="sr-only"> {subject}</span>
      </button>
      <ModalDialog
        dialog={dialog}
        title={title}
        titleAction={<DialogCloseButton className={SMALL_BUTTON}>Close</DialogCloseButton>}
        size="lg"
        content="after-first-open"
      >
        <div className="mt-6 space-y-6 text-sm">
          {notes.length === 0 ? null : (
            <div className="space-y-1 leading-6 text-muted">
              {notes.map((note) => (
                <p key={note}>{note}</p>
              ))}
            </div>
          )}

          {badge === undefined ? null : (
            <section aria-labelledby={`${baseId}-badge`} className="space-y-3">
              <h3 id={`${baseId}-badge`} className="font-semibold">
                Badge
              </h3>
              <BadgeMarkdownField id={`${baseId}-markdown`} badge={badge} copy={copy} />
            </section>
          )}

          <section aria-labelledby={`${baseId}-card`} className="space-y-3">
            <h3 id={`${baseId}-card`} className="font-semibold">
              Card
            </h3>
            {/* Unoptimized: the card is rendered live at its final size already. */}
            <Image
              src={card.src}
              alt={card.alt}
              width={card.width}
              height={card.height}
              unoptimized
              className="h-auto w-full rounded-lg border border-line"
            />
            {card.publicUrl === undefined ? null : (
              <>
                <label htmlFor={`${baseId}-url`} className="block font-medium">
                  Card URL
                </label>
                <input id={`${baseId}-url`} readOnly value={card.publicUrl} className={`${inputClass} border-line-strong`} />
                <button type="button" onClick={() => copy(card.publicUrl ?? "", "card URL")} className={SMALL_BUTTON}>
                  Copy card URL
                </button>
              </>
            )}
            <label htmlFor={`${baseId}-alt`} className="block font-medium">
              Alt text for the card
            </label>
            <textarea
              id={`${baseId}-alt`}
              readOnly
              rows={3}
              value={card.alt}
              className={`${inputClass} border-line-strong`}
            />
            <div className="flex flex-wrap gap-3">
              <button type="button" onClick={() => copy(card.alt, "alt text")} className={SMALL_BUTTON}>
                Copy alt text
              </button>
              {card.downloadName === undefined ? null : (
                <a href={card.src} download={card.downloadName} className={SMALL_BUTTON}>
                  Download card
                </a>
              )}
            </div>
          </section>

          <div className="space-y-3 border-t border-line pt-4">
            {link === undefined ? null : (
              <>
                <label htmlFor={`${baseId}-link`} className="block font-medium">
                  Link for a post
                </label>
                <input id={`${baseId}-link`} readOnly value={link.url} className={`${inputClass} border-line-strong`} />
              </>
            )}
            <div className="flex flex-wrap items-center gap-3">
              {link === undefined ? null : (
                <button type="button" onClick={() => copy(link.url, "link")} className={SMALL_BUTTON}>
                  Copy link
                </button>
              )}
              <a href={xIntentUrl} target="_blank" rel="noopener noreferrer" className={SMALL_BUTTON}>
                Share to X<span className="sr-only"> (opens in a new tab)</span>
              </a>
              {link === undefined ? null : (
                <a href={link.linkedInUrl} target="_blank" rel="noopener noreferrer" className={SMALL_BUTTON}>
                  Share to LinkedIn<span className="sr-only"> (opens in a new tab)</span>
                </a>
              )}
              <OutcomeAnnouncement outcome={status} />
            </div>
          </div>
        </div>
      </ModalDialog>
    </>
  );
}
