import { betterAuth } from "better-auth";
import { nextCookies } from "better-auth/next-js";
import type { GithubProfile } from "better-auth/social-providers";
import { Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";
import { assertPseudonymousEmail, toPseudonymousEmail } from "./emailPseudonym";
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
      cookieCache: {
        enabled: false,
      },
    },
    socialProviders: {
      github: {
        clientId: process.env.AUTH_GITHUB_ID || "",
        clientSecret: process.env.AUTH_GITHUB_SECRET || "",
        disableDefaultScope: true,
        scope: ["read:user"],
        async getUserInfo(token) {
          if (!token.accessToken) {
            return null;
          }

          try {
            const res = await fetch("https://api.github.com/user", {
              headers: {
                Authorization: `Bearer ${token.accessToken}`,
                "User-Agent": "better-auth",
                Accept: "application/vnd.github+json",
              },
            });

            if (!res.ok) {
              return null;
            }

            const profile = (await res.json()) as GithubProfile;
            return {
              user: {
                name: "",
                email: toPseudonymousEmail("github", profile.id),
                emailVerified: false,
              },
              data: profile,
            };
          } catch (e) {
            console.error("[GitHub OAuth] Failed to fetch user profile:", formatErrorForLog(e));
            return null;
          }
        },
      },
      google: {
        clientId: process.env.AUTH_GOOGLE_ID || "",
        clientSecret: process.env.AUTH_GOOGLE_SECRET || "",
        disableDefaultScope: true,
        scope: ["openid"],
        includeGrantedScopes: false,
        mapProfileToUser: ({ sub }) => ({
          email: toPseudonymousEmail("google", sub),
          emailVerified: false,
        }),
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            assertPseudonymousEmail(user.email);
            return {
              data: {
                ...user,
                ...clearedUserProfile,
              },
            };
          },
        },
        update: {
          before: async (user) => {
            if (user.email !== undefined) {
              assertPseudonymousEmail(user.email);
            }
            return {
              data: {
                ...user,
                ...clearedUserProfile,
              },
            };
          },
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
    // 退会時のサーバー側Cookie破棄およびセッション有効期限の延長反映のため nextCookies() を最後に配置する
    plugins: [nextCookies()],
  });
};
