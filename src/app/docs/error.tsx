"use client";

import type { ErrorInfo } from "next/error";

import { RouteError } from "@/components/app/error-panel";

/** A docs page failed to render. The boundary sits inside the docs layout, so the site navigation stays. */
export default function DocsError({ error, retry }: Pick<ErrorInfo, "error" | "retry">) {
  return (
    <RouteError
      error={error}
      retry={retry}
      title="This documentation page could not be loaded"
      description="Loading it failed on our side, and nothing was changed. Try again, or open the documentation index to find the page from there."
      alternative={{ href: "/docs", label: "Open the documentation" }}
    />
  );
}
