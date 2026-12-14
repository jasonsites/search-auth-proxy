import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { promisify } from "node:util";

import { afterAll, beforeAll, expect, onTestFinished } from "vitest";

import { forwardingCases } from "./forwarding-cases.js";

export const run = promisify(execFile);
export const runtimeFiles = [
  "dist/auth/adapter.js",
  "dist/auth/aws-sigv4.js",
  "dist/auth/credentials.js",
  "dist/cli.js",
  "dist/http/app.js",
  "dist/index.js",
  "package.json",
];

export const credentials = {
  AWS_ACCESS_KEY_ID: "TEST",
  AWS_SECRET_ACCESS_KEY: "dummy-secret",
  AWS_SESSION_TOKEN: "dummy-token",
  AWS_EC2_METADATA_DISABLED: "true",
};

export function checkLogs(output: string) {
  const lines = output.trim().split("\n");
  expect(lines).toContain("POST 403");
  expect(lines).toContain("GET 504");
  // Allow only the listener and method/status lines, including on stderr.
  for (const line of lines) {
    expect(line).toMatch(/^(search-auth-proxy listening on [\d.]+:\d+|[A-Z]+ \d{3})$/);
  }
}

type Addresses = { endpoint: URL; proxy: URL };

// Keep one real process per suite and swap only the upstream response per case.
export function releaseCases(
  start: (server: Server, cleanup: AsyncDisposableStack) => Promise<Addresses>,
) {
  const upstream = createServer();
  const cleanup = new AsyncDisposableStack();
  let addresses: Addresses;
  beforeAll(async () => {
    cleanup.defer(async () => {
      upstream.closeAllConnections();
      await upstream[Symbol.asyncDispose]();
    });
    addresses = await start(upstream, cleanup);
  }, 300_000);
  afterAll(async () => cleanup.disposeAsync(), 30_000);

  forwardingCases(async (handler) => {
    upstream.on("request", handler);
    onTestFinished(() => {
      upstream.off("request", handler);
    });
    return addresses;
  });
}
