"use server";

import { getCloudflareContext } from "@opennextjs/cloudflare";
import { headers } from "next/headers";
import { createBookWithReadingStatus, fetchBook } from "@/db/queries/book";
import { upsertReadingStatus } from "@/db/queries/status";
import { getAuth } from "@/lib/auth";
import { findBookByIsbn, searchBooksFromNDL } from "@/lib/ndl";
import type { BookDetailWithoutId, BookIdentifiers, BookType } from "@/types/book";
import type { ReadingStatus } from "@/types/readingStatus";

type UpdateReadingStatusResult = {
  book?: BookType;
  error?: string;
};

/**
 * 読書ステータスを更新
 * @param bookIdentifiers 書籍識別子
 * @param status 読書ステータス
 * @returns 更新結果
 */
export async function updateReadingStatus(
  bookIdentifiers: BookIdentifiers,
  status: ReadingStatus,
): Promise<UpdateReadingStatusResult> {
  const { env } = getCloudflareContext();
  const auth = getAuth(env.DB);

  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session?.user?.id) {
    return {
      error: "この操作にはログインが必要です",
    };
  }

  // DBに登録されているか確認
  let bookDetail = await fetchBook(env.DB, bookIdentifiers);

  // DBに無い場合、外部（NDL）から書誌データを取得する
  if (!bookDetail) {
    let book: BookDetailWithoutId | undefined;

    if (bookIdentifiers.isbn) {
      // ISBNで検索
      book = await findBookByIsbn(bookIdentifiers.isbn);
    } else if (bookIdentifiers.ndlBibId) {
      // NDL書誌ID
      const results = await searchBooksFromNDL({
        limit: 1,
        params: {
          any: bookIdentifiers.ndlBibId,
        },
      });
      book = results?.books.at(0);
    } else {
      // どちらも無い場合はエラー
      return {
        error: "この書籍は未対応のため登録できません",
      };
    }

    // データが無いもしくは書籍識別子が一致しない場合はエラー
    if (!book || (bookIdentifiers.ndlBibId && book.ndlBibId !== bookIdentifiers.ndlBibId)) {
      return {
        error: "対象の書籍データを取得できませんでした",
      };
    }

    // ISBNのみで検索された場合、取得したNDL書誌IDで既にDB登録済みか再確認する
    if (!bookIdentifiers.ndlBibId && book.ndlBibId) {
      bookDetail = await fetchBook(env.DB, { ndlBibId: book.ndlBibId });
    }

    if (!bookDetail) {
      // 未登録の書籍に対する登録解除（"none"）ではbooksに新しい行を作らずそのまま返す
      if (status === "none") {
        return {
          book: {
            detail: book,
            readingStatus: "none",
          },
        };
      }

      // 初回登録は書籍・著者・出版社・読書ステータスを1回のdb.batch()で原子的に書き込む
      const created = await createBookWithReadingStatus(env.DB, book, session.user.id, status, {
        thumbnailQueue: env.THUMBNAIL_QUEUE,
      });

      return {
        book: {
          detail: created.book,
          readingStatus: created.readingStatus,
        },
      };
    }
  }

  // 既存書籍の読書ステータス変更（"none"時はDELETE）をDBに反映
  const resultReadingStatus = await upsertReadingStatus(env.DB, session.user.id, bookDetail.id, status);

  return {
    book: {
      detail: bookDetail,
      readingStatus: resultReadingStatus,
    },
  };
}
