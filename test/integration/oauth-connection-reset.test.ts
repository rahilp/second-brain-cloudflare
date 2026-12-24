/** A token reset cuts off OAuth connections even when KV still holds, or regains, their grant. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import { resetDatabaseInit } from "../../src/db/init";
import { requireIdentityForMcp } from "../../src/lib/identity";
import { createMember, rotateMemberToken } from "../../src/lib/team-admin";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { handleOAuthAuthorize } from "../../src/oauth/authorize";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";

const AUTH_TOKEN = "main-token";
let sqlite: SqliteD1;
let env: Env;
let bob: { userId: string; token: string };
let lookupClient: ReturnType<typeof vi.fn>;
let granted: { userId: string; stamp?: string }[];

/** Sign in through the browser form and return the props its connection would carry. */
async function signIn(password: string) {
  const body = new FormData();
  body.set("password", password);
  const res = await handleOAuthAuthorize(new Request("https://brain.test/oauth/authorize", { method: "POST", body }), env);
  return { status: res.status, props: granted.at(-1) };
}

/** What /mcp decides for a connection whose access token KV still accepts. */
async function connects(props: { userId: string; stamp?: string } | undefined) {
  const request = new Request("https://brain.test/mcp", { headers: { Authorization: "Bearer usr:grant:secret" } });
  return !((await requireIdentityForMcp(request, env, props!.userId, props!.stamp)) instanceof Response);
}

beforeEach(async () => {
  resetDatabaseInit();
  sqlite = makeSqliteD1();
  granted = [];
  lookupClient = vi.fn(async () => ({ clientName: "Claude" }));
  env = makeTestEnv(undefined, {
    DB: sqlite.db as unknown as D1Database, OAUTH_KV: makeMemoryKV(), AUTH_TOKEN,
    OAUTH_PROVIDER: {
      parseAuthRequest: async () => ({ clientId: "c1", scope: [] }),
      lookupClient,
      completeAuthorization: async ({ props }: { props: { userId: string; stamp?: string } }) => {
        granted.push(props);
        return { redirectTo: "https://client.test/cb" };
      },
    },
  } as unknown as Partial<Env>);
  await ensureTenantBootstrap(env);
  const { member, token } = await createMember(env, { name: "Bob" });
  bob = { userId: member.userId, token };
});
afterEach(() => sqlite.close());

describe("OAuth connections after a token reset", () => {
  it("refuses the old connection and accepts one approved with the new token", async () => {
    const before = (await signIn(bob.token)).props;
    expect(await connects(before)).toBe(true);
    const token = await rotateMemberToken(env, bob.userId);
    expect(await connects(before)).toBe(false);
    const after = await signIn(token);
    expect(after.status).toBe(302);
    expect(await connects(after.props)).toBe(true);
  });

  it("refuses a sign-in that checked the old token but finished after the reset", async () => {
    lookupClient.mockImplementationOnce(async () => {
      await rotateMemberToken(env, bob.userId);
      return { clientName: "Claude" };
    });
    const { status, props } = await signIn(bob.token);
    expect(status).toBe(302);
    expect(await connects(props)).toBe(false);
  });

  it("keeps connections from before stamps existed until that member is reset", async () => {
    expect(await connects({ userId: bob.userId })).toBe(true);
    await rotateMemberToken(env, bob.userId);
    expect(await connects({ userId: bob.userId })).toBe(false);
  });

  it("leaves the owner's AUTH_TOKEN connections and other members alone", async () => {
    const owner = (await signIn(AUTH_TOKEN)).props;
    const { member } = await createMember(env, { name: "Carol" });
    await rotateMemberToken(env, bob.userId);
    expect(owner).not.toHaveProperty("stamp");
    expect(await connects(owner)).toBe(true);
    expect(await connects({ userId: member.userId })).toBe(true);
  });
});
