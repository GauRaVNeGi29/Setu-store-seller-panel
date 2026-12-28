import { describe, expect, it } from "vitest";
import { clientIp } from "../app/lib/portal/client-ip.server";

const from = (headers: Record<string, string>, env = {}) => clientIp({ headers: new Headers(headers) }, env);

describe("the visitor's network address", () => {
  it("is the one the host's proxy added, not the one the visitor typed", () => {
    expect(from({ "x-forwarded-for": "1.2.3.4, 203.0.113.9" })).toBe("203.0.113.9");
    expect(from({ "x-forwarded-for": "203.0.113.9" })).toBe("203.0.113.9");
  });

  it("skips proxies inside the host's own network", () => {
    expect(from({ "x-forwarded-for": "1.2.3.4, 203.0.113.9, 10.0.3.7, 172.18.0.2, 100.64.0.5, 127.0.0.1" })).toBe("203.0.113.9");
    expect(from({ "x-forwarded-for": "2001:db8::7, fd12:3456::1, ::1" })).toBe("2001:db8::7");
    expect(from({ "x-forwarded-for": "10.0.0.1" })).toBe("10.0.0.1"); // nothing better is known
  });

  it("reads only the header the host fills in, when one is named", () => {
    const env = { CLIENT_IP_HEADER: "Fly-Client-IP" };
    expect(from({ "fly-client-ip": "203.0.113.9", "x-forwarded-for": "1.2.3.4" }, env)).toBe("203.0.113.9");
    expect(from({ "x-forwarded-for": "1.2.3.4" }, env)).toBeNull();
  });

  it("may be unknown, and is never long", () => {
    expect(from({})).toBeNull();
    expect(from({ "x-forwarded-for": "x".repeat(500) })).toHaveLength(64);
  });
});
