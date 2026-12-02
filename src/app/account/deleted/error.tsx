"use client";

import type { ErrorInfo } from "next/error";

import { RouteError } from "@/components/app/error-panel";

/**
 * The page shown after account deletion failed to render. The account and the session are already
 * gone, so the account boundary's copy ("nothing was changed", "Open your workspace") would be
 * wrong here: this says what did happen and offers the home page.
 */
export default function AccountDeletedError({ error, retry }: Pick<ErrorInfo, "error" | "retry">) {
  return (
    <RouteError
      error={error}
      retry={retry}
      title="This page could not be loaded"
      description="Your account is deleted and you are signed out. The list of providers to revoke by hand could not be shown. Try again, or go to the home page."
      alternative={{ href: "/", label: "Go to the home page" }}
    />
  );
}
