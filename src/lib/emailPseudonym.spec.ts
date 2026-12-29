import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { splitSetCookieHeader } from "better-auth/cookies";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Headers as ServerHeaders, Request as ServerRequest, Response as ServerResponse } from "undici";
import * as schema from "@/db/schema";
import { assertPseudonymousEmail, PSEUDONYM_EMAIL_DOMAIN, toPseudonymousEmail } from "./emailPseudonym";

const MIGRATIONS_DIR = join(import.meta.dir, "../db/migrations");
const PSEUDONYMIZE_SQL = readFileSync(join(import.meta.dir, "../db/maintenance/pseudonymize-user-emails.sql"), "utf-8");
const TEST_BASE_URL = "https://yondako.example.test";
const TEST_SECRET = "test-better-auth-secret-email-pseudonym-9X2kP7mQ4vL8nR1zW6yB3c";

type StoredCookie = {
  value: string;
  options?: Record<string, unknown>;
};

function createTestEnvironment() {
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

  return { sqlite, drizzleDb, d1 };
}

class CookieJar {
  private store = new Map<string, string>();
  public rawSetCookies: string[] = [];

  applyResponse(res: Response) {
    const rawHeaders =
      typeof res.headers.getSetCookie === "function" && res.headers.getSetCookie().length > 0
        ? res.headers.getSetCookie()
        : splitSetCookieHeader(res.headers.get("set-cookie") ?? "");

    for (const cookieStr of rawHeaders) {
      this.rawSetCookies.push(cookieStr);
      const [nameValue, ...attrs] = cookieStr.split(";").map((s) => s.trim());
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

  header(): string {
    return Array.from(this.store.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

function decodeCookieRepresentations(rawCookies: string[]): string {
  return rawCookies
    .map((c) => {
      const decoded = decodeURIComponent(c);
      const b64Parts = decoded
        .split(/[=;.\s]/)
        .filter((p) => p.length > 0)
        .map((p) => {
          try {
            return Buffer.from(p, "base64url").toString("utf-8");
          } catch {
            return "";
          }
        });
      return [decoded, ...b64Parts].join("\n");
    })
    .join("\n")
    .toLowerCase();
}

function dumpAllDatabaseTables(sqlite: Database): string {
  const tables = sqlite
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as Array<{ name: string }>;

  const dump: Record<string, unknown[]> = {};
  for (const { name } of tables) {
    dump[name] = sqlite.query(`SELECT * FROM "${name}"`).all();
  }
  return JSON.stringify(dump).toLowerCase();
}

let activeSqlite: Database;
let activeD1 = {} as D1Database;
let activeDrizzleDb: ReturnType<typeof createTestEnvironment>["drizzleDb"];
let currentHeaders = new Headers();
const nextCookieWrites = new Map<string, StoredCookie>();
const activeSpies: Array<{ mockRestore: () => void }> = [];
let capturedLogs: string[] = [];

let prevAuthMod: unknown;
let prevHeadersMod: unknown;
let prevCfMod: unknown;
let prevDbMod: unknown;

let getAuth: typeof import("./auth").getAuth;
let getLibraryBooks: typeof import("@/actions/getLibraryBooks").getLibraryBooks;
let goodbyeUser: typeof import("@/actions/goodbyeUser").goodbyeUser;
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

  const actualAuthPath = "./auth.ts?actual-email-pseudonym-spec";
  ({ getAuth } = (await import(actualAuthPath)) as typeof import("./auth"));

  const kp = await generateKeyPair("RS256");
  rsaPrivateKey = kp.privateKey;
  publicJwk = {
    ...(await exportJWK(kp.publicKey)),
    kid: "email-pseudonym-kid",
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

  mock.module("@/lib/auth", () => ({ getAuth }));
  mock.module("next/headers", headersMockFactory);
  mock.module("next/headers.js", headersMockFactory);
  mock.module("@opennextjs/cloudflare", () => ({
    getCloudflareContext: () => ({ env: { DB: activeD1 } }),
  }));
  mock.module("@/db", () => ({
    getDB: () => activeDrizzleDb,
  }));

  const actualGetLibraryBooksPath = "../actions/getLibraryBooks.ts?actual-email-pseudonym-spec";
  ({ getLibraryBooks } = (await import(actualGetLibraryBooksPath)) as typeof import("@/actions/getLibraryBooks"));
  const actualGoodbyePath = "../actions/goodbyeUser.ts?actual-email-pseudonym-spec";
  ({ goodbyeUser } = (await import(actualGoodbyePath)) as typeof import("@/actions/goodbyeUser"));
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
});

beforeEach(() => {
  const env = createTestEnvironment();
  activeSqlite = env.sqlite;
  activeD1 = env.d1;
  activeDrizzleDb = env.drizzleDb;
  currentHeaders = new Headers();
  nextCookieWrites.clear();
  capturedLogs = [];

  for (const method of ["error", "warn", "log", "info", "debug"] as const) {
    const spy = spyOn(console, method).mockImplementation((...args: unknown[]) => {
      capturedLogs.push(inspect(args, { depth: 10 }).toLowerCase());
    });
    activeSpies.push(spy);
  }
});

afterEach(() => {
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
});

async function createGoogleIdToken(claims: Record<string, unknown>) {
  return await new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "email-pseudonym-kid" })
    .setIssuer("https://accounts.google.com")
    .setAudience("google-client-id.example.test")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(rsaPrivateKey);
}

function stubOAuthFetch(options: { googleClaims: Record<string, unknown>; githubProfile?: Record<string, unknown> }) {
  let userEmailsCalled = false;
  const realFetch = global.fetch;

  const spy = spyOn(global, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

    if (url === "https://www.googleapis.com/oauth2/v3/certs") {
      return Response.json({ keys: [publicJwk] });
    }

    if (url === "https://oauth2.googleapis.com/token") {
      const idToken = await createGoogleIdToken(options.googleClaims);
      return Response.json({
        access_token: "ya29.test-google-access",
        refresh_token: "1//test-google-refresh",
        id_token: idToken,
        token_type: "Bearer",
        expires_in: 3600,
        scope: "openid",
      });
    }

    if (url === "https://github.com/login/oauth/access_token") {
      return Response.json({
        access_token: "gho_test_github_access",
        refresh_token: "ghr_test_github_refresh",
        token_type: "bearer",
        scope: "read:user",
      });
    }

    if (url === "https://api.github.com/user") {
      return Response.json({
        id: 778899,
        login: "private-email-reader",
        name: "GitHub Secret Name",
        avatar_url: "https://avatars.example.test/u/778899",
        email: null,
        ...options.githubProfile,
      });
    }

    if (url === "https://api.github.com/user/emails") {
      userEmailsCalled = true;
      return new Response(JSON.stringify({ message: "Resource not accessible without user:email" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    }

    return realFetch(input, init);
  }) as typeof fetch);

  activeSpies.push(spy);
  return {
    wasGithubUserEmailsCalled: () => userEmailsCalled,
  };
}

async function loginViaOAuth(auth: ReturnType<typeof getAuth>, provider: "google" | "github", jar = new CookieJar()) {
  const startRes = await auth.handler(
    new Request(`${TEST_BASE_URL}/api/auth/sign-in/social`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: TEST_BASE_URL,
      },
      body: JSON.stringify({
        provider,
        callbackURL: "/library/want_read",
        disableRedirect: true,
      }),
    }),
  );
  expect(startRes.status).toBe(200);
  jar.applyResponse(startRes);
  const { url } = (await startRes.json()) as { url: string };
  const state = new URL(url).searchParams.get("state");

  const cbRes = await auth.handler(
    new Request(`${TEST_BASE_URL}/api/auth/callback/${provider}?code=test-code&state=${state}`, {
      method: "GET",
      headers: {
        cookie: jar.header(),
      },
    }),
  );
  jar.applyResponse(cbRes);
  return {
    jar,
    status: cbRes.status,
    location: cbRes.headers.get("location") ?? "",
  };
}

async function runPseudonymizeSql(): Promise<number> {
  const res = await activeD1.prepare(PSEUDONYMIZE_SQL).run();
  return res.meta.changes;
}

describe("メールアドレスの仮名化 (emailPseudonym / getAuth / 一括変換SQL)", () => {
  test("仮名メールの生成と検証: 不正な形式や生メールを値を含まないエラーで拒否する", () => {
    expect(toPseudonymousEmail("google", "10987654321")).toBe(`google-10987654321@${PSEUDONYM_EMAIL_DOMAIN}`);
    expect(toPseudonymousEmail("github", 12345678)).toBe(`github-12345678@${PSEUDONYM_EMAIL_DOMAIN}`);
    expect(toPseudonymousEmail("google", "G-Mixed-Case")).toBe(`google-g-mixed-case@${PSEUDONYM_EMAIL_DOMAIN}`);

    expect(() => assertPseudonymousEmail(toPseudonymousEmail("google", "10987654321"))).not.toThrow();
    expect(() => assertPseudonymousEmail(toPseudonymousEmail("github", 12345678))).not.toThrow();

    for (const invalidId of ["", "   ", "undefined", "null", "has@at", "has space", Number.NaN]) {
      expect(() => toPseudonymousEmail("google", invalidId)).toThrow(/^無効なアカウント識別子です$/);
    }

    for (const invalidEmail of [
      "raw-reader@example.test",
      "google-123@example.test",
      `twitter-123@${PSEUDONYM_EMAIL_DOMAIN}`,
      `google-@${PSEUDONYM_EMAIL_DOMAIN}`,
      `GOOGLE-123@${PSEUDONYM_EMAIL_DOMAIN}`,
      `raw@example.test google-123@${PSEUDONYM_EMAIL_DOMAIN}`,
      "",
      null,
      undefined,
    ]) {
      expect(() => assertPseudonymousEmail(invalidEmail)).toThrow(/^仮名化されていないメールアドレスは保存できません$/);
    }
  });

  test("新規登録・ログイン・ログアウトで生のメールをuser・account・session・verification・Cookie・ログのどこにも残さない", async () => {
    const auth = getAuth(activeD1);
    // 以前の同意が残っていてIdPが生のメールを返してきた場合でも一切残らないことを検証
    const fetchTracker = stubOAuthFetch({
      googleClaims: {
        sub: "100200300",
        email: "Raw.Google.Secret@Example.test",
        email_verified: true,
        name: "Google Raw Name",
        picture: "https://lh3.example.test/raw.png",
      },
      githubProfile: {
        id: 445566,
        email: "Raw.GitHub.Secret@Example.test",
      },
    });

    const googleLogin = await loginViaOAuth(auth, "google");
    expect(googleLogin.status).toBe(302);
    expect(googleLogin.location).toBe("/library/want_read");

    const githubLogin = await loginViaOAuth(auth, "github");
    expect(githubLogin.status).toBe(302);
    expect(githubLogin.location).toBe("/library/want_read");
    expect(fetchTracker.wasGithubUserEmailsCalled()).toBe(false);

    const googleSession = await auth.api.getSession({
      headers: new Headers({ cookie: googleLogin.jar.header() }),
    });
    const githubSession = await auth.api.getSession({
      headers: new Headers({ cookie: githubLogin.jar.header() }),
    });
    expect(googleSession?.user.email).toBe("google-100200300@users.yondako.invalid");
    expect(githubSession?.user.email).toBe("github-445566@users.yondako.invalid");

    const dbDumpDuringSession = dumpAllDatabaseTables(activeSqlite);

    // ログアウト
    const signOutRes = await auth.handler(
      new Request(`${TEST_BASE_URL}/api/auth/sign-out`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: TEST_BASE_URL,
          cookie: googleLogin.jar.header(),
        },
        body: "{}",
      }),
    );
    expect(signOutRes.status).toBe(200);
    googleLogin.jar.applyResponse(signOutRes);

    const dbDumpAfterSignOut = dumpAllDatabaseTables(activeSqlite);
    const allCookiesText = decodeCookieRepresentations([
      ...googleLogin.jar.rawSetCookies,
      ...githubLogin.jar.rawSetCookies,
    ]);
    const sessionJson = JSON.stringify([googleSession, githubSession]).toLowerCase();
    const allLogs = capturedLogs.join("\n");

    for (const target of [dbDumpDuringSession, dbDumpAfterSignOut, allCookiesText, sessionJson, allLogs]) {
      expect(target).not.toContain("raw.google.secret");
      expect(target).not.toContain("raw.github.secret");
    }
  });

