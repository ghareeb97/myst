import { describe, expect, it } from "vitest";
import { counterUrl, displayUrl, parseOrderSearch, studioDay, toLatinDigits, websiteUrl } from "@/lib/counter";

describe("toLatinDigits", () => {
  it("turns Arabic-Indic and Persian digits into 0-9", () => {
    expect(toLatinDigits("٤٨٢")).toBe("482");
    expect(toLatinDigits("۴۸۲")).toBe("482");
    expect(toLatinDigits("٠١٩ MS-AB")).toBe("019 MS-AB");
  });
});

describe("studioDay", () => {
  it("uses the studio's time zone, not UTC", () => {
    // 23:30 UTC on 10 Dec is already 11 Dec in Cairo (UTC+2).
    expect(studioDay(new Date("2026-12-10T23:30:00Z"), "Africa/Cairo")).toBe("2026-12-11");
    expect(studioDay(new Date("2026-12-10T21:30:00Z"), "Africa/Cairo")).toBe("2026-12-10");
  });
});

describe("parseOrderSearch", () => {
  it("reads 3-4 digits as a counter code, in either digit set", () => {
    expect(parseOrderSearch(" 482 ")).toEqual({ kind: "counter", code: "482" });
    expect(parseOrderSearch("٤٨٢")).toEqual({ kind: "counter", code: "482" });
    expect(parseOrderSearch("1043")).toEqual({ kind: "counter", code: "1043" });
  });

  it("treats anything else as text and drops filter-breaking characters", () => {
    expect(parseOrderSearch("MS-AB12")).toEqual({ kind: "text", text: "MS-AB12" });
    expect(parseOrderSearch("0100123")).toEqual({ kind: "text", text: "0100123" });
    expect(parseOrderSearch("mona,(x)*")).toEqual({ kind: "text", text: "monax" });
    expect(parseOrderSearch("منى  علي")).toEqual({ kind: "text", text: "منى علي" });
  });

  it("returns null for an empty search", () => {
    expect(parseOrderSearch("")).toBeNull();
    expect(parseOrderSearch(undefined)).toBeNull();
    expect(parseOrderSearch(" ,() ")).toBeNull();
  });
});

describe("websiteUrl", () => {
  it("prefers MYSTUDIO_WEBSITE_URL, then WEBSITE_URL, without a trailing slash", () => {
    expect(websiteUrl({ MYSTUDIO_WEBSITE_URL: "https://mystudioeg.com/", WEBSITE_URL: "https://other.com" })).toBe(
      "https://mystudioeg.com"
    );
    expect(websiteUrl({ WEBSITE_URL: "https://shop.example.com//" })).toBe("https://shop.example.com");
  });

  it("falls back to the local website in development and to null in production", () => {
    expect(websiteUrl({ NODE_ENV: "development" })).toBe("http://localhost:3000");
    expect(websiteUrl({ NODE_ENV: "production" })).toBeNull();
    expect(websiteUrl({ NODE_ENV: "production", WEBSITE_URL: "not a url" })).toBeNull();
  });
});

describe("counter URLs", () => {
  it("points at the walk-in page and prints it without the scheme", () => {
    expect(counterUrl("https://mystudioeg.com")).toBe("https://mystudioeg.com/counter");
    expect(displayUrl("https://www.mystudioeg.com/counter")).toBe("mystudioeg.com/counter");
    expect(displayUrl("http://localhost:3091/counter")).toBe("localhost:3091/counter");
  });
});
