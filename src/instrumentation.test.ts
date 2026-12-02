import type { Instrumentation } from "next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { onRequestError } from "@/instrumentation";

type ErrorRequest = Parameters<Instrumentation.onRequestError>[1];
type ErrorContext = Parameters<Instrumentation.onRequestError>[2];

// Synthetic values, each unique, so a test can prove none of them reaches the log.
const TOKEN = "unsubscribe-token-fixture-811";
const COOKIE = "session-cookie-fixture-811";
const AUTHORIZATION = "authorization-fixture-811";

const REQUEST: ErrorRequest = {
  path: `/unsubscribe?token=${TOKEN}`,
  method: "GET",
  headers: {
    cookie: `sb-127-auth-token=${COOKIE}`,
    authorization: `Bearer ${AUTHORIZATION}`,
    "x-forwarded-for": "203.0.113.7",
  },
};

const RENDER: ErrorContext = {
  routerKind: "App Router",
  routePath: "/unsubscribe/page",
  routeType: "render",
  renderSource: "react-server-components",
  revalidateReason: undefined,
};

let written: string[] = [];

beforeEach(() => {
  written = [];
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  const capture = (chunk: string | Uint8Array): boolean => {
    written.push(String(chunk));
    return true;
  };
  vi.spyOn(process.stdout, "write").mockImplementation(capture);
  vi.spyOn(process.stderr, "write").mockImplementation(capture);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** A thrown error as Next.js hands it over: the digest is an own property it set on the error. */
function renderError(message: string, digest: unknown): Error {
  return Object.assign(new Error(message), { digest });
}

function records(): Record<string, unknown>[] {
  return written.map((line): Record<string, unknown> => JSON.parse(line));
}

describe("onRequestError", () => {
  it("writes one error record with the digest the boundary shows and the route it failed on", async () => {
    await onRequestError(renderError("Too many memberships", "1904581764"), REQUEST, RENDER);

    expect(records()).toEqual([
      expect.objectContaining({
        level: "error",
        event: "request.failed",
        digest: "1904581764",
        routePath: "/unsubscribe/page",
        routeType: "render",
        renderSource: "react-server-components",
        error: expect.objectContaining({ name: "Error", message: "Too many memberships" }),
      }),
    ]);
    expect(written[0]?.endsWith("\n")).toBe(true);
  });

  it("leaves out the query string token, the headers, and the cookies of the request", async () => {
    await onRequestError(renderError("Too many memberships", "1904581764"), REQUEST, RENDER);

    const [line] = written;
    expect(line).toBeDefined();
    for (const value of [TOKEN, "?token=", COOKIE, AUTHORIZATION, "203.0.113.7", "/unsubscribe?"]) {
      expect(line).not.toContain(value);
    }
    expect(records()[0]).not.toHaveProperty("request");
    expect(records()[0]).not.toHaveProperty("path");
    expect(records()[0]).not.toHaveProperty("headers");
  });

  it("redacts a credential in the error message", async () => {
    const secret = ["ghp_", "16C7e42F292c6912E7710c838347Ae178B4a"].join("");
    await onRequestError(renderError(`provider said token ${secret}`, "42"), REQUEST, RENDER);

    expect(written[0]).not.toContain(secret);
    expect(records()[0]).toMatchObject({ digest: "42", error: { message: "provider said token [redacted]" } });
  });

  // A route handler error reaches onRequestError as thrown (build/templates/app-route.js in
  // node_modules/next/dist): no React render gave it a digest, and there is no render source.
  it("leaves the digest and render source out for a route handler error with no digest", async () => {
    await onRequestError(new Error("upstream timed out"), { ...REQUEST, method: "POST" }, {
      routerKind: "App Router",
      routePath: "/api/notifications/unsubscribe/route",
      routeType: "route",
      revalidateReason: undefined,
    });

    const [record] = records();
    expect(records()).toHaveLength(1);
    expect(record).toMatchObject({ event: "request.failed", routePath: "/api/notifications/unsubscribe/route", routeType: "route" });
    expect(record).not.toHaveProperty("digest");
    expect(record).not.toHaveProperty("renderSource");
  });

  const unusableDigests: readonly { name: string; digest: unknown }[] = [
    { name: "an empty string", digest: "" },
    { name: "a number", digest: 1904581764 },
    { name: "null", digest: null },
    { name: "undefined", digest: undefined },
  ];

  it.each(unusableDigests)("leaves out a digest that is $name", async ({ digest }) => {
    await onRequestError(renderError("render failed", digest), REQUEST, RENDER);

    expect(records()).toHaveLength(1);
    expect(records()[0]).not.toHaveProperty("digest");
  });

  const thrownValues: readonly { name: string; thrown: unknown; logged: unknown }[] = [
    { name: "a string", thrown: "render failed", logged: "render failed" },
    { name: "null", thrown: null, logged: null },
    { name: "a plain object with a digest", thrown: { digest: "7", reason: "x" }, logged: { digest: "7", reason: "x" } },
  ];

  it.each(thrownValues)("writes one record when the thrown value is $name", async ({ thrown, logged }) => {
    await onRequestError(thrown, REQUEST, RENDER);

    expect(records()).toHaveLength(1);
    expect(records()[0]).toMatchObject({ event: "request.failed", routePath: "/unsubscribe/page" });
    expect(records()[0]?.error).toEqual(logged);
  });

  it("writes nothing in the edge runtime, which has no process.stderr for the logger", async () => {
    vi.stubEnv("NEXT_RUNTIME", "edge");

    await onRequestError(renderError("render failed", "1904581764"), REQUEST, RENDER);

    expect(written).toEqual([]);
  });
});
