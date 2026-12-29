/**
 * 配送されないことが RFC 6761 で保証されている予約済みドメイン（`.invalid`）を使い、誤送信を防ぐ
 */
export const PSEUDONYM_EMAIL_DOMAIN = "users.yondako.invalid";

export type SupportedOAuthProvider = "google" | "github";

const PSEUDONYM_EMAIL_REGEX = new RegExp(
  `^(?:google|github)-[^@\\sA-Z]+@${PSEUDONYM_EMAIL_DOMAIN.replaceAll(".", "\\.")}$`,
);

/**
 * メールアドレスの代わりに保存する値を、認証プロバイダとアカウントIDから生成する
 *
 * NOTE: 既存利用者を一括変換する SQL (src/db/maintenance/pseudonymize-user-emails.sql) と同じ規則にする
 */
export function toPseudonymousEmail(provider: SupportedOAuthProvider, accountId: string | number): string {
  if (typeof accountId === "number" && !Number.isFinite(accountId)) {
    throw new Error("無効なアカウント識別子です");
  }

  const normalizedId = String(accountId).trim().toLowerCase();
  if (
    normalizedId.length === 0 ||
    normalizedId === "undefined" ||
    normalizedId === "null" ||
    /[@\s]/.test(normalizedId)
  ) {
    throw new Error("無効なアカウント識別子です");
  }

  return `${provider}-${normalizedId}@${PSEUDONYM_EMAIL_DOMAIN}`;
}

/**
 * 仮名形式ではないメールアドレスの保存・更新を止める（生の値はエラーに含めない）
 */
export function assertPseudonymousEmail(email: unknown): asserts email is string {
  if (typeof email !== "string" || !PSEUDONYM_EMAIL_REGEX.test(email)) {
    throw new Error("仮名化されていないメールアドレスは保存できません");
  }
}
