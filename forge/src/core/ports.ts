import type { Result } from "./result";

export interface ExecOutput {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs a program, as Herdr's `exec`. A non-zero exit is a value; the error
 * is why it did not run: it could not start, or it timed out
 * (docs/platform.md, `exec`).
 */
export type Exec = (
  command: string,
  args: readonly string[],
  options: { readonly on: string | null; readonly timeout: number },
) => Promise<Result<ExecOutput, string>>;
