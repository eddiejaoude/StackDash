import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { joinLaunchList } from "./actions";

/*
 * The coming soon page's launch list (#683): through the real action, environment, logger, and
 * `resend` SDK, with only `fetch`, the request headers, and the database counter replaced. Requests
 * are read as the SDK sends them, and log lines from the process streams, so "the address never
 * goes in a log" is checked against what is actually written.
 */

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-forwarded-for": "203.0.113.7" }) }));

const EMAIL = "visitor@example.com";
const KEY = "re_launch_list_test";
const SEGMENT = "segment-683";
const IDLE = { status: "idle" } as const;
const RESEND = "https://api.resend.com";

type Sent = Readonly<{ method: string; url: string; body: unknown; authorization: string | null }>;
type Reply = Readonly<{ status: number; body: unknown }>;

const NOT_FOUND: Reply = { status: 404, body: { statusCode: 404, name: "not_found", message: "Contact not found" } };
const CONTACT: Reply = { status: 200, body: { object: "contact", id: "contact-1", email: EMAIL, unsubscribed: true } };
const CREATED: Reply = { status: 201, body: { object: "contact", id: "contact-2" } };
const ADDED: Reply = { status: 200, body: { id: SEGMENT } };
const RATE_LIMITED: Reply = { status: 429, body: { statusCode: 429, name: "rate_limit_exceeded", message: "Too many requests" } };

let sent: Sent[] = [];
let logged: string[] = [];
let replies: { lookup: Reply; create: Reply; add: Reply };

function reply({ status, body }: Reply): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Resend's API as the three calls see it, recording each request. */
async function fakeResend(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const method = init?.method ?? "GET";
  const raw = init?.body;
  sent.push({
    method,
    url,
    body: typeof raw === "string" ? JSON.parse(raw) : null,
    authorization: new Headers(init?.headers).get("authorization"),
  });
  if (method === "GET" && url.startsWith(`${RESEND}/contacts/`)) return reply(replies.lookup);
  if (method === "POST" && url === `${RESEND}/contacts`) return reply(replies.create);
  if (method === "POST" && url.includes("/segments/")) return reply(replies.add);
  return reply({ status: 500, body: { statusCode: 500, name: "application_error", message: "unexpected request" } });
}

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}

// A person whose page had been open a minute when they pressed the button.
function submission(email: string, extra: Record<string, string> = {}): FormData {
  return form({ email, website: "", elapsed: "60000", ...extra });
}

beforeEach(() => {
  vi.stubEnv("STACKDASH_COMING_SOON", "1");
  vi.stubEnv("STACKDASH_LAUNCH_LIST_RESEND_API_KEY", KEY);
  vi.stubEnv("STACKDASH_LAUNCH_LIST_SEGMENT_ID", SEGMENT);
  vi.stubEnv("STACKDASH_ENCRYPTION_KEY", Buffer.alloc(32, 7).toString("base64"));
  vi.stubEnv("STACKDASH_ENCRYPTION_KEYS_PREVIOUS", "");
  vi.stubEnv("STACKDASH_TRUSTED_PROXY_COUNT", "");
  vi.stubEnv("VERCEL", "");
  vi.stubEnv("RESEND_BASE_URL", "https://elsewhere.example.com");
  sent = [];
  logged = [];
  replies = { lookup: NOT_FOUND, create: CREATED, add: ADDED };
  vi.stubGlobal("fetch", vi.fn(fakeResend));
  rpc.mockResolvedValue({ data: 1, error: null });
  const capture = (chunk: string | Uint8Array): boolean => {
    logged.push(String(chunk));
    return true;
  };
  vi.spyOn(process.stdout, "write").mockImplementation(capture);
  vi.spyOn(process.stderr, "write").mockImplementation(capture);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rpc.mockReset();
});

