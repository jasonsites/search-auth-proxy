import { doesIdentityRequireRefresh, isIdentityExpired } from "@smithy/core";
import { memoize } from "@smithy/core/config";
import { HttpRequest } from "@smithy/core/protocols";
import { Hash } from "@smithy/core/serde";
import { SignatureV4 } from "@smithy/signature-v4";
import type { AwsCredentialIdentityProvider, QueryParameterBag } from "@smithy/types";

import type { AuthenticationAdapter } from "./adapter.js";

function signingTarget(target: string) {
  const start = target.indexOf("?");
  if (start === -1) return { path: target };

  // SigV4 signs decoded query keys and values, but the original encoded path.
  // A literal '+' is not a form-encoded space. Only the signer sees this copy.
  const params = new URLSearchParams(target.slice(start).replaceAll("+", "%2B"));
  const query: QueryParameterBag = Object.create(null);
  for (const [key, value] of params) {
    const previous = query[key];
    if (Array.isArray(previous)) previous.push(value);
    else query[key] = previous == null ? value : [previous, value];
  }
  return { path: target.slice(0, start), query };
}

export async function createAwsAdapter(
  region: string,
  provider: AwsCredentialIdentityProvider,
): Promise<AuthenticationAdapter> {
  // Share in-flight lookups, but renew temporary credentials before expiration.
  const credentials = memoize(
    async () => {
      const identity = await provider();
      if (identity.expiration && !(identity.expiration.getTime() > Date.now())) {
        throw new Error("AWS credentials have expired");
      }
      return identity;
    },
    isIdentityExpired,
    doesIdentityRequireRefresh,
  );
  await credentials(); // Fail before listening if the configured identity is unavailable.

  const signer = new SignatureV4({
    credentials,
    region,
    service: "es",
    sha256: Hash.bind(null, "sha256"),
    // The payload is hashed in the canonical request; managed domains need no extra header.
    applyChecksum: false,
  });

  return async ({ endpoint, method, path, body, headers }) => {
    const request = new HttpRequest({
      protocol: endpoint.protocol,
      hostname: endpoint.hostname,
      port: endpoint.port ? Number(endpoint.port) : undefined,
      headers: { host: endpoint.host },
      method,
      ...signingTarget(path),
      body,
    });
    const signed = await signer.sign(request);
    for (const name of Object.keys(headers)) {
      if (name.startsWith("x-amz-")) delete headers[name];
    }
    return { ...headers, ...signed.headers };
  };
}
