import "server-only";

import { z } from "zod";

import { Secret, type ProviderId, type WebhookSource } from "@/lib/adapters/types";
import { decryptSecret, DecryptionFailedError, encryptSecret, UnknownEncryptionKeyError } from "@/lib/crypto/credentials";
import { encryptedFromRow, encryptedToColumns } from "@/lib/data/credentials";
import { log } from "@/lib/log/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import { Constants, type Database } from "@/lib/supabase/database.types";

/*
 * Repository for `webhook_endpoints` (#28, #426): the per-connection URL of a provider whose
 * webhook is set up per account (`/api/webhooks/<provider>/<endpoint id>`), the secret that
 * verifies its deliveries, sealed like connection credentials (#35), and how it was set up; and for
 * `webhook_sources` (#428): the resources (GitLab projects) of an endpoint whose provider keeps one
 * webhook per resource, with the webhook StackDash created there and the last delivery from it.
 * Both tables have RLS enabled, no policies, and no grants for anon or authenticated, so only the
 * service role reaches them. Callers must have authorized the user for the workspace: as an admin
 * to create, change, or delete an endpoint, as a member to read its setup.
 *
 * The secret never leaves this module except wrapped in `Secret`, and is never logged. Errors
 * carry the Postgres error code only, never row data.
 */

export type WebhookEndpoint = Readonly<{
  id: string;
  provider: ProviderId;
  workspaceId: string;
  connectionId: string;
  secret: Secret;
  // The endpoint's connection is disconnected: the webhook route refuses every delivery to it like
  // one to an unknown URL (#534), since disconnect keeps the endpoint while GitLab webhooks it
  // could not delete are still recorded.
  connectionRevoked: boolean;
}>;

export type WebhookSetupMode = Database["public"]["Enums"]["webhook_setup_mode"];

export type NewWebhookEndpoint = Readonly<{
  // Chosen by the caller, so automatic setup can give the provider the URL before the row exists.
  id: string;
  workspaceId: string;
  connectionId: string;
  provider: ProviderId;
  secret: Secret;
  setup:
    | Readonly<{ mode: "manual"; awaitingProviderSecret: boolean }>
    | Readonly<{ mode: "automatic"; providerWebhookId: string }>
    // Automatic setup with one webhook per source: their ids go to `webhook_sources`.
    | Readonly<{ mode: "automatic"; perSource: true }>;
}>;

/** How a connection's webhook is set up, for its page; never the secret. */
export type ConnectionWebhook = Readonly<{
  id: string;
  setupMode: WebhookSetupMode;
  // Automatic setup that created one webhook per source (webhook_sources) rather than one in all.
  perSource: boolean;
  // Manual setup of a provider that generates the signing secret, until the user pastes it.
  awaitingProviderSecret: boolean;
  // Received deliveries are kept 30 days (purge_webhook_deliveries), so older ones are not seen.
  lastDeliveryAt: Date | null;
}>;

/** One source of an endpoint (a GitLab project), for its setup panel and for automatic setup. */
export type StoredWebhookSource = Readonly<{
  sourceId: string;
  name: string;
  // The webhook StackDash created there, or null for a source known only from its deliveries.
  providerWebhookId: string | null;
  // That webhook was made by an older build, so the after-sync pass updates it once (#617).
  providerWebhookOutdated: boolean;
  lastDeliveryAt: Date | null;
}>;

/**
 * Sources one endpoint may hold, the limit webhook_sources_enforce_limit applies
 * (supabase/migrations/20261116150000_webhook_sources.sql), so a stream of deliveries naming new
 * resources cannot grow the table without bound.
 */
export const WEBHOOK_SOURCES_PER_ENDPOINT = 100;

/** The endpoint holds WEBHOOK_SOURCES_PER_ENDPOINT sources already (webhook_sources_enforce_limit). */
export class WebhookSourceLimitError extends Error {
  override readonly name = "WebhookSourceLimitError";
}

/** The workspace holds WEBHOOK_ENDPOINTS_PER_WORKSPACE endpoints already (webhook_endpoints_enforce_limit). */
export class WebhookEndpointLimitError extends Error {
  override readonly name = "WebhookEndpointLimitError";
}

/** The connection has an endpoint already: a second setup raced the first. */
export class WebhookEndpointExistsError extends Error {
  override readonly name = "WebhookEndpointExistsError";
}

