import { readFile } from "node:fs/promises";
import type { Server } from "node:http";
import { networkInterfaces } from "node:os";

import { expect, vi } from "vitest";

import { bind } from "./forwarding-cases.js";
import { checkLogs, credentials, releaseCases, run, runtimeFiles } from "./release.js";

async function docker(...args: string[]) {
  return (await run("docker", args)).stdout.trim();
}

async function checkRuntime(id: string) {
  const inventory = await docker(
    "exec",
    id,
    "node",
    "-e",
    `
    const fs = require("node:fs");
    console.log(JSON.stringify({
      uid: process.getuid(),
      node: process.version,
      root: fs.readdirSync("."),
      dist: fs.readdirSync("dist", { recursive: true, withFileTypes: true })
        .filter(entry => !entry.isDirectory())
        .map(entry => entry.parentPath + "/" + entry.name),
      packages: require("./node_modules/.package-lock.json").packages
    }));
  `,
  );
  const { uid, node, root, dist, packages } = JSON.parse(inventory) as {
    uid: number;
    node: string;
    root: string[];
    dist: string[];
    packages: Record<string, { version: string }>;
  };
  expect(uid).toBeGreaterThan(0);
  expect(node).toBe(`v${(await readFile(".nvmrc", "utf8")).trim()}`);
  expect(root.sort()).toEqual(["dist", "node_modules", "package.json"]);
  expect([...dist, "package.json"].sort()).toEqual(runtimeFiles);
  const lock = JSON.parse(await readFile("package-lock.json", "utf8")) as {
    packages: Record<string, { dev?: boolean; version: string }>;
  };
  const production = Object.entries(lock.packages).filter(([path, pkg]) => path && !pkg.dev);
  expect(Object.keys(packages).sort()).toEqual(production.map(([path]) => path).sort());
  for (const [path, pkg] of production) expect(packages[path]?.version).toBe(pkg.version);
  await docker("exec", id, "npm", "ls", "--all", "--omit=dev");
}

async function startContainer(upstream: Server, cleanup: AsyncDisposableStack) {
  const image = await docker("build", "--quiet", ".");
  // Native Linux can bind just the Docker bridge. Desktop forwards to host loopback.
  const gateway = await docker(
    "network",
    "inspect",
    "bridge",
    "--format",
    "{{(index .IPAM.Config 0).Gateway}}",
  );
  const native = Object.values(networkInterfaces())
    .flat()
    .some((ip) => ip?.address === gateway);
  const endpoint = await bind(upstream, native ? gateway : "127.0.0.1");
  if (!native) endpoint.hostname = "host.docker.internal";
  const env = { ...credentials, ENDPOINT: endpoint.origin, REGION: "us-east-1", DEBUG: "true" };
  const id = await docker(
    "run",
    "--detach",
    "--publish",
    "127.0.0.1::9200",
    ...Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    image,
  );
  cleanup.defer(async () => {
    try {
      await docker("stop", "--timeout", "10", id);
      const { stdout, stderr } = await run("docker", ["logs", id]);
      const code = await docker("wait", id);
      if (code !== "0") throw new Error(`Container exited ${code}: ${stderr || stdout}`);
      checkLogs(stdout + stderr);
    } finally {
      await docker("rm", "--force", id);
    }
  });
  const address = await docker("port", id, "9200/tcp");
  expect(address).toMatch(/^127\.0\.0\.1:\d+$/);
  await checkRuntime(id);
  await vi.waitFor(
    async () => {
      expect(await docker("logs", id)).toContain("listening on 0.0.0.0:9200");
    },
    { timeout: 10_000, interval: 200 },
  );
  return { endpoint, proxy: new URL(`http://${address}`) };
}

releaseCases(startContainer);
