import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { and, asc, count, DrizzleQueryError, desc, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import { createTestDB } from "@/_mocks/db";
import type { BookType } from "@/types/book";
import type { ReadingStatus } from "@/types/readingStatus";
import { authors, bookAuthors, bookPublishers, books, publishers, readingStatuses } from "../schema/book";
import { user } from "../schema/user";
import { createAuthor } from "./author";
import { createPublisher } from "./publisher";
import {
  getStatusesByBookIds,
  type SearchBooksFromLibraryOptions,
  searchBooksFromLibrary,
  upsertReadingStatus,
} from "./status";

let db = createTestDB();

mock.module("@/db", () => ({
  getDB: () => db,
}));

// getDB をモックしているため実際には使われない
const dummyD1 = {} as D1Database;

beforeEach(() => {
  db = createTestDB();
});

async function seedUser(id: string): Promise<void> {
  await db.insert(user).values({ id, email: `${id}@example.com` });
}

async function seedBook(values: Partial<typeof books.$inferInsert> = {}) {
  return db
    .insert(books)
    .values({ title: "タイトル", link: "https://example.com", ...values })
    .returning()
    .get();
}

async function seedReadingStatus(
  userId: string,
  bookId: string,
  status: ReadingStatus,
  updatedAt?: string,
): Promise<void> {
  await db.insert(readingStatuses).values({ userId, bookId, status, updatedAt });
}

describe("upsertReadingStatus", () => {
  test("新規にステータスを作成できる", async () => {
    await seedUser("user1");
    const book = await seedBook();

    const result = await upsertReadingStatus(dummyD1, "user1", book.id, "reading");

    expect(result).toBe("reading");

    const rows = await db.select().from(readingStatuses).all();

    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("reading");
  });

  test("既存のステータスは行を増やさず更新される", async () => {
    await seedUser("user1");
    const book = await seedBook();

    await upsertReadingStatus(dummyD1, "user1", book.id, "want_read");
    const result = await upsertReadingStatus(dummyD1, "user1", book.id, "read");

    expect(result).toBe("read");

    const rows = await db.select().from(readingStatuses).all();

    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("read");
  });

  test("登録解除（none）は対象行のみDELETEしてnoneを返し、既存の他none行は消さず再登録も動く", async () => {
    await seedUser("user1");
    const targetBook = await seedBook({ title: "解除対象の本" });
    const legacyNoneBook = await seedBook({ title: "既存のnone行の本" });

    // 既存の none 行（過去データ想定）
    await seedReadingStatus("user1", legacyNoneBook.id, "none");

    // 登録 -> 解除（DELETE）
    await upsertReadingStatus(dummyD1, "user1", targetBook.id, "reading");
    const removed = await upsertReadingStatus(dummyD1, "user1", targetBook.id, "none");
    expect(removed).toBe("none");

    const afterDelete = await db.select().from(readingStatuses).all();
    expect(afterDelete).toHaveLength(1);
    expect(afterDelete[0]?.bookId).toBe(legacyNoneBook.id);
    expect(afterDelete[0]?.status).toBe("none");

    // 未登録状態に対する再度 none 指定もエラーにならず行を増やさない
    const removedAgain = await upsertReadingStatus(dummyD1, "user1", targetBook.id, "none");
    expect(removedAgain).toBe("none");
    expect(await db.select().from(readingStatuses).all()).toHaveLength(1);

    // 再登録（元に戻す）
    const readded = await upsertReadingStatus(dummyD1, "user1", targetBook.id, "want_read");
    expect(readded).toBe("want_read");
    expect(await db.select().from(readingStatuses).all()).toHaveLength(2);
  });
});

describe("searchBooksFromLibrary", () => {
  const baseOptions = {
    userId: "user1",
    status: "reading",
    order: "desc",
    page: 1,
    pageSize: 10,
  } as const;

  test("すべては本人の登録済み3ステータスを横断検索し、更新順でページ送りできる", async () => {
    await seedUser("user1");
    await seedUser("user2");
    const statuses = ["want_read", "reading", "read", "none"] as const;
    for (const [index, status] of statuses.entries()) {
      const book = await seedBook({ title: `ねこの本${index}` });
      await seedReadingStatus("user1", book.id, status, `2024-01-0${index + 1} 00:00:00`);
    }
    const otherUser = await seedBook({ title: "ねこの本 他人" });
    await seedReadingStatus("user2", otherUser.id, "read");
    const dog = await seedBook({ title: "いぬの本" });
    await seedReadingStatus("user1", dog.id, "reading", "2024-01-05 00:00:00");

    const options = { ...baseOptions, status: "all", titleKeyword: "ねこ", pageSize: 2 } as const;
    const first = await searchBooksFromLibrary(dummyD1, options);
    expect(first.total).toBe(3);
    expect(first.books.map(({ readingStatus }) => readingStatus)).toEqual(["read", "reading"]);
    const second = await searchBooksFromLibrary(dummyD1, { ...options, page: 2 });
    expect(second.total).toBe(3);
    expect(second.books.map(({ readingStatus }) => readingStatus)).toEqual(["want_read"]);
    const asc = await searchBooksFromLibrary(dummyD1, { ...options, order: "asc" });
    expect(asc.books.map(({ readingStatus }) => readingStatus)).toEqual(["want_read", "reading"]);
    const all = await searchBooksFromLibrary(dummyD1, { ...options, titleKeyword: undefined, pageSize: 10 });
    expect(all.total).toBe(4);
    expect(all.books.map(({ detail }) => detail.title)).toEqual(["いぬの本", "ねこの本2", "ねこの本1", "ねこの本0"]);
  });

  test("ユーザーとステータスで絞り込まれる", async () => {
    await seedUser("user1");
    await seedUser("user2");

    const target = await seedBook({ title: "読んでる本" });
    const otherStatus = await seedBook({ title: "読みたい本" });
    const otherUser = await seedBook({ title: "他人の本" });

    await seedReadingStatus("user1", target.id, "reading");
    await seedReadingStatus("user1", otherStatus.id, "want_read");
    await seedReadingStatus("user2", otherUser.id, "reading");

    const result = await searchBooksFromLibrary(dummyD1, baseOptions);

    expect(result.total).toBe(1);
    expect(result.books.map(({ detail }) => detail.title)).toEqual(["読んでる本"]);
    expect(result.books[0]?.readingStatus).toBe("reading");
  });

  test("更新日時順に並び、ページネーションされる", async () => {
    await seedUser("user1");

    const book1 = await seedBook({ title: "本1" });
    const book2 = await seedBook({ title: "本2" });
    const book3 = await seedBook({ title: "本3" });

    // CURRENT_TIMESTAMP は秒単位で同値になりがちなので明示的に指定する
    await seedReadingStatus("user1", book1.id, "reading", "2024-01-01 00:00:00");
    await seedReadingStatus("user1", book2.id, "reading", "2024-01-02 00:00:00");
    await seedReadingStatus("user1", book3.id, "reading", "2024-01-03 00:00:00");

    const page1 = await searchBooksFromLibrary(dummyD1, { ...baseOptions, pageSize: 2 });

    expect(page1.total).toBe(3);
    expect(page1.books.map(({ detail }) => detail.title)).toEqual(["本3", "本2"]);

    const page2 = await searchBooksFromLibrary(dummyD1, { ...baseOptions, pageSize: 2, page: 2 });

    expect(page2.total).toBe(3);
    expect(page2.books.map(({ detail }) => detail.title)).toEqual(["本1"]);

    const asc = await searchBooksFromLibrary(dummyD1, { ...baseOptions, pageSize: 2, order: "asc" });

    expect(asc.books.map(({ detail }) => detail.title)).toEqual(["本1", "本2"]);
  });

  test("タイトルのキーワードで絞り込める", async () => {
    await seedUser("user1");

    const cat = await seedBook({ title: "ねこの本" });
    const dog = await seedBook({ title: "いぬの本" });

    await seedReadingStatus("user1", cat.id, "reading");
    await seedReadingStatus("user1", dog.id, "reading");

    const result = await searchBooksFromLibrary(dummyD1, { ...baseOptions, titleKeyword: "ねこ" });

    expect(result.total).toBe(1);
    expect(result.books.map(({ detail }) => detail.title)).toEqual(["ねこの本"]);
  });

  test("キーワードの % と _ はワイルドカードではなくリテラルとして扱われる", async () => {
    await seedUser("user1");

    const literal = await seedBook({ title: "進捗100%の本" });
    const similar = await seedBook({ title: "進捗100点の本" });

    await seedReadingStatus("user1", literal.id, "reading");
    await seedReadingStatus("user1", similar.id, "reading");

    // エスケープされていない場合は % がワイルドカードになり両方ヒットしてしまう
    const result = await searchBooksFromLibrary(dummyD1, { ...baseOptions, titleKeyword: "100%" });

    expect(result.total).toBe(1);
    expect(result.books.map(({ detail }) => detail.title)).toEqual(["進捗100%の本"]);
  });

  test("著者・出版社が配列に整形される", async () => {
    await seedUser("user1");

    const book = await seedBook({ title: "共著の本" });
    await seedReadingStatus("user1", book.id, "reading");

    const authorAId = await createAuthor(dummyD1, "著者A");
    const authorBId = await createAuthor(dummyD1, "著者B");
    const publisherId = await createPublisher(dummyD1, "出版社A");

    await db.insert(bookAuthors).values([
      { bookId: book.id, authorId: authorAId },
      { bookId: book.id, authorId: authorBId },
    ]);
    await db.insert(bookPublishers).values({ bookId: book.id, publisherId });

    const result = await searchBooksFromLibrary(dummyD1, baseOptions);

    // GROUP_CONCAT (DISTINCT) の並び順は保証されないためソートして比較
    expect(result.books[0]?.detail.authors?.sort()).toEqual(["著者A", "著者B"]);
    expect(result.books[0]?.detail.publishers).toEqual(["出版社A"]);
  });

  test("該当がない場合は空の結果を返す", async () => {
    await seedUser("user1");

    const result = await searchBooksFromLibrary(dummyD1, baseOptions);

    expect(result).toEqual({ books: [], total: 0 });
  });

  test("updatedAt同値行を含む多様な条件で、旧実装と件数・並び順・絞り込み・ページ送りの結果が完全一致する", async () => {
    // 書き換え前の現行SQL実装（比較オラクル）
    async function legacySearchBooksFromLibrary({
      userId,
      status,
      order,
      page,
      pageSize,
      titleKeyword,
    }: SearchBooksFromLibraryOptions): Promise<{ books: BookType[]; total: number }> {
      const escapedTitleKeyword = titleKeyword
        ? `%${titleKeyword.replaceAll("%", "\\%").replaceAll("_", "\\_")}%`
        : undefined;

      const results = db.$with("results").as(
        db
          .select({
            readingStatus: { ...getTableColumns(readingStatuses) },
            book: { ...getTableColumns(books) },
          })
          .from(readingStatuses)
          .where(
            and(
              eq(readingStatuses.userId, userId),
              status === "all"
                ? inArray(readingStatuses.status, ["want_read", "reading", "read"])
                : eq(readingStatuses.status, status),
            ),
          )
          .innerJoin(
            books,
            and(
              eq(readingStatuses.bookId, books.id),
              escapedTitleKeyword ? sql`${books.title} LIKE ${escapedTitleKeyword} ESCAPE '\\'` : undefined,
            ),
          ),
      );

      const [total, raw] = await Promise.all([
        db.with(results).select({ count: count() }).from(results).get(),
        db
          .with(results)
          .select({
            readingStatus: { ...results.readingStatus },
            book: { ...results.book },
            authors: sql<string | null>`GROUP_CONCAT(DISTINCT ${authors.name})`,
            publishers: sql<string | null>`GROUP_CONCAT(DISTINCT ${publishers.name})`,
          })
          .from(results)
          .leftJoin(bookAuthors, eq(results.book.id, bookAuthors.bookId))
          .leftJoin(authors, eq(bookAuthors.authorId, authors.id))
          .leftJoin(bookPublishers, eq(results.book.id, bookPublishers.bookId))
          .leftJoin(publishers, eq(bookPublishers.publisherId, publishers.id))
          .groupBy(results.book.id)
          .orderBy(order === "asc" ? asc(results.readingStatus.updatedAt) : desc(results.readingStatus.updatedAt))
          .limit(pageSize)
          .offset(pageSize * (page - 1))
          .all(),
      ]);

      if (!total) return { books: [], total: 0 };

      return {
        books: raw.map((r) => ({
          detail: {
            ...r.book,
            authors: r.authors ? r.authors.split(",") : undefined,
            publishers: r.publishers ? r.publishers.split(",") : undefined,
          },
          readingStatus: r.readingStatus.status,
        })),
        total: total.count,
      };
    }

    await seedUser("user1");
    await seedUser("user2");

    const author1 = await createAuthor(dummyD1, "著者1");
    const author2 = await createAuthor(dummyD1, "著者2");
    const pub1 = await createPublisher(dummyD1, "出版社1");

    // 非単調なbookId順かつ同一updatedAtを持つ複数行・既存のnone行・複数著者・著者なしを混在させる
    const fixtures: {
      id: string;
      title: string;
      status: ReadingStatus;
      updatedAt: string;
      authorIds: number[];
      pubIds: number[];
    }[] = [
      {
        id: "book-05",
        title: "ねこ物語A",
        status: "want_read",
        updatedAt: "2026-03-01 10:00:00",
        authorIds: [author1, author2],
        pubIds: [pub1],
      },
      {
        id: "book-01",
        title: "ねこ物語B",
        status: "reading",
        updatedAt: "2026-03-01 10:00:00",
        authorIds: [],
        pubIds: [],
      },
      {
        id: "book-09",
        title: "ねこ物語C 100%",
        status: "read",
        updatedAt: "2026-03-01 10:00:00",
        authorIds: [author2],
        pubIds: [pub1],
      },
      {
        id: "book-03",
        title: "いぬ図鑑",
        status: "reading",
        updatedAt: "2026-03-01 10:00:00",
        authorIds: [author1],
        pubIds: [],
      },
      {
        id: "book-07",
        title: "ねこ事典",
        status: "read",
        updatedAt: "2026-03-02 12:00:00",
        authorIds: [author1],
        pubIds: [pub1],
      },
      {
        id: "book-02",
        title: "ねこ旧none",
        status: "none",
        updatedAt: "2026-03-03 00:00:00",
        authorIds: [author1],
        pubIds: [pub1],
      },
      {
        id: "book-08",
        title: "とり観察",
        status: "want_read",
        updatedAt: "2026-02-15 08:30:00",
        authorIds: [author2, author1],
        pubIds: [],
      },
    ];

    for (const f of fixtures) {
      await seedBook({ id: f.id, title: f.title });
      await seedReadingStatus("user1", f.id, f.status, f.updatedAt);
      for (const aid of f.authorIds) {
        await db.insert(bookAuthors).values({ bookId: f.id, authorId: aid });
      }
      for (const pid of f.pubIds) {
        await db.insert(bookPublishers).values({ bookId: f.id, publisherId: pid });
      }
    }
    const otherBook = await seedBook({ id: "book-other", title: "ねこ他人の本" });
    await seedReadingStatus("user2", otherBook.id, "reading", "2026-03-05 00:00:00");

    const statuses = ["all", "want_read", "reading", "read"] as const;
    const orders = ["desc", "asc"] as const;
    const keywords = [undefined, "ねこ", "100%", "該当なし"];
    const pages = [1, 2, 3, 4];

    for (const status of statuses) {
      for (const order of orders) {
        for (const titleKeyword of keywords) {
          for (const page of pages) {
            const opts: SearchBooksFromLibraryOptions = {
              userId: "user1",
              status,
              order,
              page,
              pageSize: 2,
              titleKeyword,
            };
            const expected = await legacySearchBooksFromLibrary(opts);
            const actual = await searchBooksFromLibrary(dummyD1, opts);
            expect(actual).toEqual(expected);
          }
        }
      }
    }
  });
});

describe("getStatusesByBookIds", () => {
  test("NDL書誌IDまたはISBNで該当するステータスを返し、未登録はnoneになる", async () => {
    await seedUser("user1");

    const byNdlBibId = await seedBook({ title: "NDLの本", ndlBibId: "100" });
    // DB側はハイフンありのISBN (NDL提供のデータを想定)
    const byIsbn = await seedBook({ title: "JPROの本", isbn: "978-4-04-000200-0" });

    await seedReadingStatus("user1", byNdlBibId.id, "reading");
    await seedReadingStatus("user1", byIsbn.id, "read");

    const identifiers = [
      { title: "NDLの本", link: "https://example.com", ndlBibId: "100", updateCheckCount: 0 },
      // 検索側はハイフンなしのISBN
      { title: "JPROの本", link: "https://example.com", isbn: "9784040002000", updateCheckCount: 0 },
      { title: "未登録の本", link: "https://example.com", ndlBibId: "999", updateCheckCount: 0 },
    ];

    const result = await getStatusesByBookIds(dummyD1, "user1", identifiers);

    expect(result.map(({ readingStatus }) => readingStatus)).toEqual(["reading", "read", "none"]);
    expect(result.map(({ detail }) => detail)).toEqual(identifiers);
  });

  test("他のユーザーのステータスは反映されない", async () => {
    await seedUser("user1");
    await seedUser("user2");

    const book = await seedBook({ title: "他人の本", ndlBibId: "100" });
    await seedReadingStatus("user2", book.id, "reading");

    const identifiers = [{ title: "他人の本", link: "https://example.com", ndlBibId: "100", updateCheckCount: 0 }];

    const result = await getStatusesByBookIds(dummyD1, "user1", identifiers);

    expect(result.map(({ readingStatus }) => readingStatus)).toEqual(["none"]);
  });

  test("既存のnone行が残っている場合も削除後の行なしと同じく未登録（none）として扱う", async () => {
    await seedUser("user1");
    const legacyNone = await seedBook({ title: "既存none本", ndlBibId: "legacy-1" });
    const deletedBook = await seedBook({ title: "削除済み本", ndlBibId: "deleted-1" });

    await seedReadingStatus("user1", legacyNone.id, "none");
    await upsertReadingStatus(dummyD1, "user1", deletedBook.id, "want_read");
    await upsertReadingStatus(dummyD1, "user1", deletedBook.id, "none");

    const identifiers = [
      { title: "既存none本", link: "https://example.com", ndlBibId: "legacy-1", updateCheckCount: 0 },
      { title: "削除済み本", link: "https://example.com", ndlBibId: "deleted-1", updateCheckCount: 0 },
    ];

    const result = await getStatusesByBookIds(dummyD1, "user1", identifiers);
    expect(result.map(({ readingStatus }) => readingStatus)).toEqual(["none", "none"]);
  });
});

describe("status.ts エラーログのサニタイズ", () => {
  test("searchBooksFromLibraryとgetStatusesByBookIdsのエラーログにSQLパラメータ値を含めず処理名と種別を残す", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    const selectSpy = spyOn(db, "select").mockImplementation(() => {
      throw new DrizzleQueryError(
        'select * from "readingStatuses" where "userId" = ? and "title" like ?',
        ["secret-user-id-999", "%秘密の検索語%"],
        new Error("D1_ERROR: too many SQL variables"),
      );
    });

    try {
      const searchResult = await searchBooksFromLibrary(dummyD1, {
        userId: "secret-user-id-999",
        status: "all",
        order: "desc",
        page: 1,
        pageSize: 24,
        titleKeyword: "秘密の検索語",
      });
      expect(searchResult).toEqual({ books: [], total: 0 });

      const statusesResult = await getStatusesByBookIds(dummyD1, "secret-user-id-999", [
        { title: "秘密の書籍", link: "https://example.com", ndlBibId: "secret-bib", updateCheckCount: 0 },
      ]);
      expect(statusesResult).toEqual([]);

      expect(errorSpy).toHaveBeenCalledTimes(2);
      const log1 = String(errorSpy.mock.calls[0]?.[0]);
      const log2 = String(errorSpy.mock.calls[1]?.[0]);

      expect(log1).toBe("[DB][searchBooksFromLibrary] DrizzleQueryError (D1_ERROR): too many SQL variables");
      expect(log2).toBe("[DB][getStatusesByBookIds] DrizzleQueryError (D1_ERROR): too many SQL variables");

      for (const log of [log1, log2]) {
        expect(log).not.toContain("secret-user-id-999");
        expect(log).not.toContain("秘密の検索語");
        expect(log).not.toContain("秘密の書籍");
        expect(log).not.toContain("secret-bib");
      }
    } finally {
      selectSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});
