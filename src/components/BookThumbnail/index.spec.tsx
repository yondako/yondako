import { beforeAll, describe, expect, mock, test } from "bun:test";
import { render } from "@testing-library/react";

mock.module("@/assets/images/noimage.webp", () => ({
  default: {
    src: "/images/noimage.webp",
    width: 64,
    height: 91,
  },
}));

let BookThumbnail: typeof import("./index").default;

beforeAll(async () => {
  ({ default: BookThumbnail } = await import("./index"));
});

describe("BookThumbnail", () => {
  test("外部書影URLがある場合はreferrerPolicy=no-referrer付きのimgを描画する", () => {
    const url = "https://thumbnail.image.rakuten.co.jp/@0_mall/book/cabinet/2470/9784798142470.jpg";
    const { container } = render(<BookThumbnail thumbnailUrl={url} />);
    const img = container.querySelector("img");

    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBe(url);
    expect(img?.getAttribute("referrerpolicy")).toBe("no-referrer");
  });

  test("書影URLがない場合はプレースホルダー画像を描画する", () => {
    window.location.href = "https://yondako.example.test/";
    const { container } = render(<BookThumbnail thumbnailUrl={null} />);
    const img = container.querySelector("img");

    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).not.toContain("rakuten.co.jp");
  });
});