// Raised by webhook_endpoints_enforce_limit, and by the unique key on connection_id.
const PROGRAM_LIMIT_EXCEEDED = "54000";
const UNIQUE_VIOLATION = "23505";

function failure(operation: string, error: { code: string }): Error {
  return new Error(`webhook_endpoints ${operation} failed (code ${error.code}).`);
}

function sealSecret(secret: Secret, workspaceId: string, connectionId: string) {
  const plaintext = JSON.stringify({ v: 1, secret: secret.reveal() });
  return encryptedToColumns(encryptSecret(plaintext, webhookEndpointSecretAad(workspaceId, connectionId)));
}

/**
 * Associated data that binds a sealed secret to its row. A connection has at most one endpoint,
 * so the connection names the row; the prefix keeps a connection credential, sealed under
 * `workspaceId:connectionId`, from decrypting here if it were copied in.
 */
export function webhookEndpointSecretAad(workspaceId: string, connectionId: string): string {
  return `webhook_endpoint:${workspaceId}:${connectionId}`;
}

// Versioned like the credential shape, so a later change is migrated rather than misread.
const sealedSecretSchema = z.strictObject({ v: z.literal(1), secret: z.string().min(1) });

// The route hands over the URL's path segment as it came. Postgres refuses text that is not a
// uuid with an error (22P02), so anything else is an unknown endpoint before it reaches the query.
const EndpointIdSchema = z.guid();

/**
 * Creates the connection's endpoint. Throws WebhookEndpointLimitError when the workspace is at its
 * limit and WebhookEndpointExistsError when the connection has an endpoint already.
 */
export async function insertWebhookEndpoint({ id, workspaceId, connectionId, provider, secret, setup }: NewWebhookEndpoint): Promise<void> {
  const supabase = createAdminClient();

  // The service role bypasses RLS, so confirm the connection is this workspace's and this
  // provider's before attaching a secret to it. The composite foreign key repeats the workspace
  // check in the database.
  const { data: connection, error: lookupError } = await supabase
    .from("connections")
    .select("id")
    .eq("id", connectionId)
    .eq("workspace_id", workspaceId)
    .eq("provider", provider)
    .maybeSingle();
  if (lookupError) throw failure("connection lookup", lookupError);
  if (connection === null) {
    throw new Error("Cannot create a webhook endpoint: the connection does not belong to this workspace and provider.");
  }

  const { error } = await supabase.from("webhook_endpoints").insert({
    id,
    workspace_id: workspaceId,
    connection_id: connectionId,
    provider,
    setup_mode: setup.mode,
    provider_webhook_id: "providerWebhookId" in setup ? setup.providerWebhookId : null,
    per_source: "perSource" in setup,
    awaiting_provider_secret: setup.mode === "manual" && setup.awaitingProviderSecret,
    ...sealSecret(secret, workspaceId, connectionId),
  });
  if (error?.code === PROGRAM_LIMIT_EXCEEDED) throw new WebhookEndpointLimitError("The workspace has as many webhook endpoints as it may.");
  if (error?.code === UNIQUE_VIOLATION) throw new WebhookEndpointExistsError("The connection has a webhook endpoint already.");
  if (error) throw failure("insert", error);
}

/**
 * Seals a new secret into the connection's endpoint, keeping its id, so the URL the provider holds
 * keeps working, and marks a pasted provider secret as received. False when the connection has no
 * endpoint.
 */
export async function replaceWebhookEndpointSecret({
  workspaceId,
  connectionId,
  secret,
}: Readonly<{ workspaceId: string; connectionId: string; secret: Secret }>): Promise<boolean> {
  const { data, error } = await createAdminClient()
    .from("webhook_endpoints")
    .update({ awaiting_provider_secret: false, ...sealSecret(secret, workspaceId, connectionId) })
    .eq("workspace_id", workspaceId)
    .eq("connection_id", connectionId)
    .select("id");
  if (error) throw failure("update", error);
  return data.length > 0;
}

/**
 * The endpoint a delivery was sent to, with its secret decrypted and whether its connection is
 * disconnected, read in one query; or null when there is no such endpoint (including an id that is
 * not a uuid) or its secret cannot be read: the key is not configured or the record fails
 * authentication. Either way the delivery cannot be verified, so the route refuses it like an
 * unknown endpoint. Only the webhook route and the pass after a sync may call this, and never log
 * the result.
 */
