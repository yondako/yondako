import { getCloudflareContext } from "@opennextjs/cloudflare";
import { eq } from "drizzle-orm";
import { headers } from "next/headers";
import { getAuth } from "@/lib/auth";
import { formatErrorForLog } from "@/lib/logError";
import { getDB } from "..";
import * as userDBSchema from "../schema/user";

/**
 * ユーザーを削除
 * @param dbInstance D1のインスタンス
 * @returns エラーメッセージ
 */
export async function deleteUser(dbInstance: D1Database): Promise<string | undefined> {
  const { env } = getCloudflareContext();
  const auth = getAuth(env.DB ?? dbInstance);
  const requestHeaders = await headers();

  const session = await auth.api.getSession({
    headers: requestHeaders,
    query: {
      disableCookieCache: true,
    },
  });

  if (!session?.user?.id) {
    return "ログインしてください";
  }

  const userDB = getDB(dbInstance);

  try {
    await userDB.delete(userDBSchema.user).where(eq(userDBSchema.user.id, session.user.id));
  } catch (e) {
    console.error("[deleteUser] Failed to delete user:", formatErrorForLog(e));
    return "アカウントの削除に失敗しました";
  }

  try {
    await auth.api.signOut({
      headers: requestHeaders,
    });
  } catch (e) {
    console.error("[deleteUser] Failed to clear session cookies:", formatErrorForLog(e));
  }
}
