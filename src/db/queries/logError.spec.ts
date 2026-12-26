import { describe, expect, spyOn, test } from "bun:test";
import { DrizzleQueryError } from "drizzle-orm";
import { formatDbError, isUniqueConstraintError, logDbError } from "./logError";

describe("formatDbError / logDbError", () => {
  test("DrizzleQueryErrorからSQL文とバインドパラメータ値を除去し、処理名とエラー種別を残す", () => {
    const cause = Object.assign(new Error("UNIQUE constraint failed: books.ndlBibId"), {
      name: "SQLiteError",
      code: "SQLITE_CONSTRAINT_UNIQUE",
    });
    const drizzleErr = new DrizzleQueryError(
      'insert into "books" ("id", "title") values (?, ?)',
      ["secret-book-id-001", "秘密の書籍タイトル"],
      cause,
    );

    const spy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const formatted = logDbError("createBook", drizzleErr);

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(formatted);
      expect(formatted).toContain("[DB][createBook]");
      expect(formatted).toContain("DrizzleQueryError/SQLiteError");
      expect(formatted).toContain("SQLITE_CONSTRAINT_UNIQUE");
      expect(formatted).toContain("UNIQUE constraint failed: books.ndlBibId");
      expect(formatted).not.toContain("secret-book-id-001");
      expect(formatted).not.toContain("秘密の書籍タイトル");
      expect(formatted).not.toContain('insert into "books"');
    } finally {
      spy.mockRestore();
    }
  });

  test("D1_TYPE_ERROR等のエラーメッセージに含まれる値リテラルを出力しない", () => {
    const d1Err = new Error("D1_TYPE_ERROR: Type 'object' not supported for value 'user-secret-token-xyz'");
    const drizzleErr = new DrizzleQueryError(
      'select * from "readingStatuses" where "userId" = ?',
      ["secret-user-id-777"],
      d1Err,
    );

    const formatted = formatDbError("searchBooksFromLibrary", drizzleErr);

    expect(formatted).toBe(
      "[DB][searchBooksFromLibrary] DrizzleQueryError (D1_TYPE_ERROR): Type 'object' not supported",
    );
    expect(formatted).not.toContain("user-secret-token-xyz");
    expect(formatted).not.toContain("secret-user-id-777");
  });

  test("D1_ERROR: too many SQL variables の種別を保持しパラメータ値を漏らさない", () => {
    const d1Err = new Error("D1_ERROR: too many SQL variables at offset 42");
    const drizzleErr = new DrizzleQueryError('select * from "books" where "isbn" in (?)', ["9784049999999"], d1Err);

    const formatted = formatDbError("getStatusesByBookIds", drizzleErr);

    expect(formatted).toBe("[DB][getStatusesByBookIds] DrizzleQueryError (D1_ERROR): too many SQL variables");
    expect(formatted).not.toContain("9784049999999");
  });
});

describe("isUniqueConstraintError", () => {
  test("対象カラムのUNIQUE制約違反を判定できる", () => {
    const cause = new Error("D1_ERROR: UNIQUE constraint failed: books.ndlBibId: SQLITE_CONSTRAINT");
    const wrapped = new DrizzleQueryError("insert into books ...", ["secret"], cause);

    expect(isUniqueConstraintError(wrapped, "books.ndlBibId")).toBe(true);
    expect(isUniqueConstraintError(wrapped, "authors.name")).toBe(false);
    expect(isUniqueConstraintError(new Error("FOREIGN KEY constraint failed"), "books.ndlBibId")).toBe(false);
  });
});
