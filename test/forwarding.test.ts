import { createServer, type RequestListener, type Server } from "node:http";
import { buffer } from "node:stream/consumers";

import { expect, it, onTestFinished, vi } from "vitest";

import type { AuthenticationAdapter } from "../src/auth/adapter.js";
import { createAwsAdapter } from "../src/auth/aws-sigv4.js";
import { createProxy } from "../src/http/app.js";
import { bind, forwardingCases, searchBody, searchPath, send } from "./forwarding-cases.js";

const authenticate = await createAwsAdapter("us-east-1", async () => ({
  accessKeyId: "TEST",
  secretAccessKey: "dummy-secret",
  sessionToken: "dummy-token",
}));

async function listen(server: Server) {
  const url = await bind(server);
  onTestFinished(async () => {
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  return url;
}

async function fixture(
  handler: RequestListener,
  options: Partial<Omit<Parameters<typeof createProxy>[0], "endpoint">> = {},
) {
  const endpoint = await listen(createServer(handler));
  const proxy = await listen(createProxy({ endpoint, authenticate, ...options }));
  return { endpoint, proxy };
}

it("matches a fixed SigV4 fixture for the exact encoded search and payload", async () => {
  vi.setSystemTime(new Date("2026-12-13T12:00:00Z"));
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const headers = await authenticate({
    endpoint: new URL("https://search.example"),
    method: "POST",
    path: searchPath,
    body: searchBody,
    headers: {},
  });
  // Calculated independently using the canonical URI /books%252F2026/_search.
  expect(headers.authorization).toBe(
    "AWS4-HMAC-SHA256 Credential=TEST/20261213/us-east-1/es/aws4_request, " +
      "SignedHeaders=host;x-amz-date;x-amz-security-token, " +
      "Signature=fa585d8fef37604cdaf6a1625d61192c96bdf21596ee52c18fbb2fa6f5e63fca",
  );
});

it("signs repeated and empty values, literal plus, spaces and escaped bytes", async () => {
  vi.setSystemTime(new Date("2026-12-13T12:00:00Z"));
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const headers = await authenticate({
    endpoint: new URL("https://search.example:9443"),
    method: "GET",
    path: "/_search?q=+&flag&q=%25&empty=&q=%2B&q=%20",
    body: Buffer.alloc(0),
    headers: {},
  });
  expect(headers.authorization).toContain(
    "Signature=09fd6f0c4be0cec3c63167db70f7ab05ae5233ed1e0e78acb648d1c72e451cfe",
  );
});

it("awaits an authentication adapter independent of AWS", async () => {
  const { proxy } = await fixture(
    (req, res) => {
      res.end(JSON.stringify([req.headers.authorization, req.headers["x-id"]]));
    },
    {
      authenticate: async ({ headers }) => {
        expect(headers.authorization).toBeUndefined();
        return { ...headers, authorization: "Bearer fixture" };
      },
    },
  );
  const response = await send(proxy, { headers: { authorization: "client", "x-id": "123" } });
  expect((await buffer(response)).toString()).toBe('["Bearer fixture","123"]');
});

it("does not forward or disclose a failed credential refresh", async () => {
  const upstream = vi.fn<RequestListener>((_req, res) => res.end());
  const { proxy } = await fixture(upstream, {
    authenticate: async () => {
      throw new Error("private credentials");
    },
  });
  const response = await send(proxy, {});
  expect(response.statusCode).toBe(500);
  expect((await buffer(response)).toString()).toBe('{"error":"Proxy error"}');
  expect(upstream).not.toHaveBeenCalled();
});

forwardingCases(fixture);

it.each(["fixed", "chunked"])("bounds %s bodies before signing or forwarding", async (mode) => {
  const signer = vi.fn<AuthenticationAdapter>(authenticate);
  const listener = vi.fn<RequestListener>((_req, res) => res.end("ok"));
  const { proxy } = await fixture(listener, { maxBodyBytes: 4, authenticate: signer });
  const headers = mode === "chunked" ? { "transfer-encoding": "chunked" } : {};
  const oversized = await send(proxy, { method: "POST", headers }, Buffer.alloc(5));
  expect(oversized.statusCode).toBe(413);
  expect(await buffer(oversized)).toEqual(Buffer.from('{"error":"Payload too large"}'));
  expect(signer).not.toHaveBeenCalled();
  expect(listener).not.toHaveBeenCalled();
  const allowed = await send(proxy, { method: "POST", headers }, Buffer.alloc(4));
  expect(await buffer(allowed)).toEqual(Buffer.from("ok"));
  expect(signer).toHaveBeenCalledOnce();
});
