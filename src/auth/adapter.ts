import type { IncomingHttpHeaders } from "node:http";

/** Return the complete upstream headers without changing the request target or body. */
export type AuthenticationAdapter = (request: {
  endpoint: URL;
  method: string;
  path: string;
  body: Buffer;
  headers: IncomingHttpHeaders;
}) => Promise<IncomingHttpHeaders>;
