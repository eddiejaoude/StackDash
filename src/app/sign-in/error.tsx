"use client";

import type { ErrorInfo } from "next/error";

import { RouteError } from "@/components/app/error-panel";

/**
 * The sign-in page failed in an unexpected way. Not a failed Auth read: `getCurrentUser` treats a
 * rejected or unreachable Auth read as signed out, and the page shows the form. So the copy names
 * no cause.
 */
export default function SignInError({ error, retry }: Pick<ErrorInfo, "error" | "retry">) {
  return (
    <RouteError
      error={error}
      retry={retry}
      title="The sign-in page could not be loaded"
      description="Loading it failed on our side, and nothing was changed. Try again in a moment, or go to the home page."
      alternative={{ href: "/", label: "Go to the home page" }}
    />
  );
}
