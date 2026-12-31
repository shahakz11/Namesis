// @vitest-environment node
import type { IncomingHttpHeaders } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_TRUSTED_PROXY_HOPS,
  extractClientIp,
  extractClientIpFromHeaders,
  getTrustedProxyHops,
  normalizeClientIp,
} from "./clientIp";

describe("server/clientIp", () => {
  const originalTrustedProxyHops = process.env["TRUSTED_PROXY_HOPS"];

  afterEach(() => {
    if (originalTrustedProxyHops === undefined) {
      delete process.env["TRUSTED_PROXY_HOPS"];
    } else {
      process.env["TRUSTED_PROXY_HOPS"] = originalTrustedProxyHops;
    }
  });

  describe("normalizeClientIp", () => {
    it("accepts and canonicalizes valid IPv4, IPv6, bracketed IPv6, and IPv4-mapped IPv6 addresses", () => {
      expect(normalizeClientIp("198.51.100.42")).toBe("198.51.100.42");
      expect(normalizeClientIp("  203.0.113.10  ")).toBe("203.0.113.10");
      expect(normalizeClientIp("203.0.113.10:54321")).toBe("203.0.113.10");
      expect(normalizeClientIp("2001:DB8::1")).toBe("2001:db8::1");
      expect(normalizeClientIp("::1")).toBe("::1");
      expect(normalizeClientIp("[2001:DB8::ABCD]:443")).toBe("2001:db8::abcd");
      expect(normalizeClientIp("fe80::1%eth0")).toBe("fe80::1");
      expect(normalizeClientIp("::ffff:127.0.0.1")).toBe("127.0.0.1");
      expect(normalizeClientIp("::FFFF:203.0.113.10")).toBe("203.0.113.10");
    });

    it("rejects empty, malformed, or non-IP strings", () => {
      expect(normalizeClientIp(null)).toBeNull();
      expect(normalizeClientIp(undefined)).toBeNull();
      expect(normalizeClientIp("")).toBeNull();
      expect(normalizeClientIp("   ")).toBeNull();
      expect(normalizeClientIp("not-an-ip")).toBeNull();
      expect(normalizeClientIp("999.999.999.999")).toBeNull();
      expect(normalizeClientIp("198.51.100.1/24")).toBeNull();
      expect(normalizeClientIp("unknown")).toBeNull();
    });
  });

  describe("getTrustedProxyHops", () => {
    it("defaults to DEFAULT_TRUSTED_PROXY_HOPS (1) when unset or invalid", () => {
      delete process.env["TRUSTED_PROXY_HOPS"];
      expect(getTrustedProxyHops()).toBe(DEFAULT_TRUSTED_PROXY_HOPS);
      expect(getTrustedProxyHops("")).toBe(1);
      expect(getTrustedProxyHops("-1")).toBe(1);
      expect(getTrustedProxyHops("abc")).toBe(1);
      expect(getTrustedProxyHops("1.5")).toBe(1);
    });

    it("parses valid non-negative integer hop counts", () => {
      expect(getTrustedProxyHops("0")).toBe(0);
      expect(getTrustedProxyHops("1")).toBe(1);
      expect(getTrustedProxyHops("2")).toBe(2);
      process.env["TRUSTED_PROXY_HOPS"] = "3";
      expect(getTrustedProxyHops()).toBe(3);
    });
  });

  describe("extractClientIp", () => {
    it("extracts the right-most X-Forwarded-For IP by default (1 trusted proxy hop)", () => {
      const req = new Request("http://localhost:8080/api/room", {
        headers: {
          "x-forwarded-for": "192.0.2.5, 198.51.100.9, 203.0.113.10",
        },
      });
      expect(extractClientIp(req, { ip: "::ffff:127.0.0.1" })).toBe("203.0.113.10");
    });

    it("supports multi-hop trusted proxy configurations", () => {
      const req = new Request("http://localhost:8080/api/room", {
        headers: {
          "x-forwarded-for": "192.0.2.1, 203.0.113.10, 10.0.0.5",
        },
      });
      expect(extractClientIp(req, { ip: "127.0.0.1" }, { trustedProxyHops: 2 })).toBe(
        "203.0.113.10",
      );
      // Clamps to index 0 if fewer hops than trustedProxyHops are present
      expect(extractClientIp(req, { ip: "127.0.0.1" }, { trustedProxyHops: 5 })).toBe("192.0.2.1");
    });

    it("ignores X-Forwarded-For when trustedProxyHops is 0 and uses context.ip", () => {
      const req = new Request("http://localhost:8080/api/room", {
        headers: {
          "x-forwarded-for": "198.51.100.77",
        },
      });
      expect(extractClientIp(req, { ip: "::ffff:127.0.0.1" }, { trustedProxyHops: 0 })).toBe(
        "127.0.0.1",
      );
    });

    it("ignores untrusted x-nf-client-connection-ip headers", () => {
      const reqWithXff = new Request("http://localhost:8080/api/room", {
        headers: {
          "x-forwarded-for": "203.0.113.10",
          "x-nf-client-connection-ip": "198.51.100.99",
        },
      });
      expect(extractClientIp(reqWithXff)).toBe("203.0.113.10");

      const reqWithoutXff = new Request("http://localhost:8080/api/room", {
        headers: {
          "x-nf-client-connection-ip": "198.51.100.99",
        },
      });
      expect(extractClientIp(reqWithoutXff, { ip: "::ffff:127.0.0.1" })).toBe("127.0.0.1");
      expect(extractClientIp(reqWithoutXff)).toBe("unknown");
    });

    it("falls back to context.ip when X-Forwarded-For is absent or invalid at the trusted hop", () => {
      const directReq = new Request("http://localhost:8080/api/room");
      expect(extractClientIp(directReq, { ip: "::ffff:127.0.0.1" })).toBe("127.0.0.1");
      expect(extractClientIp(directReq, { ip: "2001:DB8::1" })).toBe("2001:db8::1");
      expect(extractClientIp(directReq)).toBe("unknown");

      const invalidRightMostReq = new Request("http://localhost:8080/api/room", {
        headers: {
          "x-forwarded-for": "198.51.100.1, not-an-ip",
        },
      });
      expect(extractClientIp(invalidRightMostReq, { ip: "127.0.0.1" })).toBe("127.0.0.1");
    });

    it("reads x-forwarded-for directly from Node IncomingHttpHeaders via extractClientIp and extractClientIpFromHeaders", () => {
      const headers: IncomingHttpHeaders = {
        "x-forwarded-for": "192.0.2.5, 198.51.100.9, 203.0.113.10",
      };
      expect(extractClientIp(headers, { ip: "::ffff:127.0.0.1" })).toBe("203.0.113.10");
      expect(extractClientIpFromHeaders(headers, { ip: "::ffff:127.0.0.1" })).toBe("203.0.113.10");
      expect(extractClientIp(headers, { ip: "127.0.0.1" }, { trustedProxyHops: 2 })).toBe(
        "198.51.100.9",
      );
      expect(
        extractClientIpFromHeaders(headers, { ip: "127.0.0.1" }, { trustedProxyHops: 0 }),
      ).toBe("127.0.0.1");

      const arrayHeaders: IncomingHttpHeaders = {
        "x-forwarded-for": ["192.0.2.1", "203.0.113.42"],
      };
      expect(extractClientIp(arrayHeaders)).toBe("203.0.113.42");
      expect(extractClientIpFromHeaders(arrayHeaders, undefined, { trustedProxyHops: 2 })).toBe(
        "192.0.2.1",
      );

      expect(extractClientIp({}, { ip: "::ffff:127.0.0.1" })).toBe("127.0.0.1");
      expect(extractClientIpFromHeaders({})).toBe("unknown");
    });
  });
});
