import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

import {
  credentialAad,
  decryptSecret,
  DecryptionFailedError,
  encryptSecret,
  UnknownEncryptionKeyError,
} from "@/lib/crypto/credentials";
import { encryptedFromRow, encryptedToColumns } from "@/lib/data/credentials";
import { destinationSecretAad } from "@/lib/data/notification-destinations";
import { webhookEndpointSecretAad } from "@/lib/data/webhook-endpoints";
import type { Database } from "@/lib/supabase/database.types";

/*
 * Re-encryption of stored secrets under the current key (#35, #153, #764), driven by
 * `scripts/rotate-encryption-key.ts` (`npm run keys:rotate`), whose header holds the operator
 * procedure. The service role client and the current key id are passed in, so the rotation runs
 * against a fake PostgREST in tests and never against a client built at import.
 */

type Admin = SupabaseClient<Database>;
type Tables = Database["public"]["Tables"];

export const BATCH_SIZE = 100;

export type Counts = { scanned: number; rotated: number; skipped: number; unreadable: number };

/**
 * One sealed row as the rotation reads it. `id` is the value of its table's unique key
 * (SealedSpec.key), selected under that name, which is also the id its associated data binds: not
 * necessarily the row's own `id` column.
 */
const SealedRowSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  key_id: z.string(),
  iv: z.string(),
  ciphertext: z.string(),
  auth_tag: z.string(),
});
export type SealedRow = z.infer<typeof SealedRowSchema>;
const SealedRowsSchema = z.array(SealedRowSchema);

/** One table of sealed rows: how to page through it, bind a row's ciphertext, and replace it. */
export type SealedTable = {
  label: string;
  aad: (row: SealedRow) => string;
  /** Rows not on the current key, after `cursor` by the table's unique key, at most BATCH_SIZE. */
  page: (cursor: string | null) => Promise<SealedRow[]>;
  /** Compare-and-set on the old key id and IV. False when the row changed since it was read. */
  replace: (row: SealedRow, sealed: Pick<SealedRow, "key_id" | "iv" | "ciphertext" | "auth_tag">) => Promise<boolean>;
  remaining: () => Promise<number | null>;
};

/** Every table whose rows carry the sealed columns, read from the generated types. */
type SealedTableName = { [T in keyof Tables]: "auth_tag" extends keyof Tables[T]["Row"] ? T : never }[keyof Tables];

type SealedSpec<T extends SealedTableName> = Readonly<{
  table: T;
  /**
   * A unique, ordered key of the table: the keyset cursor `page` filters with `gt`, the row the
   * compare-and-set targets, and the id the associated data binds.
   */
  key: keyof Tables[T]["Row"] & string;
  aad: (workspaceId: string, id: string) => string;
}>;

/**
 * Every table holding secrets sealed under the encryption key: connection credentials, alert
 * channel URLs, then per-connection webhook endpoint secrets. A sealed table missing here would keep
 * its rows on the old key while "remaining" reads 0, and they would become unreadable once that key
 * is gone (#764), so the record is typed over every table with the sealed columns: a new one fails
 * the typecheck until it is listed. `oauth_states` seals its code verifier under other column
 * names and is not rotated: its rows expire within minutes (docs/operations/deploy.md).
 */
const SEALED: { readonly [T in SealedTableName]: SealedSpec<T> } = {
  connection_credentials: { table: "connection_credentials", key: "connection_id", aad: credentialAad },
  notification_destination_secrets: { table: "notification_destination_secrets", key: "destination_id", aad: destinationSecretAad },
  // Keyed by connection_id rather than the endpoint's own id: it is unique (one endpoint per
  // connection, webhook_endpoints_connection_id_key, which also indexes the keyset order) and it
  // is what the associated data binds, so the row shape and AAD match the other tables.
  webhook_endpoints: { table: "webhook_endpoints", key: "connection_id", aad: webhookEndpointSecretAad },
};

/** The tables in SEALED, in its order, read and written with `supabase` against the current `keyId`. */
export function sealedTables(supabase: Admin, keyId: string): SealedTable[] {
  return Object.values(SEALED).map((spec) => sealedTable(supabase, keyId, spec));
}

