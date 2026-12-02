"use client";

import type { ErrorInfo } from "next/error";

import { RouteError } from "@/components/app/error-panel";

/**
 * The signed-in entry point could not read the workspaces it opens. The way out is the home page:
 * every signed-in page after this one reads the same memberships.
 */
export default function AppEntryError({ error, retry }: Pick<ErrorInfo, "error" | "retry">) {
  return (
    <RouteError
      error={error}
      retry={retry}
      title="Your workspace could not be opened"
      description="StackDash could not read your workspaces, and nothing was changed. Try again in a moment, and if the problem continues, go to the home page."
      alternative={{ href: "/", label: "Go to the home page" }}
    />
  );
}
