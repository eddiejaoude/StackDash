import "server-only";

import { cache } from "react";
import { z } from "zod";

import { afterCursorFilter, encodeCursor, type Cursor, type Page } from "@/lib/data/cursor";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Database } from "@/lib/supabase/database.types";
import { createClient } from "@/lib/supabase/server";

/*
 * Reads for the connections pages (#40), as the signed-in user so row level security applies.
 * Callers have already run `requireWorkspace`; the explicit `workspace_id` filter keeps every query
 * scoped even where RLS would allow more. Credentials are never selected here: they live in a table
 * only the service role can read.
 */

type ConnectionRow = Database["public"]["Tables"]["connections"]["Row"];
type ExternalAccountRow = Database["public"]["Tables"]["external_accounts"]["Row"];
type ProjectRow = Database["public"]["Tables"]["projects"]["Row"];

// granted_scopes says whether the provider simulator made the connection (#131). consecutive_failures
// says whether its last sync read an account (#761), for the connection page.
const CONNECTION_COLUMNS =
  "id, provider, status, display_name, authorized_account_label, granted_scopes, missing_scopes, consecutive_failures, last_synced_at, last_sync_requested_at, created_at" as const;

export type ConnectionSummary = Pick<
  ConnectionRow,
  | "id"
  | "provider"
  | "status"
  | "display_name"
  | "authorized_account_label"
  | "granted_scopes"
  | "missing_scopes"
  | "consecutive_failures"
  | "last_synced_at"
  | "last_sync_requested_at"
  | "created_at"
>;

// last_error_code, last_error_reference, and not_covered_since say why the sync does not read an
// account (#761), for the connection page to name it.
export type ExternalAccountSummary = Pick<
  ExternalAccountRow,
  "id" | "external_id" | "display_name" | "kind" | "project_id" | "included" | "last_error_code" | "last_error_reference" | "not_covered_since"
>;

export type ProjectOption = Pick<ProjectRow, "id" | "name">;

export const CONNECTIONS_PAGE_SIZE = 50;
// A connection maps to a handful of accounts; GitHub organizations with many repos stay one account.
export const ACCOUNTS_LIMIT = 200;
export const PROJECT_OPTIONS_LIMIT = 200;

// Fixture ids skip the RFC version bits, so `guid` rather than `uuid`.
const IdSchema = z.guid();

export function isConnectionId(value: string): boolean {
  return IdSchema.safeParse(value).success;
}

/** One page of the workspace's connections, oldest first, after `after` (from `decodeCursor`). */
export const listConnections = cache(
  async (workspaceId: string, after: Cursor | null): Promise<Page<ConnectionSummary>> => {
    const supabase = await createClient();
    let query = supabase.from("connections").select(CONNECTION_COLUMNS).eq("workspace_id", workspaceId);
    if (after !== null) query = query.or(afterCursorFilter("created_at", after));
    const { data, error } = await query
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(CONNECTIONS_PAGE_SIZE + 1);
    if (error) throw new Error("Failed to list connections", { cause: error });
    const items = data.slice(0, CONNECTIONS_PAGE_SIZE);
    const last = items.at(-1);
    return {
      items,
      nextCursor: data.length > CONNECTIONS_PAGE_SIZE && last !== undefined ? encodeCursor([last.created_at, last.id]) : null,
    };
  },
);

// A workspace holds a handful of connections, so one request of this size almost always answers.
const CONNECTED_PROVIDERS_PAGE_SIZE = 100;

/**
 * The providers the workspace has a connection to that is not disconnected, for the catalog's
 * "Connected" label (#701). Not derived from `listConnections`, which returns one page only.
 * PostgREST has no DISTINCT, so rows come in provider order and a full page is followed by a read
 * that starts after the last provider seen. Each read after the first starts past a provider not
 * seen before, and a page that comes back exactly full is followed by one more read, so at most
 * one request per distinct provider plus one, and one in all for a workspace with fewer than
 * CONNECTED_PROVIDERS_PAGE_SIZE connections. The workspace filter goes through an index leading on
 * workspace_id, and connections_workspace_provider_idx also returns the rows in provider order;
 * `status` and the `provider >` cursor are residual filters on that workspace's rows (see the
 * explain analyze output on #720).
 */
