"use client";

import { startTransition, useActionState, useEffect, useId, useRef, useState, type ReactNode } from "react";

import { GuardedButton } from "@/components/guarded-button";
import { buttonClass } from "@/components/ui/button";
import { OutcomeAnnouncement, outcomeOf } from "@/components/ui/live-region";
import {
  DialogActions,
  DialogCloseButton,
  ModalDialog,
  useModalDialog,
  type ModalDialogHandle,
} from "@/components/ui/modal-dialog";
import { HANDLE_MAX, HANDLE_MIN, handleSchema } from "@/lib/workspaces/handles";
import { HANDLE_CHANGE_PARAM, type HandleChange } from "@/lib/workspaces/paths";

import { removeWorkspaceHandle, setWorkspaceHandle, type WorkspaceHandleResult } from "./actions";

/**
 * Where the workspace answers: the app at `/w/<address>/`, public project pages at `/@<address>/`.
 * The address is the handle while there is one, the workspace ID otherwise (#703).
 */
export function HandleAddresses({ address, hasHandle }: { address: string; hasHandle: boolean }) {
  return (
    <>
      {hasHandle ? null : "No handle yet. "}
      This workspace opens at <span className="font-mono break-words">/w/{address}/</span> and its public project pages
      at <span className="font-mono break-words">/@{address}/</span>.
      {hasHandle ? " Addresses with the workspace ID lead there too." : null}
    </>
  );
}

/** What Settings says on arrival after a handle change, or null when the page shows no such change. */
function arrivalMessage(arrival: HandleChange | null, currentHandle: string | null, workspaceSlug: string): string | null {
  // A reloaded or shared URL can name a change the page no longer shows; it says nothing then.
  if (arrival === "saved" && currentHandle !== null) {
    return `Saved. This workspace now opens at /w/${currentHandle}/ and its public project pages at /@${currentHandle}/.`;
  }
  if (arrival === "removed" && currentHandle === null) {
    return `Removed the handle. This workspace opens at /w/${workspaceSlug}/ and its public project pages at /@${workspaceSlug}/ again.`;
  }
  return null;
}

/**
 * Claims, changes, or removes the workspace's handle, for owners and admins. Controlled, so a
 * refused handle stays in the field to be corrected; the rules are checked by the server, not by
 * `pattern` or `maxLength`, so the field error explains the rule.
 *
 * Changing or removing a handle frees the old one at once for any workspace and breaks every public
 * link that uses it, so both ask first in a `ModalDialog`, as the app's other irreversible
 * actions do. A first claim needs no confirmation, and neither does a value the rules refuse: it
 * goes straight to the server, which explains the rule beside the field. One status region serves
 * both forms, because the remove button unmounts once the handle is gone.
 *
 * A saved or removed handle moves the workspace to a new address, so the action ends on Settings
 * there and this form mounts afresh with `arrival` saying what changed. It starts in the field, as
 * the user left it, and the field's description carries the result, because a status region that
 * mounts with its text is not announced by every screen reader. The form then drops the change from
 * the address, so a reload or a copied link opens Settings plainly, without the message or the focus.
 */
