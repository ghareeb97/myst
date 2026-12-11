import { describe, expect, it, vi } from "vitest";
import {
  clientIp,
  clientKey,
  handleSign,
  parseSignRequest,
  rateLimitSubject,
  websiteOrigin,
  type SignDeps,
} from "./sign";

const PATH = "pending/0b1c2d3e-4f50-4617-8899-aabbccddeeff/p1a2b3c_photo.jpg";
const body = (over: Record<string, unknown> = {}) => ({ path: PATH, size: 2_000_000, type: "image/jpeg", ...over });

function deps(grant: unknown, sign: { data: { token: string } | null; error: { message: string } | null } = {
  data: { token: "tok" },
  error: null,
}) {
  return {
    grant: vi.fn(async () => (grant instanceof Error ? { data: null, error: { message: grant.message } } : { data: grant, error: null })),
    sign: vi.fn(async () => sign),
  } satisfies SignDeps;
}

describe("parseSignRequest", () => {
  it("accepts a photo for a pending folder", () => {
    expect(parseSignRequest(body())).toEqual({ path: PATH, size: 2_000_000, type: "image/jpeg" });
    expect(parseSignRequest(body({ type: "image/heic" }))).not.toBeNull();
  });

  it("refuses other paths, sizes and types", () => {
    expect(parseSignRequest(null)).toBeNull();
    expect(parseSignRequest("x")).toBeNull();
    expect(parseSignRequest(body({ path: "orders/0b1c2d3e-4f50-4617-8899-aabbccddeeff/a.jpg" }))).toBeNull();
    expect(parseSignRequest(body({ path: "pending/not-a-uuid/a.jpg" }))).toBeNull();
    expect(parseSignRequest(body({ path: "pending/0b1c2d3e-4f50-4617-8899-aabbccddeeff/a/b.jpg" }))).toBeNull();
    expect(parseSignRequest(body({ path: `pending/0b1c2d3e-4f50-4617-8899-aabbccddeeff/${"a".repeat(300)}` }))).toBeNull();
    expect(parseSignRequest(body({ size: 0 }))).toBeNull();
    expect(parseSignRequest(body({ size: 1.5 }))).toBeNull();
    expect(parseSignRequest(body({ size: "100" }))).toBeNull();
    expect(parseSignRequest(body({ size: 31_457_281 }))).toBeNull();
    expect(parseSignRequest(body({ size: 31_457_280 }))).not.toBeNull();
    expect(parseSignRequest(body({ type: "application/pdf" }))).toBeNull();
  });
});

describe("client key", () => {
  it("reads Vercel's client IP headers in order", () => {
    expect(clientIp(new Headers({ "x-vercel-forwarded-for": "1.2.3.4", "x-forwarded-for": "9.9.9.9" }))).toBe("1.2.3.4");
    expect(clientIp(new Headers({ "x-real-ip": "5.6.7.8" }))).toBe("5.6.7.8");
    expect(clientIp(new Headers({ "x-forwarded-for": "5.6.7.8, 10.0.0.1" }))).toBe("5.6.7.8");
    expect(clientIp(new Headers())).toBe("unknown");
  });

  it("treats one IPv6 /64 as one client", () => {
    expect(rateLimitSubject("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(rateLimitSubject("2001:0db8:0001:0002:ffff:1:2:3")).toBe("2001:db8:1:2::/64");
    expect(rateLimitSubject("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(rateLimitSubject("::1")).toBe("0:0:0:0::/64");
    expect(rateLimitSubject("::ffff:41.33.1.2")).toBe("41.33.1.2");
    expect(rateLimitSubject("41.33.1.2")).toBe("41.33.1.2");
  });

  it("hashes the subject with the secret (no raw IP leaves the route)", () => {
    const k = clientKey("41.33.1.2", "s1");
    expect(k).toMatch(/^[0-9a-f]{64}$/);
    expect(k).not.toContain("41.33");
    expect(clientKey("41.33.1.2", "s1")).toBe(k);
    expect(clientKey("41.33.1.3", "s1")).not.toBe(k);
    expect(clientKey("41.33.1.2", "s2")).not.toBe(k);
    expect(clientKey("2001:db8:1:2::1", "s1")).toBe(clientKey("2001:db8:1:2:ffff::9", "s1"));
  });

  it("takes the allowed origin from WEBSITE_URL", () => {
    expect(websiteOrigin("https://mystudioeg.com/")).toBe("https://mystudioeg.com");
    expect(websiteOrigin("http://localhost:3081")).toBe("http://localhost:3081");
    expect(websiteOrigin(undefined)).toBeNull();
    expect(websiteOrigin("not a url")).toBeNull();
  });
});

describe("handleSign", () => {
  it("signs when the limits allow it", async () => {
    const d = deps({ status: "ok" });
    const out = await handleSign(body(), "c".repeat(64), d);
    expect(out).toEqual({ status: 200, body: { status: "ok", path: PATH, token: "tok" } });
    expect(d.grant).toHaveBeenCalledWith("c".repeat(64), PATH, 2_000_000);
    expect(d.sign).toHaveBeenCalledWith(PATH);
  });

  it("says the file exists without signing (retry after a lost response)", async () => {
    const d = deps({ status: "exists" });
    expect(await handleSign(body(), "k", d)).toEqual({ status: 200, body: { status: "exists" } });
    expect(d.sign).not.toHaveBeenCalled();
  });

  it("treats a sign race on an existing file as exists", async () => {
    const d = deps({ status: "ok" }, { data: null, error: { message: "The resource already exists" } });
    expect(await handleSign(body(), "k", d)).toEqual({ status: 200, body: { status: "exists" } });
  });

  it("answers 429 with the scope and wait when limited, and never signs", async () => {
    const d = deps({ status: "limited", scope: "minute", reason: "client_files_per_minute", retry_after: 12 });
    expect(await handleSign(body(), "k", d)).toEqual({
      status: 429,
      body: { error: "rate_limited", scope: "minute", reason: "client_files_per_minute", retry_after: 12 },
    });
    expect(d.sign).not.toHaveBeenCalled();
  });

  it("refuses a bad request before touching the database", async () => {
    const d = deps({ status: "ok" });
    expect(await handleSign(body({ type: "text/html" }), "k", d)).toEqual({ status: 400, body: { error: "invalid_upload" } });
    expect(d.grant).not.toHaveBeenCalled();
  });

  it("maps database refusals and failures", async () => {
    expect((await handleSign(body(), "k", deps(new Error("invalid_upload")))).status).toBe(400);
    const silence = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await handleSign(body(), "k", deps(new Error("connection refused")))).toEqual({
      status: 503,
      body: { error: "unavailable" },
    });
    expect((await handleSign(body(), "k", deps({ status: "ok" }, { data: null, error: { message: "boom" } }))).status).toBe(503);
    expect((await handleSign(body(), "k", deps({ weird: true }))).status).toBe(503);
    const throwing: SignDeps = { grant: () => Promise.reject(new Error("net")), sign: vi.fn() };
    expect((await handleSign(body(), "k", throwing)).status).toBe(503);
    silence.mockRestore();
  });
});
