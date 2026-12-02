"use client";

import { usePathname } from "next/navigation";
import type { ErrorInfo } from "next/error";

import { RouteError } from "@/components/app/error-panel";
import { docsLink } from "@/lib/site";

/**
 * A docs page failed to render. The boundary sits inside the docs layout, so the site navigation
 * stays. It covers the docs index too, and there the way out cannot be the page that just failed,
 * so the index offers the home page instead.
 */
export default function DocsError({ error, retry }: Pick<ErrorInfo, "error" | "retry">) {
  const onIndex = usePathname() === docsLink.href;
  return (
    <RouteError
      error={error}
      retry={retry}
      {...(onIndex
        ? {
            title: "The docs page could not be loaded",
            description: "Loading it failed on our side, and nothing was changed. Try again, or go to the home page.",
            alternative: { href: "/", label: "Go to the home page" },
          }
        : {
            title: "This doc could not be loaded",
            description:
              "Loading it failed on our side, and nothing was changed. Try again, or browse all docs to find it from there.",
            alternative: { href: docsLink.href, label: "Browse all docs" },
          })}
    />
  );
}
