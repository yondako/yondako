import { and, asc, count, desc, eq, getTableColumns, inArray, or, sql } from "drizzle-orm";
import { normalizeIsbn } from "@/lib/isbn";
import type { BookDetailWithoutId, BookType } from "@/types/book";
import type { Order } from "@/types/order";
import type { LibraryStatus, ReadingStatus } from "@/types/readingStatus";
import { getDB } from "..";
import * as dbSchema from "../schema/book";
import { logDbError } from "./logError";

/**
 * 読書ステータスを追加・更新、または解除（"none"時は行を削除）
 * @param dbInstance D1のインスタンス
 * @param userId ユーザーID
 * @param bookId 書籍ID
 * @param status 読書ステータス
 * @returns ステータス
 */
export async function upsertReadingStatus(
  dbInstance: D1Database,
  userId: string,
  bookId: string,
  status: ReadingStatus,
): Promise<ReadingStatus> {
  const db = getDB(dbInstance);

  try {
    if (status === "none") {
      await db
        .delete(dbSchema.readingStatuses)
        .where(and(eq(dbSchema.readingStatuses.userId, userId), eq(dbSchema.readingStatuses.bookId, bookId)));
      return "none";
    }

    // ステータスを作成。存在する場合は更新
    const result = await db
      .insert(dbSchema.readingStatuses)
      .values({ userId, bookId, status })
      .onConflictDoUpdate({
        target: [dbSchema.readingStatuses.userId, dbSchema.readingStatuses.bookId],
        set: { status },
      })
      .returning()
      .get();

    return result.status;
  } catch (error) {
    const summary = logDbError("upsertReadingStatus", error);
    throw new Error(summary);
  }
}

export type SearchBooksFromLibraryOptions = {
  userId: string;
  status: LibraryStatus;
  order: Order;
  /** 現在のページ */
  page: number;
  /** 1ページの件数 */
  pageSize: number;
  /** 絞り込み用キーワード (書籍のタイトルに含まれる文字列) */
  titleKeyword?: string;
};

type BookReadimgStatusResult = {
  books: BookType[];
  total: number;
};

function parseJsonNames(rawJson: string | null): string[] | undefined {
  if (!rawJson) {
    return undefined;
  }

  const names = (JSON.parse(rawJson) as unknown[]).filter((x): x is string => typeof x === "string");
  return names.length > 0 ? names : undefined;
}

/**
 * 条件からライブラリ内の書籍を検索
 * 表示対象のページ分（例: 24冊）に絞り込んでから書籍詳細・著者・出版社を取得する
 * @params 検索条件
 * @returns 結果,総数
 */