export async function loadWebhookEndpoint(endpointId: string): Promise<WebhookEndpoint | null> {
  if (!EndpointIdSchema.safeParse(endpointId).success) return null;

  const { data, error } = await createAdminClient()
    .from("webhook_endpoints")
    .select("id, workspace_id, connection_id, provider, key_id, iv, ciphertext, auth_tag, connections!inner(status)")
    .eq("id", endpointId)
    .maybeSingle();
  if (error) throw failure("select", error);
  if (data === null) return null;

  let plaintext: string;
  try {
    plaintext = decryptSecret(encryptedFromRow(data), webhookEndpointSecretAad(data.workspace_id, data.connection_id));
  } catch (decryptError) {
    if (decryptError instanceof UnknownEncryptionKeyError || decryptError instanceof DecryptionFailedError) {
      // Every delivery to it is refused until the secret is set again, so an operator must know.
      log.warn("webhook_endpoint.secret_unreadable", { endpointId: data.id, keyId: decryptError.keyId });
      return null;
    }
    throw decryptError;
  }
  const parsed = sealedSecretSchema.safeParse(JSON.parse(plaintext));
  // Only that the shape is wrong: zod issues would echo the secret.
  if (!parsed.success) throw new Error("Decrypted webhook endpoint secret has an unexpected shape.");

  return {
    id: data.id,
    provider: data.provider,
    workspaceId: data.workspace_id,
    connectionId: data.connection_id,
    secret: new Secret(parsed.data.secret),
    connectionRevoked: data.connections.status === "revoked",
  };
}

