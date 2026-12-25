/**
 * AUTH_TOKEN is the owner's password. The example value never opens a brain,
 * and changing the binding replaces the old password on every surface.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { resolveExternalToken } from "../../src/index";
import { handleOAuthAuthorize } from "../../src/oauth/authorize";
import { resetDatabaseInit } from "../../src/db/init";
import { EXAMPLE_PASSWORD } from "../../src/lib/owner-password";
import { createMember, removeMember, rotateMemberToken, setMemberSuspended } from "../../src/lib/team-admin";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import type { Env } from "../../src/env";

const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
let sqlite: SqliteD1;

/** The same database behind a Worker deployed with this password. */
function deploy(password: string | undefined): Env {
  const env = makeTestEnv(undefined, {
    DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV(), AUTH_TOKEN: password as string,
  });
  (env as any).OAUTH_PROVIDER = {
    parseAuthRequest: vi.fn().mockResolvedValue({ clientId: "c", scope: [] }),
    lookupClient: vi.fn().mockResolvedValue(null),
    completeAuthorization: vi.fn().mockResolvedValue({ redirectTo: "https://client.example/cb" }),
  };
  return env;
}
const call = (env: Env, path: string, token: string, method = "GET") =>
  worker.fetch(new Request(`http://localhost${path}`, { method, headers: { Authorization: `Bearer ${token}` } }), env, ctx);
const list = async (env: Env, token: string) => (await call(env, "/list", token)).status;
const signIn = (env: Env, password: string) =>
  handleOAuthAuthorize(new Request("http://localhost/oauth/authorize", { method: "POST", body: new URLSearchParams({ password }) }), env);
const external = (env: Env, token: string) =>
  resolveExternalToken({ token, env, request: new Request("http://localhost/mcp") });

beforeEach(() => { resetDatabaseInit(); sqlite = makeSqliteD1(); });
afterEach(() => sqlite.close());

describe("a brain with no password of its own", () => {
  for (const [label, value] of [["the example", EXAMPLE_PASSWORD], ["a blank", ""], ["a missing", undefined]] as const) {
    it(`refuses ${label} password everywhere and says what to do`, async () => {
      const env = deploy(value);
      const token = value || "undefined";
      for (const [path, method] of [["/list", "GET"], ["/oauth/revoke-all", "POST"]]) {
        const res = await call(env, path, token, method);
        expect(res.status).toBe(401);
        const body = await res.json() as any;
        expect(body.code).toBe("password_not_set");
        expect(body.error).toContain("AUTH_TOKEN");
      }
      expect(await external(env, token)).toBeNull();
      const page = await signIn(env, token);
      expect(page.status).toBe(401);
      expect(await page.text()).toContain("AUTH_TOKEN");
    });
  }

  it("opens with the owner's own password once one is set, with the same account", async () => {
    // 4.2.5 and earlier recorded the example password's hash on the owner row.
    const before = await ensureTenantBootstrap(deploy(EXAMPLE_PASSWORD));
    const env = deploy("mine");
    expect(await list(env, "mine")).toBe(200);
    expect(await list(env, EXAMPLE_PASSWORD)).toBe(401);
    expect(await ensureTenantBootstrap(env)).toEqual(before);
  });

  it("keeps team members' own tokens working", async () => {
    const env = deploy(EXAMPLE_PASSWORD);
    await list(env, "x");
    const bob = await createMember(env, { name: "Bob" });
    expect(await list(env, bob.token)).toBe(200);
  });
});

describe("changing the password", () => {
  it("accepts the new one and refuses the old one on every surface", async () => {
    expect(await list(deploy("old"), "old")).toBe(200);
    const env = deploy("new");

    // Old first: the row still holds its hash at this point.
    expect(await list(env, "old")).toBe(401);
    expect(await external(env, "old")).toBeNull();
    expect((await signIn(env, "old")).status).toBe(401);
    expect((await call(env, "/oauth/revoke-all", "old", "POST")).status).toBe(401);

    expect(await list(env, "new")).toBe(200);
    expect(await external(env, "new")).toEqual({ props: { userId: "owner", via: "token" } });
    expect((await signIn(env, "new")).status).toBe(302);
    expect(await list(env, "old")).toBe(401);
  });

  it("recovers if an instance still running the old version records the old password again", async () => {
    const oldEnv = deploy("old"), env = deploy("new");
    expect(await list(oldEnv, "old")).toBe(200);
    expect(await list(env, "new")).toBe(200);
    expect(await list(oldEnv, "old")).toBe(200);
    expect(await list(env, "old")).toBe(401);
    expect(await list(env, "new")).toBe(200);
  });

  it("still opens the brain when the new hash cannot be written", async () => {
    await list(deploy("old"), "old");
    const env = deploy("new");
    const prepare = env.DB.prepare.bind(env.DB);
    env.DB = Object.assign(Object.create(env.DB), {
      batch: env.DB.batch.bind(env.DB),
      prepare: (sql: string) => {
        if (sql.startsWith("UPDATE users SET token_hash")) throw new Error("write refused");
        return prepare(sql);
      },
    });
    expect(await list(env, "new")).toBe(200);
  });

  it("leaves other admins and members alone", async () => {
    const old = deploy("old");
    await list(old, "old");
    const admin = await createMember(old, { name: "Ada", role: "admin" });
    const bob = await createMember(old, { name: "Bob" });
    const env = deploy("new");
    expect(await list(env, "new")).toBe(200);
    expect(await list(env, admin.token)).toBe(200);
    expect(await list(env, bob.token)).toBe(200);
  });

  it("does not reopen a suspended or removed owner, or give their password another admin's account", async () => {
    const old = deploy("old");
    const { ownerUserId } = await ensureTenantBootstrap(old);
    await list(old, "old");
    const ada = await createMember(old, { name: "Ada", role: "admin" });
    await setMemberSuspended(old, ada.member.userId, ownerUserId, true);
    expect(await list(deploy("new"), "new")).toBe(401);
    await removeMember(old, ada.member.userId, ownerUserId);
    const env = deploy("newer");
    expect(await list(env, "newer")).toBe(401);
    expect(await list(env, ada.token)).toBe(200);
  });
});

it("will not issue the owner a token that could never work", async () => {
  const env = deploy("pw");
  const { ownerUserId } = await ensureTenantBootstrap(env);
  await list(env, "pw");
  await expect(rotateMemberToken(env, ownerUserId)).rejects.toThrow(/password/);
  expect(await list(env, "pw")).toBe(200);
});
