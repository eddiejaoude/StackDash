"use client";

import type { ErrorInfo } from "next/error";

import { RouteError } from "@/components/app/error-panel";

/**
 * The account page failed a read. The page renders its own header, so this replaces the header
 * too and offers the workspace instead. `/account/messages` and `/account/deleted` have their own.
 */
export default function AccountError({ error, retry }: Pick<ErrorInfo, "error" | "retry">) {
  return (
    <RouteError
      error={error}
      retry={retry}
      title="Your account could not be loaded"
      description="StackDash could not read your account details, and nothing was changed. Try again, and if the problem continues, open your workspace and come back to this page later."
      alternative={{ href: "/app", label: "Open your workspace" }}
    />
  );
}
