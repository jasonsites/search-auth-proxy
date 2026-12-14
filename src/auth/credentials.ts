import { lstat } from "node:fs/promises";
import { join } from "node:path";

import { fromEnv, fromIni, fromInstanceMetadata } from "@aws-sdk/credential-providers";
import { getHomeDir } from "@smithy/core/config";
import type { AwsCredentialIdentityProvider } from "@smithy/types";

// The SDK treats read and parse errors as empty profiles. Only genuine absence
// may select the instance role; even a dangling symlink is configuration.
async function absent(path: string) {
  try {
    await lstat(path.startsWith("~/") ? join(getHomeDir(), path.slice(2)) : path);
    return false;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return true;
    throw error;
  }
}

export async function credentialProvider(
  profile: string,
  region: string,
): Promise<AwsCredentialIdentityProvider> {
  const env = process.env;
  // Explicitly select one source. A refresh failure must not switch AWS identities.
  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) return fromEnv();

  const { AMAZON_ACCESS_KEY_ID: accessKeyId, AMAZON_SECRET_ACCESS_KEY: secretAccessKey } = env;
  if (accessKeyId && secretAccessKey) {
    const expiry = env.AWS_CREDENTIAL_EXPIRATION;
    return async () => ({
      accessKeyId,
      secretAccessKey,
      sessionToken: env.AMAZON_SESSION_TOKEN,
      ...(expiry && { expiration: new Date(expiry) }),
    });
  }

  if (
    profile === "default" &&
    env.AWS_EC2_METADATA_DISABLED?.toLowerCase() !== "true" &&
    (await absent(env.AWS_CONFIG_FILE || "~/.aws/config")) &&
    (await absent(env.AWS_SHARED_CREDENTIALS_FILE || "~/.aws/credentials"))
  ) {
    const instance = fromInstanceMetadata();
    return async () => {
      const identity = await instance();
      // Smithy's static stability policy can extend expired EC2 credentials.
      // A synthetic expiration is not a successful renewal.
      if ("originalExpiration" in identity) throw new Error("AWS credentials have expired");
      return identity;
    };
  }
  return fromIni({ profile, clientConfig: { region }, ignoreCache: true });
}
