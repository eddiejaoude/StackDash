import { defineConfig, devices } from "@playwright/test";

import { E2E_OPERATOR } from "./e2e/fixtures/operator";

/*
 * The coming soon page (#683). Which page / is gets decided when the app is built, so these specs
 * need a server of their own, built with STACKDASH_COMING_SOON=1; playwright.config.ts leaves
 * e2e/coming-soon/ out. `npm run test:e2e:coming-soon` runs them, after the main suite in CI. The
 * pages under test are static and need no database, so there is no global setup.
 */

const port = Number(process.env.E2E_PORT ?? 3100);
const baseURL = `http://localhost:${port}`;

// As in playwright.config.ts: CI passes the Supabase variables through the environment.
const inherited = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
);

export default defineConfig({
  testDir: "./e2e/coming-soon",
  outputDir: "./e2e/.results",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  // The same report folder as the main suite: CI runs the two one after the other and uploads the
  // report of whichever failed.
  reporter: process.env.CI
    ? [["github"], ["html", { open: "never", outputFolder: "playwright-report" }]]
    : [["list"]],
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    // A production build in CI, as in playwright.config.ts: the flag is read at build time, and the
    // build is what proves the two pages prerender with it.
    command: process.env.CI ? `npm run build && npm run start -- --port ${port}` : `npm run dev -- --port ${port}`,
    url: baseURL,
    reuseExistingServer: false,
    timeout: process.env.CI ? 300_000 : 120_000,
    // The synthetic operator, so /privacy and the footer's legal links exist. The launch list is
    // left unset, whatever .env.local says, so a submit never reaches Resend and shows the error
    // with a reference.
    env: {
      ...inherited,
      ...E2E_OPERATOR,
      NEXT_PUBLIC_SITE_URL: baseURL,
      STACKDASH_COMING_SOON: "1",
      STACKDASH_LAUNCH_LIST_RESEND_API_KEY: "",
      STACKDASH_LAUNCH_LIST_SEGMENT_ID: "",
    },
  },
});
