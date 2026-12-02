"use client";

import type { ErrorInfo } from "next/error";

import { RouteError } from "@/components/app/error-panel";

/** The support conversations failed to read. Its own copy, so it does not say the account failed. */
export default function MessagesError({ error, retry }: Pick<ErrorInfo, "error" | "retry">) {
  return (
    <RouteError
      error={error}
      retry={retry}
      title="Your messages could not be loaded"
      description="StackDash could not read your support conversations, and nothing was sent or changed. Try again, and if the problem continues, open your workspace and come back to this page later."
      alternative={{ href: "/app", label: "Open your workspace" }}
    />
  );
}
