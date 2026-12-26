import type { Preview } from "@storybook/nextjs";
// biome-ignore lint/correctness/noUnusedImports: JSX変換にReactのインポートが必要
import React from "react";
import { SWRConfig } from "swr";
import { site } from "../src/constants/site";
import { DeviceProvider } from "../src/contexts/DeviceContext";
import { LibraryRevalidationProvider } from "../src/contexts/LibraryRevalidationContext";
import { ModalStateProvider } from "../src/contexts/ModalStateContext";
import { lastNewsCheckedKey } from "../src/hooks/useCheckLatestNews";
import { LINESeedJP } from "../src/lib/font";
import "../src/app/globals.css";

// 未読バッジの表示を毎回一定（印あり）にするための過去の固定タイムスタンプ（2026-09-19T15:00:00Z）
const fixedLatestNewsTimestamp = 1789830000000;
const latestNewsEndpoint = new URL("/api/news/latest-timestamp.json", site.infoUrl).toString();
const originalFetch = typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : undefined;

if (originalFetch) {
  // SideNavi / MobileBottomNavi が外部APIへ通信しないよう固定値を返す
  globalThis.fetch = async (input, init) => {
    const requestUrl = input instanceof Request ? input.url : input.toString();

    if (requestUrl === latestNewsEndpoint) {
      return new Response(JSON.stringify({ timestamp: fixedLatestNewsTimestamp }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
        },
      });
    }

    return originalFetch(input, init);
  };
}

const preview: Preview = {
  beforeEach: () => {
    // 未読判定に使う localStorage の状態を毎回同じ（未読）に揃える
    window.localStorage.removeItem(lastNewsCheckedKey);
  },
  parameters: {
    backgrounds: {
      default: "light",
      values: [
        {
          name: "light",
          value: "#FFFAF6",
        },
      ],
    },
  },
  globalTypes: {
    device: {
      description: "Device type",
      defaultValue: "desktop",
      toolbar: {
        title: "Device",
        icon: "browser",
        items: [
          { value: "desktop", title: "Desktop" },
          { value: "mobile", title: "Mobile" },
        ],
        dynamicTitle: true,
      },
    },
  },
  decorators: [
    (Story, context) => {
      const isDesktop = context.globals.device === "desktop";

      return (
        <SWRConfig
          value={{
            fallback: {
              "latest-news-timestamp": fixedLatestNewsTimestamp,
            },
          }}
        >
          <DeviceProvider isDesktop={isDesktop}>
            <ModalStateProvider>
              <LibraryRevalidationProvider>
                <div className={LINESeedJP.className}>
                  <Story />
                  {/* Portal内にフォントを適用するため */}
                  <style>
                    {`
                      body {
                        font-family: ${LINESeedJP.style.fontFamily};
                      }
                    `}
                  </style>
                </div>
              </LibraryRevalidationProvider>
            </ModalStateProvider>
          </DeviceProvider>
        </SWRConfig>
      );
    },
  ],
};

export default preview;
