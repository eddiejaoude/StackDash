"use client";

import type { ErrorInfo } from "next/error";

import { RouteError } from "@/components/app/error-panel";

/**
 * Every page without a closer boundary, so the copy names no page. It sits inside the root layout;
 * a failure in the layout itself reaches global-error.tsx.
 */
export default function RootError({ error, retry }: Pick<ErrorInfo, "error" | "retry">) {
  return (
    <RouteError
      error={error}
      retry={retry}
      title="This page could not be loaded"
      description="Loading it failed on our side, and nothing was changed. Try again, and if the problem continues, go to the home page."
      alternative={{ href: "/", label: "Go to the home page" }}
    />
  );
}
