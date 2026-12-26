import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createDummyBookDetail } from "@/_mocks/book";
import { createTestDB } from "@/_mocks/db";
import { MAX_UPDATE_CHECK_COUNT } from "@/constants/db";
import { authors, bookAuthors, bookPublishers, books, publishers, readingStatuses } from "../schema/book";
import { user } from "../schema/user";
import {
  createBook,
  createBookWithReadingStatus,
  fetchBook,
  fetchSimpleBooksByIds,
  getBooksPossiblyNewReleases,
  incrementBooksUpdateCheckCount,
  updateBooksMissingNdlBibId,
} from "./book";

let db = createTestDB();

mock.module("@/db", () => ({
  getDB: () => db,
}));

// getDB をモックしているため実際には使われない
const dummyD1 = {} as D1Database;

beforeEach(() => {
  db = createTestDB();
});

describe("fetchBook", () => {
  test("識別子がどちらも無い場合はundefinedを返す", async () => {
    const result = await fetchBook(dummyD1, {});

    expect(result).toBeUndefined();
  });

  test("NDL書誌IDで取得でき、著者・出版社が整形される", async () => {
    const created = await createBook(dummyD1, createDummyBookDetail("100"));

    const result = await fetchBook(dummyD1, { ndlBibId: "100" });

    expect(result).toEqual({
      ...created,
      authors: ["ダミー著者"],
      publishers: ["ダミー出版社"],
    });
  });

  test("ISBNのハイフン有無を吸収して取得できる", async () => {
    // DB側はハイフンあり (NDL提供のデータを想定)
    const created = await createBook(dummyD1, createDummyBookDetail("200"));

    const result = await fetchBook(dummyD1, {
      ndlBibId: "存在しないID",
      isbn: "9784040002000",
    });

    expect(result?.id).toBe(created.id);
  });

  test("新刊 (NDL書誌IDなし) はISBNで取得できる", async () => {
    const created = await createBook(dummyD1, {
      ...createDummyBookDetail("300"),
      ndlBibId: undefined,
    });

    const result = await fetchBook(dummyD1, { isbn: "978-4-04-000300-0" });

    expect(result?.id).toBe(created.id);
  });

  test("該当する書籍がない場合はundefinedを返す", async () => {
    const result = await fetchBook(dummyD1, { ndlBibId: "999" });

    expect(result).toBeUndefined();
  });

  test("著者・出版社が紐付いていない場合はundefinedになる", async () => {
    await db.insert(books).values({
      title: "著者なしの本",
      link: "https://example.com",
      ndlBibId: "400",
    });

    const result = await fetchBook(dummyD1, { ndlBibId: "400" });

    expect(result?.authors).toBeUndefined();
    expect(result?.publishers).toBeUndefined();
  });
});

describe("fetchSimpleBooksByIds", () => {
  test("空配列を渡すと空配列を返す", async () => {
    const result = await fetchSimpleBooksByIds(dummyD1, []);

    expect(result).toEqual([]);
  });

  test("指定したIDの書籍のみ取得できる", async () => {
    const book1 = await createBook(dummyD1, createDummyBookDetail("100"));
    await createBook(dummyD1, createDummyBookDetail("200"));

    const result = await fetchSimpleBooksByIds(dummyD1, [book1.id]);

    expect(result.map(({ id }) => id)).toEqual([book1.id]);
  });
});

