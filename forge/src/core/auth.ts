import type { Account, AccountId } from "./model";
import type { Exec } from "./ports";
import { err, ok } from "./result";
import type { Result } from "./result";

/** `token_command` gave no token. `exit` is `null` when it did not run or timed out. */
export interface AuthCommandError {
  readonly kind: "auth_command";
  readonly exit: number | null;
  /** Redacted. */
  readonly stderr: string;
}

export interface Tokens {
  /** The account's token, from its `token_command` once, then from memory. */
  token(account: Account): Promise<Result<string, AuthCommandError>>;
  /** Forgets a token the forge rejected, so the next `token` reruns the command. */
  invalidate(id: AccountId): void;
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
    known.add(token);
    return ok(token);
  };

  return {
    token(account) {
      const cached = pending.get(account.id);
      if (cached !== undefined) return cached;
      const started = run(account).then((result) => {
        // Retry a failure on the next call, unless an invalidate already did.
        if (!result.ok && pending.get(account.id) === started) pending.delete(account.id);
        return result;
      });
      pending.set(account.id, started);
      return started;
    },
    invalidate(id) {
      pending.delete(id);
    },
    redact,
  };
}
