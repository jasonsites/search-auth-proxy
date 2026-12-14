import { once } from "node:events";

import pkg from "../package.json" with { type: "json" };
import { getArguments, usage } from "./cli.js";
import { createProxy } from "./http/app.js";

export async function initialize() {
  let options;
  try {
    options = getArguments(process.argv.slice(2), process.env);
  } catch {
    console.error(`Invalid proxy configuration.\n${usage}`);
    process.exitCode = 1;
    return;
  }
  if (typeof options === "string") {
    console.log(options === "help" ? usage : pkg.version);
    return;
  }

  try {
    const { endpoint, host, port, region, profile, debug } = options;
    const { createAwsAdapter } = await import("./auth/aws-sigv4.js");
    const { credentialProvider } = await import("./auth/credentials.js");
    const authenticate = await createAwsAdapter(region, await credentialProvider(profile, region));
    const server = createProxy({ endpoint, authenticate, debug });
    server.listen(port, host);
    await once(server, "listening");
    // Node can be PID 1 in the runtime image, where default signal actions differ.
    const shutdown = () => {
      server.close();
      setTimeout(() => server.closeAllConnections(), 5_000).unref();
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
    console.log(`search-auth-proxy listening on ${host}:${port}`);
  } catch {
    console.error("Could not start search-auth-proxy. Check AWS credentials and listen address.");
    process.exitCode = 1;
  }
}

if (import.meta.main) await initialize();
