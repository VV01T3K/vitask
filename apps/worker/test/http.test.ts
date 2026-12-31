import { describe, expect, it } from "bun:test";

import { originAllowed, withBodyUpTo, withSecurityHeaders } from "../src/http.ts";

describe("origin check", () => {
  const post = (origin?: string, site?: string) =>
    new Request("https://app.test/api/tasks", {
      method: "POST",
      headers: {
        ...(origin ? { Origin: origin } : {}),
        ...(site ? { "Sec-Fetch-Site": site } : {}),
      },
    });

  it("allows same origin, configured origins and non-browser clients", () => {
    expect(originAllowed(post("https://app.test"), ["https://app.test"])).toBe(true);
    expect(
      originAllowed(post("http://localhost:5173"), ["http://localhost:5173", "https://x.test"]),
    ).toBe(true);
    expect(originAllowed(post(), [])).toBe(true);
  });

  it("refuses foreign origins", () => {
    expect(originAllowed(post("https://evil.test"), [])).toBe(false);
    // The address a request came in on is not one the app was configured with.
    expect(originAllowed(post("https://app.test"), ["https://app.example"])).toBe(false);
    expect(originAllowed(post("https://evil.test"), ["https://app.example"])).toBe(false);
    expect(originAllowed(post(undefined, "cross-site"), [])).toBe(false);
  });
});

describe("a limited body", () => {
  const post = (body?: BodyInit) =>
    new Request("https://app.test/x", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });

  it("passes on what is short enough, headers included", async () => {
    const passed = await withBodyUpTo(5, post("12345"));
    expect(await passed?.text()).toBe("12345");
    expect(passed?.headers.get("Content-Type")).toBe("application/json");
    expect((await withBodyUpTo(5, post()))?.method).toBe("POST");
  });

  it("refuses more, also without an announced length", async () => {
    expect(await withBodyUpTo(5, post("123456"))).toBeUndefined();
    const parts = new Blob(["123", "456"]).stream();
    expect(await withBodyUpTo(5, post(parts))).toBeUndefined();
  });
});

describe("security headers", () => {
  it("keeps answers out of caches and frames", () => {
    const { headers } = withSecurityHeaders(Response.json({}), "https://app.test");
    expect(headers.get("Cache-Control")).toBe("private, no-store");
    expect(headers.get("X-Frame-Options")).toBe("DENY");
    expect(headers.get("Content-Security-Policy")).toBe("frame-ancestors 'none'");
    expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(headers.get("Strict-Transport-Security")).toBe("max-age=31536000");
  });

  it("leaves what the answer sets itself, also several cookies", () => {
    const answer = new Response(null, {
      status: 204,
      headers: [
        ["Cache-Control", "public, max-age=3600"],
        ["Set-Cookie", "a=1"],
        ["Set-Cookie", "b=2"],
      ],
    });
    const { status, headers } = withSecurityHeaders(answer, "https://app.test");
    expect(status).toBe(204);
    expect(headers.get("Cache-Control")).toBe("public, max-age=3600");
    expect(headers.getSetCookie()).toEqual(["a=1", "b=2"]);
  });

  it("asks for HTTPS only where the app has it to itself", () => {
    for (const url of ["http://app.test", "https://localhost:8443", ""])
      expect(
        withSecurityHeaders(Response.json({}), url).headers.has("Strict-Transport-Security"),
      ).toBe(false);
  });
});
