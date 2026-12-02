import { describe, expect, it } from "vitest";

import { describeTarget, scriptTarget } from "./script-target";

describe("scriptTarget", () => {
  it("names the host and says .env.local supplied the URL when the shell had none", () => {
    const target = scriptTarget(undefined, "http://127.0.0.1:54321");
    expect(describeTarget(target)).toBe("on project 127.0.0.1:54321 (URL from .env.local)");
  });

  it("says the shell supplied the URL and prints only the host, never user info, path, or query", () => {
    const url = "https://user:secret@abcdefgh.supabase.co/rest/v1?apikey=secret";
    expect(describeTarget(scriptTarget(url, url))).toBe(
      "on project abcdefgh.supabase.co (URL from the shell environment)",
    );
  });
});
