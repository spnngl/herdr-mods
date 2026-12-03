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
 * The token cache. One per module: tokens live in its memory only, never in
 * state, props or logs.
 */
export function createTokens(exec: Exec): Tokens {
  const pending = new Map<AccountId, Promise<Result<string, AuthCommandError>>>();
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
      const cached = pending.get(account.id);
      if (cached !== undefined) return cached;
      const started = run(account).then((result) => {
        // Keep a token; retry a failure on the next call. Nothing invalidates a load in flight:
        // only a token it gave can be rejected.
        if (result.ok) current.set(account.id, result.value);
        else pending.delete(account.id);
        return result;
      });
      pending.set(account.id, started);
      return started;
    },
    invalidate(id, rejected) {
      if (current.get(id) !== rejected) return;
      current.delete(id);
      pending.delete(id);
    },
    redact,
  };
}
