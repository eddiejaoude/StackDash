import { describe, expect, it } from "vitest";

import { instantMicros, isAfter, isUnread, laterUnread, unreadBadgeLabel, type UnreadCount } from "./unread";

describe("instantMicros", () => {
  it.each([
    ["Postgres's own spelling, microseconds and offset", "2026-11-28T10:00:00.123456+00:00", Date.UTC(2026, 10, 28, 10) * 1000 + 123_456],
    ["a Z offset and milliseconds", "2026-11-28T10:00:00.123Z", Date.UTC(2026, 10, 28, 10) * 1000 + 123_000],
    ["no fraction at all", "2026-11-28T10:00:00Z", Date.UTC(2026, 10, 28, 10) * 1000],
    ["a short fraction, padded", "2026-11-28T10:00:00.5Z", Date.UTC(2026, 10, 28, 10) * 1000 + 500_000],
  ])("reads %s", (_title, iso, micros) => {
    expect(instantMicros(iso)).toBe(micros);
  });

  it("reads one instant the same however it is spelled", () => {
    expect(instantMicros("2026-11-28T10:00:00.500000+00:00")).toBe(instantMicros("2026-11-28T11:00:00.5+01:00"));
  });

  it.each([["an empty string", ""], ["not a date", "yesterday"]])("is NaN for %s", (_title, iso) => {
    expect(instantMicros(iso)).toBeNaN();
  });
});

describe("isAfter", () => {
  it("tells apart two instants within one millisecond, which Date.parse cannot", () => {
    expect(isAfter("2026-11-28T10:00:00.000301+00:00", "2026-11-28T10:00:00.000300+00:00")).toBe(true);
    expect(Date.parse("2026-11-28T10:00:00.000301Z") > Date.parse("2026-11-28T10:00:00.000300Z")).toBe(false);
  });

  it("is false for an equal instant and for an unreadable one", () => {
    expect(isAfter("2026-11-28T10:00:00Z", "2026-11-28T10:00:00.000000+00:00")).toBe(false);
    expect(isAfter("not a date", "2026-11-28T10:00:00Z")).toBe(false);
  });
});

describe("isUnread", () => {
  const LAST = "2026-11-28T10:00:00.000500+00:00";

  it.each([
    ["never opened by this side", null, true],
    ["read before the last message", "2026-11-28T09:59:59.999999+00:00", true],
    ["read one microsecond before the last message", "2026-11-28T10:00:00.000499+00:00", true],
    ["read exactly through the last message", LAST, false],
    ["read after the last message", "2026-11-28T10:00:01+00:00", false],
  ])("%s", (_title, readAt, expected) => {
    expect(isUnread(LAST, readAt)).toBe(expected);
  });

  it("never raises a badge for a timestamp it cannot read", () => {
    expect(isUnread("not a date", null)).toBe(false);
    expect(isUnread("not a date", LAST)).toBe(false);
  });
});

describe("laterUnread", () => {
  // The CI failure of PR #682: the panel's list read counted 1 before the mark-read committed, the
  // mark-read counted 0 after it, and the list's answer arrived last.
  const BEFORE_MARK: UnreadCount = { count: 1, countedAt: "2026-11-28T18:52:03.850000+00:00" };
  const AFTER_MARK: UnreadCount = { count: 0, countedAt: "2026-11-28T18:52:03.900000+00:00" };

  it("keeps the newer count when an older one arrives after it", () => {
    expect(laterUnread(AFTER_MARK, BEFORE_MARK)).toBe(AFTER_MARK);
  });

  it("takes a newer count over the one held", () => {
    expect(laterUnread(BEFORE_MARK, AFTER_MARK)).toBe(AFTER_MARK);
  });

  it("tells apart counts one microsecond apart, which Date.parse cannot", () => {
    const later: UnreadCount = { count: 2, countedAt: "2026-11-28T18:52:03.850001+00:00" };
    expect(laterUnread(BEFORE_MARK, later)).toBe(later);
    expect(laterUnread(later, BEFORE_MARK)).toBe(later);
  });

  it("keeps the count held on a tie, however the other is spelled", () => {
    const same: UnreadCount = { count: 3, countedAt: "2026-11-28T19:52:03.85+01:00" };
    expect(laterUnread(BEFORE_MARK, same)).toBe(BEFORE_MARK);
  });

  it.each([
    ["nothing held, a count answered", null, AFTER_MARK, AFTER_MARK],
    ["a count held, nothing answered (unknown)", AFTER_MARK, null, AFTER_MARK],
    ["nothing either way", null, null, null],
  ])("%s", (_title, current, next, expected) => {
    expect(laterUnread(current, next)).toBe(expected);
  });

  it("never lets a count whose time cannot be read replace one, and replaces one whose time cannot be read", () => {
    const unreadable: UnreadCount = { count: 5, countedAt: "not a date" };
    expect(laterUnread(AFTER_MARK, unreadable)).toBe(AFTER_MARK);
    expect(laterUnread(null, unreadable)).toBeNull();
    expect(laterUnread(unreadable, AFTER_MARK)).toBe(AFTER_MARK);
  });
});

describe("unreadBadgeLabel", () => {
  it.each([
    [0, null],
    [-1, null],
    [Number.NaN, null],
    [1, "1"],
    [99, "99"],
    [100, "99+"],
    [250, "99+"],
  ])("%s threads show %s", (count, label) => {
    expect(unreadBadgeLabel(count, 100)).toBe(label);
  });
});
