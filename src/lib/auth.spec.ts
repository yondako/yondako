import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { splitSetCookieHeader } from "better-auth/cookies";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Headers as ServerHeaders, Request as ServerRequest, Response as ServerResponse } from "undici";

const MIGRATIONS_DIR = join(import.meta.dir, "../db/migrations");
const TEST_BASE_URL = "https://yondako.example.test";
const TEST_SECRET = "test-better-auth-secret-with-high-entropy-9X2kP7mQ4vL8nR1zW6yB3c";

type StoredCookie = {
  value: string;
  options?: Record<string, unknown>;
};

let nextRequestHeaders = new Headers();
const nextCookieWrites = new Map<string, StoredCookie>();
let prevNextHeaders: Record<string, unknown> | null = null;
const activeSpies: Array<{ mockRestore: () => void }> = [];

const headersMockFactory = () => ({
  headers: async () => nextRequestHeaders,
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

function createInMemoryD1() {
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

  let sessionSelectCount = 0;

  const createBoundStatement = (sqlText: string, params: unknown[]) => ({
    async all<T = Record<string, unknown>>() {
      if (/\bfrom\s+["`]?session["`]?/i.test(sqlText) && /^\s*select\b/i.test(sqlText)) {
        sessionSelectCount++;
      }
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
    async first<T = Record<string, unknown>>(colName?: string) {
      const stmt = sqlite.prepare(sqlText);
      const row = stmt.get(...(params as never[])) as Record<string, unknown> | null;
      if (!row) return null;
      return (colName ? row[colName] : row) as T;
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
    async batch(statements: Array<{ all: () => Promise<unknown> }>) {
      const out = [];
      for (const s of statements) {
        out.push(await s.all());
      }
      return out;
    },
    async exec(sqlText: string) {
      sqlite.run(sqlText);
      return { count: 1, duration: 0 };
    },
    async dump() {
      return new ArrayBuffer(0);
    },
    withSession() {
      return this;
    },
  } as unknown as D1Database;

  return {
    sqlite,
    d1,
    getSessionSelectCount: () => sessionSelectCount,
    resetSessionSelectCount: () => {
      sessionSelectCount = 0;
    },
  };
}

function createServerRequest(url: string, init?: RequestInit): Request {
  return new Request(url, init);
}

class CookieJar {
  private store = new Map<string, string>();

  applyResponse(res: Response) {
    const rawHeaders =
      typeof res.headers.getSetCookie === "function" && res.headers.getSetCookie().length > 0
        ? res.headers.getSetCookie()
        : splitSetCookieHeader(res.headers.get("set-cookie") ?? "");

    for (const cookieStr of rawHeaders) {
      const segments = cookieStr.split(";").map((s) => s.trim());
      const [nameValue, ...attrs] = segments;
      if (!nameValue) continue;
      const eqIdx = nameValue.indexOf("=");
      if (eqIdx === -1) continue;
      const name = nameValue.slice(0, eqIdx);
      const rawValue = nameValue.slice(eqIdx + 1);
      const isExpired = attrs.some((a) => /^max-age=0$/i.test(a));
      if (isExpired || rawValue === "") {
        this.store.delete(name);
      } else {
        this.store.set(name, rawValue);
      }
    }
  }

  applyNextCookieWrites(writes: Map<string, StoredCookie>) {
    for (const [name, entry] of writes.entries()) {
      if (entry.options?.maxAge === 0 || entry.value === "") {
        this.store.delete(name);
      } else {
        this.store.set(name, encodeURIComponent(entry.value));
      }
    }
  }

  get(name: string): string | undefined {
    return this.store.get(name);
  }

  delete(name: string) {
    this.store.delete(name);
  }

  header(): string {
    return Array.from(this.store.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  snapshot(): Map<string, string> {
    return new Map(this.store);
  }
}

let getAuth: typeof import("./auth").getAuth;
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

  prevNextHeaders = { ...(await import("next/headers")) };
  mock.module("next/headers", headersMockFactory);
  mock.module("next/headers.js", headersMockFactory);

  const kp = await generateKeyPair("RS256");
  rsaPrivateKey = kp.privateKey;
  publicJwk = {
    ...(await exportJWK(kp.publicKey)),
    kid: "test-google-kid-1",
    alg: "RS256",
    use: "sig",
  };

  // 他テストファイルの mock.module("@/lib/auth") と干渉しないよう実モジュールを読み込む
  const actualModulePath = "./auth.ts?actual-auth-spec";
  ({ getAuth } = (await import(actualModulePath)) as typeof import("./auth"));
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
  if (prevNextHeaders) {
    const restored = {
      cookies: async () => ({ set: () => {}, get: () => undefined }),
      ...prevNextHeaders,
    };
    mock.module("next/headers", () => restored);
    mock.module("next/headers.js", () => restored);
  }
});

beforeEach(() => {
  nextRequestHeaders = new Headers();
  nextCookieWrites.clear();
});

afterEach(() => {
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
});

async function createGoogleIdToken(claims: Record<string, unknown>) {
  return await new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "test-google-kid-1" })
    .setIssuer("https://accounts.google.com")
    .setAudience("google-client-id.example.test")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(rsaPrivateKey);
}

function installOAuthProviderFetchMock(options: {
  googleClaims?: Record<string, unknown>;
  githubUser?: Record<string, unknown>;
  githubEmails?: Array<Record<string, unknown>>;
}) {
  const realFetch = global.fetch;

  const spy = spyOn(global, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

    if (url === "https://www.googleapis.com/oauth2/v3/certs") {
      return Response.json({ keys: [publicJwk] });
    }

    if (url === "https://oauth2.googleapis.com/token") {
      const idToken = await createGoogleIdToken({
        sub: "google-sub-1001",
        email: "reader@example.test",
        email_verified: true,
        ...options.googleClaims,
      });
      return Response.json({
        access_token: "ya29.secret-google-access-token",
        refresh_token: "1//secret-google-refresh-token",
        id_token: idToken,
        token_type: "Bearer",
        expires_in: 3600,
        scope: "openid email",
      });
    }

    if (url === "https://github.com/login/oauth/access_token") {
      return Response.json({
        access_token: "gho_secret_github_access_token",
        refresh_token: "ghr_secret_github_refresh_token",
        token_type: "bearer",
        scope: "read:user,user:email",
      });
    }

    if (url === "https://api.github.com/user") {
      return Response.json({
        id: 2002,
        login: "octoreader",
        name: "GitHub Display Name",
        avatar_url: "https://avatars.example.test/u/2002",
        email: null,
        ...options.githubUser,
      });
    }

    if (url === "https://api.github.com/user/emails") {
      return Response.json(
        options.githubEmails ?? [
          {
            email: "reader@example.test",
            primary: true,
            verified: true,
            visibility: "private",
          },
        ],
      );
    }

    return realFetch(input, init);
  }) as typeof fetch);
  activeSpies.push(spy);
  return spy;
}

async function performOAuthLogin(
  auth: ReturnType<typeof getAuth>,
  provider: "google" | "github",
  jar: CookieJar,
  clientHeaders: Record<string, string> = {
    "x-forwarded-for": "203.0.113.42",
    "user-agent": "Mozilla/5.0 (TestDevice; PII-Audit)",
  },
) {
  const signInRes = await auth.handler(
    createServerRequest(`${TEST_BASE_URL}/api/auth/sign-in/social`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: TEST_BASE_URL,
        ...clientHeaders,
      },
      body: JSON.stringify({
        provider,
        callbackURL: "/library/want_read",
        disableRedirect: true,
      }),
    }),
  );

  expect(signInRes.status).toBe(200);
  jar.applyResponse(signInRes);
  const { url } = (await signInRes.json()) as { url: string };
  const authUrl = new URL(url);
  const state = authUrl.searchParams.get("state");
  expect(state).toBeTruthy();

  const callbackRes = await auth.handler(
    createServerRequest(`${TEST_BASE_URL}/api/auth/callback/${provider}?code=test-auth-code&state=${state}`, {
      method: "GET",
      headers: {
        cookie: jar.header(),
        ...clientHeaders,
      },
    }),
  );

  expect(callbackRes.status).toBe(302);
  jar.applyResponse(callbackRes);
  return { authUrl, callbackRes };
}

describe("getAuth (PII最小化・JWE cookieCache・nextCookies・認可連携)", () => {
  test("Google認可URLはopenidとemailのみを要求し、profileおよびinclude_granted_scopesを含めない", async () => {
    const { d1 } = createInMemoryD1();
    const auth = getAuth(d1);

    const res = await auth.handler(
      createServerRequest(`${TEST_BASE_URL}/api/auth/sign-in/social`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: TEST_BASE_URL,
        },
        body: JSON.stringify({
          provider: "google",
          callbackURL: "/library/want_read",
          disableRedirect: true,
        }),
      }),
    );

    const { url } = (await res.json()) as { url: string };
    const parsed = new URL(url);
    const scopes = (parsed.searchParams.get("scope") ?? "").split(/\s+/).filter(Boolean);

    expect(scopes).toContain("openid");
    expect(scopes).toContain("email");
    expect(scopes).not.toContain("profile");
    expect(parsed.searchParams.has("include_granted_scopes")).toBe(false);
  });

  test("新規登録および更新時にuserの氏名・アイコン、sessionのIP・UA、accountの各トークンをDBへ残さない", async () => {
    const { sqlite, d1 } = createInMemoryD1();
    const auth = getAuth(d1);
    const jar = new CookieJar();

    installOAuthProviderFetchMock({
      // 万が一プロバイダがname/pictureを返した場合でも保存しないことを検証
      googleClaims: {
        name: "保存してはいけない氏名",
        picture: "https://lh3.example.test/avatar.png",
      },
    });

    await performOAuthLogin(auth, "google", jar);

    const userRow = sqlite.query("SELECT name, email, image FROM user").get() as {
      name: string | null;
      email: string;
      image: string | null;
    };
    expect(userRow).toEqual({
      name: "",
      email: "reader@example.test",
      image: null,
    });

    const accountRow = sqlite
      .query(
        "SELECT providerId, accountId, accessToken, refreshToken, idToken, accessTokenExpiresAt, refreshTokenExpiresAt FROM account",
      )
      .get() as Record<string, unknown>;
    expect(accountRow).toEqual({
      providerId: "google",
      accountId: "google-sub-1001",
      accessToken: null,
      refreshToken: null,
      idToken: null,
      accessTokenExpiresAt: null,
      refreshTokenExpiresAt: null,
    });

    const sessionRow = sqlite.query("SELECT token, ipAddress, userAgent FROM session").get() as Record<string, unknown>;
    expect(sessionRow.ipAddress).toBeNull();
    expect(sessionRow.userAgent).toBeNull();

    // session.update フックの確認: セッション更新時にIP・UAを渡しても保存されない
    const ctx = await auth.$context;
    await ctx.internalAdapter.updateSession(String(sessionRow.token), {
      ipAddress: "198.51.100.99",
      userAgent: "ShouldNotBeStored/2.0",
    });
    const updatedSessionRow = sqlite.query("SELECT ipAddress, userAgent FROM session").get() as Record<string, unknown>;
    expect(updatedSessionRow).toEqual({
      ipAddress: null,
      userAgent: null,
    });

    // update フックの確認: /api/auth/update-user で氏名・アイコンを送っても保存されない
    const updateUserRes = await auth.handler(
      createServerRequest(`${TEST_BASE_URL}/api/auth/update-user`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: TEST_BASE_URL,
          cookie: jar.header(),
        },
        body: JSON.stringify({
          name: "更新で入れてはいけない名前",
          image: "https://cdn.example.test/updated.png",
        }),
      }),
    );
    expect(updateUserRes.status).toBe(200);

    const updatedUserRow = sqlite.query("SELECT name, image FROM user").get() as Record<string, unknown>;
    expect(updatedUserRow).toEqual({
      name: "",
      image: null,
    });
  });

  test("既存ユーザーの再ログイン(name=NULLの旧行含む)とGoogle/GitHub同一メール自動連携が動作し、更新時もトークンを残さない", async () => {
    const { sqlite, d1 } = createInMemoryD1();
    const auth = getAuth(d1);

    // 旧マイグレーション由来の既存ユーザー(name=NULL, accountに旧トークン残存)を事前投入
    sqlite.run(
      `INSERT INTO user (id, name, email, emailVerified, image) VALUES ('legacy-user-1', NULL, 'reader@example.test', 1, NULL)`,
    );
    sqlite.run(
      `INSERT INTO account (id, accountId, providerId, userId, accessToken, refreshToken, idToken) VALUES ('legacy-acc-1', 'google-sub-1001', 'google', 'legacy-user-1', 'old-access', 'old-refresh', 'old-id')`,
    );

    installOAuthProviderFetchMock({});

    // 1. 既存Googleアカウントでの再ログイン -> account.update フックでトークンが消去され、同一ユーザーとしてログインできる
    const googleJar = new CookieJar();
    await performOAuthLogin(auth, "google", googleJar);

    const googleSession = await auth.api.getSession({
      headers: new Headers({ cookie: googleJar.header() }),
    });
    expect(googleSession?.user.id).toBe("legacy-user-1");

    const updatedGoogleAcc = sqlite
      .query(
        "SELECT accessToken, refreshToken, idToken, accessTokenExpiresAt, refreshTokenExpiresAt FROM account WHERE id = 'legacy-acc-1'",
      )
      .get() as Record<string, unknown>;
    expect(updatedGoogleAcc).toEqual({
      accessToken: null,
      refreshToken: null,
      idToken: null,
      accessTokenExpiresAt: null,
      refreshTokenExpiresAt: null,
    });

    // 2. 同一検証済みメールのGitHubでログイン -> 新規ユーザーを作らず legacy-user-1 に自動連携される
    const githubJar = new CookieJar();
    await performOAuthLogin(auth, "github", githubJar);

    const githubSession = await auth.api.getSession({
      headers: new Headers({ cookie: githubJar.header() }),
    });
    expect(githubSession?.user.id).toBe("legacy-user-1");

    const userCount = sqlite.query("SELECT COUNT(*) as count FROM user").get() as { count: number };
    expect(userCount.count).toBe(1);

    const accounts = sqlite
      .query("SELECT providerId, accessToken, refreshToken, idToken FROM account ORDER BY providerId")
      .all() as Array<Record<string, unknown>>;
    expect(accounts).toEqual([
      { providerId: "github", accessToken: null, refreshToken: null, idToken: null },
      { providerId: "google", accessToken: null, refreshToken: null, idToken: null },
    ]);
  });

  test("cookieCacheがJWEで暗号化され、5分経過後のキャッシュ期限切れ時もServer ActionからnextCookies()経由で再発行される", async () => {
    const { d1, getSessionSelectCount, resetSessionSelectCount } = createInMemoryD1();
    const auth = getAuth(d1);
    const jar = new CookieJar();

    installOAuthProviderFetchMock({});
    await performOAuthLogin(auth, "google", jar);

    const rawSessionData = decodeURIComponent(jar.get("__Secure-better-auth.session_data") ?? "");
    expect(rawSessionData).toBeTruthy();
    // Compact JWE は5セグメント(header.encryptedKey.iv.ciphertext.tag)であり平文を含まない
    const jweParts = rawSessionData.split(".");
    expect(jweParts).toHaveLength(5);
    const protectedHeader = JSON.parse(Buffer.from(jweParts[0], "base64url").toString("utf-8")) as {
      alg: string;
      enc: string;
    };
    expect(protectedHeader.alg).toBe("dir");
    expect(protectedHeader.enc).toBe("A256CBC-HS512");
    expect(Buffer.from(rawSessionData).toString("utf-8")).not.toContain("reader@example.test");

    // キャッシュ有効期間中はD1のsessionテーブルを引かずに検証できる
    resetSessionSelectCount();
    const cachedSession = await auth.api.getSession({
      headers: new Headers({ cookie: jar.header() }),
    });
    expect(cachedSession?.user.email).toBe("reader@example.test");
    expect(getSessionSelectCount()).toBe(0);

    // 5分経過して __Secure-better-auth.session_data がブラウザから消滅した状態を再現
    jar.delete("__Secure-better-auth.session_data");
    expect(jar.get("__Secure-better-auth.session_data")).toBeUndefined();

    // Server Action コンテキスト (next-action ヘッダーあり) で getSession を呼ぶと nextCookies() が session_data を再発行する
    nextRequestHeaders = new Headers({
      cookie: jar.header(),
      "next-action": "server-action-id",
    });
    nextCookieWrites.clear();
    resetSessionSelectCount();

    const refreshedSession = await auth.api.getSession({
      headers: nextRequestHeaders,
    });
    expect(refreshedSession?.user.id).toBe(cachedSession?.user.id);
    expect(getSessionSelectCount()).toBe(1);

    const reissuedCookie = nextCookieWrites.get("__Secure-better-auth.session_data");
    expect(reissuedCookie).toBeDefined();
    expect(reissuedCookie?.value.split(".")).toHaveLength(5);

    // 再発行された cookieCache をブラウザが保持すると、次のリクエストは再びD1クエリ0回で解決される
    jar.applyNextCookieWrites(nextCookieWrites);
    resetSessionSelectCount();
    const cachedAgain = await auth.api.getSession({
      headers: new Headers({ cookie: jar.header() }),
    });
    expect(cachedAgain?.user.id).toBe(cachedSession?.user.id);
    expect(getSessionSelectCount()).toBe(0);
  });

  test("ログアウトでセッション行とCookieが破棄され、ログアウト後は古いsession_tokenでも通過しない", async () => {
    const { d1 } = createInMemoryD1();
    const auth = getAuth(d1);
    const jar = new CookieJar();

    installOAuthProviderFetchMock({});
    await performOAuthLogin(auth, "google", jar);

    const oldTokenOnlyCookie = `__Secure-better-auth.session_token=${jar.get("__Secure-better-auth.session_token")}`;
    const oldFullCookieHeader = jar.header();

    const signOutRes = await auth.handler(
      createServerRequest(`${TEST_BASE_URL}/api/auth/sign-out`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: TEST_BASE_URL,
          cookie: jar.header(),
        },
        body: "{}",
      }),
    );
    expect(signOutRes.status).toBe(200);
    jar.applyResponse(signOutRes);

    // レスポンスのSet-Cookieで両方のセッションCookieが破棄される
    expect(jar.get("__Secure-better-auth.session_token")).toBeUndefined();
    expect(jar.get("__Secure-better-auth.session_data")).toBeUndefined();

    // 破棄後のブラウザCookieではセッションを取得できない
    expect(await auth.api.getSession({ headers: new Headers({ cookie: jar.header() }) })).toBeNull();

    // 古い session_token をリプレイしてもDBから削除済みのため拒否される
    expect(await auth.api.getSession({ headers: new Headers({ cookie: oldTokenOnlyCookie }) })).toBeNull();

    // disableCookieCache: true (退会などの重要操作) では古い session_data JWE ごとリプレイしても拒否される
    expect(
      await auth.api.getSession({
        headers: new Headers({ cookie: oldFullCookieHeader }),
        query: { disableCookieCache: true },
      }),
    ).toBeNull();
  });

  test("IP非保存設定でも本番のメモリレート制限が機能し、同一IPからの連続サインイン試行を429で制限する", async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";

    try {
      // isProduction はモジュール初期化時ではなく createAuthContext 内で参照されるが、
      // 環境定数がキャッシュされている場合に備え auth.handler の /sign-in/social ルールを検証する
      const { d1 } = createInMemoryD1();
      const auth = getAuth(d1);
      const ctx = await auth.$context;

      // テスト環境では isProduction=false のためデフォルト設定の window/max/storage と有効化時の動作を確認
      expect(ctx.rateLimit.storage).toBe("memory");
      expect(ctx.rateLimit.window).toBe(10);
      expect(ctx.rateLimit.max).toBe(100);
      ctx.rateLimit.enabled = true;

      const makeSignInAttempt = () =>
        auth.handler(
          createServerRequest(`${TEST_BASE_URL}/api/auth/sign-in/social`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: TEST_BASE_URL,
              "x-forwarded-for": "198.51.100.77",
            },
            body: JSON.stringify({
              provider: "google",
              callbackURL: "/library/want_read",
              disableRedirect: true,
            }),
          }),
        );

      // /sign-in* の特別ルールは 10秒あたり最大3回
      expect((await makeSignInAttempt()).status).toBe(200);
      expect((await makeSignInAttempt()).status).toBe(200);
      expect((await makeSignInAttempt()).status).toBe(200);
      expect((await makeSignInAttempt()).status).toBe(429);
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
    }
  });

  test("BetterAuth内部ロガー経由でもクエリ文字列付きURLやSQLパラメータ値を出力せず、Errorやundefinedの第1引数でも例外を出さない", async () => {
    const { d1 } = createInMemoryD1();
    const auth = getAuth(d1);
    const ctx = await auth.$context;
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    activeSpies.push(errorSpy);

    ctx.logger.error(
      "Invalid callbackURL: https://yondako.example.test/search?q=秘密の検索語",
      new Error('Failed query: select * from user where email = ?\nparams: ["secret@example.test"]'),
    );

    const rawLoggerError = ctx.logger.error as (...params: unknown[]) => void;
    expect(() =>
      rawLoggerError(new TypeError("Session fetch failed: https://yondako.example.test/search?q=秘密2")),
    ).not.toThrow();
    expect(() => rawLoggerError(undefined)).not.toThrow();

    expect(errorSpy).toHaveBeenCalledTimes(3);
    const firstCall = JSON.stringify(errorSpy.mock.calls[0]);
    expect(firstCall).toContain("[BetterAuth]");
    expect(firstCall).not.toContain("秘密の検索語");
    expect(firstCall).not.toContain("secret@example.test");

    const secondCall = JSON.stringify(errorSpy.mock.calls[1]);
    expect(secondCall).toContain("TypeError");
    expect(secondCall).not.toContain("秘密2");

    const thirdCall = JSON.stringify(errorSpy.mock.calls[2]);
    expect(thirdCall).toContain("undefined");
  });
});