export function WorkspaceHandleForm({
  workspaceSlug,
  currentHandle,
  arrival,
}: {
  workspaceSlug: string;
  currentHandle: string | null;
  arrival: HandleChange | null;
}) {
  const arrived = arrivalMessage(arrival, currentHandle, workspaceSlug);
  const [handle, setHandle] = useState(currentHandle ?? "");
  const [last, setLast] = useState<WorkspaceHandleResult | null>(arrived === null ? null : { ok: true, message: arrived });
  // True until the first action here, while the status still shows the arrival message.
  const [showingArrival, setShowingArrival] = useState(arrived !== null);
  const formRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const removeRef = useRef<HTMLButtonElement>(null);
  const changeDialog = useModalDialog();
  const removeDialog = useModalDialog();
  // Set by the change dialog's confirm button, so the submit it starts is not intercepted again.
  const confirmedRef = useRef(false);
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  const outcomeId = useId();

  useEffect(() => {
    if (arrived !== null) inputRef.current?.focus();
    if (arrival === null) return;
    // Next keeps its router in step with replaceState, and nothing is fetched again.
    const url = new URL(window.location.href);
    url.searchParams.delete(HANDLE_CHANGE_PARAM);
    window.history.replaceState(null, "", url);
  }, [arrival, arrived]);

  const [, saveAction, saving] = useActionState<WorkspaceHandleResult | null, FormData>(async (previous, formData) => {
    setShowingArrival(false);
    // A saved handle redirects to Settings at the new address, so only a refusal or an unchanged
    // handle comes back here.
    const result = await setWorkspaceHandle(previous, formData);
    setLast(result);
    if (!result.ok) {
      if (result.fieldErrors?.handle !== undefined) inputRef.current?.focus();
      return result;
    }
    // Show the handle as stored: trimmed and lowercased.
    const parsed = handleSchema.safeParse(formData.get("handle"));
    if (parsed.success) setHandle(parsed.data);
    return result;
  }, null);
  const [, removeAction, removing] = useActionState<WorkspaceHandleResult | null, FormData>(async (previous, formData) => {
    setShowingArrival(false);
    // A removed handle redirects like a saved one; "no handle" and failures come back here.
    const result = await removeWorkspaceHandle(previous, formData);
    setLast(result);
    if (result.ok) {
      setHandle("");
      // The remove button is about to unmount; keep focus in the section.
      inputRef.current?.focus();
    } else {
      removeRef.current?.focus();
    }
    return result;
  }, null);

  const pending = saving || removing;
  const fieldError = last !== null && !last.ok ? last.fieldErrors?.handle : undefined;
  // The handle a save would store, when the rules accept it; null for a value the server refuses.
  const parsed = handleSchema.safeParse(handle);
  const nextHandle = parsed.success ? parsed.data : null;
  const describedBy = [hintId, fieldError === undefined ? null : errorId, showingArrival ? outcomeId : null]
    .filter((id) => id !== null)
    .join(" ");

  return (
    <div className="px-6 py-5">
      <p className="text-sm">
        <HandleAddresses address={currentHandle ?? workspaceSlug} hasHandle={currentHandle !== null} />
      </p>
      <form
        ref={formRef}
        action={saveAction}
        noValidate
        className="mt-4"
        onSubmit={(event) => {
          if (confirmedRef.current) {
            confirmedRef.current = false;
            return;
          }
          if (currentHandle !== null && nextHandle !== null && nextHandle !== currentHandle) {
            event.preventDefault();
            changeDialog.open(saveRef.current);
          }
        }}
      >
        <input type="hidden" name="workspace" value={workspaceSlug} />
        <label htmlFor={inputId} className="block text-sm font-medium">
          Handle
        </label>
        <p id={hintId} className="mt-1 text-sm text-muted">
          {HANDLE_MIN} to {HANDLE_MAX} characters: lowercase letters, numbers, and single hyphens between words. Changing
          or removing it frees the old handle for any workspace. Members&apos; links to the app that use it lead to the new
          address; public links that use it stop working.
        </p>
        <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-start">
          <div className="min-w-0 flex-1">
            <input
              ref={inputRef}
              id={inputId}
              name="handle"
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={handle}
              onChange={(event) => setHandle(event.target.value)}
              aria-invalid={fieldError === undefined ? undefined : true}
              aria-describedby={describedBy}
              className={`block min-h-10 w-full rounded-md border bg-panel-raised px-3 py-2 font-mono text-sm text-foreground ${
                fieldError === undefined ? "border-line-strong" : "border-danger"
              }`}
            />
            {fieldError === undefined ? null : (
              <p id={errorId} className="mt-2 text-sm text-danger">
                <span className="font-medium">Error: </span>
                {fieldError}
              </p>
            )}
          </div>
          <GuardedButton
            ref={saveRef}
            type="submit"
            unavailable={pending}
            className={`shrink-0 ${buttonClass("primary")}`}
          >
            {saving ? "Saving" : "Save handle"}
          </GuardedButton>
        </div>
      </form>
      {currentHandle === null ? null : (
        <>
          <GuardedButton
            ref={removeRef}
            type="button"
            unavailable={pending}
            onClick={(event) => removeDialog.open(event.currentTarget)}
            className={`mt-3 ${buttonClass("secondary")}`}
          >
            {removing ? "Removing" : "Remove handle"}
          </GuardedButton>
          <ConfirmHandleDialog
            dialog={changeDialog}
            title={`Change the handle to ${nextHandle ?? ""}?`}
            confirmLabel="Change handle"
            onConfirm={() => {
              confirmedRef.current = true;
              formRef.current?.requestSubmit();
            }}
          >
            <ReleaseWarning handle={currentHandle} />
            This workspace will open at <span className="font-mono break-words">/w/{nextHandle}/</span> and its public
            project pages at <span className="font-mono break-words">/@{nextHandle}/</span> instead.
          </ConfirmHandleDialog>
          <ConfirmHandleDialog
            dialog={removeDialog}
            title={`Remove the handle ${currentHandle}?`}
            confirmLabel="Remove handle"
            onConfirm={() => {
              const formData = new FormData();
              formData.set("workspace", workspaceSlug);
              startTransition(() => removeAction(formData));
            }}
          >
            <ReleaseWarning handle={currentHandle} />
            This workspace and its public project pages go back to the workspace ID address,{" "}
            <span className="font-mono break-words">/w/{workspaceSlug}/</span> and{" "}
            <span className="font-mono break-words">/@{workspaceSlug}/</span>.
          </ConfirmHandleDialog>
        </>
      )}

      {/* Always mounted so screen readers announce changes to it. */}
      <div id={outcomeId}>
        <OutcomeAnnouncement
          outcome={outcomeOf(pending ? null : last, last !== null && last.ok ? last.message : null)}
          className="mt-3 text-sm"
        />
      </div>
    </div>
  );
}

function ReleaseWarning({ handle }: { handle: string }) {
  return (
    <>
      Public links that use <span className="font-mono break-words">/@{handle}/</span> stop working at once, and any
      workspace can claim {handle}. Members&apos; links to <span className="font-mono break-words">/w/{handle}/</span> lead
      to the new address.{" "}
    </>
  );
}

/**
 * Cancel takes focus when it opens, so Enter right after opening never confirms, and returns focus
 * to the button that opened it. Confirming closes the dialog and then hands the work to
 * `onConfirm`, whose result the section's status region announces.
 */
function ConfirmHandleDialog({
  dialog,
  title,
  confirmLabel,
  onConfirm,
  children,
}: {
  dialog: ModalDialogHandle;
  title: string;
  confirmLabel: string;
  onConfirm: () => void;
  children: ReactNode;
}) {
  return (
    <ModalDialog
      dialog={dialog}
      title={title}
      description={children}
      onClose={({ reason }) => {
        if (reason === "completed") onConfirm();
      }}
    >
      <DialogActions>
        <DialogCloseButton />
        <button type="button" onClick={() => dialog.close("completed")} className={buttonClass("danger")}>
          {confirmLabel}
        </button>
      </DialogActions>
    </ModalDialog>
  );
}