/**
 * The page, compare-and-set, and count of one table, written once for all of them. The key column
 * reaches PostgREST as a plain string, its untyped column overload (SEALED is what checks it is a
 * column of the table), and is selected renamed to `id`. The typed client cannot infer rows from a
 * select built that way, so they are parsed instead, and a shape error names the table, never a
 * value.
 */
function sealedTable(
  supabase: Admin,
  keyId: string,
  { table, key, aad }: Readonly<{ table: SealedTableName; key: string; aad: (workspaceId: string, id: string) => string }>,
): SealedTable {
  return {
    label: table,
    aad: (row) => aad(row.workspace_id, row.id),
    async page(cursor) {
      let query = supabase
        .from(table)
        .select(`id:${key}, workspace_id, key_id, iv, ciphertext, auth_tag`)
        .neq("key_id", keyId)
        .order(key, { ascending: true })
        .limit(BATCH_SIZE);
      if (cursor !== null) query = query.gt(key, cursor);
      const { data, error } = await query;
      if (error) throw new Error(`Reading ${table} failed (code ${error.code}).`);
      const rows = SealedRowsSchema.safeParse(data);
      if (!rows.success) throw new Error(`Reading ${table} returned rows of an unexpected shape.`);
      return rows.data;
    },
    async replace(row, sealed) {
      const { data, error } = await supabase
        .from(table)
        .update({ ...sealed, updated_at: new Date().toISOString() })
        .eq(key, row.id)
        .eq("key_id", row.key_id)
        .eq("iv", row.iv)
        .select(key);
      if (error) throw new Error(`Updating ${table} failed (code ${error.code}).`);
      return data.length > 0;
    },
    async remaining() {
      const { count, error } = await supabase.from(table).select(key, { count: "exact", head: true }).neq("key_id", keyId);
      if (error) throw new Error(`Counting ${table} failed (code ${error.code}).`);
      return count;
    },
  };
}

export async function rotate(table: SealedTable): Promise<Counts> {
  const counts: Counts = { scanned: 0, rotated: 0, skipped: 0, unreadable: 0 };
  // Keyset pagination by the table's unique key: rotated rows drop out of the filter, so offsets
  // would skip rows, while a cursor visits each remaining row exactly once per run.
  let cursor: string | null = null;
  for (;;) {
    const rows = await table.page(cursor);
    for (const row of rows) {
      counts.scanned += 1;
      const aad = table.aad(row);
      let plaintext: string;
      try {
        plaintext = decryptSecret(encryptedFromRow(row), aad);
      } catch (decryptError) {
        if (decryptError instanceof UnknownEncryptionKeyError || decryptError instanceof DecryptionFailedError) {
          counts.unreadable += 1;
          continue;
        }
        throw decryptError;
      }
      // No row matched: the app replaced this secret since it was read, so the newer value
      // (already under the current key, or picked up on the next run) wins.
      if (await table.replace(row, encryptedToColumns(encryptSecret(plaintext, aad)))) counts.rotated += 1;
      else counts.skipped += 1;
    }
    const last = rows.at(-1);
    if (last === undefined || rows.length < BATCH_SIZE) break;
    cursor = last.id;
  }
  return counts;
}

/** The line printed for one table: counts only, never a key, a row id, or a value. */
export function summaryLine(label: string, counts: Counts, remaining: number | null): string {
  return `${label}: scanned ${counts.scanned}, rotated ${counts.rotated}, skipped ${counts.skipped} (changed concurrently), unreadable ${counts.unreadable}, remaining on old keys ${remaining ?? "unknown"}.`;
}

/**
 * Rotates every table in turn and prints one summary line each. Answers the process exit code: 1
 * when any row in any table was unreadable, since those secrets need reconnecting, else 0.
 */
export async function rotateAll(tables: readonly SealedTable[], print: (line: string) => void): Promise<number> {
  let unreadable = 0;
  for (const table of tables) {
    const counts = await rotate(table);
    unreadable += counts.unreadable;
    print(summaryLine(table.label, counts, await table.remaining()));
  }
  return unreadable > 0 ? 1 : 0;
}
