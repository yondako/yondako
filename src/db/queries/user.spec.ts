import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { betterAuth } from "better-auth";
import { splitSetCookieHeader } from "better-auth/cookies";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";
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

async function issuePreDeploymentSessionDataCookie(
  d1: D1Database,
  sessionTokenCookiePair: string,
  strategy: "compact" | "jwe",
): Promise<string> {
  const preDeployAuth = betterAuth({
    baseURL: TEST_BASE_URL,
    secret: TEST_SECRET,
    database: {
      db: new Kysely({ dialect: new D1Dialect({ database: d1 }) }),
      type: "sqlite",
    },
    session: {
      cookieCache: {
        enabled: true,
        maxAge: 5 * 60,
        strategy,
      },
    },
  });

  const res = await preDeployAuth.handler(
    createServerRequest(`${TEST_BASE_URL}/api/auth/get-session`, {
      method: "GET",
      headers: { cookie: sessionTokenCookiePair },
    }),
  );
  expect(res.status).toBe(200);
  const rawList =
    typeof res.headers.getSetCookie === "function" && res.headers.getSetCookie().length > 0
      ? res.headers.getSetCookie()
      : splitSetCookieHeader(res.headers.get("set-cookie") ?? "");
  let sessionData = "";
  for (const cookieStr of rawList) {
    const [nameValue] = cookieStr.split(";").map((s) => s.trim());
    if (nameValue?.startsWith("__Secure-better-auth.session_data=")) {
      sessionData = nameValue.slice("__Secure-better-auth.session_data=".length);
    }
  }
  expect(sessionData).toBeTruthy();
  return `${sessionTokenCookiePair}; __Secure-better-auth.session_data=${sessionData}`;
}

let activeSqlite: Database;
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
  activeSqlite = env.sqlite;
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

async function assertAllProtectedPathsRejected(
  auth: ReturnType<typeof realGetAuth>,
  replayedCookieHeader: string,
): Promise<void> {
  // 1. 通常の getSession (disableCookieCache 指定なし) が拒否される
  expect(await auth.api.getSession({ headers: new Headers({ cookie: replayedCookieHeader }) })).toBeNull();

  // 2. 保護画面 (SettingsPage) がサインイン画面へリダイレクトする
  currentHeaders = new Headers({ cookie: replayedCookieHeader });
  await expect(SettingsPage()).rejects.toThrow("NEXT_REDIRECT");

  // 3. Server Action (getLibraryBooks) が未ログインエラーを返す
  currentHeaders = new Headers({
    cookie: replayedCookieHeader,
    "next-action": "get-library-books-action",
  });
  expect(await getLibraryBooks({ status: "all", order: "desc", page: 1, pageSize: 10 })).toEqual({
    error: "この操作にはログインが必要です",
  });

  // 4. 退会処理 (deleteUser) も未ログインエラーを返す
  currentHeaders = new Headers({
    cookie: replayedCookieHeader,
    "next-action": "goodbye-action",
  });
  expect(await deleteUser(activeD1)).toBe("ログインしてください");
}

