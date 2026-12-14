import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, vi } from "vitest";

import pkg from "../package.json" with { type: "json" };
import { bind } from "./forwarding-cases.js";
import { checkLogs, credentials, releaseCases, run, runtimeFiles } from "./release.js";

async function startCLI(upstream: Server, cleanup: AsyncDisposableStack) {
  const cwd = await mkdtemp(join(tmpdir(), "search-auth-proxy-"));
  cleanup.defer(() => rm(cwd, { recursive: true, force: true }));
  await run("npm", ["pack", "--pack-destination", cwd]);
  const tarball = `${pkg.name}-${pkg.version}.tgz`;
  const archive = await run("tar", ["-tzf", tarball], { cwd });
  const files = [...runtimeFiles, "bin/search-auth-proxy", "README.md", "LICENSE.md"];
  expect(archive.stdout.trim().split("\n").sort()).toEqual(
    files.map((file) => `package/${file}`).sort(),
  );
  await run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", `./${tarball}`], {
    cwd,
  });
  await run("npm", ["ls", "--all"], { cwd });
  await run("npm", ["audit", "--ignore-scripts"], { cwd });

  const cli = join(cwd, "node_modules/.bin/search-auth-proxy");
  const env = { PATH: process.env.PATH, HOME: cwd, ...credentials };
  const version = await run(cli, ["--version"], { cwd, env });
  expect(version.stdout.trim()).toBe(pkg.version);
  const help = await run(cli, ["--help"], { cwd, env });
  expect(help.stdout).toContain("Usage: search-auth-proxy --endpoint");
  await expect(run(cli, [], { cwd, env })).rejects.toMatchObject({ code: 1 });

  const endpoint = await bind(upstream);
  const reservation = createServer();
  const proxy = await bind(reservation);
  await reservation[Symbol.asyncDispose]();
  const child = spawn(
    cli,
    ["--endpoint", endpoint.origin, "--port", proxy.port, "--region", "us-east-1", "--debug"],
    { cwd, env },
  );
  const closed = once(child, "close");
  let logs = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      logs += chunk;
    });
  }
  cleanup.defer(async () => {
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 10_000);
    try {
      expect(await closed).toEqual([0, null]);
      checkLogs(logs);
    } finally {
      clearTimeout(force);
    }
  });
  await vi.waitFor(() => expect(logs).toContain(`listening on ${proxy.host}`), { timeout: 10_000 });
  return { proxy, endpoint };
}

releaseCases(startCLI);
