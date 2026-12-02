/**
 * The Supabase project an operator script acts on, for its output lines (issue #785). The scripts
 * load `.env.local` when it exists, and a shell variable wins over it, so the output says which
 * project was written and where its URL came from. Only the host is printed, never a key.
 */
export type ScriptTarget = { host: string; fromEnvLocal: boolean };

/**
 * `shellUrl` is `NEXT_PUBLIC_SUPABASE_URL` before `.env.local` was loaded, `url` the validated one
 * the client uses. The shell value is unset exactly when `.env.local` supplied it.
 */
export function scriptTarget(shellUrl: string | undefined, url: string): ScriptTarget {
  return { host: new URL(url).host, fromEnvLocal: shellUrl === undefined };
}

/** Suffix for every success line a script prints, such as `Invited a@b.c on project x.supabase.co (URL from .env.local)`. Error lines carry none. */
export function describeTarget({ host, fromEnvLocal }: ScriptTarget): string {
  return `on project ${host} (URL from ${fromEnvLocal ? ".env.local" : "the shell environment"})`;
}
