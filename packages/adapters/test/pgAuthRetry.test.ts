import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 28P01 with `auth=secret`. A real RDS needs verified TLS, which the local Postgres doesn't offer, so pg's Pool is
 * replaced: each `query` calls the password function (as pg does for a new connection) and then follows the script
 * in `answers`.
 */
const answers: Array<"refuse" | "ok"> = [];
const passwordsSent: string[] = [];

vi.mock("pg", () => {
  class Pool {
    constructor(private readonly config: { password?: () => Promise<string> }) {}
    on() {}
    async end() {}
    async query() {
      passwordsSent.push(await this.config.password!());
      if (answers.shift() === "refuse") throw Object.assign(new Error('password authentication failed for user "roomfit_app"'), { code: "28P01" });
      return { rows: [] };
    }
  }
  return { default: { Pool, Client: class {} } };
});

const { createPgRepository, DbUnavailableError } = await import("../src/index.js");

// A different secret id per test, so the per-process password cache starts empty in each.
let n = 0;
const url = () => `postgres://roomfit_app@db.example.internal:5432/roomfit?auth=secret&secret=roomfit/db-app-${++n}`;

function secretStore() {
  const store = { password: "old", fetches: 0 };
  const getSecretString = async () => {
    store.fetches++;
    return JSON.stringify({ username: "roomfit_app", password: store.password });
  };
  return { store, getSecretString };
}

beforeEach(() => {
  answers.length = 0;
  passwordsSent.length = 0;
});

describe("28P01 with a Secrets Manager password", () => {
  it("a cached password that was changed: a retryable 503 (no retry inside the op), and the next op reads the new one", async () => {
    const { store, getSecretString } = secretStore();
    const repo = createPgRepository({ connectionString: url(), pgConfig: { getSecretString } });
    answers.push("ok");
    await repo.ping();
    // The password changes in the secret and the database; the warm container still has the old one cached.
    store.password = "new";
    answers.push("refuse", "ok");
    await expect(repo.ping()).rejects.toBeInstanceOf(DbUnavailableError);
    await expect(repo.ping()).resolves.toBe(true);
    expect(passwordsSent).toEqual(["old", "old", "new"]);
    expect(store.fetches).toBe(2);
  });

  it("a password read for this op and refused is a credentials fault: the 28P01 is thrown as is", async () => {
    const { store, getSecretString } = secretStore();
    const repo = createPgRepository({ connectionString: url(), pgConfig: { getSecretString } });
    answers.push("refuse");
    await expect(repo.ping()).rejects.toMatchObject({ code: "28P01" });
    expect(passwordsSent).toEqual(["old"]);
    expect(store.fetches).toBe(1);
  });

  it("a stale secret refused every time: one read and one login per op, never two logins", async () => {
    const { store, getSecretString } = secretStore();
    const repo = createPgRepository({ connectionString: url(), pgConfig: { getSecretString } });
    answers.push("ok");
    await repo.ping();
    answers.push("refuse", "refuse", "refuse");
    // The cached password refused: 503, marked stale.
    await expect(repo.ping()).rejects.toBeInstanceOf(DbUnavailableError);
    // Each later op reads again and is refused: 28P01, loud.
    await expect(repo.ping()).rejects.toMatchObject({ code: "28P01" });
    await expect(repo.ping()).rejects.toMatchObject({ code: "28P01" });
    expect(passwordsSent).toHaveLength(4);
    expect(store.fetches).toBe(3);
  });

  it("two ops sharing one read on a cold start: both count it as read for them, so both throw the 28P01", async () => {
    const { store, getSecretString } = secretStore();
    const repo = createPgRepository({ connectionString: url(), pgConfig: { getSecretString } });
    answers.push("refuse", "refuse");
    const results = await Promise.allSettled([repo.ping(), repo.ping()]);
    expect(results.map((r) => (r.status === "rejected" ? (r.reason as { code?: string }).code : "ok"))).toEqual(["28P01", "28P01"]);
    expect(passwordsSent).toEqual(["old", "old"]);
    expect(store.fetches).toBe(1);
  });
});