export async function searchBooksFromLibrary(
  dbInstance: D1Database,
  { userId, status, order, page, pageSize, titleKeyword }: SearchBooksFromLibraryOptions,
): Promise<BookReadimgStatusResult> {
  const db = getDB(dbInstance);

  const escapedTitleKeyword = titleKeyword
    ? `%${titleKeyword.replaceAll("%", "\\%").replaceAll("_", "\\_")}%`
    : undefined;

  const statusCondition = and(
    eq(dbSchema.readingStatuses.userId, userId),
    status === "all"
      ? inArray(dbSchema.readingStatuses.status, ["want_read", "reading", "read"])
      : eq(dbSchema.readingStatuses.status, status),
  );

  // updatedAt が同値の行でも順序が安定し現行と一致するよう bookId を第2ソートキーにする
  const orderByUpdatedAt =
    order === "asc" ? asc(dbSchema.readingStatuses.updatedAt) : desc(dbSchema.readingStatuses.updatedAt);
  const orderByBookId = order === "asc" ? asc(dbSchema.readingStatuses.bookId) : desc(dbSchema.readingStatuses.bookId);

  try {
    const totalQuery = escapedTitleKeyword
      ? db
          .select({ count: count() })
          .from(dbSchema.readingStatuses)
          .innerJoin(
            dbSchema.books,
            and(
              eq(dbSchema.readingStatuses.bookId, dbSchema.books.id),
              sql`${dbSchema.books.title} LIKE ${escapedTitleKeyword} ESCAPE '\\'`,
            ),
          )
          .where(statusCondition)
          .get()
      : db.select({ count: count() }).from(dbSchema.readingStatuses).where(statusCondition).get();

    const pagedStatuses = db.$with("paged_statuses").as(
      escapedTitleKeyword
        ? db
            .select({
              bookId: dbSchema.readingStatuses.bookId,
              status: dbSchema.readingStatuses.status,
              updatedAt: dbSchema.readingStatuses.updatedAt,
            })
            .from(dbSchema.readingStatuses)
            .innerJoin(
              dbSchema.books,
              and(
                eq(dbSchema.readingStatuses.bookId, dbSchema.books.id),
                sql`${dbSchema.books.title} LIKE ${escapedTitleKeyword} ESCAPE '\\'`,
              ),
            )
            .where(statusCondition)
            .orderBy(orderByUpdatedAt, orderByBookId)
            .limit(pageSize)
            .offset(pageSize * (page - 1))
        : db
            .select({
              bookId: dbSchema.readingStatuses.bookId,
              status: dbSchema.readingStatuses.status,
              updatedAt: dbSchema.readingStatuses.updatedAt,
            })
            .from(dbSchema.readingStatuses)
            .where(statusCondition)
            .orderBy(orderByUpdatedAt, orderByBookId)
            .limit(pageSize)
            .offset(pageSize * (page - 1)),
    );

    const pageQuery = db
      .with(pagedStatuses)
      .select({
        status: pagedStatuses.status,
        book: {
          ...getTableColumns(dbSchema.books),
        },
        authors: sql<string | null>`(
          SELECT json_group_array(DISTINCT ${dbSchema.authors.name})
          FROM ${dbSchema.bookAuthors}
          INNER JOIN ${dbSchema.authors} ON ${dbSchema.bookAuthors.authorId} = ${dbSchema.authors.id}
          WHERE ${dbSchema.bookAuthors.bookId} = ${dbSchema.books.id}
        )`,
        publishers: sql<string | null>`(
          SELECT json_group_array(DISTINCT ${dbSchema.publishers.name})
          FROM ${dbSchema.bookPublishers}
          INNER JOIN ${dbSchema.publishers} ON ${dbSchema.bookPublishers.publisherId} = ${dbSchema.publishers.id}
          WHERE ${dbSchema.bookPublishers.bookId} = ${dbSchema.books.id}
        )`,
      })
      .from(pagedStatuses)
      .innerJoin(dbSchema.books, eq(pagedStatuses.bookId, dbSchema.books.id))
      .orderBy(
        order === "asc" ? asc(pagedStatuses.updatedAt) : desc(pagedStatuses.updatedAt),
        order === "asc" ? asc(pagedStatuses.bookId) : desc(pagedStatuses.bookId),
      )
      .all();

    const [total, raw] = await Promise.all([totalQuery, pageQuery]);

    // 結果なし
    if (!total) {
      return { books: [], total: 0 };
    }

    const books: BookType[] = raw.map((r) => ({
      detail: {
        ...r.book,
        authors: parseJsonNames(r.authors),
        publishers: parseJsonNames(r.publishers),
      },
      readingStatus: r.status,
    }));

    return { books, total: total.count };
  } catch (e) {
    logDbError("searchBooksFromLibrary", e);
    return { books: [], total: 0 };
  }
}

/**
 * 該当する書籍のステータスを取得
 * @param userId ユーザーID
 * @param bookIdentifiers 書籍識別子のリスト
 * @returns 該当する書籍のステータスの配列
 */
export async function getStatusesByBookIds(
  dbInstance: D1Database,
  userId: string,
  bookIdentifiers: BookDetailWithoutId[],
): Promise<BookType[]> {
  const db = getDB(dbInstance);

  try {
    // NDL書誌ID
    const ndlBibIds = bookIdentifiers.map((b) => b.ndlBibId).filter((id) => typeof id === "string");

    // ISBN
    const isbns = bookIdentifiers.map((b) => normalizeIsbn(b.isbn)).filter((id) => typeof id === "string");

    // NDL書誌IDかISBNで書籍を検索
    const bookIds = db.$with("book_ids").as(
      db
        .select({
          id: dbSchema.books.id,
          ndlBibId: dbSchema.books.ndlBibId,
          isbn: dbSchema.books.isbn,
        })
        .from(dbSchema.books)
        .where(
          // FIXME: D1の制限であまり個数の多い配列を渡すと D1_ERROR: too many SQL variables が発生する
          or(
            inArray(dbSchema.books.ndlBibId, ndlBibIds),
            // NOTE: JPRO提供のデータはハイフンがないが、NDL提供のデータはハイフンがあるため
            sql`replace(${dbSchema.books.isbn}, '-', '') IN ${isbns}`,
          ),
        ),
    );

    const raw = await db
      .with(bookIds)
      .select({
        bookId: dbSchema.readingStatuses.bookId,
        ndlBibId: bookIds.ndlBibId,
        isbn: bookIds.isbn,
        status: dbSchema.readingStatuses.status,
      })
      .from(dbSchema.readingStatuses)
      .leftJoin(bookIds, eq(dbSchema.readingStatuses.bookId, bookIds.id))
      .where(
        and(
          eq(dbSchema.readingStatuses.userId, userId),
          or(inArray(bookIds.ndlBibId, ndlBibIds), sql`replace(${bookIds.isbn}, '-', '') IN ${isbns}`),
        ),
      );

    const results = bookIdentifiers.map((b) => {
      const readingStatus: ReadingStatus =
        raw.find((r) => b.ndlBibId === r.ndlBibId || normalizeIsbn(b.isbn) === normalizeIsbn(r.isbn))?.status ?? "none";

      return {
        detail: b,
        readingStatus,
      };
    });

    return results;
  } catch (e) {
    logDbError("getStatusesByBookIds", e);
    return [];
  }
}
