import { DrizzleQueryError } from "drizzle-orm";

const SAFE_CODE_PATTERN = /^[A-Z0-9_]+$/i;
const PREFIX_CODE_PATTERN = /^(D1_[A-Z0-9_]+|SQLITE_[A-Z0-9_]+)/;

const SAFE_REASON_PATTERNS: readonly RegExp[] = [
  /UNIQUE constraint failed(?:: [A-Za-z0-9_., ]+)?/,
  /FOREIGN KEY constraint failed/,
  /NOT NULL constraint failed(?:: [A-Za-z0-9_., ]+)?/,
  /CHECK constraint failed(?:: [A-Za-z0-9_]+)?/,
  /too many SQL variables/,
  /database is locked/,
  /no such table: [A-Za-z0-9_.]+/,
  /no such column: [A-Za-z0-9_.]+/,
  /no such function: [A-Za-z0-9_]+/,
  /Type '[A-Za-z0-9_]+' not supported/,
  /syntax error/,
  /Network connection lost/,
];

function isDrizzleQueryErrorLike(error: unknown): error is { query: unknown; params: unknown; cause?: unknown } {
  return (
    error instanceof DrizzleQueryError ||
    (typeof error === "object" && error !== null && "query" in error && "params" in error)
  );
}

function unwrapDbError(error: unknown): { isDrizzleError: boolean; rootError: unknown } {
  if (isDrizzleQueryErrorLike(error)) {
    return {
      isDrizzleError: true,
      rootError: error.cause !== undefined ? error.cause : error,
    };
  }
  return { isDrizzleError: false, rootError: error };
}

function extractSafeErrorCode(rootError: unknown): string | undefined {
  if (typeof rootError === "object" && rootError !== null && "code" in rootError) {
    const code = (rootError as { code?: unknown }).code;
    if (typeof code === "string" && SAFE_CODE_PATTERN.test(code)) {
      return code;
    }
  }

  if (rootError instanceof Error) {
    return rootError.message.match(PREFIX_CODE_PATTERN)?.[1];
  }

  return undefined;
}

function extractSafeReason(rootError: unknown): string | undefined {
  if (!(rootError instanceof Error)) {
    return undefined;
  }

  for (const pattern of SAFE_REASON_PATTERNS) {
    const matched = rootError.message.match(pattern)?.[0]?.trim();
    if (matched) {
      return matched;
    }
  }

  return undefined;
}

/**
 * SQL文やバインドパラメータ値を含めず、処理名とエラー種別のみを抽出して整形する
 */
export function formatDbError(operation: string, error: unknown): string {
  const { isDrizzleError, rootError } = unwrapDbError(error);

  let errorKind = "UnknownError";
  if (rootError instanceof Error) {
    const ctorName = rootError.constructor?.name;
    const rawName = ctorName && ctorName !== "Error" ? ctorName : rootError.name || "Error";
    errorKind = isDrizzleError && rawName === "Error" ? "DrizzleQueryError" : rawName;
    if (isDrizzleError && errorKind !== "DrizzleQueryError") {
      errorKind = `DrizzleQueryError/${errorKind}`;
    }
  } else if (isDrizzleError) {
    errorKind = "DrizzleQueryError";
  }

  const code = extractSafeErrorCode(rootError);
  const reason = isDrizzleError && rootError === error ? undefined : extractSafeReason(rootError);

  const codeSuffix = code ? ` (${code})` : "";
  const reasonSuffix = reason ? `: ${reason}` : "";

  return `[DB][${operation}] ${errorKind}${codeSuffix}${reasonSuffix}`;
}

/**
 * SQLパラメータ等の値を除外してDB操作エラーをログ出力する
 */
export function logDbError(operation: string, error: unknown): string {
  const summary = formatDbError(operation, error);
  console.error(summary);
  return summary;
}

/**
 * UNIQUE制約違反かどうかを判定する
 */
export function isUniqueConstraintError(error: unknown, columnHint?: string): boolean {
  const { rootError } = unwrapDbError(error);
  const code = extractSafeErrorCode(rootError);
  const message = rootError instanceof Error ? rootError.message : "";

  const isUnique = code === "SQLITE_CONSTRAINT_UNIQUE" || /UNIQUE constraint failed/i.test(message);
  if (!isUnique) {
    return false;
  }

  if (columnHint && message.includes("UNIQUE constraint failed:")) {
    return message.includes(columnHint);
  }

  return true;
}