describe("deleteUser / goodbyeUser およびログアウト・失効後のCookie再送拒否", () => {
  test("正常なログイン中は画面・Server Actionを利用でき、退会後はsession_tokenとsession_dataの両方を再送してもgetSession・画面・Server Actionのどれも通らない", async () => {
    const { auth, cookieHeader } = await loginTestUser(activeD1);
    const savedLoginCookies = cookieHeader();
    const sessionTokenPair = savedLoginCookies
      .split("; ")
      .find((part) => part.startsWith("__Secure-better-auth.session_token="));
    expect(sessionTokenPair).toBeTruthy();

    // 配備前やキャッシュ有効時の session_data (compact / jwe) と session_token の両方を保持したCookieも保存しておく
    const savedBothWithCompact = await issuePreDeploymentSessionDataCookie(activeD1, sessionTokenPair ?? "", "compact");
    const savedBothWithJwe = await issuePreDeploymentSessionDataCookie(activeD1, sessionTokenPair ?? "", "jwe");

    const sessionBefore = await auth.api.getSession({ headers: new Headers({ cookie: savedLoginCookies }) });
    expect(sessionBefore?.user.id).toBeTruthy();

    // 読書記録も紐付けておく (CASCADE削除および正常ログイン中の取得確認)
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

    // 正常なログイン中は保護画面(SettingsPage)およびServer Action(getLibraryBooks)を従来どおり利用できる
    currentHeaders = new Headers({ cookie: savedLoginCookies });
    const renderedSettings = await SettingsPage();
    expect(renderedSettings).toBeTruthy();
    const activeBooksResult = await getLibraryBooks({ status: "all", order: "desc", page: 1, pageSize: 10 });
    expect("books" in activeBooksResult && activeBooksResult.total).toBe(1);

    // 退会実行
    currentHeaders = new Headers({
      cookie: savedLoginCookies,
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
    expect(nextCookieWrites.get("__Secure-better-auth.session_token")?.options?.maxAge).toBe(0);
    expect(nextCookieWrites.get("__Secure-better-auth.session_data")?.options?.maxAge).toBe(0);

    // 3. 監査再現: 退会前に保存しておいたCookie一式 (session_token + session_data 両方) を再送しても、
    // 通常の getSession・保護画面・Server Action のどれも通らない
    await assertAllProtectedPathsRejected(auth, savedLoginCookies);
    await assertAllProtectedPathsRejected(auth, savedBothWithCompact);
    await assertAllProtectedPathsRejected(auth, savedBothWithJwe);
  });

  test("ログアウト後およびDB上のセッション失効後は、保存しておいたsession_tokenとsession_dataの両方を再送してもgetSession・画面・Server Actionのどれも通らない", async () => {
    // ケースA: ログアウト後の再送
    const { auth, cookieHeader } = await loginTestUser(activeD1);
    const savedLoginCookies = cookieHeader();
    const sessionTokenPair = savedLoginCookies
      .split("; ")
      .find((part) => part.startsWith("__Secure-better-auth.session_token="));
    expect(sessionTokenPair).toBeTruthy();

    const savedBothWithCompact = await issuePreDeploymentSessionDataCookie(activeD1, sessionTokenPair ?? "", "compact");
    const savedBothWithJwe = await issuePreDeploymentSessionDataCookie(activeD1, sessionTokenPair ?? "", "jwe");

    const signOutRes = await auth.handler(
      createServerRequest(`${TEST_BASE_URL}/api/auth/sign-out`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: TEST_BASE_URL,
          cookie: savedLoginCookies,
        },
        body: "{}",
      }),
    );
    expect(signOutRes.status).toBe(200);

    await assertAllProtectedPathsRejected(auth, savedLoginCookies);
    await assertAllProtectedPathsRejected(auth, savedBothWithCompact);
    await assertAllProtectedPathsRejected(auth, savedBothWithJwe);

    // ケースB: DB側でのセッション期限切れ(失効)後の再送
    const relogin = await loginTestUser(activeD1);
    const reloginCookies = relogin.cookieHeader();
    const reloginTokenPair = reloginCookies
      .split("; ")
      .find((part) => part.startsWith("__Secure-better-auth.session_token="));
    const expiredCompact = await issuePreDeploymentSessionDataCookie(activeD1, reloginTokenPair ?? "", "compact");
    const expiredJwe = await issuePreDeploymentSessionDataCookie(activeD1, reloginTokenPair ?? "", "jwe");

    activeSqlite.run("UPDATE session SET expiresAt = ?", [Date.now() - 1000]);

    await assertAllProtectedPathsRejected(relogin.auth, reloginCookies);
    await assertAllProtectedPathsRejected(relogin.auth, expiredCompact);
    await assertAllProtectedPathsRejected(relogin.auth, expiredJwe);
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
