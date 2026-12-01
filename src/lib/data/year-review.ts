import "server-only";

import { formatUtcDate } from "@/lib/format";
import { createSupabaseMetricStore } from "@/lib/public-metrics/supabase-store";
import { computeYearReview, type YearReview, type YearSlideId } from "@/lib/public-metrics/yearly";
import { createClient } from "@/lib/supabase/server";

/*
 * The year in review's figures for one workspace (#151, slides #262). Reads run as the signed-in
 * member, so row level security limits them to workspaces they belong to, and the review's counting
 * functions check membership themselves; the caller has checked membership too. Each surface (the
 * year page and its slide image route) calls it once per request; the image route asks for its one
 * slide, so it skips the reads the others need.
 */

export async function loadYearReview(workspaceId: string, year: number, now: Date, slides?: readonly YearSlideId[]): Promise<YearReview> {
  const supabase = await createClient();
  return computeYearReview(createSupabaseMetricStore(supabase, workspaceId, { kind: "workspace" }), year, now, slides);
}

/**
 * True when the workspace stores at least one activity event or usage snapshot dated in `year`, so
 * the dashboard offers the year in review only once it has something to show (#704). The year runs
 * from 1 January 00:00 UTC up to the next, like `hasYearStarted` and `isYearComplete`. Each read
 * asks for one row. Reads run as the signed-in member, as `loadYearReview` does.
 *
 * Measured with `explain (analyze, buffers)` as a member, with 1,012,983 events and 574,065
 * snapshots across 203 workspaces: every read, a hit or a miss (a workspace with no rows, or rows
 * only in the year before), custom or generic plan, is an index range scan on
 * activity_events_workspace_timeline_idx (index only) or usage_snapshots_workspace_date_idx with
 * the workspace and both year bounds as index conditions, in 0.07 to 1.3 ms. On a few thousand rows
 * the planner may pick a sequential scan instead, which costs nothing at that size. An `order by`
 * on the date is not needed for the index and made the small-table snapshot read worse, so there
 * is none.
 */
export async function hasYearData(workspaceId: string, year: number): Promise<boolean> {
  const supabase = await createClient();
  const start = new Date(Date.UTC(year, 0, 1));
  const end = new Date(Date.UTC(year + 1, 0, 1));
  const [events, snapshots] = await Promise.all([
    supabase
      .from("activity_events")
      .select("id")
      .eq("workspace_id", workspaceId)
      .gte("occurred_at", start.toISOString())
      .lt("occurred_at", end.toISOString())
      .limit(1),
    supabase
      .from("usage_snapshots")
      .select("id")
      .eq("workspace_id", workspaceId)
      .gte("snapshot_date", formatUtcDate(start))
      .lt("snapshot_date", formatUtcDate(end))
      .limit(1),
  ]);
  if (events.error) throw new Error("Failed to check for events in the year", { cause: events.error });
  if (snapshots.error) throw new Error("Failed to check for snapshots in the year", { cause: snapshots.error });
  return events.data.length > 0 || snapshots.data.length > 0;
}