describe("createBook", () => {
  test.each([50, 51, 101])("著者・出版社が %i 件でも各SQLを100パラメータ以内に収めて全件登録する", async (count) => {
    const detail = {
      ...createDummyBookDetail("100"),
      authors: Array.from({ length: count }, (_, i) => `著者${i}`),
      publishers: Array.from({ length: count }, (_, i) => `出版社${i}`),
    };
    const query = spyOn(db.$client, "prepare");
    try {
      await createBook(dummyD1, detail);

      expect(query).toHaveBeenCalledTimes(1 + 4 * Math.ceil(count / 50));
      // SQLite単体ではD1固有の上限を超えても成功するため、実際のパラメータ数を検証する
      for (const result of query.mock.results) {
        if (result.type !== "return") {
          throw new Error("SQLの準備に失敗しました");
        }
        expect(result.value.paramsCount).toBeLessThanOrEqual(100);
      }
    } finally {
      query.mockRestore();
    }

    const result = await fetchBook(dummyD1, { ndlBibId: "100" });
    expect(result?.authors).toEqual(detail.authors);
    expect(result?.publishers).toEqual(detail.publishers);
  });

  test("既存・新規・重複の著者と出版社をテーブルごとに1クエリで登録する", async () => {
    await createBook(dummyD1, {
      ...createDummyBookDetail("200"),
      authors: ["著者A"],
      publishers: ["出版社A"],
    });
    const detail = {
      ...createDummyBookDetail("100"),
      authors: ["著者B", "著者A", "著者B"],
      publishers: ["出版社B", "出版社A", "出版社B"],
    };
    const query = spyOn(db.$client, "prepare");
    try {
      await createBook(dummyD1, detail);

      expect(query.mock.calls.map(([sql]) => sql.match(/^insert into "(\w+)"/)?.[1])).toEqual([
        "books",
        "authors",
        "bookAuthors",
        "publishers",
        "bookPublishers",
      ]);
    } finally {
      query.mockRestore();
    }

    const result = await fetchBook(dummyD1, { ndlBibId: "100" });
    expect(result?.authors).toEqual(detail.authors);
    expect(result?.publishers).toEqual(detail.publishers);
    expect(await db.select().from(authors).all()).toHaveLength(2);
    expect(await db.select().from(publishers).all()).toHaveLength(2);
  });

  test.each([{ names: undefined }, { names: [] }])(
    "著者・出版社が $names の場合は登録をスキップする",
    async ({ names }) => {
      await createBook(dummyD1, {
        ...createDummyBookDetail("100"),
        authors: names?.slice(),
        publishers: names?.slice(),
      });

      const result = await fetchBook(dummyD1, { ndlBibId: "100" });
      expect(result?.authors).toBeUndefined();
      expect(result?.publishers).toBeUndefined();
      expect(await db.select().from(authors).all()).toHaveLength(0);
      expect(await db.select().from(publishers).all()).toHaveLength(0);
    },
  );

  test("書籍・著者・出版社が登録される", async () => {
    const detail = {
      ...createDummyBookDetail("100"),
      authors: ["著者A", "著者B"],
      publishers: ["出版社A"],
    };

    const created = await createBook(dummyD1, detail);

    expect(created.id).toBeString();
    expect(created.title).toBe(detail.title);

    const authorRows = await db.select().from(authors).all();
    const bookAuthorRows = await db.select().from(bookAuthors).all();
    const publisherRows = await db.select().from(publishers).all();
    const bookPublisherRows = await db.select().from(bookPublishers).all();

    expect(authorRows.map(({ name }) => name)).toEqual(["著者A", "著者B"]);
    expect(bookAuthorRows).toHaveLength(2);
    expect(publisherRows.map(({ name }) => name)).toEqual(["出版社A"]);
    expect(bookPublisherRows).toHaveLength(1);
  });

  test("ISBNがある場合は書影取得用のQueueにジョブが送られる", async () => {
    const detail = createDummyBookDetail("100");
    const send = mock();

    const created = await createBook(dummyD1, detail, {
      thumbnailQueue: { send } as unknown as Queue<ThumbnailJobMessage>,
    });

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      bookId: created.id,
      isbn: detail.isbn,
    });
  });

  test("ISBNがない場合はQueueにジョブが送られない", async () => {
    const detail = { ...createDummyBookDetail("100"), isbn: null };
    const send = mock();

    await createBook(dummyD1, detail, {
      thumbnailQueue: { send } as unknown as Queue<ThumbnailJobMessage>,
    });

    expect(send).not.toHaveBeenCalled();
  });

  test("1回のdb.batch()で書籍・著者・出版社を原子的に登録する", async () => {
    const batchSpy = spyOn(db, "batch");
    const detail = {
      ...createDummyBookDetail("105"),
      authors: ["著者A", "著者B"],
      publishers: ["出版社A"],
    };

    const created = await createBook(dummyD1, detail);

    expect(batchSpy).toHaveBeenCalledTimes(1);
    const fetched = await fetchBook(dummyD1, { ndlBibId: "105" });
    expect(fetched?.id).toBe(created.id);
    expect(fetched?.authors).toEqual(["著者A", "著者B"]);
    expect(fetched?.publishers).toEqual(["出版社A"]);
  });

  test("同時に同じNDL書誌IDの書籍が登録された場合は既存の書籍を返しQueueを重複送信しない", async () => {
    const detail = createDummyBookDetail("106");
    const first = await createBook(dummyD1, detail);

    const send = mock();
    const second = await createBook(dummyD1, detail, {
      thumbnailQueue: { send } as unknown as Queue<ThumbnailJobMessage>,
    });

    expect(second.id).toBe(first.id);
    expect(await db.select().from(books).all()).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("createBookWithReadingStatus", () => {
  test.each([50, 51, 101])(
    "著者・出版社が %i 件でも1回のdb.batch()かつ各SQLを100パラメータ以内で書籍と初回ステータスを登録する",
    async (count) => {
      await db.insert(user).values({ id: "user-batch", email: "batch@example.com" });
      const detail = {
        ...createDummyBookDetail("301"),
        authors: Array.from({ length: count }, (_, i) => `著者${i}`),
        publishers: Array.from({ length: count }, (_, i) => `出版社${i}`),
      };

      const batchSpy = spyOn(db, "batch");
      const prepareSpy = spyOn(db.$client, "prepare");
      const send = mock();
      try {
        const result = await createBookWithReadingStatus(dummyD1, detail, "user-batch", "want_read", {
          thumbnailQueue: { send } as unknown as Queue<ThumbnailJobMessage>,
        });

        expect(batchSpy).toHaveBeenCalledTimes(1);
        expect(result.readingStatus).toBe("want_read");
        expect(send).toHaveBeenCalledTimes(1);

        for (const res of prepareSpy.mock.results) {
          if (res.type !== "return") {
            throw new Error("SQLの準備に失敗しました");
          }
          expect(res.value.paramsCount).toBeLessThanOrEqual(100);
        }
      } finally {
        prepareSpy.mockRestore();
        batchSpy.mockRestore();
      }

      const statusRows = await db.select().from(readingStatuses).all();
      expect(statusRows).toHaveLength(1);
      expect(statusRows[0]?.status).toBe("want_read");
    },
  );

  test("バッチ途中のFK制約違反で失敗した場合はbooksやauthorsを含めて全体がロールバックされQueueも送られない", async () => {
    // 存在しないuserIdを指定してバッチ末尾のreadingStatuses INSERTでFKエラーを起こす
    const detail = {
      ...createDummyBookDetail("302"),
      authors: ["ロールバック確認著者"],
      publishers: ["ロールバック確認出版社"],
    };
    const send = mock();
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(
        createBookWithReadingStatus(dummyD1, detail, "non-existent-user-secret", "reading", {
          thumbnailQueue: { send } as unknown as Queue<ThumbnailJobMessage>,
        }),
      ).rejects.toThrow("[DB][createBookWithReadingStatus]");

      // 原子的にロールバックされるため半端なbooks/authors/publishers行が残らない
      expect(await db.select().from(books).all()).toHaveLength(0);
      expect(await db.select().from(authors).all()).toHaveLength(0);
      expect(await db.select().from(publishers).all()).toHaveLength(0);
      expect(await db.select().from(readingStatuses).all()).toHaveLength(0);
      expect(send).not.toHaveBeenCalled();

      // エラーログに処理名とエラー種別が残り、SQLの値（userIdやタイトル）が漏れないこと
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const loggedMessage = String(errorSpy.mock.calls[0]?.[0]);
      expect(loggedMessage).toContain("[DB][createBookWithReadingStatus]");
      expect(loggedMessage).toContain("FOREIGN KEY constraint failed");
      expect(loggedMessage).not.toContain("non-existent-user-secret");
      expect(loggedMessage).not.toContain(detail.title);
      expect(loggedMessage).not.toContain("ロールバック確認著者");
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("同時に同じNDL書誌IDの書籍が登録された場合も既存書籍へ読書ステータスを記録して成功する", async () => {
    await db.insert(user).values([
      { id: "user-race-1", email: "r1@example.com" },
      { id: "user-race-2", email: "r2@example.com" },
    ]);
    const detail = createDummyBookDetail("303");

    // 先行リクエストが書籍＋ステータスを登録済みになった直後に後続リクエストが走った競合状態を再現
    const first = await createBookWithReadingStatus(dummyD1, detail, "user-race-1", "want_read");
    const send = mock();
    const second = await createBookWithReadingStatus(dummyD1, detail, "user-race-2", "reading", {
      thumbnailQueue: { send } as unknown as Queue<ThumbnailJobMessage>,
    });

    expect(second.book.id).toBe(first.book.id);
    expect(second.readingStatus).toBe("reading");
    expect(await db.select().from(books).all()).toHaveLength(1);
    expect(await db.select().from(readingStatuses).all()).toHaveLength(2);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("incrementBooksUpdateCheckCount", () => {
  test("空配列の場合はDBへのUPDATEクエリを発行しない", async () => {
    await createBook(dummyD1, createDummyBookDetail("100"));

    const prepareSpy = spyOn(db.$client, "prepare");
    try {
      await incrementBooksUpdateCheckCount(dummyD1, []);
      expect(prepareSpy).not.toHaveBeenCalled();
    } finally {
      prepareSpy.mockRestore();
    }
  });

  test("100件を超えるID配列でも1文あたり100パラメータ以内に分割して全件加算する", async () => {
    const createdBooks = await Promise.all(
      Array.from({ length: 105 }, (_, i) => createBook(dummyD1, createDummyBookDetail(`inc-${i}`))),
    );

    const prepareSpy = spyOn(db.$client, "prepare");
    try {
      await incrementBooksUpdateCheckCount(
        dummyD1,
        createdBooks.map((b) => b.id),
      );

      expect(prepareSpy).toHaveBeenCalledTimes(2);
      for (const res of prepareSpy.mock.results) {
        if (res.type !== "return") {
          throw new Error("SQLの準備に失敗しました");
        }
        expect(res.value.paramsCount).toBeLessThanOrEqual(100);
      }
    } finally {
      prepareSpy.mockRestore();
    }

    const rows = await db.select().from(books).all();
    expect(rows.every((r) => r.updateCheckCount === 1)).toBe(true);
  });

  test("指定した書籍のみカウントが加算される", async () => {
    const book1 = await createBook(dummyD1, createDummyBookDetail("100"));
    const book2 = await createBook(dummyD1, createDummyBookDetail("200"));

    await incrementBooksUpdateCheckCount(dummyD1, [book1.id]);

    const rows = await db.select().from(books).all();
    const counts = new Map(rows.map((row) => [row.id, row.updateCheckCount]));

    expect(counts.get(book1.id)).toBe(1);
    expect(counts.get(book2.id)).toBe(0);
  });
});

describe("updateBooksMissingNdlBibId", () => {
  test("NDL書誌IDのない書籍のみ更新され、著者・出版社が登録される", async () => {
    const isbn = "978-4-04-000500-0";

    // 新刊として登録された書籍 (NDL書誌IDなし)
    const newRelease = await db
      .insert(books)
      .values({ title: "旧データ", link: "https://example.com", isbn })
      .returning()
      .get();

    // 同じISBNだがNDL書誌IDのある既存書籍
    const existing = await db
      .insert(books)
      .values({ title: "既存データ", link: "https://example.com", isbn, ndlBibId: "999" })
      .returning()
      .get();

    const newData = { ...createDummyBookDetail("500"), isbn };

    await updateBooksMissingNdlBibId(dummyD1, isbn, newData);

    const updated = await db.select().from(books).where(eq(books.id, newRelease.id)).get();

    expect(updated?.title).toBe(newData.title);
    expect(updated?.ndlBibId).toBe("500");

    // NDL書誌IDのある書籍は更新されない
    const untouched = await db.select().from(books).where(eq(books.id, existing.id)).get();

    expect(untouched?.title).toBe("既存データ");

    // 著者・出版社が更新対象の書籍に紐付く
    const bookAuthorRows = await db.select().from(bookAuthors).where(eq(bookAuthors.bookId, newRelease.id)).all();

    expect(bookAuthorRows).toHaveLength(1);
  });

  test("既に著者・出版社が登録済みの新刊を更新しても重複登録されず、最新の著者・出版社に置き換わる", async () => {
    const isbn = "9784040005017";
    const newRelease = await createBook(dummyD1, {
      ...createDummyBookDetail("501"),
      ndlBibId: undefined,
      isbn,
      thumbnailUrl: "https://example.com/existing-thumb.jpg",
      authors: ["既存著者A", "旧表記著者"],
      publishers: ["既存出版社A"],
    });

    await updateBooksMissingNdlBibId(
      dummyD1,
      isbn,
      {
        ...createDummyBookDetail("501"),
        isbn,
        authors: ["既存著者A", "新規著者B", "既存著者A"],
        publishers: ["既存出版社A"],
      },
      newRelease.id,
    );

    const updated = await fetchBook(dummyD1, { ndlBibId: "501" });
    expect(updated?.authors).toEqual(["既存著者A", "新規著者B"]);
    expect(updated?.publishers).toEqual(["既存出版社A"]);
    expect(updated?.thumbnailUrl).toBe("https://example.com/existing-thumb.jpg");
  });

  test.each([
    { emptyAuthors: undefined, emptyPublishers: undefined },
    { emptyAuthors: [] as string[], emptyPublishers: [] as string[] },
  ])(
    "取得結果に著者・出版社が無い場合（$emptyAuthors）は既存の著者・出版社情報を失わない",
    async ({ emptyAuthors, emptyPublishers }) => {
      const isbn = "9784040005024";
      const newRelease = await createBook(dummyD1, {
        ...createDummyBookDetail("502"),
        ndlBibId: undefined,
        isbn,
        authors: ["失われない著者"],
        publishers: ["失われない出版社"],
      });

      await updateBooksMissingNdlBibId(
        dummyD1,
        isbn,
        {
          ...createDummyBookDetail("502"),
          isbn,
          authors: emptyAuthors,
          publishers: emptyPublishers,
        },
        newRelease.id,
      );

      const updated = await fetchBook(dummyD1, { ndlBibId: "502" });
      expect(updated?.ndlBibId).toBe("502");
      expect(updated?.authors).toEqual(["失われない著者"]);
      expect(updated?.publishers).toEqual(["失われない出版社"]);
    },
  );
});

describe("getBooksPossiblyNewReleases", () => {
  test("NDL書誌IDなし・ISBNあり・更新確認がしきい値未満の書籍のidのみ返す", async () => {
    const base = { link: "https://example.com", isbn: "978-4-04-000600-0" };

    const included1 = await db
      .insert(books)
      .values({ ...base, title: "新刊1", updateCheckCount: 0 })
      .returning()
      .get();

    // しきい値未満は含まれる (境界値)
    const included2 = await db
      .insert(books)
      .values({ ...base, title: "新刊2", updateCheckCount: MAX_UPDATE_CHECK_COUNT - 1 })
      .returning()
      .get();

    // しきい値ちょうどは除外される (境界値)
    await db.insert(books).values({ ...base, title: "確認済み", updateCheckCount: MAX_UPDATE_CHECK_COUNT });

    // NDL書誌IDのある書籍は除外される
    await db.insert(books).values({ ...base, title: "NDL登録済み", ndlBibId: "600" });

    // ISBNのない書籍は除外される
    await db.insert(books).values({ title: "ISBNなし", link: "https://example.com" });

    const prepareSpy = spyOn(db.$client, "prepare");
    let result: Awaited<ReturnType<typeof getBooksPossiblyNewReleases>>;
    try {
      result = await getBooksPossiblyNewReleases(dummyD1);
      expect(prepareSpy).toHaveBeenCalledTimes(1);
      expect(prepareSpy.mock.calls[0]?.[0]).toMatch(/^select "id" from "books"/i);
    } finally {
      prepareSpy.mockRestore();
    }

    expect(result.map(({ id }) => id).sort()).toEqual([included1.id, included2.id].sort());
    for (const row of result) {
      expect(Object.keys(row)).toEqual(["id"]);
    }
  });
});
