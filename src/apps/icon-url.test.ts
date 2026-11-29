// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest"
import { deriveIconUrls } from "./icon-url"

describe("deriveIconUrls", () => {
  it("derives stable icon paths from the app url", () => {
    expect(deriveIconUrls("https://example.com/app")).toEqual([
      "https://example.com/icon.svg",
      "https://example.com/icon.png",
      "https://example.com/favicon.ico",
      "https://example.com/apple-touch-icon.png",
    ])
  })

  it("prepends an explicit iconUrl override", () => {
    expect(
      deriveIconUrls("https://example.com/app", "https://cdn.example.com/icon.png")
    ).toEqual([
      "https://cdn.example.com/icon.png",
      "https://example.com/icon.svg",
      "https://example.com/icon.png",
      "https://example.com/favicon.ico",
      "https://example.com/apple-touch-icon.png",
    ])
  })

  it("returns only the explicit icon url when appUrl is invalid", () => {
    expect(deriveIconUrls("not a url", "https://cdn.example.com/icon.png")).toEqual([
      "https://cdn.example.com/icon.png",
    ])
  })

  it("keeps an explicit icon first, deduplicates it, and resolves fallbacks at the app origin", () => {
    expect(deriveIconUrls("https://app.example/workspace/home", "  https://app.example/favicon.ico  ")).toEqual([
      "https://app.example/favicon.ico",
      "https://app.example/icon.svg",
      "https://app.example/icon.png",
      "https://app.example/apple-touch-icon.png",
    ])
  })

  it("retains a valid explicit icon when the app address cannot be resolved", () => {
    expect(deriveIconUrls("not-an-app-url", "  https://icons.example/app.png  ")).toEqual([
      "https://icons.example/app.png",
    ])
    expect(deriveIconUrls(null, "   ")).toEqual([])
  })
})
