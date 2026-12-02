"use client";

import type { ErrorInfo } from "next/error";

import { RouteError } from "@/components/app/error-panel";

/** The sign-in page checks the session first, so a failed Auth read lands here, not on the form. */
export default function SignInError({ error, retry }: Pick<ErrorInfo, "error" | "retry">) {
  return (
    <RouteError
      error={error}
      retry={retry}
      title="The sign-in page could not be loaded"
      description="StackDash could not check whether you are already signed in, and nothing was changed. Try again in a moment, or go to the home page."
      alternative={{ href: "/", label: "Go to the home page" }}
    />
  );
}