export const listConnectedProviders = cache(async (workspaceId: string): Promise<ReadonlySet<ConnectionRow["provider"]>> => {
  const supabase = await createClient();
  const providers = new Set<ConnectionRow["provider"]>();
  let after: ConnectionRow["provider"] | null = null;
  for (;;) {
    let query = supabase.from("connections").select("provider").eq("workspace_id", workspaceId).neq("status", "revoked");
    if (after !== null) query = query.gt("provider", after);
    const { data, error } = await query.order("provider", { ascending: true }).limit(CONNECTED_PROVIDERS_PAGE_SIZE);
    if (error) throw new Error("Failed to list connected providers", { cause: error });
    for (const row of data) providers.add(row.provider);
    const last = data.at(-1);
    if (data.length < CONNECTED_PROVIDERS_PAGE_SIZE || last === undefined) return providers;
    after = last.provider;
  }
});

/** One connection of the workspace, or null when it does not exist there (same answer for both). */
export const getConnection = cache(
  async (workspaceId: string, connectionId: string): Promise<ConnectionSummary | null> => {
    if (!isConnectionId(connectionId)) return null;
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("connections")
      .select(CONNECTION_COLUMNS)
      .eq("workspace_id", workspaceId)
      .eq("id", connectionId)
      .maybeSingle();
    if (error) throw new Error("Failed to load connection", { cause: error });
    return data;
  },
);

/** The accounts a connection can read, by name, at most ACCOUNTS_LIMIT. */
export const listExternalAccounts = cache(
  async (workspaceId: string, connectionId: string): Promise<ExternalAccountSummary[]> => {
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("external_accounts")
      .select("id, external_id, display_name, kind, project_id, included, last_error_code, last_error_reference, not_covered_since")
      .eq("workspace_id", workspaceId)
      .eq("connection_id", connectionId)
      .order("display_name", { ascending: true })
      .order("id", { ascending: true })
      .limit(ACCOUNTS_LIMIT);
    if (error) throw new Error("Failed to list external accounts", { cause: error });
    return data;
  },
);

/** Accounts one grant may hold: connecting stores at most this many (src/lib/connections/connect.ts). */
export const CONNECTION_ACCOUNTS_MAX = 500;

/**
 * The included accounts of a connection its grant covers (`not_covered_since` null, #761), the ones
 * its syncs read, by external id, at most CONNECTION_ACCOUNTS_MAX. Through the service role, unlike
 * the reads above: the webhook route and the job tick have no signed-in user, and webhook setup has
 * authorized its caller for the workspace already.
 */
export async function listIncludedAccounts(
  workspaceId: string,
  connectionId: string,
): Promise<Readonly<{ externalId: string; displayName: string }>[]> {
  const { data, error } = await createAdminClient()
    .from("external_accounts")
    .select("external_id, display_name")
    .eq("workspace_id", workspaceId)
    .eq("connection_id", connectionId)
    .eq("included", true)
    .is("not_covered_since", null)
    .order("external_id", { ascending: true })
    .limit(CONNECTION_ACCOUNTS_MAX);
  if (error) throw new Error(`External accounts lookup failed (code ${error.code}).`);
  return data.map((row) => ({ externalId: row.external_id, displayName: row.display_name }));
}

/** Projects an account can be assigned to, by name, at most PROJECT_OPTIONS_LIMIT. */
export const listProjectOptions = cache(async (workspaceId: string): Promise<ProjectOption[]> => {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("projects")
    .select("id, name")
    .eq("workspace_id", workspaceId)
    .order("name", { ascending: true })
    .order("id", { ascending: true })
    .limit(PROJECT_OPTIONS_LIMIT);
  if (error) throw new Error("Failed to list projects", { cause: error });
  return data;
});
