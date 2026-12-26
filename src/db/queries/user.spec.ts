import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { splitSetCookieHeader } from "better-auth/cookies";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Headers as ServerHeaders, Request as ServerRequest, Response as ServerResponse } from "undici";
import * as schema from "@/db/schema";

const MIGRATIONS_DIR = join(import.meta.dir, "../migrations");
const TEST_BASE_URL = "https://yondako.example.test";
const TEST_SECRET = "test-better-auth-secret-for-delete-user-9X2kP7mQ4vL8nR1zW6yB3c";

type StoredCookie = {
  value: string;
  options?: Record<string, unknown>;
};

function createServerRequest(url: string, init?: RequestInit): Request {
  return new Request(url, init);
}

function createSqliteAndD1() {
  const sqlite = new Database(":memory:");
  sqlite.run("PRAGMA foreign_keys = ON");

  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const file of files) {
    const content = readFileSync(join(MIGRATIONS_DIR, file), "utf-8");
    for (const chunk of content.split("--> statement-breakpoint")) {
      const hasSql = chunk.split("\n").some((line) => line.trim().length > 0 && !line.trim().startsWith("--"));
      if (hasSql) {
        sqlite.run(chunk);
      }
    }
  }

  const drizzleDb = drizzle(sqlite, { schema });

  const createBoundStatement = (sqlText: string, params: unknown[]) => ({
    async all<T = Record<string, unknown>>() {
      const stmt = sqlite.prepare(sqlText);
      if (stmt.columnNames.length > 0) {
        const results = stmt.all(...(params as never[])) as T[];
        return { results, success: true, meta: { changes: 0, last_row_id: 0 } };
      }
      const res = stmt.run(...(params as never[]));
      return {
        results: [] as T[],
        success: true,
        meta: { changes: res.changes, last_row_id: Number(res.lastInsertRowid) },
      };
    },
    async run() {
      const stmt = sqlite.prepare(sqlText);
      const res = stmt.run(...(params as never[]));
      return { results: [], success: true, meta: { changes: res.changes, last_row_id: Number(res.lastInsertRowid) } };
    },
    async raw<T = unknown[]>() {
      const stmt = sqlite.prepare(sqlText);
      return stmt.values(...(params as never[])) as T[];
    },
  });

  const d1 = {
    prepare(sqlText: string) {
      return {
        ...createBoundStatement(sqlText, []),
        bind(...params: unknown[]) {
          return createBoundStatement(sqlText, params);
        },
      };
    },
  } as unknown as D1Database;

  return { sqlite, drizzleDb, d1 };
}

let activeD1 = {} as D1Database;
let activeDrizzleDb: ReturnType<typeof createSqliteAndD1>["drizzleDb"];
let currentHeaders = new Headers();
const nextCookieWrites = new Map<string, StoredCookie>();
const activeSpies: Array<{ mockRestore: () => void }> = [];

let prevAuthMod: unknown;
let prevHeadersMod: unknown;
let prevCfMod: unknown;
let prevDbMod: unknown;
let prevNavMod: unknown;

let realGetAuth: typeof import("@/lib/auth").getAuth;
let deleteUser: typeof import("./user").deleteUser;
let goodbyeUser: typeof import("@/actions/goodbyeUser").goodbyeUser;
let getLibraryBooks: typeof import("@/actions/getLibraryBooks").getLibraryBooks;
let SettingsPage: typeof import("@/app/(framed)/settings/page").default;
let rsaPrivateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
let publicJwk: Record<string, unknown>;
const savedEnv: Record<string, string | undefined> = {};
const savedFetchGlobals = {
  Headers: globalThis.Headers,
  Request: globalThis.Request,
  Response: globalThis.Response,
};

