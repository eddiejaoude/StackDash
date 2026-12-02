import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  ALERT_SETTINGS_IDS,
  alertSettingsPath,
  handleChangedPath,
  isWorkspaceAddress,
  isWorkspaceSlug,
  movedAlertSettingsHref,
  parseWorkspacePath,
  pathWithQuery,
  WORKSPACE_SECTIONS,
  workspaceAddress,
  workspaceHome,
  workspacePath,
  workspacePathAt,
} from "./paths";

const ADDRESS = workspaceAddress({ slug: "abc123", handle: null });

describe("workspaceAddress", () => {
  it("is the handle while the workspace has one, and the slug (the workspace ID) otherwise", () => {
    expect(workspaceAddress({ slug: "k3j4h5g6f7", handle: "acme-labs" })).toBe("acme-labs");
    expect(workspaceAddress({ slug: "k3j4h5g6f7", handle: null })).toBe("k3j4h5g6f7");
  });
});

describe("isWorkspaceAddress", () => {
  it.each(["k3j4h5g6f7", "acme-labs", "abc", "a".repeat(64)])("accepts %s", (value) => {
    expect(isWorkspaceAddress(value)).toBe(true);
  });

  it.each([
    ["empty", ""],
    ["capitals", "Acme-Labs"],
    ["a double hyphen", "acme--labs"],
    ["a leading hyphen", "-acme"],
    ["a hyphen and 33 characters", `a-${"b".repeat(31)}`],
    ["65 characters", "a".repeat(65)],
    ["a path", "acme/labs"],
  ])("refuses %s", (_title, value) => {
    expect(isWorkspaceAddress(value)).toBe(false);
  });
});

describe("parseWorkspacePath", () => {
  it.each([
    ["/w/acme-labs/alerts/settings", "acme-labs", "/alerts/settings"],
    ["/w/k3j4h5g6f7/timeline", "k3j4h5g6f7", "/timeline"],
    ["/w/acme-labs/", "acme-labs", "/"],
    ["/w/acme-labs", "acme-labs", ""],
  ])("reads %s as %s and the rest", (pathname, address, rest) => {
    expect(parseWorkspacePath(pathname)).toEqual({ address, rest });
  });

  it.each([
    ["outside /w/", "/app"],
    ["/w/ alone", "/w/"],
    ["a capital in the segment", "/w/Acme-labs/timeline"],
    ["a segment no address can be", "/w/acme--labs/timeline"],
    ["/w as a prefix of another word", "/wx/acme-labs"],
  ])("is null for %s", (_title, pathname) => {
    expect(parseWorkspacePath(pathname)).toBeNull();
  });

  it("moves a path to another address with its rest unchanged", () => {
    const parsed = parseWorkspacePath("/w/k3j4h5g6f7/alerts/settings");
    expect(parsed).not.toBeNull();
    expect(workspacePathAt(workspaceAddress({ slug: "k3j4h5g6f7", handle: "acme-labs" }), parsed?.rest ?? "")).toBe(
      "/w/acme-labs/alerts/settings",
    );
  });
});

describe("handleChangedPath", () => {
  it("lands on Settings at the new address, saying what changed", () => {
    expect(handleChangedPath(workspaceAddress({ slug: "k3j4h5g6f7", handle: "acme-labs" }), "saved")).toBe(
      "/w/acme-labs/settings?handle=saved",
    );
    expect(handleChangedPath(workspaceAddress({ slug: "k3j4h5g6f7", handle: null }), "removed")).toBe(
      "/w/k3j4h5g6f7/settings?handle=removed",
    );
  });
});

describe("workspacePath", () => {
  it("builds /w/<address>/<section>", () => {
    expect(workspacePath(ADDRESS, "alerts")).toBe("/w/abc123/alerts");
  });

  // The palette and the nav link to every section, so each one needs a page in the app router.
  it.each(WORKSPACE_SECTIONS)("has a route for %s", (section) => {
    const page = path.join(process.cwd(), "src/app/w/[workspace]", section, "page.tsx");
    expect(fs.existsSync(page)).toBe(true);
  });

  it("opens a workspace on its timeline", () => {
    expect(workspaceHome(ADDRESS)).toBe("/w/abc123/timeline");
  });
});

