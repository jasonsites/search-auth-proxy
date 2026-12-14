import { once } from "node:events";
import {
  request,
  type IncomingMessage,
  type RequestListener,
  type RequestOptions,
  type Server,
  type ServerResponse,
} from "node:http";
import { buffer } from "node:stream/consumers";
import { gzipSync } from "node:zlib";

import { expect, it } from "vitest";

export const searchPath = "/books%2F2026/_search?scroll=1m&tag=a%2Bb&tag=c";
export const searchBody = Buffer.from(' { "query": { "match_all": {} } }\n');

export async function bind(server: Server, host = "127.0.0.1") {
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP listener");
  return new URL(`http://${host}:${address.port}`);
}

export function send(proxy: URL, options: RequestOptions, body?: Buffer) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(proxy, options, resolve);
    req.once("error", reject);
    req.end(body);
  });
}

type Fixture = (
  handler: RequestListener,
  options?: { timeoutMs: number },
) => Promise<{ endpoint: URL; proxy: URL }>;

export function forwardingCases(fixture: Fixture) {
  it.each([
    {
      method: "POST",
      path: searchPath,
      body: searchBody,
      status: 403,
      response: '{"error":"denied"}',
    },
    {
      method: "POST",
      path: "/_search/scroll",
      body: Buffer.from('{"scroll":"1m","scroll_id":"abc+/="}'),
      status: 200,
      response: '{"hits":[]}',
    },
    {
      method: "POST",
      path: "/_search",
      body: Buffer.from('{"broken":'),
      status: 400,
      response: '{"error":"invalid JSON"}',
    },
    {
      method: "PUT",
      path: "/_bulk?refresh&x=&x=2",
      body: Buffer.from('{"index":{}}\n{"name":"café"}\n'),
      status: 201,
      response: "created",
      type: "application/x-ndjson",
    },
    {
      method: "GET",
      path: "/_cluster/health?pretty",
      body: Buffer.alloc(0),
      status: 503,
      response: "unavailable",
    },
    {
      method: "DELETE",
      path: "/_search/scroll",
      body: Buffer.from([0, 255, 128]),
      status: 204,
      response: "",
      type: "application/octet-stream",
    },
  ])(
    "forwards $method $path byte-for-byte and returns $status",
    async ({ method, path, body, status, response, type = "application/json" }) => {
      const received = Promise.withResolvers<{ req: IncomingMessage; bytes: Promise<Buffer> }>();
      const { proxy, endpoint } = await fixture((req, res) => {
        received.resolve({ req, bytes: buffer(req) });
        res.writeHead(status, {
          "content-type": "text/plain",
          "x-request-id": "fixture",
          connection: "close, X-Private",
          "x-private": "not for client",
        });
        res.end(response);
      });
      const result = await send(
        proxy,
        {
          method,
          path,
          headers: {
            host: "client.example",
            authorization: "client-auth",
            "x-amz-date": "client-date",
            "x-amz-security-token": "client-token",
            "x-amz-content-sha256": "client-hash",
            connection: "close, X-Private",
            "x-private": "not for upstream",
            "proxy-authorization": "proxy-auth",
            "content-type": type,
            "content-length": String(body.length),
            "x-opaque-id": "keep-me",
          },
        },
        body,
      );
      expect(result.statusCode).toBe(status);
      const { req: upstream, bytes } = await received.promise;
      expect(upstream.method).toBe(method);
      expect(upstream.url).toBe(path);
      expect(await bytes).toEqual(body);
      expect(upstream.headers).toMatchObject({
        host: endpoint.host,
        "x-amz-security-token": "dummy-token",
        "content-type": type,
        "content-length": String(body.length),
        "x-opaque-id": "keep-me",
      });
      expect(upstream.headers.authorization).toMatch(
        /^AWS4-HMAC-SHA256 Credential=TEST\/\d{8}\/us-east-1\/es\/aws4_request, SignedHeaders=host;x-amz-date;x-amz-security-token, Signature=[a-f0-9]{64}$/,
      );
      expect(upstream.headers["x-amz-date"]).toMatch(/^\d{8}T\d{6}Z$/);
      expect(upstream.headers["x-amz-content-sha256"]).toBeUndefined();
      expect(upstream.headers["proxy-authorization"]).toBeUndefined();
      expect(upstream.headers["x-private"]).toBeUndefined();
      expect(result.headers["x-request-id"]).toBe("fixture");
      expect(result.headers["content-type"]).toBe("text/plain");
      expect(result.headers["x-private"]).toBeUndefined();
      expect(await buffer(result)).toEqual(Buffer.from(response));
    },
  );

  it("streams compressed bytes with their encoding and length", async () => {
    const compressed = gzipSync(Buffer.from([255, 0, 128, 32]));
    const { proxy } = await fixture((_req, res) => {
      res.writeHead(200, { "content-encoding": "gzip", "content-length": compressed.length });
      res.end(compressed);
    });
    const result = await send(proxy, {});
    expect(result.headers["content-encoding"]).toBe("gzip");
    expect(result.headers["content-length"]).toBe(String(compressed.length));
    expect(await buffer(result)).toEqual(compressed);
  });

  it("maps a reset before headers to a sanitized 502", async () => {
    const { proxy } = await fixture((req) => req.socket.destroy());
    const result = await send(proxy, { path: "/?private=secret" });
    expect(result.statusCode).toBe(502);
    expect((await buffer(result)).toString()).toBe('{"error":"Bad gateway"}');
  });

  // Only the in-process fixture can shorten the real 60-second deadline.
  it("returns 504 and cancels a stalled upstream", { timeout: 70_000 }, async () => {
    const closed = Promise.withResolvers<void>();
    const { proxy } = await fixture(
      (_req, res) => {
        res.on("close", closed.resolve);
      },
      { timeoutMs: 100 },
    );
    const result = await send(proxy, {});
    expect(result.statusCode).toBe(504);
    expect((await buffer(result)).toString()).toBe('{"error":"Gateway timeout"}');
    await closed.promise;
  });

  it("cancels the upstream stream on client disconnect", async () => {
    const closed = Promise.withResolvers<void>();
    const { proxy } = await fixture((_req, res) => {
      res.on("close", closed.resolve);
      res.write("first chunk");
    });
    const result = await send(proxy, {});
    const [chunk] = await once(result, "data");
    expect(chunk.toString()).toBe("first chunk");
    result.destroy();
    await closed.promise;
  });

  it("terminates an interrupted response instead of appending a proxy error", async () => {
    const pending = Promise.withResolvers<ServerResponse>();
    const { proxy } = await fixture((_req, res) => {
      res.writeHead(206, { "content-length": "100" });
      res.write("partial");
      pending.resolve(res);
    });
    const result = await send(proxy, {});
    expect(result.statusCode).toBe(206);
    const reading = buffer(result);
    const upstream = await pending.promise;
    upstream.destroy();
    await expect(reading).rejects.toThrow("aborted");
    expect(result.complete).toBe(false);
  });
}