beforeAll(async () => {
  globalThis.Headers = ServerHeaders as unknown as typeof Headers;
  globalThis.Request = ServerRequest as unknown as typeof Request;
  globalThis.Response = ServerResponse as unknown as typeof Response;

  for (const key of [
    "BETTER_AUTH_URL",
    "BETTER_AUTH_SECRET",
    "AUTH_GOOGLE_ID",
    "AUTH_GOOGLE_SECRET",
    "AUTH_GITHUB_ID",
    "AUTH_GITHUB_SECRET",
  ]) {
    savedEnv[key] = process.env[key];
  }
  process.env.BETTER_AUTH_URL = TEST_BASE_URL;
  process.env.BETTER_AUTH_SECRET = TEST_SECRET;
  process.env.AUTH_GOOGLE_ID = "google-client-id.example.test";
  process.env.AUTH_GOOGLE_SECRET = "google-client-secret-dummy";
  process.env.AUTH_GITHUB_ID = "github-client-id-dummy";
  process.env.AUTH_GITHUB_SECRET = "github-client-secret-dummy";

  prevAuthMod = { ...(await import("@/lib/auth")) };
  prevHeadersMod = { ...(await import("next/headers")) };
  prevCfMod = { ...(await import("@opennextjs/cloudflare")) };
  prevDbMod = { ...(await import("@/db")) };
  prevNavMod = { ...(await import("next/navigation")) };

  const actualAuthPath = "../../lib/auth.ts?actual-for-user-spec";
  ({ getAuth: realGetAuth } = (await import(actualAuthPath)) as typeof import("@/lib/auth"));

  const kp = await generateKeyPair("RS256");
  rsaPrivateKey = kp.privateKey;
  publicJwk = {
    ...(await exportJWK(kp.publicKey)),
    kid: "user-spec-kid",
    alg: "RS256",
    use: "sig",
  };

  const headersMockFactory = () => ({
    headers: async () => currentHeaders,
    cookies: async () => ({
      set: (name: string, value: string, options?: Record<string, unknown>) => {
        nextCookieWrites.set(name, { value, options });
      },
      get: (name: string) => {
        const entry = nextCookieWrites.get(name);
        return entry ? { name, value: entry.value } : undefined;
      },
    }),
  });

  mock.module("@/lib/auth", () => ({ getAuth: realGetAuth }));
  mock.module("next/headers", headersMockFactory);
  mock.module("next/headers.js", headersMockFactory);
  mock.module("@opennextjs/cloudflare", () => ({
    getCloudflareContext: () => ({ env: { DB: activeD1 } }),
  }));
  mock.module("@/db", () => ({
    getDB: () => activeDrizzleDb,
  }));
  mock.module("next/navigation", () => ({
    ...(prevNavMod as Record<string, unknown>),
    redirect: (url: string) => {
      throw new Error(`NEXT_REDIRECT:${url}`);
    },
  }));

  const actualUserPath = "./user.ts?actual-user-spec";
  ({ deleteUser } = (await import(actualUserPath)) as typeof import("./user"));
  const actualGoodbyePath = "../../actions/goodbyeUser.ts?actual-user-spec";
  ({ goodbyeUser } = (await import(actualGoodbyePath)) as typeof import("@/actions/goodbyeUser"));
  const actualGetLibraryBooksPath = "../../actions/getLibraryBooks.ts?actual-user-spec";
  ({ getLibraryBooks } = (await import(actualGetLibraryBooksPath)) as typeof import("@/actions/getLibraryBooks"));
  const actualSettingsPagePath = "../../app/(framed)/settings/page.tsx?actual-user-spec";
  ({ default: SettingsPage } = (await import(actualSettingsPagePath)) as typeof import("@/app/(framed)/settings/page"));
});

afterAll(() => {
  globalThis.Headers = savedFetchGlobals.Headers;
  globalThis.Request = savedFetchGlobals.Request;
  globalThis.Response = savedFetchGlobals.Response;

  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }
  mock.module("@/lib/auth", () => prevAuthMod as Record<string, unknown>);
  const restoredHeaders = {
    cookies: async () => ({ set: () => {}, get: () => undefined }),
    ...(prevHeadersMod as Record<string, unknown>),
  };
  mock.module("next/headers", () => restoredHeaders);
  mock.module("next/headers.js", () => restoredHeaders);
  mock.module("@opennextjs/cloudflare", () => prevCfMod as Record<string, unknown>);
  mock.module("@/db", () => prevDbMod as Record<string, unknown>);
  mock.module("next/navigation", () => prevNavMod as Record<string, unknown>);
});