  test("メールが非公開(email=null)のGitHub利用者およびemailクレームなしのGoogle利用者も新規登録・再ログインできる", async () => {
    const auth = getAuth(activeD1);
    const fetchTracker = stubOAuthFetch({
      // email / email_verified を一切含まない Google ID トークン (scope=openid のみ)
      googleClaims: {
        sub: "99887766",
      },
      // メール非公開の GitHub プロフィール (email: null)
      githubProfile: {
        id: 778899,
        email: null,
      },
    });

    // GitHub (メール非公開) 新規登録 -> 再ログイン
    const ghFirst = await loginViaOAuth(auth, "github");
    expect(ghFirst.location).toBe("/library/want_read");
    const ghFirstSession = await auth.api.getSession({ headers: new Headers({ cookie: ghFirst.jar.header() }) });
    expect(ghFirstSession?.user.email).toBe("github-778899@users.yondako.invalid");

    const ghSecond = await loginViaOAuth(auth, "github");
    const ghSecondSession = await auth.api.getSession({ headers: new Headers({ cookie: ghSecond.jar.header() }) });
    expect(ghSecondSession?.user.id).toBe(ghFirstSession?.user.id);
    expect(fetchTracker.wasGithubUserEmailsCalled()).toBe(false);

    // Google (email クレームなし) 新規登録 -> 再ログイン
    const gFirst = await loginViaOAuth(auth, "google");
    expect(gFirst.location).toBe("/library/want_read");
    const gFirstSession = await auth.api.getSession({ headers: new Headers({ cookie: gFirst.jar.header() }) });
    expect(gFirstSession?.user.email).toBe("google-99887766@users.yondako.invalid");

    const gSecond = await loginViaOAuth(auth, "google");
    const gSecondSession = await auth.api.getSession({ headers: new Headers({ cookie: gSecond.jar.header() }) });
    expect(gSecondSession?.user.id).toBe(gFirstSession?.user.id);
  });

