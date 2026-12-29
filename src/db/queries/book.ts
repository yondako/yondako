import { and, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { v7 as uuidv7 } from "uuid";
import { MAX_UPDATE_CHECK_COUNT } from "@/constants/db";
import { normalizeIsbn } from "@/lib/isbn";
import type { BookDetail, BookDetailWithoutId, BookIdentifiers } from "@/types/book";
import type { ReadingStatus } from "@/types/readingStatus";
import { getDB } from "..";
import * as dbSchema from "../schema/book";
import { isUniqueConstraintError, logDbError } from "./logError";

/** D1の1ステートメントあたりバインド変数上限 */
const MAX_D1_SQL_VARIABLES = 100;
/** 紐付け1件につき書籍IDと名前の2変数を使うため50件単位で分割する */
const RELATION_INSERT_BATCH_SIZE = 50;

type DBInstance = ReturnType<typeof getDB>;

/**
 * 識別子から書籍データを取得
 * @param dbInstance D1のインスタンス
 * @param identifiers 書籍識別子
 * @returns 書籍データ
 */
export async function fetchBook(
  dbInstance: D1Database,
  { ndlBibId, isbn }: BookIdentifiers,
): Promise<BookDetail | undefined> {
  if (!ndlBibId && !isbn) {
    return;
  }

  const db = getDB(dbInstance);

  // 新刊かどうか (JPROのデータなのでNDL書誌IDがない)
  const isNewRelease = !ndlBibId && isbn;

  try {
    const rawBook = await db.query.books.findFirst({
      where: isNewRelease
        ? // 新刊の場合はISBNで検索
          and(isNull(dbSchema.books.ndlBibId), eq(dbSchema.books.isbn, isbn))
        : // それ以外はNDL書誌IDかISBNで検索
          or(
            ndlBibId ? eq(dbSchema.books.ndlBibId, ndlBibId) : undefined,
            isbn
              ? eq(
                  // NOTE: JPRO提供のデータはハイフンがないが、NDL提供のデータはハイフンがあるため
                  sql`replace(${dbSchema.books.isbn}, '-', '')`,
                  normalizeIsbn(isbn),
                )
              : undefined,
          ),
      with: {
        bookAuthors: {
          with: {
            author: {
              columns: {
                name: true,
              },
            },
          },
        },
        bookPublishers: {
          with: {
            publisher: {
              columns: {
                name: true,
              },
            },
          },
        },
      },
    });

    // 書籍データが存在しない
    if (!rawBook) {
      return;
    }

    const { bookAuthors, bookPublishers, ...bookDetail } = rawBook;

    return {
      ...bookDetail,
      authors:
        bookAuthors.length > 0
          ? bookAuthors.map(({ author }) => author?.name).filter((x) => typeof x === "string")
          : undefined,
      publishers:
        bookPublishers.length > 0
          ? bookPublishers.map(({ publisher }) => publisher?.name).filter((x) => typeof x === "string")
          : undefined,
    };
  } catch (error) {
    const summary = logDbError("fetchBook", error);
    throw new Error(summary);
  }
}

/**
 * 書籍IDから書籍データを取得 (著者・出版社情報を含まない)
 * @param dbInstance D1のインスタンス
 * @param bookIds 書籍IDの配列
 * @returns 書籍データ
 */
export async function fetchSimpleBooksByIds(
  dbInstance: D1Database,
  bookIds: string[],
): Promise<Omit<BookDetail, "authors" | "publishers">[]> {
  if (bookIds.length === 0) {
    return [];
  }

  const db = getDB(dbInstance);

  try {
    return await db.query.books.findMany({
      where: inArray(dbSchema.books.id, bookIds),
    });
  } catch (error) {
    const summary = logDbError("fetchSimpleBooksByIds", error);
    throw new Error(summary);
  }
}

export type CreateBookOptions = {
  thumbnailQueue?: Queue<ThumbnailJobMessage>;
};

/**
 * 書籍データと著者・出版社情報を1回のdb.batch()で原子的に登録
 * @param dbInstance D1のインスタンス
 * @param book 書籍データ
 * @param options オプション（書影取得用のQueue等）
 * @returns 登録した書籍データ
 */
export async function createBook(
  dbInstance: D1Database,
  book: BookDetailWithoutId,
  options?: CreateBookOptions,
): Promise<BookDetail> {
  const db = getDB(dbInstance);
  const bookId = uuidv7();
  const { authors, publishers, ...bookValues } = book;

  const insertBookQuery = db
    .insert(dbSchema.books)
    .values({ ...bookValues, id: bookId })
    .returning();
  const relationQueries = buildInsertAuthorsAndPublishersQueries(db, bookId, authors, publishers);

  let insertedBook: BookDetail;
  try {
    const [[created]] = await db.batch([insertBookQuery, ...relationQueries]);
    insertedBook = created;
  } catch (error) {
    if (book.ndlBibId && isUniqueConstraintError(error, "books.ndlBibId")) {
      const existing = await findExistingBookByNdlBibId(db, book.ndlBibId);
      if (existing) {
        return existing;
      }
    }
    const summary = logDbError("createBook", error);
    throw new Error(summary);
  }

  // 書影取得用のQueueにジョブを追加（ISBNがある場合のみ）
  if (options?.thumbnailQueue && insertedBook.isbn) {
    await options.thumbnailQueue.send({
      bookId: insertedBook.id,
      isbn: insertedBook.isbn,
    });
  }

  return insertedBook;
}

/**
 * 新規書籍データ・著者・出版社・初回の読書ステータスを1回のdb.batch()で原子的に登録
 * @param dbInstance D1のインスタンス
 * @param book 書籍データ
 * @param userId ユーザーID
 * @param status 初回の読書ステータス（"none"以外）
 * @param options オプション（書影取得用のQueue等）
 * @returns 登録した書籍データと読書ステータス
 */
export async function createBookWithReadingStatus(
  dbInstance: D1Database,
  book: BookDetailWithoutId,
  userId: string,
  status: Exclude<ReadingStatus, "none">,
  options?: CreateBookOptions,
): Promise<{ book: BookDetail; readingStatus: ReadingStatus }> {
  const db = getDB(dbInstance);
  const bookId = uuidv7();
  const { authors, publishers, ...bookValues } = book;

  const insertBookQuery = db
    .insert(dbSchema.books)
    .values({ ...bookValues, id: bookId })
    .returning();
  const relationQueries = buildInsertAuthorsAndPublishersQueries(db, bookId, authors, publishers);
  const upsertStatusQuery = db
    .insert(dbSchema.readingStatuses)
    .values({ userId, bookId, status })
    .onConflictDoUpdate({
      target: [dbSchema.readingStatuses.userId, dbSchema.readingStatuses.bookId],
      set: { status },
    })
    .returning();

  let insertedBook: BookDetail;
  let insertedStatus: ReadingStatus;
  try {
    const batchResults = await db.batch([insertBookQuery, ...relationQueries, upsertStatusQuery]);
    insertedBook = (batchResults[0] as BookDetail[])[0];
    const statusRows = batchResults[batchResults.length - 1] as { status: ReadingStatus }[];
    insertedStatus = statusRows[0].status;
  } catch (error) {
    if (book.ndlBibId && isUniqueConstraintError(error, "books.ndlBibId")) {
      try {
        const existing = await findExistingBookByNdlBibId(db, book.ndlBibId);
        if (existing) {
          const recoveredStatus = await db
            .insert(dbSchema.readingStatuses)
            .values({ userId, bookId: existing.id, status })
            .onConflictDoUpdate({
              target: [dbSchema.readingStatuses.userId, dbSchema.readingStatuses.bookId],
              set: { status },
            })
            .returning()
            .get();
          return { book: existing, readingStatus: recoveredStatus.status };
        }
      } catch (recoveryError) {
        const summary = logDbError("createBookWithReadingStatus", recoveryError);
        throw new Error(summary);
      }
    }
    const summary = logDbError("createBookWithReadingStatus", error);
    throw new Error(summary);
  }

  // 書影取得用のQueueにジョブを追加（ISBNがある場合のみ）
  if (options?.thumbnailQueue && insertedBook.isbn) {
    await options.thumbnailQueue.send({
      bookId: insertedBook.id,
      isbn: insertedBook.isbn,
    });
  }

  return { book: insertedBook, readingStatus: insertedStatus };
}

/**
 * 更新確認のカウントを加算
 * @param dbInstance D1のインスタンス
 * @param bookIds 書籍IDの配列
 */
export async function incrementBooksUpdateCheckCount(dbInstance: D1Database, bookIds: string[]): Promise<void> {
  if (bookIds.length === 0) {
    return;
  }

  const db = getDB(dbInstance);

  try {
    if (bookIds.length <= MAX_D1_SQL_VARIABLES) {
      await db
        .update(dbSchema.books)
        .set({
          updateCheckCount: sql`${dbSchema.books.updateCheckCount} + 1`,
        })
        .where(inArray(dbSchema.books.id, bookIds))
        .execute();
      return;
    }

    const updateQueries: BatchItem<"sqlite">[] = [];
    for (let i = 0; i < bookIds.length; i += MAX_D1_SQL_VARIABLES) {
      const chunk = bookIds.slice(i, i + MAX_D1_SQL_VARIABLES);
      updateQueries.push(
        db
          .update(dbSchema.books)
          .set({
            updateCheckCount: sql`${dbSchema.books.updateCheckCount} + 1`,
          })
          .where(inArray(dbSchema.books.id, chunk)),
      );
    }

    const [firstQuery, ...restQueries] = updateQueries;
    if (firstQuery) {
      await db.batch([firstQuery, ...restQueries]);
    }
  } catch (error) {
    const summary = logDbError("incrementBooksUpdateCheckCount", error);
    throw new Error(summary);
  }
}

/**
 * NDL書誌IDのない書籍データを更新
 * @param dbInstance D1のインスタンス
 * @param isbn ISBN
 * @param book 書籍データ
 * @param bookId 書籍ID（既知の場合は主キーで対象を特定する）
 */
export async function updateBooksMissingNdlBibId(
  dbInstance: D1Database,
  isbn: string,
  book: BookDetailWithoutId,
  bookId?: BookDetail["id"],
): Promise<void> {
  const db = getDB(dbInstance);
  const { authors, publishers, ...bookValues } = book;
  const uniqueAuthors = authors ? [...new Set(authors)] : [];
  const uniquePublishers = publishers ? [...new Set(publishers)] : [];

  try {
    const targetCondition = bookId
      ? and(eq(dbSchema.books.id, bookId), isNull(dbSchema.books.ndlBibId), eq(dbSchema.books.isbn, isbn))
      : and(isNull(dbSchema.books.ndlBibId), eq(dbSchema.books.isbn, isbn));

    const target = await db.select({ id: dbSchema.books.id }).from(dbSchema.books).where(targetCondition).get();

    if (!target) {
      return;
    }

    const updateBookQuery = db
      .update(dbSchema.books)
      .set(bookValues)
      .where(and(eq(dbSchema.books.id, target.id), isNull(dbSchema.books.ndlBibId)));

    const relationQueries: BatchItem<"sqlite">[] = [];

    // 取得結果に著者情報がある場合のみ、既存の紐付けを置き換える（無い場合は既存情報を保持する）
    if (uniqueAuthors.length > 0) {
      relationQueries.push(
        db.delete(dbSchema.bookAuthors).where(eq(dbSchema.bookAuthors.bookId, target.id)),
        ...buildInsertAuthorsQueries(db, target.id, uniqueAuthors),
      );
    }

    // 取得結果に出版社情報がある場合のみ、既存の紐付けを置き換える（無い場合は既存情報を保持する）
    if (uniquePublishers.length > 0) {
      relationQueries.push(
        db.delete(dbSchema.bookPublishers).where(eq(dbSchema.bookPublishers.bookId, target.id)),
        ...buildInsertPublishersQueries(db, target.id, uniquePublishers),
      );
    }

    await db.batch([updateBookQuery, ...relationQueries]);
  } catch (error) {
    const summary = logDbError("updateBooksMissingNdlBibId", error);
    throw new Error(summary);
  }
}

/**
 * 新刊っぽい書籍データのIDを取得
 * @param dbInstance D1のインスタンス
 * @returns 書籍IDの配列
 */
export async function getBooksPossiblyNewReleases(dbInstance: D1Database): Promise<Pick<BookDetail, "id">[]> {
  const db = getDB(dbInstance);

  try {
    return await db
      .select({ id: dbSchema.books.id })
      .from(dbSchema.books)
      .where(
        // NDL書誌IDがない && ISBNがある && データの更新確認がしきい値未満のものを新刊とみなす
        and(
          isNull(dbSchema.books.ndlBibId),
          isNotNull(dbSchema.books.isbn),
          lt(dbSchema.books.updateCheckCount, MAX_UPDATE_CHECK_COUNT),
        ),
      )
      .all();
  } catch (error) {
    const summary = logDbError("getBooksPossiblyNewReleases", error);
    throw new Error(summary);
  }
}

async function findExistingBookByNdlBibId(db: DBInstance, ndlBibId: string): Promise<BookDetail | undefined> {
  return db.select().from(dbSchema.books).where(eq(dbSchema.books.ndlBibId, ndlBibId)).get();
}

function buildInsertAuthorsQueries(db: DBInstance, bookId: string, authors: string[] = []): BatchItem<"sqlite">[] {
  const queries: BatchItem<"sqlite">[] = [];

  for (let i = 0; i < authors.length; i += RELATION_INSERT_BATCH_SIZE) {
    const names = authors.slice(i, i + RELATION_INSERT_BATCH_SIZE);
    queries.push(
      db
        .insert(dbSchema.authors)
        .values(names.map((name) => ({ name })))
        .onConflictDoNothing({ target: dbSchema.authors.name }),
      db.insert(dbSchema.bookAuthors).values(
        names.map((name) => ({
          bookId,
          // 既存の著者も同じINSERT内で解決し、ID取得の往復を省く
          authorId: sql`(${db.select({ id: dbSchema.authors.id }).from(dbSchema.authors).where(eq(dbSchema.authors.name, name))})`,
        })),
      ),
    );
  }

  return queries;
}

function buildInsertPublishersQueries(
  db: DBInstance,
  bookId: string,
  publishers: string[] = [],
): BatchItem<"sqlite">[] {
  const queries: BatchItem<"sqlite">[] = [];

  for (let i = 0; i < publishers.length; i += RELATION_INSERT_BATCH_SIZE) {
    const names = publishers.slice(i, i + RELATION_INSERT_BATCH_SIZE);
    queries.push(
      db
        .insert(dbSchema.publishers)
        .values(names.map((name) => ({ name })))
        .onConflictDoNothing({ target: dbSchema.publishers.name }),
      db.insert(dbSchema.bookPublishers).values(
        names.map((name) => ({
          bookId,
          publisherId: sql`(${db.select({ id: dbSchema.publishers.id }).from(dbSchema.publishers).where(eq(dbSchema.publishers.name, name))})`,
        })),
      ),
    );
  }

  return queries;
}

function buildInsertAuthorsAndPublishersQueries(
  db: DBInstance,
  bookId: string,
  authors: string[] = [],
  publishers: string[] = [],
): BatchItem<"sqlite">[] {
  return [...buildInsertAuthorsQueries(db, bookId, authors), ...buildInsertPublishersQueries(db, bookId, publishers)];
}
