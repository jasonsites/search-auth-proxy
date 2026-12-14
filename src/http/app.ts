import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { pipeline } from "node:stream/promises";

import type { AuthenticationAdapter } from "../auth/adapter.js";

interface ProxyOptions {
  endpoint: URL;
  authenticate: AuthenticationAdapter;
  maxBodyBytes?: number;
  timeoutMs?: number;
  debug?: boolean;
}

const hopByHop = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

function endToEnd(headers: IncomingHttpHeaders) {
  const result = { ...headers };
  for (const name of hopByHop) delete result[name];
  for (const name of headers.connection?.split(",") ?? []) {
    delete result[name.trim().toLowerCase()];
  }
  return result;
}

function requestHeaders(headers: IncomingHttpHeaders, length: number) {
  const result = endToEnd(headers);
  delete result.authorization;
  delete result.host;
  delete result.origin;
  delete result.date;
  if (length || headers["content-length"] || headers["transfer-encoding"]) {
    result["content-length"] = String(length);
  }
  return result;
}

async function readBody(req: IncomingMessage, limit: number) {
  if (Number(req.headers["content-length"]) > limit) return null;
  const chunks: Buffer[] = [];
  let length = 0;
  // Breaking a regular for-await loop destroys the socket before we can send 413.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

function fail(res: ServerResponse, status: number, error: string) {
  if (res.destroyed) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { "content-type": "application/json", connection: "close" });
  res.end(JSON.stringify({ error }));
}

async function forward(
  req: IncomingMessage,
  res: ServerResponse,
  { endpoint, authenticate, maxBodyBytes = 10 * 1024 * 1024, timeoutMs = 60_000 }: ProxyOptions,
) {
  const { method, url: path } = req;
  if (!method || !path?.startsWith("/")) return fail(res, 400, "Invalid request target");

  const body = await readBody(req, maxBodyBytes);
  if (!body) {
    req.resume();
    return fail(res, 413, "Payload too large");
  }
  if (res.destroyed) return;

  const headers = await authenticate({
    endpoint,
    method,
    path,
    body,
    headers: requestHeaders(req.headers, body.length),
  });
  if (res.destroyed) return;
  const send = endpoint.protocol === "https:" ? httpsRequest : httpRequest;
  const client = new AbortController();
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([client.signal, deadline]);
  res.once("close", () => client.abort());

  try {
    const upstream = await new Promise<IncomingMessage>((resolve, reject) => {
      // Never resolve the client target as a URL: it must not change the authority
      // or normalize percent escapes, path segments or repeated query keys.
      const outgoing = send(endpoint, { method, path, headers, signal }, resolve);
      outgoing.once("error", reject);
      outgoing.end(body);
    });
    res.writeHead(upstream.statusCode ?? 502, endToEnd(upstream.headers));
    res.flushHeaders();
    await pipeline(upstream, res);
  } catch {
    if (deadline.aborted) return fail(res, 504, "Gateway timeout");
    fail(res, 502, "Bad gateway");
  }
}

export function createProxy(options: ProxyOptions) {
  return createServer((req, res) => {
    if (options.debug) res.once("finish", () => console.log(req.method, res.statusCode));
    forward(req, res, options).catch(() => fail(res, 500, "Proxy error"));
  });
}
