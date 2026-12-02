import { connectOrigin } from "@/lib/connections/oauth-state";
import { ALERT_SETTINGS_IDS, alertSettingsPath, workspaceAddress, workspacePath, type WorkspaceAddress } from "@/lib/workspaces/paths";

import type { WorkspaceLinks } from "./notice";

/*
 * Absolute links for messages sent from a job (#152), where there is no request to take an origin
 * from. NEXT_PUBLIC_SITE_URL is the instance's public origin, as for provider callbacks.
 */

// What `npm run dev` serves; only used when NEXT_PUBLIC_SITE_URL is not set outside production.
export const LOCAL_ORIGIN = "http://localhost:3000";

/** The origin links in messages use. A production instance without NEXT_PUBLIC_SITE_URL is misconfigured. */
export function messageOrigin(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const site = env.NEXT_PUBLIC_SITE_URL;
  if ((site === undefined || site.trim() === "") && env.NODE_ENV === "production") {
    throw new Error("NEXT_PUBLIC_SITE_URL is not set, so alert messages cannot link back to this instance.");
  }
  return connectOrigin(LOCAL_ORIGIN, site);
}

/**
 * Links in a sent message use the workspace ID, never its handle (#703): an email or a channel
 * message outlives any handle change, the ID never changes, and the app redirects it to the
 * workspace's current address. So these take the slug and nothing that could carry a handle.
 */
function messageAddress(slug: string): WorkspaceAddress {
  return workspaceAddress({ slug, handle: null });
}

export function workspaceLinks(origin: string, slug: string): WorkspaceLinks {
  const address = messageAddress(slug);
  return {
    alerts: new URL(workspacePath(address, "alerts"), origin).href,
    connections: new URL(workspacePath(address, "connections"), origin).href,
    timeline: new URL(workspacePath(address, "timeline"), origin).href,
  };
}

/** The member's email setting, on alert settings. The fragment is the section's heading id. */
export function emailPreferenceUrl(origin: string, slug: string): string {
  return new URL(alertSettingsPath(messageAddress(slug), ALERT_SETTINGS_IDS.emails), origin).href;
}

export const UNSUBSCRIBE_PAGE_PATH = "/unsubscribe";
export const UNSUBSCRIBE_ONE_CLICK_PATH = "/api/notifications/unsubscribe";

/** The page with the unsubscribe button, and the RFC 8058 one-click endpoint, for one token. */
export function unsubscribeUrls(origin: string, token: string): { page: string; oneClick: string } {
  const query = new URLSearchParams({ token }).toString();
  return {
    page: new URL(`${UNSUBSCRIBE_PAGE_PATH}?${query}`, origin).href,
    oneClick: new URL(`${UNSUBSCRIBE_ONE_CLICK_PATH}?${query}`, origin).href,
  };
}
