import { parseArgs } from "node:util";

export const usage = `Usage: search-auth-proxy --endpoint <endpoint> [options]

  -e, --endpoint  Upstream origin (ENDPOINT; defaults to HTTPS)
  -h, --host      Listen address (HOST; default 127.0.0.1)
  -p, --port      Listen port (PORT; default 9200)
  -r, --region    AWS region (REGION; default us-west-2)
  -c, --profile   AWS credentials profile (AWS_PROFILE; default default)
  -d, --debug     Log request methods and status codes (DEBUG)
      --help      Show this help
      --version   Show version`;

export function getArguments(args: string[], env: NodeJS.ProcessEnv) {
  const { values } = parseArgs({
    args,
    options: {
      endpoint: { type: "string", short: "e" },
      host: { type: "string", short: "h" },
      port: { type: "string", short: "p" },
      region: { type: "string", short: "r" },
      profile: { type: "string", short: "c" },
      debug: { type: "boolean", short: "d" },
      help: { type: "boolean" },
      version: { type: "boolean" },
    },
  });
  if (values.help) return "help";
  if (values.version) return "version";

  const origin = values.endpoint ?? env.ENDPOINT;
  if (!origin) throw new Error("Missing endpoint");
  const endpoint = new URL(origin.includes("://") ? origin : `https://${origin}`);
  if (
    !["http:", "https:"].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.pathname !== "/" ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new Error("Expected an HTTP or HTTPS origin");
  }

  const port = values.port ?? env.PORT ?? "9200";
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error("Invalid port");
  }
  const host = values.host ?? env.HOST ?? "127.0.0.1";
  if (!host.trim()) throw new Error("Invalid host");

  return {
    endpoint,
    host,
    port: Number(port),
    region: values.region ?? env.REGION ?? "us-west-2",
    profile: values.profile ?? env.AWS_PROFILE ?? "default",
    debug: values.debug ?? (env.DEBUG === "true" || env.DEBUG === "1"),
  };
}
