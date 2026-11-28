"use client";

import { REALTIME_SUBSCRIBE_STATES, type RealtimeChannel } from "@supabase/supabase-js";
import { useEffect, useEffectEvent, useState } from "react";

import { redactFields } from "@/lib/log/redact";
import { liveSystemMessage } from "@/lib/realtime/arrivals";
import { createClient } from "@/lib/supabase/client";
import { SUPPORT_ACTIVITY_EVENT, supportActivity, supportUserTopic, type SupportActivity } from "@/lib/support/live";

/*
 * Support chat's Realtime topics in the browser (#680), joined the way LiveRefresh joins a workspace
 * topic (src/components/app/live-refresh.tsx): a private channel, the user's access token loaded
 * first with setAuth(), a join again after Realtime closes the channel, and the channel removed when
 * the component unmounts or the topic changes. Topics and payloads: src/lib/support/live.ts.
 *
 * A channel that listens for hints joins with `broadcast.replication_ready`, as LiveRefresh does:
 * Realtime then sends a `system` message once the replication connection that carries the
 * database's hints is up for this join, and closes the channel when it is not up within a minute,
 * which shows as offline rather than as a channel that says live and can receive nothing. The
 * channel is live from that message on, and every hint committed after it arrives. A write that
 * committed before it (between the page's server read and the join, or while a closed channel was
 * away) sent a hint this channel never got, and Broadcast does not replay it, so the listener reads
 * once through the server on every ready message, the first join's included (`onReady`). A hint
 * carries no content either, so the listener reads again on each one too.
 */

// realtime-js joins again on its own after an error or a timed out join, but not after Realtime
// closes the channel; this waits as long as LiveRefresh does before joining again.
const REJOIN_AFTER_CLOSE_MS = 10_000;

export type SupportChannelStatus = "connecting" | "live" | "offline";

type Hints = Readonly<{
  onActivity: (activity: SupportActivity) => void;
  /** The stream that carries the hints is ready for this join. */
  onReady: () => void;
}>;

type JoinOptions = Readonly<{
  topic: string;
  /** Tracks presence on the topic under this key: the user on their own topic, an operator on the operators' topic. */
  presenceKey: string | null;
  /** The database's hints, or null for a channel that only reads presence, which needs no stream. */
  hints: Hints | null;
  onPresence: ((keys: ReadonlySet<string>) => void) | null;
  onStatus: (status: SupportChannelStatus) => void;
}>;

/** Joins one private support topic until the returned function leaves it. */
function joinSupportTopic(options: JoinOptions): () => void {
  // The browser client is a singleton, so every channel shares the page's one socket.
  const supabase = createClient();
  const { hints } = options;
  let channel: RealtimeChannel | undefined;
  let rejoinTimer: number | undefined;
  let active = true;
  let closeReason: string | undefined;

  function track(joined: RealtimeChannel): void {
    if (options.presenceKey !== null) void joined.track({ online_at: new Date().toISOString() });
  }

  function subscribe(): void {
    if (!active) return;
    const presence = options.presenceKey === null ? {} : { key: options.presenceKey };
    const next = supabase.channel(options.topic, {
      config: {
        private: true,
        presence: { ...presence, enabled: options.onPresence !== null },
        ...(hints === null ? {} : { broadcast: { replication_ready: true } }),
      },
    });
    if (hints !== null) {
      next.on("broadcast", { event: SUPPORT_ACTIVITY_EVENT }, ({ payload }: { payload: unknown }) => {
        const activity = supportActivity(payload);
        if (activity !== null) hints.onActivity(activity);
      });
    }
    if (options.onPresence !== null) {
      const onPresence = options.onPresence;
      next.on("presence", { event: "sync" }, () => onPresence(new Set(Object.keys(next.presenceState()))));
    }
    next.on("system", {}, (payload: unknown) => {
      const message = liveSystemMessage(payload);
      if (message === null) return;
      if (!message.ok) {
        closeReason = message.message;
        return;
      }
      if (hints === null || !active) return;
      options.onStatus("live");
      // Presence tells the other side this tab will see a hint, which is what holds back email, so
      // a channel with hints shows its user online only once its stream is ready.
      track(next);
      hints.onReady();
    });
    channel = next.subscribe((status, error) => {
      if (status === REALTIME_SUBSCRIBE_STATES.SUBSCRIBED) {
        // A channel with hints is live, and its user online, once its stream is ready (above).
        if (hints === null) {
          options.onStatus("live");
          track(next);
        }
        return;
      }
      // The cleanup below removed it.
      if (!active) return;
      options.onStatus("offline");
      console.error(
        JSON.stringify({
          ...redactFields({ topic: options.topic, status, error, reason: closeReason }),
          level: "error",
          event: "support.realtime_subscribe_failed",
        }),
      );
      closeReason = undefined;
      if (status === REALTIME_SUBSCRIBE_STATES.CLOSED) rejoinTimer = window.setTimeout(subscribe, REJOIN_AFTER_CLOSE_MS);
    });
  }

  // A private channel is checked against the token the client holds when it joins, which
  // supabase-js loads asynchronously: setAuth() loads it first (see LiveRefresh).
  void supabase.realtime.setAuth().then(subscribe, subscribe);

  return () => {
    active = false;
    window.clearTimeout(rejoinTimer);
    if (channel !== undefined) void supabase.removeChannel(channel);
  };
}

