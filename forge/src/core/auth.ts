import type { Account, AccountId, AuthCommandError } from "./model";
import type { Exec } from "./ports";
import { err, ok } from "./result";
import type { Result } from "./result";

export interface Tokens {
  /** The account's token, from its `token_command` once, then from memory. */
  token(account: Account): Promise<Result<string, AuthCommandError>>;
  /**
   * Forgets `rejected`, so the next `token` reruns the command. A token
   * already replaced stays: many requests may fail with the same old one.
   */
  invalidate(id: AccountId, rejected: string): void;
  /** Replaces every token seen so far with `***`. */
  redact(text: string): string;
}

const TIMEOUT_MS = 10_000;
/**
 * Herdr stops the command at `TIMEOUT_MS`; a load still pending well after
 * that was started by a copy that closed, and never settles.
 */
const LOST_MS = TIMEOUT_MS + 5000;

interface Load {
  readonly at: number;
  readonly result: Promise<Result<string, AuthCommandError>>;
}

/**
 * The token cache. One per module: tokens live in its memory only, never in
 * state, props or logs. `now` tells when a load is lost.
 */
export function createTokens(exec: Exec, now: () => number): Tokens {
  const pending = new Map<AccountId, Load>();
  // The token each settled `pending` gave.
  const current = new Map<AccountId, string>();
  const known = new Set<string>();

  const redact = (text: string): string => {
    let out = text;
    for (const token of known) out = out.replaceAll(token, "***");
    return out;
  };

  const run = async (account: Account): Promise<Result<string, AuthCommandError>> => {
    const [command, ...args] = account.tokenCommand;
    const ran = await exec(command, args, { on: null, timeout: TIMEOUT_MS });
    if (!ran.ok) return err({ kind: "auth_command", exit: null, stderr: redact(ran.error) });
    const token = ran.value.stdout.trim();
    if (ran.value.code !== 0 || token === "") {
      // A failing command may still have printed its secret: keep it out of stderr.
      const stderr = token === "" ? ran.value.stderr : ran.value.stderr.replaceAll(token, "***");
      return err({ kind: "auth_command", exit: ran.value.code, stderr: redact(stderr).trim() });
    }
    if (/\s/.test(token))
      return err({ kind: "auth_command", exit: 0, stderr: "it printed more than a token" });
    known.add(token);
    return ok(token);
  };

  return {
    token(account) {
      const { id } = account;
      const cached = pending.get(id);
      const at = now();
      if (cached !== undefined && (current.has(id) || at - cached.at < LOST_MS))
        return cached.result;
      const load: Load = {
        at,
        result: run(account).then((result) => {
          // Keep a token; retry a failure on the next call. Nothing invalidates a load in
          // flight: only a token it gave can be rejected. A load given up on changes nothing.
          if (pending.get(id) !== load) return result;
          if (result.ok) current.set(id, result.value);
          else pending.delete(id);
          return result;
        }),
      };
      pending.set(id, load);
      return load.result;
    },
    invalidate(id, rejected) {
      if (current.get(id) !== rejected) return;
      current.delete(id);
      pending.delete(id);
    },
    redact,
  };
}
