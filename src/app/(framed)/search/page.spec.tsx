import { afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { render } from "@testing-library/react";
import type { ReactElement } from "react";
import { createDummyBookDetail } from "@/_mocks/book";
import BookList from "@/components/BookList";
import * as ngWordsQueries from "@/db/queries/ngWords";
import * as statusQueries from "@/db/queries/status";
import * as ndlModule from "@/lib/ndl";

const dummyDb = {} as D1Database;
const requestHeaders = new Headers();
const getSessionMock = mock(
  async (): Promise<{ user: { id: string } } | null> => ({
    user: { id: "search-user-1" },
  }),
);

mock.module("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => ({ env: { DB: dummyDb } }),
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

let SearchPage: typeof import("./page").default;
let SearchResult: typeof import("./_components/SearchResult").SearchResult;
let getAllNgWordsSpy: ReturnType<typeof spyOn<typeof ngWordsQueries, "getAllNgWords">>;
let searchBooksFromNDLSpy: ReturnType<typeof spyOn<typeof ndlModule, "searchBooksFromNDL">>;
let getStatusesByBookIdsSpy: ReturnType<typeof spyOn<typeof statusQueries, "getStatusesByBookIds">>;

beforeAll(async () => {
  ({ default: SearchPage } = await import("./page"));
  ({ SearchResult } = await import("./_components/SearchResult"));
});

beforeEach(() => {
  getSessionMock.mockClear();
  getSessionMock.mockResolvedValue({ user: { id: "search-user-1" } });

  getAllNgWordsSpy = spyOn(ngWordsQueries, "getAllNgWords").mockResolvedValue([]);
  searchBooksFromNDLSpy = spyOn(ndlModule, "searchBooksFromNDL").mockResolvedValue({
    meta: { totalResults: 1 },
    books: [createDummyBookDetail("501")],
  });
  getStatusesByBookIdsSpy = spyOn(statusQueries, "getStatusesByBookIds").mockImplementation(
    async (_db, _userId, books) => books.map((detail) => ({ detail, readingStatus: "want_read" as const })),
  );
});

afterEach(() => {
  getAllNgWordsSpy.mockRestore();
  searchBooksFromNDLSpy.mockRestore();
  getStatusesByBookIdsSpy.mockRestore();
});

function findElementByType(node: unknown, targetType: unknown): ReactElement | undefined {
  if (!node || typeof node !== "object") {
    return undefined;
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElementByType(child, targetType);
      if (found) return found;
    }
    return undefined;
  }
  const el = node as ReactElement<{ children?: unknown }>;
  if (el.type === targetType) {
    return el;
  }
  return findElementByType(el.props?.children, targetType);
}

describe("Search page & SearchResult session deduplication", () => {
  test("検索ページとSearchResultの描画を通じてgetSessionは1回だけ呼ばれ、認証済みuserIdが引き継がれる", async () => {
    const pageTree = await SearchPage({
      searchParams: Promise.resolve({ q: "テスト" }),
    });

    // SearchPage 時点で getSession が1回だけ呼ばれていること
    expect(getSessionMock).toHaveBeenCalledTimes(1);

    // SearchPage が描画するツリー内の SearchResult 要素を取り出してサーバー描画を実行する
    const searchResultElement = findElementByType(pageTree, SearchResult);
    expect(searchResultElement).toBeDefined();

    const resultTree = await SearchResult(searchResultElement?.props as Parameters<typeof SearchResult>[0]);
    const bookListElement = findElementByType(resultTree, BookList);
    expect(bookListElement?.props).toEqual({
      items: [{ detail: createDummyBookDetail("501"), readingStatus: "want_read" }],
    });

    // SearchResult 実行後も getSession の合計呼び出し回数は1回のまま（二重呼び出しなし）
    expect(getSessionMock).toHaveBeenCalledTimes(1);
    expect(getStatusesByBookIdsSpy).toHaveBeenCalledTimes(1);
    expect(getStatusesByBookIdsSpy).toHaveBeenCalledWith(dummyDb, "search-user-1", [createDummyBookDetail("501")]);
  });

  test("未認証時はサインインへリダイレクトし、後続のDB検索を実行しない", async () => {
    getSessionMock.mockResolvedValueOnce(null);

    await expect(
      SearchPage({
        searchParams: Promise.resolve({ q: "テスト" }),
      }),
    ).rejects.toThrow("NEXT_REDIRECT");

    expect(getSessionMock).toHaveBeenCalledTimes(1);
    expect(getAllNgWordsSpy).not.toHaveBeenCalled();
    expect(getStatusesByBookIdsSpy).not.toHaveBeenCalled();
  });

  test("SearchResultへ空のuserIdが渡された場合はDBアクセスを行わずログイン促進を返す", async () => {
    const resultTree = await SearchResult({
      userId: "",
      query: "テスト",
      currentPage: 1,
    });
    const { container } = render(resultTree);

    expect(container.textContent).toContain("ログインが必要です");
    expect(getSessionMock).not.toHaveBeenCalled();
    expect(getAllNgWordsSpy).not.toHaveBeenCalled();
    expect(getStatusesByBookIdsSpy).not.toHaveBeenCalled();
  });
});
