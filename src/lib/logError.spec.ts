import { describe, expect, test } from "bun:test";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { formatErrorForLog, sanitizeLogMessage } from "./logError";

describe("formatErrorForLog", () => {
  test("DrizzleQueryErrorからSQL文やバインドパラメータを除外し、エラー種別とDBコードのみ返す", () => {
    const cause = new Error("D1_ERROR: SQLITE_CONSTRAINT_FOREIGNKEY");
    const err = new DrizzleQueryError(
      'select * from "readingStatuses" where "userId" = ? and "title" like ?',
      ["secret-user-id-999", "%秘密の検索キーワード%"],
      cause,
    );

    const summary = formatErrorForLog(err);
    const serialized = JSON.stringify(summary);

    expect(summary).toEqual({
      errorType: "DrizzleQueryError",
      code: "D1_ERROR",
      causeType: "Error",
    });
    expect(serialized).not.toContain("secret-user-id-999");
    expect(serialized).not.toContain("秘密の検索キーワード");
    expect(serialized).not.toContain("readingStatuses");
  });

  test("URLやクエリ文字列を含むネットワーク例外からURLや検索語を漏らさず種別とコードを返す", () => {
    const cause = Object.assign(
      new Error("connect timeout https://ndlsearch.ndl.go.jp/api/opensearch?title=%E7%A7%98%E5%AF%86&accessKey=sec123"),
      { code: "UND_ERR_CONNECT_TIMEOUT" },
    );
    const err = new TypeError("fetch failed https://ndlsearch.ndl.go.jp/api/opensearch?title=秘密の本", { cause });

    const summary = formatErrorForLog(err);
    const serialized = JSON.stringify(summary);

    expect(summary).toEqual({
      errorType: "TypeError",
      code: "UND_ERR_CONNECT_TIMEOUT",
      causeType: "Error",
    });
    expect(serialized).not.toContain("秘密");
    expect(serialized).not.toContain("sec123");
    expect(serialized).not.toContain("ndlsearch");
  });

  test("HTTPステータスを含むエラーからステータス番号と種別を抽出する", () => {
    expect(formatErrorForLog(new Error("NDL API: HTTP 503"))).toEqual({
      errorType: "Error",
      status: 503,
    });
    expect(formatErrorForLog(new Error("Rakuten API error: 429"))).toEqual({
      errorType: "Error",
      status: 429,
    });
    expect(formatErrorForLog(new DOMException("The operation was aborted.", "AbortError"))).toEqual({
      errorType: "AbortError",
    });
  });

  test("非Errorオブジェクトや文字列例外でも生値を出力しない", () => {
    expect(formatErrorForLog("raw-secret-query-string")).toEqual({ errorType: "string" });
    expect(formatErrorForLog(null)).toEqual({ errorType: "null" });
    expect(formatErrorForLog(undefined)).toEqual({ errorType: "undefined" });
  });
});

describe("sanitizeLogMessage", () => {
  test("メッセージ内のURLからクエリ文字列とフラグメントを除去する", () => {
    const msg = "Invalid callbackURL: https://yondako.com/search?q=秘密の検索語&sensitive=1#frag";
    const sanitized = sanitizeLogMessage(msg);

    expect(sanitized).toBe("Invalid callbackURL: https://yondako.com/search");
    expect(sanitized).not.toContain("秘密の検索語");
    expect(sanitized).not.toContain("sensitive");
    expect(sanitized).not.toContain("frag");
  });

  test("SQLパラメータ断片が含まれる場合もマスクする", () => {
    const msg = 'Failed query: select * from user where id = ?\nparams: ["user-secret-id"]';
    const sanitized = sanitizeLogMessage(msg);

    expect(sanitized).not.toContain("user-secret-id");
    expect(sanitized).toContain("params: [REDACTED]");
  });

  test("通常の文字列はそのまま返す", () => {
    expect(sanitizeLogMessage("Failed to validate session")).toBe("Failed to validate session");
  });

  test("Errorオブジェクトが渡された場合もTypeErrorを出さず、機微値を漏らさずにエラー種別を残す", () => {
    const queryErr = new DrizzleQueryError(
      'select * from "user" where "email" = ?',
      ["secret-reader@example.test"],
      new Error("D1_ERROR: SQLITE_BUSY"),
    );
    const sanitizedQueryErr = sanitizeLogMessage(queryErr);
    expect(JSON.parse(sanitizedQueryErr)).toEqual({
      errorType: "DrizzleQueryError",
      code: "D1_ERROR",
      causeType: "Error",
    });
    expect(sanitizedQueryErr).not.toContain("secret-reader@example.test");

    const typeErr = new TypeError("Invalid URL: https://yondako.com/search?q=秘密の検索語");
    const sanitizedTypeErr = sanitizeLogMessage(typeErr);
    expect(JSON.parse(sanitizedTypeErr)).toEqual({
      errorType: "TypeError",
    });
    expect(sanitizedTypeErr).not.toContain("秘密の検索語");
  });

  test("undefinedなど文字列以外のプリミティブが渡された場合も例外を出さず種別を残す", () => {
    expect(JSON.parse(sanitizeLogMessage(undefined))).toEqual({
      errorType: "undefined",
    });
  });
});
