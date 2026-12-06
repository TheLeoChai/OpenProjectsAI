import net from "node:net";
import type http from "node:http";
import type { SessionDb } from "../session-db.js";
import type { SessionClient } from "../session-client.js";

/** What the daemon hands an extension when it builds it. */
export interface ExtensionContext {
  db: SessionDb;
  /** A client of the daemon's own loopback API (built lazily: the port may be 0 until `start`). */
  client: () => SessionClient;
  stateDir: string;
}

/**
 * A module the daemon mounts in front of its own routes. It sees every request before the
 * daemon's bearer check, claims the paths it owns (returning true) and leaves the rest alone.
 * `daemonAuthorized` says the request carried the daemon's own token.
 */
export interface DaemonExtension {
  /** Release watchers and anything else held open; called when the daemon stops. */
  stop?(): void;
  handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL, daemonAuthorized: boolean): Promise<boolean>;
}

export type DaemonExtensionFactory = (ctx: ExtensionContext) => DaemonExtension;

export class BodyTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`request body larger than ${limit} bytes`);
  }
}

/** The raw bytes of a request body, capped. The cap is enforced while reading, not after. */
export function readRawBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let failed = false;
    req.on("data", (d: Buffer) => {
      if (failed) return;
      total += d.length;
      if (total > limit) {
        failed = true;
        reject(new BodyTooLargeError(limit));
        return;
      }
      chunks.push(d);
    });
    req.on("end", () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
    req.on("error", (e) => {
      if (!failed) reject(e);
    });
  });
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

/**
 * The address a request is throttled and audited under: Cloudflare's CF-Connecting-IP when the request came
 * through the tunnel, else the socket's. An IPv6 address is reduced to its /64, because one subscriber owns a
 * whole /64 and rotating inside it must not buy a fresh budget. Anything that is not an IP address is
 * ignored, so a made-up header value cannot create an unbounded number of keys. The global failure limit in
 * mcp-http.ts is the backstop for a client that rotates addresses outright.
 */
export function clientKey(req: http.IncomingMessage): string {
  const cf = req.headers["cf-connecting-ip"];
  const forwarded = (Array.isArray(cf) ? cf[0] : cf)?.trim();
  const raw = forwarded && net.isIP(forwarded) ? forwarded : req.socket.remoteAddress || "unknown";
  // An IPv4-mapped IPv6 address (::ffff:1.2.3.4) is that IPv4 address, not a member of one shared /64.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(raw);
  const candidate = mapped ? mapped[1] : raw;
  return net.isIPv6(candidate) ? ipv6Prefix64(candidate) : candidate;
}

function ipv6Prefix64(addr: string): string {
  const zone = addr.split("%")[0];
  const [head, tail = ""] = zone.split("::");
  const groups = head ? head.split(":") : [];
  const rest = tail ? tail.split(":") : [];
  const full = zone.includes("::") ? [...groups, ...Array(Math.max(0, 8 - groups.length - rest.length)).fill("0"), ...rest] : groups;
  return full.slice(0, 4).map((g) => parseInt(g || "0", 16).toString(16)).join(":") + "::/64";
}

/** A request that came through Cloudflare carries headers Cloudflare always adds and a client cannot remove. */
export function viaTunnel(req: http.IncomingMessage): boolean {
  return Boolean(req.headers["cf-ray"] || req.headers["cf-connecting-ip"] || req.headers["cf-visitor"]);
}
