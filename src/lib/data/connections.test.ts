import { beforeEach, describe, expect, it, vi } from "vitest";

import { listConnectedProviders } from "./connections";

/*
 * How listConnectedProviders reads past one request (#701). The query builder is replaced by one
 * that records each request's calls and answers requests in order, so the test pins which rows a
 * follow-up request asks for and the set that comes back.
 */

type Call = { method: string; args: unknown[] };
type Result = { data: { provider: string }[] | null; error: { message: string } | null };

const { requests, answers } = vi.hoisted(() => ({
  requests: [] as Call[][],
  answers: [] as Result[],
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    from() {
      const calls: Call[] = [];
      const answer = answers[requests.length] ?? { data: [], error: null };
      requests.push(calls);
      const builder = {
        then(resolve: (value: Result) => unknown, reject: (reason: unknown) => unknown) {
          return Promise.resolve(answer).then(resolve, reject);
        },
      };
      for (const method of ["select", "eq", "neq", "gt", "order", "limit"]) {
        Object.assign(builder, {
          [method]: (...args: unknown[]) => {
            calls.push({ method, args });
            return builder;
          },
        });
      }
      return builder;
    },
  }),
}));

const PAGE_SIZE = 100;

function argsOf(request: Call[] | undefined, method: string): unknown[][] {
  return (request ?? []).filter((call) => call.method === method).map((call) => call.args);
}

beforeEach(() => {
  requests.length = 0;
  answers.length = 0;
});

describe("listConnectedProviders", () => {
  it("answers in one request with each provider once, leaving disconnected connections out", async () => {
    answers.push({ data: [{ provider: "vercel" }, { provider: "vercel" }, { provider: "fake" }], error: null });
    const providers = await listConnectedProviders("workspace-one-request");
    expect([...providers].sort()).toEqual(["fake", "vercel"]);
    expect(requests).toHaveLength(1);
    expect(argsOf(requests[0], "eq")).toEqual([["workspace_id", "workspace-one-request"]]);
    expect(argsOf(requests[0], "neq")).toEqual([["status", "revoked"]]);
  });

  it("answers an empty set for a workspace with no connections", async () => {
    const providers = await listConnectedProviders("workspace-empty");
    expect(providers.size).toBe(0);
    expect(requests).toHaveLength(1);
  });

  it("reads past a full page from after the last provider seen, so a provider beyond the first page still counts", async () => {
    // Rows come in the provider_id enum's order, which is declaration order: vercel, github, resend,
    // stripe, supabase, fake, then the providers appended later, gitlab last. So here github, then
    // stripe, then fake, then gitlab.
    answers.push({ data: Array.from({ length: PAGE_SIZE }, () => ({ provider: "github" })), error: null });
    answers.push({ data: [...Array.from({ length: PAGE_SIZE - 1 }, () => ({ provider: "stripe" })), { provider: "fake" }], error: null });
    answers.push({ data: [{ provider: "gitlab" }], error: null });
    const providers = await listConnectedProviders("workspace-many");
    expect([...providers].sort()).toEqual(["fake", "github", "gitlab", "stripe"]);
    expect(requests).toHaveLength(3);
    expect(argsOf(requests[0], "gt")).toEqual([]);
    expect(argsOf(requests[1], "gt")).toEqual([["provider", "github"]]);
    expect(argsOf(requests[2], "gt")).toEqual([["provider", "fake"]]);
  });

  it("throws with the database error as its cause", async () => {
    const failure = { message: "permission denied" };
    answers.push({ data: null, error: failure });
    await expect(listConnectedProviders("workspace-failing")).rejects.toMatchObject({
      message: "Failed to list connected providers",
      cause: failure,
    });
  });
});
