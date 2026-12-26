import { afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { createDummyBookDetail } from "@/_mocks/book";
import { createTestDB } from "@/_mocks/db";
import { authors, bookAuthors, bookPublishers, books, publishers, readingStatuses } from "@/db/schema/book";
import { user } from "@/db/schema/user";
import * as ndlModule from "@/lib/ndl";

let db = createTestDB();
const sendQueueMock = mock();
const requestHeaders = new Headers();
const getSessionMock = mock(
  async (): Promise<{ user: { id: string } } | null> => ({
    user: { id: "user-1" },
  }),
);

mock.module("@/db", () => ({
  getDB: () => db,
}));
mock.module("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => ({
    env: {
      DB: {} as D1Database,
      THUMBNAIL_QUEUE: { send: sendQueueMock } as unknown as Queue<ThumbnailJobMessage>,
    },
  }),
}));
mock.module("next/headers", () => ({
  headers: async () => requestHeaders,
}));
mock.module("@/lib/auth", () => ({
  getAuth: () => ({
    api: {
      getSession: getSessionMock,
    },
  }),
}));

let updateReadingStatus: typeof import("./updateReadingStatus").updateReadingStatus;
let findBookByIsbnSpy: ReturnType<typeof spyOn<typeof ndlModule, "findBookByIsbn">>;
let searchBooksFromNDLSpy: ReturnType<typeof spyOn<typeof ndlModule, "searchBooksFromNDL">>;

beforeAll(async () => {
  ({ updateReadingStatus } = await import("./updateReadingStatus"));
});

beforeEach(async () => {
  db = createTestDB();
  await db.insert(user).values({ id: "user-1", email: "u1@example.com" });
  await db.insert(user).values({ id: "user-2", email: "u2@example.com" });

  sendQueueMock.mockClear();
  getSessionMock.mockClear();
  getSessionMock.mockResolvedValue({ user: { id: "user-1" } });
  findBookByIsbnSpy = spyOn(ndlModule, "findBookByIsbn");
  searchBooksFromNDLSpy = spyOn(ndlModule, "searchBooksFromNDL");
});

afterEach(() => {
  findBookByIsbnSpy.mockRestore();
  searchBooksFromNDLSpy.mockRestore();
});

describe("updateReadingStatus", () => {
  test("未登録の書籍の初回ステータス登録は1回のdb.batch()で書籍・著者・出版社・ステータスを原子的に登録する", async () => {
    const dummyBook = createDummyBookDetail("101");
    findBookByIsbnSpy.mockResolvedValue(dummyBook);

    const batchSpy = spyOn(db, "batch");
    const result = await updateReadingStatus({ ndlBibId: "101", isbn: dummyBook.isbn }, "want_read");

    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(result.error).toBeUndefined();
    expect(result.book?.readingStatus).toBe("want_read");
    expect(result.book?.detail.title).toBe(dummyBook.title);

    expect(await db.select().from(books).all()).toHaveLength(1);
    expect(await db.select().from(authors).all()).toHaveLength(1);
    expect(await db.select().from(bookAuthors).all()).toHaveLength(1);
    expect(await db.select().from(publishers).all()).toHaveLength(1);
    expect(await db.select().from(bookPublishers).all()).toHaveLength(1);
    expect(await db.select().from(readingStatuses).all()).toEqual([
      expect.objectContaining({ userId: "user-1", status: "want_read" }),
    ]);
    expect(sendQueueMock).toHaveBeenCalledTimes(1);
  });

  test("登録解除（none）はreadingStatusesの行をDELETEし、元に戻す・再登録でも従来と同じ戻り値を返す", async () => {
    const dummyBook = createDummyBookDetail("102");
    findBookByIsbnSpy.mockResolvedValue(dummyBook);

    // 1. 初回登録
    const added = await updateReadingStatus({ ndlBibId: "102", isbn: dummyBook.isbn }, "reading");
    expect(added.book?.readingStatus).toBe("reading");
    expect(await db.select().from(readingStatuses).all()).toHaveLength(1);

    // 2. 登録解除（none） -> 行が物理削除される
    const removed = await updateReadingStatus({ ndlBibId: "102", isbn: dummyBook.isbn }, "none");
    expect(removed.error).toBeUndefined();
    expect(removed.book?.readingStatus).toBe("none");
    expect(removed.book?.detail.title).toBe(dummyBook.title);
    expect(await db.select().from(readingStatuses).all()).toHaveLength(0);
    // 書籍マスタは残る
    expect(await db.select().from(books).all()).toHaveLength(1);

    // 3. 元に戻す / 再登録
    const restored = await updateReadingStatus({ ndlBibId: "102", isbn: dummyBook.isbn }, "reading");
    expect(restored.error).toBeUndefined();
    expect(restored.book?.readingStatus).toBe("reading");
    expect(await db.select().from(readingStatuses).all()).toEqual([
      expect.objectContaining({ userId: "user-1", status: "reading" }),
    ]);
  });

  test("未登録の本を解除（none）しただけではbooks等に新しい行を作らず、従来通りの戻り値を返す", async () => {
    const dummyBook = createDummyBookDetail("103");
    findBookByIsbnSpy.mockResolvedValue(dummyBook);

    const result = await updateReadingStatus({ ndlBibId: "103", isbn: dummyBook.isbn }, "none");

    expect(result).toEqual({
      book: {
        detail: dummyBook,
        readingStatus: "none",
      },
    });
    expect(await db.select().from(books).all()).toHaveLength(0);
    expect(await db.select().from(authors).all()).toHaveLength(0);
    expect(await db.select().from(publishers).all()).toHaveLength(0);
    expect(await db.select().from(readingStatuses).all()).toHaveLength(0);
    expect(sendQueueMock).not.toHaveBeenCalled();
  });

  test("他ユーザーが登録済みの本（自分は未登録）を解除（none）してもエラーにならず他人のデータや既存のnone行を壊さない", async () => {
    const dummyBook = createDummyBookDetail("104");
    findBookByIsbnSpy.mockResolvedValue(dummyBook);

    // user-2 が書籍を登録、さらに別書籍に既存の none 行がある状態を作る
    getSessionMock.mockResolvedValueOnce({ user: { id: "user-2" } });
    await updateReadingStatus({ ndlBibId: "104", isbn: dummyBook.isbn }, "read");

    const legacyBook = await db
      .insert(books)
      .values({ title: "旧仕様のnone本", link: "https://example.com", ndlBibId: "legacy-none" })
      .returning()
      .get();
    await db.insert(readingStatuses).values({
      userId: "user-1",
      bookId: legacyBook.id,
      status: "none",
    });

    // user-1 が未登録の本(104)に対して none を送信
    getSessionMock.mockResolvedValue({ user: { id: "user-1" } });
    const result = await updateReadingStatus({ ndlBibId: "104", isbn: dummyBook.isbn }, "none");

    expect(result.error).toBeUndefined();
    expect(result.book?.readingStatus).toBe("none");
    expect(await db.select().from(books).all()).toHaveLength(2);

    // user-2 のステータスと、別書籍の既存 none 行はそのまま残っている
    const remainingStatuses = await db.select().from(readingStatuses).all();
    expect(remainingStatuses).toHaveLength(2);
    expect(remainingStatuses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userId: "user-2", status: "read" }),
        expect.objectContaining({ userId: "user-1", bookId: legacyBook.id, status: "none" }),
      ]),
    );
  });
});
