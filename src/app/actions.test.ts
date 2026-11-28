import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RESEND_API_URL } from "@/lib/env";

import { joinLaunchList } from "./actions";

/*
 * The coming soon page's launch list (#683): through the real action, environment, and logger, with
 * only Resend's client replaced. Log lines are read from the process streams, so "the address never
 * goes in a log" is checked against what is actually written.
 */

const { create, get, add, constructed } = vi.hoisted(() => ({
  create: vi.fn(),
  get: vi.fn(),
  add: vi.fn(),
  constructed: vi.fn(),
}));
vi.mock("resend", () => ({
  Resend: class {
    readonly contacts = { create, get, segments: { add } };
    constructor(apiKey: string, options: unknown) {
      constructed(apiKey, options);
    }
  },
}));

const EMAIL = "visitor@example.com";
const KEY = "re_launch_list_test";
const SEGMENT = "segment-683";
const IDLE = { status: "idle" } as const;
const OK = { data: { id: "contact-1" }, error: null };
const FAILED = (name: string) => ({ data: null, error: { name, message: "failed", statusCode: 422 } });

let logged: string[] = [];

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}

// A person who loaded the page a minute ago and typed `email`.
function submission(email: string, extra: Record<string, string> = {}): FormData {
  return form({ email, website: "", started: String(Date.now() - 60_000), ...extra });
}

beforeEach(() => {
  vi.stubEnv("STACKDASH_LAUNCH_LIST_RESEND_API_KEY", KEY);
  vi.stubEnv("STACKDASH_LAUNCH_LIST_SEGMENT_ID", SEGMENT);
  logged = [];
  const capture = (chunk: string | Uint8Array): boolean => {
    logged.push(String(chunk));
    return true;
  };
  vi.spyOn(process.stdout, "write").mockImplementation(capture);
  vi.spyOn(process.stderr, "write").mockImplementation(capture);
  create.mockResolvedValue(OK);
  get.mockResolvedValue(OK);
  add.mockResolvedValue(OK);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  create.mockReset();
  get.mockReset();
  add.mockReset();
  constructed.mockReset();
});

describe("joinLaunchList", () => {
  it("saves a new address as a subscribed contact in the launch list segment, through Resend's own API", async () => {
    vi.stubEnv("RESEND_BASE_URL", "https://elsewhere.example.com");

    await expect(joinLaunchList(IDLE, submission(`  ${EMAIL} `))).resolves.toEqual({ status: "saved" });

    expect(constructed).toHaveBeenCalledWith(KEY, { baseUrl: RESEND_API_URL });
    expect(create).toHaveBeenCalledWith(
      { email: EMAIL, unsubscribed: false, segments: [{ id: SEGMENT }] },
      { signal: expect.any(AbortSignal) },
    );
    expect(logged).toEqual([]);
  });

  it.each([
    ["empty", ""],
    ["without an @", "visitor.example.com"],
    ["without a dot in the domain", "visitor@example"],
    ["with a slash that would change the request path", "visitor/x@example.com"],
    ["with a question mark", "visitor?@example.com"],
    ["one character over Resend's 320", `${"a".repeat(309)}@example.com`],
  ])("refuses an address %s without calling Resend", async (_title, email) => {
    await expect(joinLaunchList(IDLE, submission(email))).resolves.toEqual({ status: "invalid", email: email.trim() });
    expect(create).not.toHaveBeenCalled();
  });

  it("accepts an address of exactly 320 characters, Resend's limit", async () => {
    const email = `${"a".repeat(308)}@example.com`;
    expect(email).toHaveLength(320);
    await expect(joinLaunchList(IDLE, submission(email))).resolves.toEqual({ status: "saved" });
    expect(create).toHaveBeenCalledOnce();
  });

  it("tells a bot that filled the honeypot it worked, and saves nothing", async () => {
    await expect(joinLaunchList(IDLE, submission(EMAIL, { website: "https://spam.example.com" }))).resolves.toEqual({ status: "saved" });
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    ["1999 ms after the page loaded, too fast for a person", 1999, false],
    ["2000 ms after the page loaded", 2000, true],
  ])("submitted %s: saves only when a person could have typed it", async (_title, elapsedMs, saves) => {
    vi.useFakeTimers({ now: new Date("2026-11-28T12:00:00Z"), toFake: ["Date"] });
    try {
      const result = await joinLaunchList(IDLE, submission(EMAIL, { started: String(Date.now() - elapsedMs) }));
      expect(result).toEqual({ status: "saved" });
      expect(create).toHaveBeenCalledTimes(saves ? 1 : 0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("saves without the load time, as a form posted before JavaScript ran does", async () => {
    await expect(joinLaunchList(IDLE, form({ email: EMAIL, website: "" }))).resolves.toEqual({ status: "saved" });
    expect(create).toHaveBeenCalledOnce();
  });

  it("adds an address Resend already has to the segment, keeping its subscription status", async () => {
    create.mockResolvedValue(FAILED("validation_error"));

    await expect(joinLaunchList(IDLE, submission(EMAIL))).resolves.toEqual({ status: "saved" });

    expect(get).toHaveBeenCalledWith({ email: EMAIL }, { signal: expect.any(AbortSignal) });
    expect(add).toHaveBeenCalledWith({ email: EMAIL, segmentId: SEGMENT }, { signal: expect.any(AbortSignal) });
  });

  it("still says saved when adding an existing contact to the segment fails, and logs it without the address", async () => {
    create.mockResolvedValue(FAILED("validation_error"));
    add.mockResolvedValue(FAILED("not_found"));

    await expect(joinLaunchList(IDLE, submission(EMAIL))).resolves.toEqual({ status: "saved" });

    expect(logged.join("")).toContain('"event":"launch_list.segment_add_failed"');
    expect(logged.join("")).not.toContain(EMAIL);
  });

  it("fails with a reference when Resend refuses both the new contact and the lookup, and logs it without the address", async () => {
    create.mockResolvedValue(FAILED("rate_limit_exceeded"));
    get.mockResolvedValue(FAILED("rate_limit_exceeded"));

    const result = await joinLaunchList(IDLE, submission(EMAIL));

    expect(result).toEqual({ status: "failed", email: EMAIL, referenceId: expect.any(String) });
    const line = logged.join("");
    expect(line).toContain('"event":"launch_list.save_failed"');
    expect(line).toContain(result.status === "failed" ? result.referenceId : "no reference");
    expect(line).not.toContain(EMAIL);
    expect(add).not.toHaveBeenCalled();
  });

  it.each([
    ["neither variable is set", { key: "", segment: "" }, "STACKDASH_LAUNCH_LIST_SEGMENT_ID are not set"],
    ["only the key is set", { key: KEY, segment: "" }, "STACKDASH_LAUNCH_LIST_SEGMENT_ID is not set"],
    ["only the segment is set", { key: "", segment: SEGMENT }, "STACKDASH_LAUNCH_LIST_RESEND_API_KEY is not set"],
  ])("fails with a reference when %s, and the log names what is missing", async (_title, { key, segment }, missing) => {
    vi.stubEnv("STACKDASH_LAUNCH_LIST_RESEND_API_KEY", key);
    vi.stubEnv("STACKDASH_LAUNCH_LIST_SEGMENT_ID", segment);

    const result = await joinLaunchList(IDLE, submission(EMAIL));

    expect(result).toEqual({ status: "failed", email: EMAIL, referenceId: expect.any(String) });
    expect(logged.join("")).toContain(missing);
    expect(constructed).not.toHaveBeenCalled();
  });
});
