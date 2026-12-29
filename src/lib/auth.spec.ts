import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { betterAuth } from "better-auth";
import { splitSetCookieHeader } from "better-auth/cookies";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";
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
  const executedSqlStatements: string[] = [];

  const recordSql = (sqlText: string) => {
    executedSqlStatements.push(sqlText.trim());
    if (/\bfrom\s+["`]?session["`]?/i.test(sqlText) && /^\s*select\b/i.test(sqlText)) {
      sessionSelectCount++;
    }
  };

  const createBoundStatement = (sqlText: string, params: unknown[]) => ({
    async all<T = Record<string, unknown>>() {
      recordSql(sqlText);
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
      recordSql(sqlText);
      const stmt = sqlite.prepare(sqlText);
      const res = stmt.run(...(params as never[]));
      return { results: [], success: true, meta: { changes: res.changes, last_row_id: Number(res.lastInsertRowid) } };
    },
    async first<T = Record<string, unknown>>(colName?: string) {
      recordSql(sqlText);
      const stmt = sqlite.prepare(sqlText);
      const row = stmt.get(...(params as never[])) as Record<string, unknown> | null;
      if (!row) return null;
      return (colName ? row[colName] : row) as T;
    },
    async raw<T = unknown[]>() {
      recordSql(sqlText);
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
    getExecutedSqlStatements: () => [...executedSqlStatements],
    resetQueryCounters: () => {
      sessionSelectCount = 0;
      executedSqlStatements.length = 0;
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

  get(name: string): string | undefined {
    return this.store.get(name);
  }

  set(name: string, value: string) {
    this.store.set(name, value);
  }

  header(): string {
    return Array.from(this.store.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

/**
 * 配備前に発行されていた session_data Cookie（旧 compact 形式 / 暗号化 jwe 形式）を生成する補助関数
 */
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
      headers: {
        cookie: sessionTokenCookiePair,
      },
    }),
  );
  expect(res.status).toBe(200);

  const jar = new CookieJar();
  jar.applyResponse(res);
  const sessionData = jar.get("__Secure-better-auth.session_data");
  expect(sessionData).toBeTruthy();
  return `${sessionTokenCookiePair}; __Secure-better-auth.session_data=${sessionData}`;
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
        scope: "read:user",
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
      throw new Error("/user/emails should not be called when user:email scope is removed");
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

describe("getAuth (PII最小化・毎回DBログイン確認・nextCookies・認可連携)", () => {
  test("Googleはopenidのみ、GitHubはread:userのみを要求し、メール権限やprofile・include_granted_scopesを含めない", async () => {
    const { d1 } = createInMemoryD1();
    const auth = getAuth(d1);

    const googleRes = await auth.handler(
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

    const { url: googleUrl } = (await googleRes.json()) as { url: string };
    const parsedGoogle = new URL(googleUrl);
    const googleScopes = (parsedGoogle.searchParams.get("scope") ?? "").split(/\s+/).filter(Boolean);

    expect(googleScopes).toEqual(["openid"]);
    expect(parsedGoogle.searchParams.has("include_granted_scopes")).toBe(false);

    const githubRes = await auth.handler(
      createServerRequest(`${TEST_BASE_URL}/api/auth/sign-in/social`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: TEST_BASE_URL,
        },
        body: JSON.stringify({
          provider: "github",
          callbackURL: "/library/want_read",
          disableRedirect: true,
        }),
      }),
    );

    const { url: githubUrl } = (await githubRes.json()) as { url: string };
    const parsedGithub = new URL(githubUrl);
    const githubScopes = (parsedGithub.searchParams.get("scope") ?? "").split(/[\s,]+/).filter(Boolean);

    expect(githubScopes).toEqual(["read:user"]);
  });

  test("新規登録および更新時に生のメール・氏名・アイコン、sessionのIP・UA、accountの各トークンをDBへ残さず、session_dataを発行しない", async () => {
    const { sqlite, d1 } = createInMemoryD1();
    const auth = getAuth(d1);
    const jar = new CookieJar();

    installOAuthProviderFetchMock({
      // 万が一プロバイダがemail/name/pictureを返した場合でも保存しないことを検証
      googleClaims: {
        name: "保存してはいけない氏名",
        picture: "https://lh3.example.test/avatar.png",
      },
    });

    await performOAuthLogin(auth, "google", jar);

    // session_token のみ発行され、session_data (cookieCache) は新しく発行されない
    expect(jar.get("__Secure-better-auth.session_token")).toBeTruthy();
    expect(jar.get("__Secure-better-auth.session_data")).toBeUndefined();

    const userRow = sqlite.query("SELECT name, email, image FROM user").get() as {
      name: string | null;
      email: string;
      image: string | null;
    };
    expect(userRow).toEqual({
      name: "",
      email: "google-google-sub-1001@users.yondako.invalid",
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

  test("氏名がNULLの既存ユーザーが正規化プラグインなしでもログイン・再ログインでき、別サービスでの新規ログインは別利用者になりトークンも残さない", async () => {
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

    // 1. 既存Googleアカウントでの初回ログイン -> account.update フックでトークンが消去され、name=NULL のままログインできる
    const firstGoogleJar = new CookieJar();
    await performOAuthLogin(auth, "google", firstGoogleJar);

    const firstSession = await auth.api.getSession({
      headers: new Headers({ cookie: firstGoogleJar.header() }),
    });
    expect(firstSession?.user.id).toBe("legacy-user-1");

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

    // 2. 氏名が NULL のまま再度 Google で再ログインできる
    const secondGoogleJar = new CookieJar();
    await performOAuthLogin(auth, "google", secondGoogleJar);

    const secondSession = await auth.api.getSession({
      headers: new Headers({ cookie: secondGoogleJar.header() }),
    });
    expect(secondSession?.user.id).toBe("legacy-user-1");

    // 3. 未連携の別サービス(GitHub)でログインすると、同一メールであっても別の利用者として新規作成される
    const githubJar = new CookieJar();
    await performOAuthLogin(auth, "github", githubJar);

    const githubSession = await auth.api.getSession({
      headers: new Headers({ cookie: githubJar.header() }),
    });
    expect(githubSession?.user.id).toBeTruthy();
    expect(githubSession?.user.id).not.toBe("legacy-user-1");
    expect(githubSession?.user.email).toBe("github-2002@users.yondako.invalid");

    const userCount = sqlite.query("SELECT COUNT(*) as count FROM user").get() as { count: number };
    expect(userCount.count).toBe(2);

    const accounts = sqlite
      .query("SELECT providerId, accessToken, refreshToken, idToken FROM account ORDER BY providerId")
      .all() as Array<Record<string, unknown>>;
    expect(accounts).toEqual([
      { providerId: "github", accessToken: null, refreshToken: null, idToken: null },
      { providerId: "google", accessToken: null, refreshToken: null, idToken: null },
    ]);
  });

  test("配備前に発行されたsession_data(旧compact形式および暗号化jwe形式)が残っていても無視して毎回DBで確認し、session_dataを新しく発行しない", async () => {
    const { sqlite, d1, getSessionSelectCount, getExecutedSqlStatements, resetQueryCounters } = createInMemoryD1();
    const auth = getAuth(d1);
    const jar = new CookieJar();

    installOAuthProviderFetchMock({});
    await performOAuthLogin(auth, "google", jar);

    // ログイン時点で session_data は発行されていない
    expect(jar.get("__Secure-better-auth.session_data")).toBeUndefined();
    const sessionTokenPair = `__Secure-better-auth.session_token=${jar.get("__Secure-better-auth.session_token")}`;

    // 通常の getSession 1回あたりのD1発行SQL数を確認 (session検索 + user検索の2クエリ、session_data新規発行なし)
    resetQueryCounters();
    const normalRes = await auth.handler(
      createServerRequest(`${TEST_BASE_URL}/api/auth/get-session`, {
        method: "GET",
        headers: { cookie: sessionTokenPair },
      }),
    );
    expect(normalRes.status).toBe(200);
    expect(getSessionSelectCount()).toBe(1);
    expect(getExecutedSqlStatements()).toHaveLength(2);
    const normalJar = new CookieJar();
    normalJar.applyResponse(normalRes);
    expect(normalJar.get("__Secure-better-auth.session_data")).toBeUndefined();

    // Server Action コンテキストで getSession を呼んでも session_data は新しく発行されない
    nextRequestHeaders = new Headers({
      cookie: sessionTokenPair,
      "next-action": "server-action-id",
    });
    nextCookieWrites.clear();
    const actionSession = await auth.api.getSession({ headers: nextRequestHeaders });
    expect(actionSession?.user.email).toBe("google-google-sub-1001@users.yondako.invalid");
    expect(nextCookieWrites.get("__Secure-better-auth.session_data")).toBeUndefined();

    // 配備前に発行されていた旧形式(compact)と暗号化形式(jwe)の有効な session_data をそれぞれ用意
    const cookieWithLegacyCompactData = await issuePreDeploymentSessionDataCookie(d1, sessionTokenPair, "compact");
    const cookieWithLegacyJweData = await issuePreDeploymentSessionDataCookie(d1, sessionTokenPair, "jwe");

    // 1. 旧形式(compact)の session_data が残っていてもキャッシュを使わずDBの session テーブルへ問い合わせる
    resetQueryCounters();
    const compactChecked = await auth.api.getSession({
      headers: new Headers({ cookie: cookieWithLegacyCompactData }),
    });
    expect(compactChecked?.user.email).toBe("google-google-sub-1001@users.yondako.invalid");
    expect(getSessionSelectCount()).toBe(1);

    // 2. 暗号化形式(jwe)の session_data が残っていてもキャッシュを使わずDBの session テーブルへ問い合わせる
    resetQueryCounters();
    const jweChecked = await auth.api.getSession({
      headers: new Headers({ cookie: cookieWithLegacyJweData }),
    });
    expect(jweChecked?.user.email).toBe("google-google-sub-1001@users.yondako.invalid");
    expect(getSessionSelectCount()).toBe(1);

    // 3. DB側でセッションが期限切れになった後は、5分有効期限内の旧compact / jwe の session_data が残っていても通らない
    sqlite.run("UPDATE session SET expiresAt = ?", [Date.now() - 1000]);

    expect(
      await auth.api.getSession({
        headers: new Headers({ cookie: cookieWithLegacyCompactData }),
      }),
    ).toBeNull();
    expect(
      await auth.api.getSession({
        headers: new Headers({ cookie: cookieWithLegacyJweData }),
      }),
    ).toBeNull();
  });

  test("監査再現: session_tokenとsession_dataの両方を保存してログアウトした後は再送しても通常のgetSessionを通らず、ログイン中は正常に利用できる", async () => {
    const { d1 } = createInMemoryD1();
    const auth = getAuth(d1);
    const jar = new CookieJar();

    installOAuthProviderFetchMock({});
    await performOAuthLogin(auth, "google", jar);

    const sessionTokenPair = `__Secure-better-auth.session_token=${jar.get("__Secure-better-auth.session_token")}`;
    // ログイン応答のCookie一式に加え、session_token と有効な session_data (compact / jwe) の両方を揃えたヘッダーを保存
    const savedLoginCookies = jar.header();
    const savedBothWithCompact = await issuePreDeploymentSessionDataCookie(d1, sessionTokenPair, "compact");
    const savedBothWithJwe = await issuePreDeploymentSessionDataCookie(d1, sessionTokenPair, "jwe");

    // 正常なログイン中は従来どおりセッションを取得できる
    expect((await auth.api.getSession({ headers: new Headers({ cookie: savedLoginCookies }) }))?.user.email).toBe(
      "google-google-sub-1001@users.yondako.invalid",
    );

    // ログアウト実行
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

    expect(jar.get("__Secure-better-auth.session_token")).toBeUndefined();
    expect(jar.get("__Secure-better-auth.session_data")).toBeUndefined();

    // ログアウト後は保存しておいた両方のCookieを再送しても、disableCookieCache指定なしの通常getSessionを通過しない
    expect(await auth.api.getSession({ headers: new Headers({ cookie: savedLoginCookies }) })).toBeNull();
    expect(await auth.api.getSession({ headers: new Headers({ cookie: savedBothWithCompact }) })).toBeNull();
    expect(await auth.api.getSession({ headers: new Headers({ cookie: savedBothWithJwe }) })).toBeNull();
  });

  test("nextCookies()によりServer Actionでのセッション有効期限延長がsession_token Cookieへ反映され、session_dataは発行されない", async () => {
    const { sqlite, d1 } = createInMemoryD1();
    const auth = getAuth(d1);
    const jar = new CookieJar();

    installOAuthProviderFetchMock({});
    await performOAuthLogin(auth, "google", jar);

    // updateAge (デフォルト24時間) を経過した状態を再現するため、残り有効期限を5日(7日未満-1日以上経過)に調整
    const fiveDaysLaterMs = Date.now() + 5 * 24 * 60 * 60 * 1000;
    sqlite.run("UPDATE session SET expiresAt = ?", [fiveDaysLaterMs]);

    nextRequestHeaders = new Headers({
      cookie: jar.header(),
      "next-action": "server-action-id",
    });
    nextCookieWrites.clear();

    const refreshed = await auth.api.getSession({
      headers: nextRequestHeaders,
    });
    expect(refreshed?.user.email).toBe("google-google-sub-1001@users.yondako.invalid");

    // session_token の有効期限延長が nextCookies() 経由で書き込まれ、session_data は発行されない
    const updatedTokenCookie = nextCookieWrites.get("__Secure-better-auth.session_token");
    expect(updatedTokenCookie?.value).toBeTruthy();
    expect(Number(updatedTokenCookie?.options?.maxAge)).toBeGreaterThan(0);
    expect(nextCookieWrites.get("__Secure-better-auth.session_data")).toBeUndefined();
  });

  test("IP非保存設定でも本番のメモリレート制限が機能し、同一IPからの連続サインイン試行を429で制限する", async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";

    try {
      const { d1 } = createInMemoryD1();
      const auth = getAuth(d1);
      const ctx = await auth.$context;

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
