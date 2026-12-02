import { AccountIdSchema } from "../src/core/model";
import type { Account } from "../src/core/model";

/** A GitHub account for tests; `fields` override its defaults. */
export function account(id: string, fields: Partial<Omit<Account, "id">> = {}): Account {
  return {
    id: AccountIdSchema.parse(id),
    forge: "github",
    host: "github.com",
    api: "https://api.github.com",
    tokenCommand: ["gh", "auth", "token"],
    sshAliases: [],
    repos: [],
    ...fields,
  };
}
