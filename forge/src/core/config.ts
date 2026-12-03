import { z } from "zod";
import { COMMANDS, resolveKeys } from "./keymap";
import type { Keys } from "./keymap";
import { AccountIdSchema, FORGE_KINDS } from "./model";
import type { Account, BranchRef, ForgeKind } from "./model";
import { err, ok } from "./result";
import type { Result } from "./result";

export const SECTIONS = [
  "this_space",
  "review_requested",
  "mine",
  "assigned",
  "mentioned",
  "pipelines",
  "inbox",
] as const;
export type Section = (typeof SECTIONS)[number];

export const NOTIFY_EVENTS = [
  "review_requested",
  "ci_failed",
  "approved",
  "changes_requested",
  "merged",
  "mentioned",
] as const;
export type NotifyEvent = (typeof NOTIFY_EVENTS)[number];

export type Badge = "actionable" | "unread" | "off";

/** `~/.config/herdr-app/forge.json`, parsed. */
export interface Config {
  readonly pollSeconds: number;
  readonly pollHiddenSeconds: number;
  readonly accounts: readonly Account[];
  readonly sections: readonly Section[];
  /** Branches whose pipelines the mod shows, from `host/path@branch`. */
  readonly watch: readonly BranchRef[];
  /** Where your clones are: a path with `{host}` and `{path}`. */
  readonly clones: string;
  /** The agent a handoff starts; `null` turns handoffs off. */
  readonly agent: { readonly argv: readonly [string, ...string[]] } | null;
  readonly notify: readonly NotifyEvent[];
  readonly badge: Badge;
  /** The keys of every command, the defaults with forge.json's in their place. */
  readonly keys: Keys;
}

const HostSchema = z
  .string()
  .regex(/^[a-z0-9.-]+(?::[0-9]+)?$/i, "a host name, with no scheme or path")
  .transform((host) => host.toLowerCase());

const ArgvSchema = z.tuple([z.string().min(1)], z.string());

/** The API base URL of a forge on a host, when the account names none. */
export function defaultApi(forge: ForgeKind, host: string): string {
  switch (forge) {
    case "github":
      return host === "github.com" ? "https://api.github.com" : `https://${host}/api/v3`;
    case "gitlab":
      return `https://${host}/api/v4`;
    case "forgejo":
      return `https://${host}/api/v1`;
    default:
      forge satisfies never;
      throw new Error("unknown forge");
  }
}

/** A forge on this machine, the only one plain http may reach. */
const LOOPBACK = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i;

const AccountSchema = z
  .strictObject({
    id: AccountIdSchema,
    forge: z.enum(FORGE_KINDS),
    host: HostSchema,
    api: z
      .url({ protocol: /^https?$/ })
      .refine((api) => !/[?#@]/.test(api), "an API URL has no user, query or fragment")
      .refine(
        (api) => !api.startsWith("http:") || LOOPBACK.test(api),
        "plain http sends the token in clear: use https, or a forge on this machine",
      )
      .transform((api) => api.replace(/\/+$/, ""))
      .optional(),
    token_command: ArgvSchema,
    ssh_aliases: z.array(HostSchema).default([]),
    repos: z.array(z.string().min(1)).default([]),
  })
  .transform((a): Account => ({
    id: a.id,
    forge: a.forge,
    host: a.host,
    api: a.api ?? defaultApi(a.forge, a.host),
    tokenCommand: a.token_command,
    sshAliases: a.ssh_aliases,
    repos: a.repos.map((glob) => glob.toLowerCase()),
  }));

const WatchSchema = z
  .string()
  .regex(/^[a-z0-9.-]+(?::[0-9]+)?\/[^@\s/]+(?:\/[^@\s/]+)+@\S+$/i, "use host/owner/repo@branch")
  .transform((entry): BranchRef => {
    // The host and path hold no `@`; the branch may.
    const at = entry.indexOf("@");
    const slash = entry.indexOf("/");
    const repo = entry.slice(0, at).toLowerCase();
    return {
      repo: { host: repo.slice(0, slash), path: repo.slice(slash + 1) },
      branch: entry.slice(at + 1),
    };
  });

const KeysSchema = z
  .partialRecord(
    z.enum(COMMANDS),
    z.union([z.string(), z.array(z.string())]).transform((keys) => [keys].flat()),
  )
  .default({})
  .transform((overrides, ctx) => {
    const keys = resolveKeys(overrides);
    if (keys.ok) return keys.value;
    for (const message of keys.error) ctx.addIssue({ code: "custom", message });
    return z.NEVER;
  });

const ConfigSchema = z
  .strictObject({
    poll_seconds: z.int().min(10).default(60),
    poll_hidden_seconds: z.int().min(60).default(300),
    accounts: z.array(AccountSchema).superRefine((accounts, ctx) => {
      const seen = new Set<string>();
      for (const [index, account] of accounts.entries()) {
        if (seen.has(account.id)) {
          ctx.addIssue({
            code: "custom",
            message: `duplicate id "${account.id}"`,
            path: [index, "id"],
          });
        }
        seen.add(account.id);
      }
    }),
    sections: z
      .array(z.enum(SECTIONS))
      .default([...SECTIONS])
      .transform((sections) => [...new Set(sections)]),
    watch: z.array(WatchSchema).default([]),
    clones: z
      .string()
      .refine((clones) => clones.includes("{path}"), "must contain {path}")
      .default("~/src/{host}/{path}"),
    agent: z.strictObject({ argv: ArgvSchema }).optional(),
    notify: z.array(z.enum(NOTIFY_EVENTS)).default([...NOTIFY_EVENTS]),
    badge: z.enum(["actionable", "unread", "off"]).default("actionable"),
    keys: KeysSchema,
  })
  .transform((c): Config => ({
    pollSeconds: c.poll_seconds,
    pollHiddenSeconds: c.poll_hidden_seconds,
    accounts: c.accounts,
    sections: c.sections,
    watch: c.watch,
    clones: c.clones,
    agent: c.agent ?? null,
    notify: c.notify,
    badge: c.badge,
    keys: c.keys,
  }));

/**
 * Parses the text of `forge.json`. The error is readable text that names
 * each bad key, shown in place of the mod.
 */
export function parseConfig(text: string): Result<Config, string> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return err(
      `forge.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = ConfigSchema.safeParse(json);
  return parsed.success ? ok(parsed.data) : err(z.prettifyError(parsed.error));
}

/** forge.json as the mod sees it. */
export type ConfigState =
  | { readonly kind: "loading" }
  | { readonly kind: "missing" }
  | { readonly kind: "invalid"; readonly message: string }
  | { readonly kind: "ok"; readonly config: Config };

/** Reads forge.json's text, `null` when the file is absent. */
export function configState(text: string | null): ConfigState {
  if (text === null) return { kind: "missing" };
  const parsed = parseConfig(text);
  return parsed.ok
    ? { kind: "ok", config: parsed.value }
    : { kind: "invalid", message: parsed.error };
}