describe("joinLaunchList", () => {
  it("creates a new address as a subscribed contact in the segment, on Resend's own API with the launch list key", async () => {
    await expect(joinLaunchList(IDLE, submission(`  ${EMAIL} `))).resolves.toEqual({ status: "saved" });

    expect(sent.map(({ method, url }) => `${method} ${url}`)).toEqual([`GET ${RESEND}/contacts/${EMAIL}`, `POST ${RESEND}/contacts`]);
    expect(sent[1]?.body).toMatchObject({ email: EMAIL, unsubscribed: false, segments: [{ id: SEGMENT }] });
    expect(sent.every((request) => request.authorization === `Bearer ${KEY}`)).toBe(true);
    expect(logged).toEqual([]);
  });

  it("only adds an address Resend already has to the segment, never writing its contact, so an unsubscribe stands", async () => {
    replies.lookup = CONTACT;

    await expect(joinLaunchList(IDLE, submission(EMAIL))).resolves.toEqual({ status: "saved" });

    expect(sent.map(({ method, url }) => `${method} ${url}`)).toEqual([
      `GET ${RESEND}/contacts/${EMAIL}`,
      `POST ${RESEND}/contacts/${EMAIL}/segments/${SEGMENT}`,
    ]);
  });

  it("still says saved when adding an existing contact to the segment fails, and logs it without the address", async () => {
    replies.lookup = CONTACT;
    replies.add = RATE_LIMITED;

    await expect(joinLaunchList(IDLE, submission(EMAIL))).resolves.toEqual({ status: "saved" });

    expect(logged.join("")).toContain('"event":"launch_list.segment_add_failed"');
    expect(logged.join("")).not.toContain(EMAIL);
  });

  it.each([
    ["the lookup", { lookup: RATE_LIMITED }, "launch_list.lookup_failed"],
    ["creating the contact", { create: RATE_LIMITED }, "launch_list.create_failed"],
  ])("fails with a reference when Resend refuses %s, and logs it without the address", async (_title, override, event) => {
    replies = { ...replies, ...override };

    const result = await joinLaunchList(IDLE, submission(EMAIL));

    if (result.status !== "failed") throw new Error(`expected a failure, got ${result.status}`);
    const lines = logged.join("");
    expect(lines).toContain(`"event":"${event}"`);
    expect(lines).toContain(result.referenceId);
    expect(lines).not.toContain(EMAIL);
  });

  it("fails with a reference when Resend cannot be reached", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))));

    await expect(joinLaunchList(IDLE, submission(EMAIL))).resolves.toMatchObject({ status: "failed", email: EMAIL });
    expect(logged.join("")).toContain('"event":"launch_list.lookup_failed"');
  });

  describe("when the 10 second budget runs out", () => {
    // The action's AbortSignal.timeout, already fired, so the test needs no 10 second wait.
    beforeEach(() => {
      vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort(new DOMException("The operation timed out.", "TimeoutError")));
    });

    it("during a request: fails with a reference and logs the timeout", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_input: string, init?: RequestInit) => Promise.reject(init?.signal?.reason ?? new Error("no signal"))),
      );

      await expect(joinLaunchList(IDLE, submission(EMAIL))).resolves.toMatchObject({ status: "failed", email: EMAIL });
      const lines = logged.join("");
      expect(lines).toContain('"event":"launch_list.lookup_failed"');
      expect(lines).toContain("timed out after 10000 ms");
    });

    it("while reading an error answer: the SDK still answers an error rather than throwing, so the visitor gets a reference", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_input: string, init?: RequestInit) => ({
          ok: false,
          status: 503,
          headers: new Headers(),
          text: async () => Promise.reject(init?.signal?.reason ?? new Error("no signal")),
        })),
      );

      await expect(joinLaunchList(IDLE, submission(EMAIL))).resolves.toMatchObject({ status: "failed", email: EMAIL });
      const lines = logged.join("");
      expect(lines).toContain('"event":"launch_list.lookup_failed"');
      expect(lines).toContain("timed out after 10000 ms");
      expect(lines).not.toContain(EMAIL);
    });
  });

  it.each([
    ["empty", ""],
    ["without an @", "visitor.example.com"],
    ["without a dot in the domain", "visitor@example"],
    ["with a slash that would change the request path", "visitor/x@example.com"],
    ["with a backslash, which URL parsing reads as a slash", "visitor\\..\\x@example.com"],
    ["with a question mark", "visitor?@example.com"],
    ["one character over Resend's 320", `${"a".repeat(309)}@example.com`],
  ])("refuses an address %s without calling Resend", async (_title, email) => {
    await expect(joinLaunchList(IDLE, submission(email))).resolves.toEqual({ status: "invalid", email });
    expect(sent).toEqual([]);
  });

  it("accepts an address of exactly 320 characters, Resend's limit", async () => {
    const email = `${"a".repeat(308)}@example.com`;
    expect(email).toHaveLength(320);
    await expect(joinLaunchList(IDLE, submission(email))).resolves.toEqual({ status: "saved" });
  });

  it("tells a bot that filled the honeypot it worked, and saves nothing", async () => {
    await expect(joinLaunchList(IDLE, submission(EMAIL, { website: "https://spam.example.com" }))).resolves.toEqual({ status: "saved" });
    expect(sent).toEqual([]);
  });

  it.each([
    ["1999 ms, too fast for a person", "1999", false],
    ["2000 ms", "2000", true],
    ["not a number", "soon", false],
    ["negative", "-5000", false],
    ["absent, as when the form posted before JavaScript ran", "", true],
  ])("with the page open for %s: saves only when a person could have typed it", async (_title, elapsed, saves) => {
    await expect(joinLaunchList(IDLE, submission(EMAIL, { elapsed }))).resolves.toEqual({ status: "saved" });
    expect(sent.length > 0).toBe(saves);
  });

  it.each([
    ["the fifth signup this minute from one address", 5, "saved"],
    ["the sixth", 6, "limited"],
  ])("counts by a hash of the network address: %s is %s", async (_title, count, status) => {
    rpc.mockResolvedValue({ data: count, error: null });

    const result = await joinLaunchList(IDLE, submission(EMAIL));

    expect(result.status).toBe(status);
    expect(sent.length > 0).toBe(status === "saved");
    const [name, args] = rpc.mock.calls[0] ?? [];
    expect(name).toBe("bump_public_rate_limit");
    expect(JSON.stringify(args)).toMatch(/^\{"p_ip_hash":"[0-9a-f]{64}"\}$/);
  });

  it("lets the signup through and logs it when the counter cannot count", async () => {
    rpc.mockResolvedValue({ data: null, error: { message: "connection refused" } });

    await expect(joinLaunchList(IDLE, submission(EMAIL))).resolves.toEqual({ status: "saved" });
    expect(logged.join("")).toContain('"event":"launch_list.rate_limit_failed"');
  });

  it("refuses every request while the coming soon page is off, as only a script can send one then", async () => {
    vi.stubEnv("STACKDASH_COMING_SOON", "");

    await expect(joinLaunchList(IDLE, submission(EMAIL))).resolves.toMatchObject({ status: "failed", email: EMAIL });
    expect(sent).toEqual([]);
    expect(rpc).not.toHaveBeenCalled();
    expect(logged.join("")).toContain('"event":"launch_list.refused_page_off"');
  });

  it.each([
    ["neither variable is set", { key: "", segment: "" }, "STACKDASH_LAUNCH_LIST_SEGMENT_ID are not set"],
    ["only the key is set", { key: KEY, segment: "" }, "STACKDASH_LAUNCH_LIST_SEGMENT_ID is not set"],
    ["only the segment is set", { key: "", segment: SEGMENT }, "STACKDASH_LAUNCH_LIST_RESEND_API_KEY is not set"],
  ])("fails with a reference when %s, and the log names what is missing", async (_title, { key, segment }, missing) => {
    vi.stubEnv("STACKDASH_LAUNCH_LIST_RESEND_API_KEY", key);
    vi.stubEnv("STACKDASH_LAUNCH_LIST_SEGMENT_ID", segment);

    await expect(joinLaunchList(IDLE, submission(EMAIL))).resolves.toMatchObject({ status: "failed", email: EMAIL });
    expect(logged.join("")).toContain(missing);
    expect(sent).toEqual([]);
  });
});