export type SupportChannelOptions = Readonly<{
  /** `supportUserTopic(userId)` for the signed-in user, SUPPORT_OPERATORS_TOPIC for an operator, or null to stay off. */
  topic: string | null;
  /** Called with each hint. Read the thread or the list again through the server. */
  onActivity: (activity: SupportActivity) => void;
  /**
   * Called each time the channel's stream is ready, on the first join and after every rejoin: read
   * everything again through the server, since a hint sent before it never reached the channel.
   */
  onReady: () => void;
  /**
   * The signed-in user's id, to be shown online: on the user's own topic, so operators see them and
   * support email waits; on the operators' topic, so other operators' email skips them. A channel
   * that listens for hints tracks it only once its stream is ready, so nobody counts as online
   * while a hint could still miss them. Never pass an operator's id on a user's topic: Realtime
   * refuses that track.
   */
  presenceKey?: string;
}>;

/**
 * Listens to one support topic while mounted. Returns the channel's status, for a "live" or
 * "reconnecting" hint in the UI: live only once hints written from then on are certain to arrive.
 */
export function useSupportChannel({ topic, onActivity, onReady, presenceKey }: SupportChannelOptions): SupportChannelStatus {
  const [status, setStatus] = useState<SupportChannelStatus>("connecting");
  const activity = useEffectEvent((hint: SupportActivity) => onActivity(hint));
  const ready = useEffectEvent(() => onReady());

  useEffect(() => {
    if (topic === null) return;
    const leave = joinSupportTopic({
      topic,
      presenceKey: presenceKey ?? null,
      hints: { onActivity: (hint) => activity(hint), onReady: () => ready() },
      onPresence: null,
      onStatus: setStatus,
    });
    return () => {
      leave();
      setStatus("connecting");
    };
  }, [topic, presenceKey]);

  return status;
}

/** At most this many users' topics an operator joins at once for presence. */
export const MAX_PRESENCE_WATCH = 50;

/**
 * For operators: which of these users are online now, from presence on each user's own topic (the
 * user tracks there; no one else can). Joins one channel per id, up to MAX_PRESENCE_WATCH, and
 * leaves each when its id is no longer passed or the component unmounts. Pass the user ids of the
 * list rows on screen. Empty until each channel reports.
 */
export function useOnlineMembers(userIds: readonly string[]): ReadonlySet<string> {
  const [online, setOnline] = useState<ReadonlySet<string>>(() => new Set());
  // A string key, so a new array with the same ids does not join everything again.
  const key = [...new Set(userIds)].sort().slice(0, MAX_PRESENCE_WATCH).join(",");

  useEffect(() => {
    if (key === "") return;
    const ids = key.split(",");
    const leaves = ids.map((userId) =>
      joinSupportTopic({
        topic: supportUserTopic(userId),
        presenceKey: null,
        hints: null,
        onPresence: (keys) =>
          setOnline((previous) => {
            const next = new Set(previous);
            if (keys.size > 0) next.add(userId);
            else next.delete(userId);
            return next;
          }),
        onStatus: (status) => {
          if (status === "offline") setOnline((previous) => new Set([...previous].filter((id) => id !== userId)));
        },
      }),
    );
    return () => {
      for (const leave of leaves) leave();
      setOnline(new Set());
    };
  }, [key]);

  return online;
}
