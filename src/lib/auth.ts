import { type BetterAuthPlugin, betterAuth } from "better-auth";
import { nextCookies } from "better-auth/next-js";
import { Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";
import { formatErrorForLog, sanitizeLogMessage } from "./logError";

const clearedAccountTokens = {
  accessToken: null,
  refreshToken: null,
  idToken: null,
  accessTokenExpiresAt: null,
  refreshTokenExpiresAt: null,
} as const;

const clearedUserProfile = {
  name: "",
  image: null,
} as const;

const clearedSessionClientMetadata = {
  ipAddress: null,
  userAgent: null,
} as const;

/**
 * 旧マイグレーション等で user.name が NULL の既存行でも
 * cookieCache (userSchema: name は string 必須) の検証が落ちないよう読み出し時のみ空文字へ正規化する
 */
const normalizeLegacyNullUserNamePlugin = {
  id: "normalize-legacy-null-user-name",
  schema: {
    user: {
      fields: {
        name: {
          type: "string",
          required: false,
          fieldName: "name",
          sortable: true,
          transform: {
            output: (value: unknown) => (typeof value === "string" ? value : ""),
          },
        },
      },
    },
  },
} satisfies BetterAuthPlugin;

export const getAuth = (dbInstance: D1Database) => {
  const dbConnection = new D1Dialect({ database: dbInstance });
  const db = new Kysely({
    dialect: dbConnection,
  });

  return betterAuth({
    baseURL: process.env.BETTER_AUTH_URL,
    secret: process.env.BETTER_AUTH_SECRET,
    // NOTE:
    // 本当は以下のように drizzleAdapter を使いたい
    // database: drizzleAdapter(getDB(dbInstance), { provider: "sqlite" })
    //
    // けど、D1だとこんなエラーが出る
    // Error: D1_TYPE_ERROR: Type 'object' not supported for value '<日付>']
    //
    // 調査したところ、drizzleのアダプタがD1に対応できていないっぽかったのでKyseleyを使うようにしてる
    // 問題の内容的には、多分これが近いと思う
    // @see https://github.com/nextauthjs/next-auth/issues/8453
    database: {
      db,
      type: "sqlite",
    },
    logger: {
      log(level, message, ...args) {
        const safeMessage = `[BetterAuth] ${sanitizeLogMessage(message)}`;
        const safeArgs = args.map((arg) => formatErrorForLog(arg));

        if (level === "error") {
          console.error(safeMessage, ...safeArgs);
        } else if (level === "warn") {
          console.warn(safeMessage, ...safeArgs);
        } else {
          console.log(safeMessage, ...safeArgs);
        }
      },
    },
    session: {
      // @see https://better-auth.com/docs/guides/optimizing-for-performance
      cookieCache: {
        enabled: true,
        maxAge: 5 * 60,
        strategy: "jwe",
      },
    },
    socialProviders: {
      github: {
        clientId: process.env.AUTH_GITHUB_ID || "",
        clientSecret: process.env.AUTH_GITHUB_SECRET || "",
      },
      google: {
        clientId: process.env.AUTH_GOOGLE_ID || "",
        clientSecret: process.env.AUTH_GOOGLE_SECRET || "",
        disableDefaultScope: true,
        scope: ["openid", "email"],
        includeGrantedScopes: false,
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => ({
            data: {
              ...user,
              ...clearedUserProfile,
            },
          }),
        },
        update: {
          before: async (user) => ({
            data: {
              ...user,
              ...clearedUserProfile,
            },
          }),
        },
      },
      session: {
        create: {
          before: async (session) => ({
            data: {
              ...session,
              ...clearedSessionClientMetadata,
            },
          }),
        },
        update: {
          before: async (session) => ({
            data: {
              ...session,
              ...clearedSessionClientMetadata,
            },
          }),
        },
      },
      account: {
        create: {
          before: async (account) => ({
            data: {
              ...account,
              ...clearedAccountTokens,
            },
          }),
        },
        update: {
          before: async (account) => ({
            data: {
              ...account,
              ...clearedAccountTokens,
            },
          }),
        },
      },
    },
    // nextCookies() は最後に配置する必要がある
    plugins: [normalizeLegacyNullUserNamePlugin, nextCookies()],
  });
};