/** The connection's webhook setup and when its last delivery arrived, or null when it has none. */
export async function getConnectionWebhook(workspaceId: string, connectionId: string): Promise<ConnectionWebhook | null> {
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("webhook_endpoints")
    .select("id, setup_mode, per_source, awaiting_provider_secret")
    .eq("workspace_id", workspaceId)
    .eq("connection_id", connectionId)
    .maybeSingle();
  if (error) throw failure("select", error);
  if (data === null) return null;

  // webhook_deliveries_endpoint_received_at_idx answers this from the index's first entry.
  const { data: last, error: lastError } = await supabase
    .from("webhook_deliveries")
    .select("received_at")
    .eq("endpoint_id", data.id)
    .order("received_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (lastError) throw new Error(`webhook_deliveries select failed (code ${lastError.code}).`);

  return {
    id: data.id,
    setupMode: data.setup_mode,
    perSource: data.per_source,
    awaitingProviderSecret: data.awaiting_provider_secret,
    lastDeliveryAt: last === null ? null : new Date(last.received_at),
  };
}

/**
 * How many endpoints the workspace holds, for the setup panel to say when it is at its limit. Like
 * webhook_endpoints_enforce_limit, an endpoint kept on a disconnected connection is not counted: no
 * delivery to it is accepted (#534).
 */
export async function countWorkspaceWebhookEndpoints(workspaceId: string): Promise<number> {
  const { count, error } = await createAdminClient()
    .from("webhook_endpoints")
    .select("id, connections!inner(status)", { count: "exact", head: true })
    .eq("workspace_id", workspaceId)
    .neq("connections.status", "revoked");
  if (error) throw failure("count", error);
  return count ?? 0;
}

function sourceFromRow(row: {
  source_id: string;
  source_name: string;
  provider_webhook_id: string | null;
  provider_webhook_outdated: boolean;
  last_delivery_at: string | null;
}): StoredWebhookSource {
  return {
    sourceId: row.source_id,
    name: row.source_name,
    providerWebhookId: row.provider_webhook_id,
    providerWebhookOutdated: row.provider_webhook_outdated,
    lastDeliveryAt: row.last_delivery_at === null ? null : new Date(row.last_delivery_at),
  };
}

/** The endpoint's sources by name, at most WEBHOOK_SOURCES_PER_ENDPOINT (the table holds no more). */
export async function listWebhookSources(endpointId: string): Promise<StoredWebhookSource[]> {
  const { data, error } = await createAdminClient()
    .from("webhook_sources")
    .select("source_id, source_name, provider_webhook_id, provider_webhook_outdated, last_delivery_at")
    .eq("endpoint_id", endpointId)
    .order("source_name", { ascending: true })
    .order("source_id", { ascending: true })
    .limit(WEBHOOK_SOURCES_PER_ENDPOINT);
  if (error) throw new Error(`webhook_sources select failed (code ${error.code}).`);
  return data.map(sourceFromRow);
}

/**
 * Clears the outdated mark once the provider's webhook was updated or found gone (#617). Matched on
 * the webhook id too, so a mark is never cleared for a different webhook than the one updated.
 */
export async function markSourceWebhookCurrent({
  endpointId,
  sourceId,
  providerWebhookId,
}: Readonly<{ endpointId: string; sourceId: string; providerWebhookId: string }>): Promise<void> {
  const { error } = await createAdminClient()
    .from("webhook_sources")
    .update({ provider_webhook_outdated: false })
    .eq("endpoint_id", endpointId)
    .eq("source_id", sourceId)
    .eq("provider_webhook_id", providerWebhookId);
  if (error) throw new Error(`webhook_sources update failed (code ${error.code}).`);
}

/**
 * Records the webhook automatic setup created on a source, keeping any delivery already seen from
 * it. False when the source already holds a webhook: another setup of the same connection got there
 * first, so the caller deletes the one it just created (save_created_webhook_source). Throws
 * WebhookSourceLimitError for a new source past the endpoint's limit.
 */
export async function saveCreatedWebhookSource({
  endpointId,
  source,
  providerWebhookId,
}: Readonly<{ endpointId: string; source: WebhookSource; providerWebhookId: string }>): Promise<boolean> {
  const { data, error } = await createAdminClient().rpc("save_created_webhook_source", {
    p_endpoint_id: endpointId,
    p_source_id: source.id,
    p_source_name: source.name,
    p_provider_webhook_id: providerWebhookId,
  });
  if (error?.code === PROGRAM_LIMIT_EXCEEDED) throw new WebhookSourceLimitError("The webhook endpoint has as many sources as it may.");
  if (error) throw new Error(`save_created_webhook_source failed (code ${error.code}).`);
  return data;
}

/**
 * Lists the sources automatic setup could not give a webhook, or did not reach before its time ran
 * out, so the panel shows them without one and the next sync tries them again. One statement for
 * them all; keeps a row that exists. False when a source is new and the endpoint would pass its
 * limit, which leaves every one of them unlisted.
 */
export async function noteSourcesWithoutWebhook({
  endpointId,
  sources,
}: Readonly<{ endpointId: string; sources: readonly WebhookSource[] }>): Promise<boolean> {
  const rows = sources.map((source) => ({ endpoint_id: endpointId, source_id: source.id, source_name: source.name }));
  const { error } = await createAdminClient()
    .from("webhook_sources")
    .upsert(rows, { onConflict: "endpoint_id,source_id", ignoreDuplicates: true });
  if (error?.code === PROGRAM_LIMIT_EXCEEDED) return false;
  if (error) throw new Error(`webhook_sources insert failed (code ${error.code}).`);
  return true;
}

/**
 * Notes that a verified delivery to the endpoint came from `source`, for the setup panel. False
 * when the source is new and the endpoint is at its limit: the delivery itself is unaffected.
 */
export async function recordWebhookSource({
  endpointId,
  source,
  receivedAt,
}: Readonly<{ endpointId: string; source: WebhookSource; receivedAt: Date }>): Promise<boolean> {
  const { error } = await createAdminClient().rpc("record_webhook_source", {
    p_endpoint_id: endpointId,
    p_source_id: source.id,
    p_source_name: source.name,
    p_received_at: receivedAt.toISOString(),
  });
  if (error?.code === PROGRAM_LIMIT_EXCEEDED) return false;
  if (error) throw new Error(`record_webhook_source failed (code ${error.code}).`);
  return true;
}

/** A webhook StackDash created on a source, as disconnect deletes it. */
export type SourceWebhook = Readonly<{ sourceId: string; name: string; providerWebhookId: string }>;

/**
 * Forgets the webhooks disconnect has deleted at the provider (#534), each matched on its source
 * and its webhook id, so the endpoint's rows keep naming only those still there. One statement
 * for them all.
 */
export async function forgetSourceWebhooks({ endpointId, hooks }: Readonly<{ endpointId: string; hooks: readonly SourceWebhook[] }>): Promise<void> {
  if (hooks.length === 0) return;
  const { error } = await createAdminClient()
    .from("webhook_sources")
    .delete()
    .eq("endpoint_id", endpointId)
    .in("source_id", hooks.map((hook) => hook.sourceId))
    .in("provider_webhook_id", hooks.map((hook) => hook.providerWebhookId));
  if (error) throw new Error(`webhook_sources delete failed (code ${error.code}).`);
}

/**
 * The webhooks a disconnect returned to delete and that are still recorded (kept_on_disconnect,
 * #534), by name: the pass after a sync deletes and replaces them, so a reconnect never trusts a
 * row naming a webhook the user may have deleted by hand since.
 */
export async function listKeptSourceWebhooks(endpointId: string): Promise<SourceWebhook[]> {
  const { data, error } = await createAdminClient()
    .from("webhook_sources")
    .select("source_id, source_name, provider_webhook_id")
    .eq("endpoint_id", endpointId)
    .eq("kept_on_disconnect", true)
    .not("provider_webhook_id", "is", null)
    .order("source_name", { ascending: true })
    .order("source_id", { ascending: true })
    .limit(WEBHOOK_SOURCES_PER_ENDPOINT);
  if (error) throw new Error(`webhook_sources select failed (code ${error.code}).`);
  return data.flatMap((row) =>
    row.provider_webhook_id === null ? [] : [{ sourceId: row.source_id, name: row.source_name, providerWebhookId: row.provider_webhook_id }],
  );
}

export type RemovedWebhookEndpoint = Readonly<{
  setupMode: WebhookSetupMode;
  providerWebhookId: string | null;
  // The webhooks StackDash created per source and has not deleted at the provider yet. Empty
  // exactly when the endpoint was deleted.
  sourceWebhooks: readonly SourceWebhook[];
}>;

const RemovedEndpointSchema = z
  .strictObject({
    setup_mode: z.enum(Constants.public.Enums.webhook_setup_mode),
    provider_webhook_id: z.string().min(1).nullable(),
    sources: z.array(z.strictObject({ source_id: z.string().min(1), source_name: z.string().min(1), provider_webhook_id: z.string().min(1) })),
  })
  .nullable();

/**
 * Deletes the connection's endpoint, so its URL answers like an unknown one and any delivery still
 * sent to it is dropped, unless one of its sources still holds a webhook StackDash created (#534):
 * then the endpoint and its sources stay, those sources are marked kept_on_disconnect, so a
 * disconnect cut off partway leaves rows naming every webhook still at the provider, and returns
 * those webhooks to delete first. Returns the endpoint's setup, or null when there was none. One
 * transaction (delete_webhook_endpoint), serialized with the recording of a new source webhook on
 * the endpoint row.
 */
export async function deleteWebhookEndpoint(workspaceId: string, connectionId: string): Promise<RemovedWebhookEndpoint | null> {
  const { data, error } = await createAdminClient().rpc("delete_webhook_endpoint", {
    p_workspace_id: workspaceId,
    p_connection_id: connectionId,
  });
  if (error) throw failure("delete", error);
  const parsed = RemovedEndpointSchema.safeParse(data);
  if (!parsed.success) {
    // The endpoint may be deleted already, so the webhook ids it returned may exist only in `data`
    // now. Log how many sources it named (never their values, which issues would echo) as a reference.
    const sources = typeof data === "object" && data !== null && !Array.isArray(data) && Array.isArray(data.sources) ? data.sources.length : null;
    log.error("webhook_endpoint.delete_shape_unexpected", { workspaceId, connectionId, sources });
    throw new Error("delete_webhook_endpoint returned an unexpected shape.");
  }
  if (parsed.data === null) return null;
  return {
    setupMode: parsed.data.setup_mode,
    providerWebhookId: parsed.data.provider_webhook_id,
    sourceWebhooks: parsed.data.sources.map((source) => ({
      sourceId: source.source_id,
      name: source.source_name,
      providerWebhookId: source.provider_webhook_id,
    })),
  };
}

/** The connection's endpoint as automatic setup per source needs it, or null when it has none. */
export async function getWebhookEndpointSetup(
  workspaceId: string,
  connectionId: string,
): Promise<Readonly<{ id: string; setupMode: WebhookSetupMode; perSource: boolean }> | null> {
  const { data, error } = await createAdminClient()
    .from("webhook_endpoints")
    .select("id, setup_mode, per_source")
    .eq("workspace_id", workspaceId)
    .eq("connection_id", connectionId)
    .maybeSingle();
  if (error) throw failure("select", error);
  return data === null ? null : { id: data.id, setupMode: data.setup_mode, perSource: data.per_source };
}