  test("IDトークン直接送信(/sign-in/social)およびDBフック直接呼び出しでも生のメールアドレスを保存・更新できない", async () => {
    const auth = getAuth(activeD1);
    stubOAuthFetch({
      googleClaims: { sub: "55443322" },
    });

    const idToken = await createGoogleIdToken({
      sub: "55443322",
      email: "Direct.Token.Raw@Example.test",
      email_verified: true,
    });

    const directRes = await auth.handler(
      new Request(`${TEST_BASE_URL}/api/auth/sign-in/social`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: TEST_BASE_URL,
        },
        body: JSON.stringify({
          provider: "google",
          idToken: { token: idToken },
        }),
      }),
    );
    expect(directRes.status).toBe(200);
    const directBodyText = (await directRes.text()).toLowerCase();
    expect(directBodyText).not.toContain("direct.token.raw");
    expect(dumpAllDatabaseTables(activeSqlite)).not.toContain("direct.token.raw");

    const createdUser = activeSqlite.query("SELECT id, email FROM user").get() as { id: string; email: string };
    expect(createdUser.email).toBe("google-55443322@users.yondako.invalid");

    // 仮名化を通らずに create / update しようとした生メールは databaseHooks が拒否する
    const { internalAdapter } = await auth.$context;
    await expect(
      internalAdapter.createOAuthUser(
        { name: "", email: "bypass-create@example.test", emailVerified: true },
        { providerId: "google", accountId: "bypass-1" },
      ),
    ).rejects.toThrow("仮名化されていないメールアドレスは保存できません");

