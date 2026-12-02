"use client";

import type { ErrorInfo } from "next/error";

import { RouteError } from "@/components/app/error-panel";
import { SkipLink } from "@/components/skip-link";
import { site } from "@/lib/site";

import { documentClassName } from "./fonts";
import "./globals.css";

/**
 * Shown when the root layout itself fails, in place of it ("Global Error" in
 * node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/error.md). So it brings
 * its own document, styles, and fonts, and a React `<title>`, because a Client Component cannot
 * export metadata. Errors inside a page reach src/app/error.tsx or a closer boundary first.
 */
export default function GlobalError({ error, retry }: Pick<ErrorInfo, "error" | "retry">) {
  return (
    <html lang="en" className={documentClassName}>
      <body className="flex min-h-full flex-col">
        <title>{`Page could not be loaded · ${site.name}`}</title>
        <SkipLink targetId="main" placement="focus:left-4 focus:top-4 focus:z-[60]">
          Skip to content
        </SkipLink>
        <RouteError
          error={error}
          retry={retry}
          title="StackDash could not load this page"
          description="Loading it failed on our side, and nothing was changed. Try again, and if the problem continues, go to the home page."
          alternative={{ href: "/", label: "Go to the home page" }}
        />
      </body>
    </html>
  );
}
