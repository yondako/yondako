export type ErrorLogSummary = {
  errorType: string;
  code?: string;
  status?: number;
  causeType?: string;
};

const SAFE_CODE_TOKEN_REGEX = /^[A-Za-z0-9_.:-]+$/;
const DB_ERROR_CODE_REGEX = /\b(D1_[A-Z0-9_]+|SQLITE_[A-Z0-9_]+)\b/;
const URL_IN_TEXT_REGEX = /https?:\/\/[^\s"'<>]+/g;

function resolveObjectTypeName(target: object): string {
  const rec = target as Record<string, unknown>;
  if (typeof rec.name === "string" && rec.name.length > 0 && rec.name !== "Error") {
    return rec.name;
  }

  const ctorName = target.constructor?.name;
  if (typeof ctorName === "string" && ctorName.length > 0 && ctorName !== "Object") {
    return ctorName;
  }

  if (typeof rec.name === "string" && rec.name.length > 0) {
    return rec.name;
  }

  return "Object";
}

function extractErrorCode(target: Record<string, unknown>): string | undefined {
  if (typeof target.code === "string" && SAFE_CODE_TOKEN_REGEX.test(target.code)) {
    return target.code;
  }
  if (typeof target.code === "number" && Number.isFinite(target.code)) {
    return String(target.code);
  }
  if (typeof target.message === "string") {
    const match = target.message.match(DB_ERROR_CODE_REGEX);
    if (match?.[1]) {
      return match[1];
    }
  }
  return undefined;
}

function extractHttpStatus(target: Record<string, unknown>): number | undefined {
  if (typeof target.statusCode === "number" && Number.isInteger(target.statusCode)) {
    return target.statusCode;
  }
  if (typeof target.status === "number" && Number.isInteger(target.status)) {
    return target.status;
  }
  if (typeof target.message === "string") {
    const httpMatch =
      target.message.match(/\bHTTP (\d{3})\b/) ??
      target.message.match(/\berror:\s*(\d{3})\b/i) ??
      target.message.match(/^(\d{3})\s+[A-Za-z]/);
    if (httpMatch?.[1]) {
      return Number.parseInt(httpMatch[1], 10);
    }
  }
  return undefined;
}

/**
 * URLクエリ文字列やSQLバインド値などの機微情報を含めず、エラー種別のみを抽出する
 */
export function formatErrorForLog(error: unknown): ErrorLogSummary {
  if (error === null) {
    return { errorType: "null" };
  }

  if (typeof error !== "object") {
    return { errorType: typeof error };
  }

  const rec = error as Record<string, unknown>;
  const cause = rec.cause !== null && typeof rec.cause === "object" ? (rec.cause as Record<string, unknown>) : null;

  const summary: ErrorLogSummary = {
    errorType: resolveObjectTypeName(error),
  };

  const code = extractErrorCode(rec) ?? (cause ? extractErrorCode(cause) : undefined);
  if (code !== undefined) {
    summary.code = code;
  }

  const status = extractHttpStatus(rec) ?? (cause ? extractHttpStatus(cause) : undefined);
  if (status !== undefined) {
    summary.status = status;
  }

  if (cause) {
    summary.causeType = resolveObjectTypeName(cause);
  }

  return summary;
}

/**
 * ログメッセージ内のURLからクエリ文字列・フラグメント・認証情報やSQLパラメータを除去する。
 * Error オブジェクトや undefined など文字列以外が渡された場合も例外を出さず、値を漏らさずにエラー種別のみを文字列化する。
 */
export function sanitizeLogMessage(message: unknown): string {
  if (typeof message !== "string") {
    return JSON.stringify(formatErrorForLog(message));
  }

  return message
    .replace(URL_IN_TEXT_REGEX, (rawUrl) => {
      try {
        const parsed = new URL(rawUrl);
        return `${parsed.origin}${parsed.pathname}`;
      } catch {
        return "[REDACTED_URL]";
      }
    })
    .replace(/\bparams:\s*[\s\S]*$/i, "params: [REDACTED]");
}