beforeEach(() => {
  const env = createSqliteAndD1();
  activeD1 = env.d1;
  activeDrizzleDb = env.drizzleDb;
  currentHeaders = new Headers();
  nextCookieWrites.clear();
});

afterEach(() => {
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
});

async function loginTestUser(d1: D1Database) {
  const auth = realGetAuth(d1);
  const cookies = new Map<string, string>();
  const applyRes = (res: Response) => {
    const list =
      typeof res.headers.getSetCookie === "function" && res.headers.getSetCookie().length > 0
        ? res.headers.getSetCookie()
        : splitSetCookieHeader(res.headers.get("set-cookie") ?? "");
    for (const cookieStr of list) {
      const [nameValue, ...attrs] = cookieStr.split(";").map((s) => s.trim());
      if (!nameValue) continue;
      const eqIdx = nameValue.indexOf("=");
      if (eqIdx === -1) continue;
      const name = nameValue.slice(0, eqIdx);
      const rawValue = nameValue.slice(eqIdx + 1);
      const isExpired = attrs.some((a) => /^max-age=0$/i.test(a));
      if (isExpired || rawValue === "") cookies.delete(name);
      else cookies.set(name, rawValue);
    }
  };
  const cookieHeader = () =>
    Array.from(cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");

  const idToken = await new SignJWT({
    sub: "delete-test-sub",
    email: "goodbye@example.test",
    email_verified: true,
    name: "Delete Target",
  })
    .setProtectedHeader({ alg: "RS256", kid: "user-spec-kid" })
    .setIssuer("https://accounts.google.com")
    .setAudience("google-client-id.example.test")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(rsaPrivateKey);

  const fetchSpy = spyOn(global, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "https://www.googleapis.com/oauth2/v3/certs") {
      return Response.json({ keys: [publicJwk] });
    }
    if (url === "https://oauth2.googleapis.com/token") {
      return Response.json({
        access_token: "ya29.token",
        id_token: idToken,
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch);
  activeSpies.push(fetchSpy);

  const signInRes = await auth.handler(
    createServerRequest(`${TEST_BASE_URL}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: TEST_BASE_URL },
      body: JSON.stringify({ provider: "google", callbackURL: "/library/want_read", disableRedirect: true }),
    }),
  );
  applyRes(signInRes);
  const { url } = (await signInRes.json()) as { url: string };
  const state = new URL(url).searchParams.get("state");

  const cbRes = await auth.handler(
    createServerRequest(`${TEST_BASE_URL}/api/auth/callback/google?code=ok&state=${state}`, {
      headers: { cookie: cookieHeader() },
    }),
  );
  applyRes(cbRes);

  return { auth, cookies, cookieHeader };
}

describe("deleteUser / goodbyeUser", () => {
  test("退会時にキャッシュを使わずDBセッションを検証し、ユーザーと関連行を削除してサーバー側でもセッションCookieを破棄する", async () => {
    const { auth, cookies, cookieHeader } = await loginTestUser(activeD1);
    const beforeDeleteCookieHeader = cookieHeader();
    const sessionBefore = await auth.api.getSession({ headers: new Headers({ cookie: beforeDeleteCookieHeader }) });
    expect(sessionBefore?.user.id).toBeTruthy();

    // 読書記録も紐付けておく (CASCADE削除の確認)
    await activeDrizzleDb.insert(schema.books).values({
      id: "book-1",
      title: "テスト書籍",
      link: "https://ndlsearch.ndl.go.jp/books/1",
      ndlBibId: "000000001",
    });
    await activeDrizzleDb.insert(schema.readingStatuses).values({
      userId: sessionBefore?.user.id ?? "",
      bookId: "book-1",
      status: "read",
    });

    currentHeaders = new Headers({
      cookie: beforeDeleteCookieHeader,
      "next-action": "goodbye-action",
    });
    nextCookieWrites.clear();

    const formData = new FormData();
    formData.set("phrase", "アカウントを削除");
    const result = await goodbyeUser({ success: false }, formData);

    expect(result).toEqual({ success: true, error: undefined });

    // 1. DB上の user / account / session / readingStatuses がすべて削除されている
    expect(await activeDrizzleDb.select().from(schema.user).all()).toHaveLength(0);
    expect(await activeDrizzleDb.select().from(schema.account).all()).toHaveLength(0);
    expect(await activeDrizzleDb.select().from(schema.session).all()).toHaveLength(0);
    expect(await activeDrizzleDb.select().from(schema.readingStatuses).all()).toHaveLength(0);

    // 2. サーバー側で session_token と session_data の両方が maxAge=0 で破棄されている
    const expiredTokenCookie = nextCookieWrites.get("__Secure-better-auth.session_token");
    const expiredDataCookie = nextCookieWrites.get("__Secure-better-auth.session_data");
    expect(expiredTokenCookie?.options?.maxAge).toBe(0);
    expect(expiredDataCookie?.options?.maxAge).toBe(0);

    // 3. サーバーからのCookie破棄を反映した状態および古いsession_token単体では保護画面・操作を通過できない
    for (const [name, entry] of nextCookieWrites.entries()) {
      if (entry.options?.maxAge === 0 || entry.value === "") cookies.delete(name);
    }
    expect(await auth.api.getSession({ headers: new Headers({ cookie: cookieHeader() }) })).toBeNull();

    const oldTokenPair = beforeDeleteCookieHeader
      .split("; ")
      .find((part) => part.startsWith("__Secure-better-auth.session_token="));
    expect(oldTokenPair).toBeTruthy();

    currentHeaders = new Headers({ cookie: oldTokenPair ?? "" });
    expect(await getLibraryBooks({ status: "all", order: "desc", page: 1, pageSize: 10 })).toEqual({
      error: "この操作にはログインが必要です",
    });
    await expect(SettingsPage()).rejects.toThrow("NEXT_REDIRECT");

    // 4. 古い Cookie 一式(有効期限内の session_data JWE 含む)をそのまま再送しても退会操作は通らない
    currentHeaders = new Headers({
      cookie: beforeDeleteCookieHeader,
      "next-action": "goodbye-action",
    });
    expect(await deleteUser(activeD1)).toBe("ログインしてください");
  });

  test("すでにDBセッションが失効している場合は有効期限内のcookieCache(JWE)が残っていても退会を拒否する", async () => {
    const { auth, cookieHeader } = await loginTestUser(activeD1);
    const staleCachedCookieHeader = cookieHeader();

    // 別端末や直接失効でDB側の session 行のみ先に消えた状態を再現 (cookieCache JWE は5分以内で有効)
    await activeDrizzleDb.delete(schema.session);

    // 通常キャッシュ読取ではJWEがまだ生きている状態であることを確認
    const cachedOnly = await auth.api.getSession({ headers: new Headers({ cookie: staleCachedCookieHeader }) });
    expect(cachedOnly?.user.id).toBeTruthy();

    // しかし退会(deleteUser)は disableCookieCache: true のため拒否し、user を削除しない
    currentHeaders = new Headers({
      cookie: staleCachedCookieHeader,
      "next-action": "goodbye-action",
    });
    expect(await deleteUser(activeD1)).toBe("ログインしてください");
    expect(await activeDrizzleDb.select().from(schema.user).all()).toHaveLength(1);
  });

  test("削除クエリでDB例外が発生した際もログにユーザーIDやSQLパラメータを残さない", async () => {
    const { cookieHeader } = await loginTestUser(activeD1);
    currentHeaders = new Headers({
      cookie: cookieHeader(),
      "next-action": "goodbye-action",
    });

    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    const deleteSpy = spyOn(activeDrizzleDb, "delete").mockImplementation(() => {
      throw new DrizzleQueryError(
        'delete from "user" where "user"."id" = ?',
        ["secret-user-id-in-delete"],
        new Error("D1_ERROR: SQLITE_BUSY"),
      );
    });
    activeSpies.push(errorSpy, deleteSpy);

    const errMessage = await deleteUser(activeD1);
    expect(errMessage).toBe("アカウントの削除に失敗しました");
    expect(errorSpy).toHaveBeenCalledTimes(1);

    const logged = JSON.stringify(errorSpy.mock.calls[0]);
    expect(logged).toContain("[deleteUser]");
    expect(logged).toContain("DrizzleQueryError");
    expect(logged).toContain("D1_ERROR");
    expect(logged).not.toContain("secret-user-id-in-delete");
  });
});