    await expect(internalAdapter.updateUser(createdUser.id, { email: "bypass-update@example.test" })).rejects.toThrow(
      "仮名化されていないメールアドレスは保存できません",
    );

    expect(dumpAllDatabaseTables(activeSqlite)).not.toContain("bypass-create");
    expect(dumpAllDatabaseTables(activeSqlite)).not.toContain("bypass-update");
    expect(capturedLogs.join("\n")).not.toContain("bypass-create");
    expect(capturedLogs.join("\n")).not.toContain("bypass-update");
  });

  test("別のサービスでログインすると同じメールアドレスでも別の利用者になり、退会後は再登録できる", async () => {
    const auth = getAuth(activeD1);
    stubOAuthFetch({
      googleClaims: {
        sub: "same-mail-google-1",
        email: "shared-address@example.test",
        email_verified: true,
      },
      githubProfile: {
        id: 881122,
        email: "shared-address@example.test",
      },
    });

    const gLogin = await loginViaOAuth(auth, "google");
    const ghLogin = await loginViaOAuth(auth, "github");

    const gSession = await auth.api.getSession({ headers: new Headers({ cookie: gLogin.jar.header() }) });
    const ghSession = await auth.api.getSession({ headers: new Headers({ cookie: ghLogin.jar.header() }) });

    expect(gSession?.user.id).toBeTruthy();
    expect(ghSession?.user.id).toBeTruthy();
    expect(gSession?.user.id).not.toBe(ghSession?.user.id);
    expect(gSession?.user.email).toBe("google-same-mail-google-1@users.yondako.invalid");
    expect(ghSession?.user.email).toBe("github-881122@users.yondako.invalid");

    // Google側を退会してもGitHub側の利用者は影響を受けず、Google側は新しい利用者として再登録できる
    currentHeaders = new Headers({
      cookie: gLogin.jar.header(),
      "next-action": "goodbye-action",
    });
    const formData = new FormData();
    formData.set("phrase", "アカウントを削除");
    expect(await goodbyeUser({ success: false }, formData)).toEqual({ success: true, error: undefined });

    expect((await auth.api.getSession({ headers: new Headers({ cookie: ghLogin.jar.header() }) }))?.user.id).toBe(
      ghSession?.user.id,
    );

    const gReRegister = await loginViaOAuth(auth, "google");
    const gReSession = await auth.api.getSession({ headers: new Headers({ cookie: gReRegister.jar.header() }) });
    expect(gReSession?.user.email).toBe("google-same-mail-google-1@users.yondako.invalid");
    expect(gReSession?.user.id).not.toBe(gSession?.user.id);
  });

  test("既存利用者(Googleのみ・GitHubのみ・両方連携済み)は一括変換SQLの前と後の両方で同じ本棚にログインでき、SQLは再実行しても変化せずemail以外の列や変換済み行を変えない", async () => {
    const auth = getAuth(activeD1);

    // 既存利用者3パターン + すでに仮名化済みの行2パターンを投入
    activeSqlite.run(`
      INSERT INTO user (id, name, email, emailVerified, image, createdAt, updatedAt) VALUES
        ('u-google', NULL, 'raw-alice@example.test', 1, NULL, '2025-01-10 00:00:00', '2025-01-11 00:00:00'),
        ('u-github', '', 'raw-bob@example.test', 1, NULL, '2025-02-10 00:00:00', '2025-02-11 00:00:00'),
        ('u-both', NULL, 'raw-carol@example.test', 1, NULL, '2025-03-10 00:00:00', '2025-03-11 00:00:00'),
        ('u-converted-g', '', 'google-keep-g@users.yondako.invalid', 0, NULL, '2025-04-10 00:00:00', '2025-04-11 00:00:00'),
        ('u-converted-gh', '', 'github-keep-gh@users.yondako.invalid', 0, NULL, '2025-05-10 00:00:00', '2025-05-11 00:00:00');
    `);
    // u-both は GitHub の方が先に作成されていても規則どおり google-<accountId> に統一されることを確認
    activeSqlite.run(`
      INSERT INTO account (id, accountId, providerId, userId, createdAt, updatedAt) VALUES
        ('acc-g', 'sub-legacy-g', 'google', 'u-google', '2025-01-10 00:00:00', '2025-01-10 00:00:00'),
        ('acc-gh', '30001', 'github', 'u-github', '2025-02-10 00:00:00', '2025-02-10 00:00:00'),
        ('acc-both-gh', '30005', 'github', 'u-both', '2024-06-01 00:00:00', '2024-06-01 00:00:00'),
        ('acc-both-g', 'sub-legacy-both', 'google', 'u-both', '2025-03-10 00:00:00', '2025-03-10 00:00:00'),
        ('acc-conv-g', 'sub-different-if-touched', 'google', 'u-converted-g', '2025-04-10 00:00:00', '2025-04-10 00:00:00'),
        ('acc-conv-gh', '99999', 'github', 'u-converted-gh', '2025-05-10 00:00:00', '2025-05-10 00:00:00');
    `);

    // 各利用者の本棚データを用意
    await activeDrizzleDb.insert(schema.books).values([
      { id: "book-g", title: "Google利用者の本", link: "https://ndlsearch.ndl.go.jp/books/g", ndlBibId: "100000001" },
      { id: "book-gh", title: "GitHub利用者の本", link: "https://ndlsearch.ndl.go.jp/books/gh", ndlBibId: "100000002" },
      {
        id: "book-both",
        title: "両方連携利用者の本",
        link: "https://ndlsearch.ndl.go.jp/books/both",
        ndlBibId: "100000003",
      },
    ]);
    await activeDrizzleDb.insert(schema.readingStatuses).values([
      { userId: "u-google", bookId: "book-g", status: "read" },
      { userId: "u-github", bookId: "book-gh", status: "reading" },
      { userId: "u-both", bookId: "book-both", status: "want_read" },
    ]);

    const readBookshelfTitles = async (cookie: string): Promise<string[]> => {
      currentHeaders = new Headers({ cookie });
      const res = await getLibraryBooks({ status: "all", order: "desc", page: 1, pageSize: 10 });
      if ("error" in res) throw new Error(res.error);
      return res.books.map((b) => b.detail.title);
    };

    // --- 1. 一括変換 SQL 実行前のログインと本棚確認 ---
    stubOAuthFetch({
      googleClaims: { sub: "sub-legacy-g" },
      githubProfile: { id: 30001, email: null },
    });
    const preGoogle = await loginViaOAuth(auth, "google");
    expect(await readBookshelfTitles(preGoogle.jar.header())).toEqual(["Google利用者の本"]);

    const preGithub = await loginViaOAuth(auth, "github");
    expect(await readBookshelfTitles(preGithub.jar.header())).toEqual(["GitHub利用者の本"]);

    activeSpies.pop()?.mockRestore();
    stubOAuthFetch({
      googleClaims: { sub: "sub-legacy-both" },
      githubProfile: { id: 30005, email: null },
    });
    const preBothViaGoogle = await loginViaOAuth(auth, "google");
    const preBothViaGithub = await loginViaOAuth(auth, "github");
    expect(await readBookshelfTitles(preBothViaGoogle.jar.header())).toEqual(["両方連携利用者の本"]);
    expect(await readBookshelfTitles(preBothViaGithub.jar.header())).toEqual(["両方連携利用者の本"]);

    // --- 2. 一括変換 SQL の実行と列・変換対象外・再実行の検証 ---
    const firstChanges = await runPseudonymizeSql();
    expect(firstChanges).toBe(3);

    const usersAfterFirstRun = activeSqlite.query("SELECT * FROM user ORDER BY id").all() as Array<
      Record<string, unknown>
    >;
    expect(usersAfterFirstRun).toEqual([
      {
        id: "u-both",
        name: null,
        email: "google-sub-legacy-both@users.yondako.invalid",
        emailVerified: 1,
        image: null,
        createdAt: "2025-03-10 00:00:00",
        updatedAt: "2025-03-11 00:00:00",
      },
      {
        id: "u-converted-g",
        name: "",
        email: "google-keep-g@users.yondako.invalid",
        emailVerified: 0,
        image: null,
        createdAt: "2025-04-10 00:00:00",
        updatedAt: "2025-04-11 00:00:00",
      },
      {
        id: "u-converted-gh",
        name: "",
        email: "github-keep-gh@users.yondako.invalid",
        emailVerified: 0,
        image: null,
        createdAt: "2025-05-10 00:00:00",
        updatedAt: "2025-05-11 00:00:00",
      },
      {
        id: "u-github",
        name: "",
        email: "github-30001@users.yondako.invalid",
        emailVerified: 1,
        image: null,
        createdAt: "2025-02-10 00:00:00",
        updatedAt: "2025-02-11 00:00:00",
      },
      {
        id: "u-google",
        name: null,
        email: "google-sub-legacy-g@users.yondako.invalid",
        emailVerified: 1,
        image: null,
        createdAt: "2025-01-10 00:00:00",
        updatedAt: "2025-01-11 00:00:00",
      },
    ]);

    // 再実行しても変化しない (changes = 0, 全行同一)
    expect(await runPseudonymizeSql()).toBe(0);
    expect(activeSqlite.query("SELECT * FROM user ORDER BY id").all()).toEqual(usersAfterFirstRun);

    // 変換前に発行されたセッションもそのまま継続して使える
    expect(await readBookshelfTitles(preBothViaGithub.jar.header())).toEqual(["両方連携利用者の本"]);

    // --- 3. 一括変換 SQL 実行後のログインと本棚確認 (Google・GitHub・両方連携) ---
    const postBothViaGoogle = await loginViaOAuth(auth, "google");
    const postBothViaGithub = await loginViaOAuth(auth, "github");
    expect(await readBookshelfTitles(postBothViaGoogle.jar.header())).toEqual(["両方連携利用者の本"]);
    expect(await readBookshelfTitles(postBothViaGithub.jar.header())).toEqual(["両方連携利用者の本"]);

    activeSpies.pop()?.mockRestore();
    stubOAuthFetch({
      googleClaims: { sub: "sub-legacy-g" },
      githubProfile: { id: 30001, email: null },
    });
    const postGoogle = await loginViaOAuth(auth, "google");
    const postGithub = await loginViaOAuth(auth, "github");
    expect(await readBookshelfTitles(postGoogle.jar.header())).toEqual(["Google利用者の本"]);
    expect(await readBookshelfTitles(postGithub.jar.header())).toEqual(["GitHub利用者の本"]);

    // 再ログイン後も仮名メールが変わらず、生のメールがどこにも残っていない
    expect(activeSqlite.query("SELECT * FROM user ORDER BY id").all()).toEqual(usersAfterFirstRun);
    const finalDump = dumpAllDatabaseTables(activeSqlite);
    expect(finalDump).not.toContain("raw-alice");
    expect(finalDump).not.toContain("raw-bob");
    expect(finalDump).not.toContain("raw-carol");
  });

  test("一括変換SQL: 有効な連携アカウントを持たない未変換行がある場合は何も変更せずに失敗する", async () => {
    activeSqlite.run(`
      INSERT INTO user (id, email) VALUES
        ('u-valid', 'valid@example.test'),
        ('u-orphan', 'orphan@example.test');
      INSERT INTO account (id, accountId, providerId, userId) VALUES
        ('a-valid', 'sub-valid', 'google', 'u-valid');
    `);
    const beforeRows = activeSqlite.query("SELECT * FROM user ORDER BY id").all();

    await expect(runPseudonymizeSql()).rejects.toThrow("NOT NULL constraint failed: user.email");
    expect(activeSqlite.query("SELECT * FROM user ORDER BY id").all()).toEqual(beforeRows);
  });

  test("ログイン中のどのDB操作が失敗しても生のメールアドレスをログやリダイレクト先・Cookieに出さない", async () => {
    const auth = getAuth(activeD1);
    stubOAuthFetch({
      googleClaims: {
        sub: "broken-db-sub",
        email: "Broken.Db.Secret@Example.test",
        email_verified: true,
      },
    });

    for (const table of ["user", "account", "session"] as const) {
      capturedLogs.length = 0;
      activeSqlite.run(`ALTER TABLE "${table}" RENAME TO "${table}_broken"`);
      try {
        const jar = new CookieJar();
        const res = await loginViaOAuth(auth, "google", jar).catch((err: unknown) => {
          capturedLogs.push(inspect(err, { depth: 10 }).toLowerCase());
          return { jar, status: 500, location: "" };
        });

        const combined = [
          res.location.toLowerCase(),
          decodeCookieRepresentations(res.jar.rawSetCookies),
          capturedLogs.join("\n"),
        ].join("\n");
        expect(combined).not.toContain("broken.db.secret");
      } finally {
        activeSqlite.run(`ALTER TABLE "${table}_broken" RENAME TO "${table}"`);
      }
    }
  });
});