describe("alertSettingsPath", () => {
  it("builds the settings page under the alerts inbox, with a route behind it", () => {
    expect(alertSettingsPath(ADDRESS)).toBe("/w/abc123/alerts/settings");
    expect(fs.existsSync(path.join(process.cwd(), "src/app/w/[workspace]/alerts/settings/page.tsx"))).toBe(true);
  });

  it("lands on a section by its fragment", () => {
    expect(alertSettingsPath(ADDRESS, ALERT_SETTINGS_IDS.emails)).toBe("/w/abc123/alerts/settings#alert-emails");
  });
});

describe("pathWithQuery", () => {
  it("writes every value in the query's key order, then the fragment", () => {
    expect(pathWithQuery("/w/abc123/alerts/settings", { rulesAfter: "r1", budgetsAfter: "b2" }, "budgets-title")).toBe(
      "/w/abc123/alerts/settings?rulesAfter=r1&budgetsAfter=b2#budgets-title",
    );
    expect(pathWithQuery("/w/abc123/alerts", { acknowledged: "show", alertsAfter: "a2" })).toBe(
      "/w/abc123/alerts?acknowledged=show&alertsAfter=a2",
    );
  });

  it.each([
    ["every value null", { rulesAfter: null, budgetsAfter: null }, "/w/abc123/alerts/settings#budgets-title"],
    ["an empty value", { rulesAfter: "", budgetsAfter: "b1" }, "/w/abc123/alerts/settings?budgetsAfter=b1#budgets-title"],
    ["no query at all", {}, "/w/abc123/alerts/settings#budgets-title"],
  ])("leaves out %s", (_title, query, href) => {
    expect(pathWithQuery("/w/abc123/alerts/settings", query, "budgets-title")).toBe(href);
  });

  it("encodes cursor characters that would end the value, the query, or the path", () => {
    expect(pathWithQuery("/w/abc123/alerts", { alertsAfter: "a+b&c=d#e/f é" })).toBe(
      "/w/abc123/alerts?alertsAfter=a%2Bb%26c%3Dd%23e%2Ff+%C3%A9",
    );
  });

  it("adds no fragment without one", () => {
    expect(pathWithQuery("/w/abc123/alerts", { acknowledged: null, alertsAfter: null })).toBe("/w/abc123/alerts");
  });
});

describe("movedAlertSettingsHref", () => {
  // Every fragment the alerts page had for a settings section before #343, so old links still land.
  it.each(Object.values(ALERT_SETTINGS_IDS))("sends #%s on to alert settings", (id) => {
    expect(movedAlertSettingsHref(ADDRESS, "", `#${id}`)).toBe(`/w/abc123/alerts/settings#${id}`);
  });

  it("keeps the settings pagers' cursors and drops the inbox's own query", () => {
    expect(movedAlertSettingsHref(ADDRESS, "?rulesAfter=r1&budgetsAfter=b%2B2&acknowledged=show&alertsAfter=a1", "#budgets-title")).toBe(
      "/w/abc123/alerts/settings?rulesAfter=r1&budgetsAfter=b%2B2#budgets-title",
    );
    expect(movedAlertSettingsHref(ADDRESS, "?rulesAfter=", "#alert-rules-title")).toBe("/w/abc123/alerts/settings#alert-rules-title");
  });

  it.each([
    ["no fragment", ""],
    ["a bare #", "#"],
    ["the inbox's own heading", "#triggered-alerts-title"],
    ["a settings id without its #", "alert-emails"],
    ["a different case", "#Alert-Emails"],
    ["a settings id with more after it", "#alert-emails-x"],
  ])("leaves %s on the inbox", (_title, hash) => {
    expect(movedAlertSettingsHref(ADDRESS, "?rulesAfter=r1", hash)).toBeNull();
  });
});

describe("isWorkspaceSlug", () => {
  it.each(["a", "abc123", "a".repeat(64)])("accepts %s", (slug) => {
    expect(isWorkspaceSlug(slug)).toBe(true);
  });

  it.each([
    ["empty", ""],
    ["65 characters", "a".repeat(65)],
    ["capitals", "ABC123"],
    ["a path", "abc/../x"],
  ])("refuses %s", (_title, slug) => {
    expect(isWorkspaceSlug(slug)).toBe(false);
  });
});
