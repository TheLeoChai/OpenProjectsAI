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

/** The caller's address for throttling: Cloudflare's header when the request came through the tunnel, else the socket's. */
export function clientKey(req: http.IncomingMessage): string {
  const cf = req.headers["cf-connecting-ip"];
  const forwarded = Array.isArray(cf) ? cf[0] : cf;
  return forwarded?.trim() || req.socket.remoteAddress || "unknown";
}

/** A request that came through Cloudflare carries headers Cloudflare always adds and a client cannot remove. */
export function viaTunnel(req: http.IncomingMessage): boolean {
  return Boolean(req.headers["cf-ray"] || req.headers["cf-connecting-ip"] || req.headers["cf-visitor"]);
}
