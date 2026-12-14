import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { fromInstanceMetadata, type fromIni } from "@aws-sdk/credential-providers";
import { type HttpRequest, HttpResponse } from "@smithy/core/protocols";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createAwsAdapter } from "../src/auth/aws-sigv4.js";
import { credentialProvider } from "../src/auth/credentials.js";
import { bind } from "./forwarding-cases.js";

// Exercise the real SDK file/profile resolution. Replace only the calls to AWS.
type ProfileOptions = NonNullable<Parameters<typeof fromIni>[0]>;
const assumeRole = vi.fn<NonNullable<ProfileOptions["roleAssumer"]>>();
const handle = vi.fn<(request: HttpRequest) => Promise<{ response: HttpResponse }>>();
vi.mock(import("@aws-sdk/credential-providers"), async (load) => {
  const sdk = await load();
  return {
    ...sdk,
    fromInstanceMetadata: vi.fn<typeof sdk.fromInstanceMetadata>(sdk.fromInstanceMetadata),
    fromIni: (options) =>
      sdk.fromIni({
        ...options,
        roleAssumer: assumeRole,
        clientConfig: { ...options?.clientConfig, requestHandler: { handle } },
      }),
  };
});

const region = "us-east-1";
const request = {
  endpoint: new URL("https://search.example"),
  method: "GET",
  path: "/",
  body: Buffer.alloc(0),
  headers: {},
};
let home: string;
let config: string;
let credentials: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "search-auth-proxy-"));
  config = join(home, ".aws", "config");
  credentials = join(home, ".aws", "credentials");
  await mkdir(join(home, ".aws", "sso", "cache"), { recursive: true });
  for (const key of Object.keys(process.env)) {
    if (/^(AWS|AMAZON)_/.test(key)) vi.stubEnv(key, undefined);
  }
  vi.stubEnv("HOME", home);
  vi.stubEnv("AWS_CONFIG_FILE", config);
  vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", credentials);
  vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
  vi.stubEnv("AWS_EC2_METADATA_SERVICE_ENDPOINT", "http://127.0.0.1:1");
  vi.stubEnv("AWS_ENDPOINT_URL", "http://127.0.0.1:1");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.resetAllMocks();
  await rm(home, { recursive: true, force: true });
});

it("prefers complete AWS then AMAZON credentials, without mixing prefixes", async () => {
  vi.stubEnv("AWS_PROFILE", "selected");
  vi.stubEnv("AWS_ACCESS_KEY_ID", "AWS-KEY");
  vi.stubEnv("AWS_SESSION_TOKEN", "aws-token");
  vi.stubEnv("AMAZON_ACCESS_KEY_ID", "LEGACY");
  vi.stubEnv("AMAZON_SECRET_ACCESS_KEY", "legacy-secret");
  vi.stubEnv("AMAZON_SESSION_TOKEN", "legacy-token");
  const legacy = await credentialProvider("selected", region);
  expect(await legacy()).toMatchObject({
    accessKeyId: "LEGACY",
    secretAccessKey: "legacy-secret",
    sessionToken: "legacy-token",
  });
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "aws-secret");
  const preferred = await credentialProvider("selected", region);
  expect(await preferred()).toMatchObject({
    accessKeyId: "AWS-KEY",
    secretAccessKey: "aws-secret",
    sessionToken: "aws-token",
  });
});

it("uses the selected credentials profile over AWS_PROFILE and shared config", async () => {
  vi.stubEnv("AWS_PROFILE", "other");
  await writeFile(
    config,
    "[profile selected]\naws_access_key_id=CONFIG\naws_secret_access_key=config\n",
  );
  await writeFile(
    credentials,
    "[selected]\naws_access_key_id=FILE\naws_secret_access_key=secret\naws_session_token=token\n",
  );
  const provider = await credentialProvider("selected", region);
  expect(await provider()).toMatchObject({ accessKeyId: "FILE", sessionToken: "token" });
});

it("allows EC2 fallback only without shared files and with metadata enabled", async () => {
  const disabled = await credentialProvider("default", region);
  await expect(disabled()).rejects.toThrow(/default/);
  vi.stubEnv("AWS_EC2_METADATA_DISABLED", "false");
  const named = await credentialProvider("missing", region);
  await expect(named()).rejects.toThrow(/missing/);
  expect(fromInstanceMetadata).not.toHaveBeenCalled();
  vi.mocked(fromInstanceMetadata).mockReturnValue(async () => ({
    accessKeyId: "INSTANCE",
    secretAccessKey: "secret",
    sessionToken: "token",
    expiration: new Date(Date.now() + 3600_000),
  }));
  const instance = await credentialProvider("default", region);
  expect((await instance()).accessKeyId).toBe("INSTANCE");
  expect(fromInstanceMetadata).toHaveBeenCalledOnce();
});

it.each(["expired", "unavailable"])(
  "refuses to sign when EC2 metadata returns %s credentials during refresh",
  async (failure) => {
    const now = Date.now();
    const expiration = new Date(now + 3600_000).toISOString();
    let refreshing = false;
    await using metadata = createServer((req, res) => {
      if (req.method === "PUT") return res.end("fixture-token");
      if (req.url?.endsWith("/")) return res.end("fixture-role");
      if (refreshing && failure === "unavailable") return res.writeHead(503).end();
      res.end(
        JSON.stringify({
          AccessKeyId: "INSTANCE",
          SecretAccessKey: "fixture-secret",
          Token: "fixture-session",
          Expiration: expiration,
        }),
      );
    });
    vi.stubEnv("AWS_EC2_METADATA_SERVICE_ENDPOINT", (await bind(metadata)).origin);
    vi.stubEnv("AWS_EC2_METADATA_DISABLED", "false");
    const authenticate = await createAwsAdapter(
      region,
      await credentialProvider("default", region),
    );
    expect((await authenticate(request)).authorization).toContain("Credential=INSTANCE/");
    refreshing = true;
    vi.setSystemTime(now + 3600_001);
    const expected =
      failure === "expired" ? "credentials have expired" : "instance metadata service";
    await expect(authenticate(request)).rejects.toThrow(expected);
  },
);

it.each(["unreadable", "malformed", "other profiles only"])(
  "never selects the instance role when shared configuration is %s",
  async (kind) => {
    vi.stubEnv("AWS_EC2_METADATA_DISABLED", "false");
    if (kind === "unreadable") {
      // A directory fails readFile even when the build runs as root.
      await mkdir(credentials);
    } else {
      await writeFile(
        config,
        kind === "malformed" ? "[default\nregion=bad\n" : "[profile other]\nregion=us-east-1\n",
      );
    }
    const provider = await credentialProvider("default", region);
    await expect(provider()).rejects.toThrow(/default/);
    expect(fromInstanceMetadata).not.toHaveBeenCalled();
  },
);

it("resolves an SSO session using a cached login and an offline role-credentials response", async () => {
  await writeFile(
    config,
    `[profile search]
sso_session=fixture
sso_account_id=123456789012
sso_role_name=SearchRole
[sso-session fixture]
sso_region=us-east-1
sso_start_url=https://fixture.example/start
`,
  );
  const key = createHash("sha1").update("fixture").digest("hex");
  const expiration = Date.now() + 3600_000;
  await writeFile(
    join(home, ".aws", "sso", "cache", `${key}.json`),
    JSON.stringify({
      accessToken: "fixture-login",
      expiresAt: new Date(expiration).toISOString(),
    }),
  );
  handle.mockResolvedValue({
    response: new HttpResponse({
      statusCode: 200,
      headers: { "content-type": "application/json" },
      body: Readable.from([
        Buffer.from(
          JSON.stringify({
            roleCredentials: {
              accessKeyId: "SSO",
              secretAccessKey: "secret",
              sessionToken: "token",
              expiration,
            },
          }),
        ),
      ]),
    }),
  });
  const provider = await credentialProvider("search", region);
  expect(await provider()).toMatchObject({
    accessKeyId: "SSO",
    sessionToken: "token",
    expiration: new Date(expiration),
  });
  expect(handle.mock.calls[0]?.[0]).toMatchObject({
    query: { account_id: "123456789012", role_name: "SearchRole" },
    headers: { "x-amz-sso_bearer_token": "fixture-login" },
  });
});

it("assumes a profile role and shares a refresh across concurrent signatures", async () => {
  const now = Date.parse("2026-12-13T12:00:00Z");
  vi.setSystemTime(now);
  const arn = "arn:aws:iam::123456789012:role/search";
  await writeFile(
    credentials,
    "[base]\naws_access_key_id=BASE\naws_secret_access_key=base-secret\n",
  );
  await writeFile(config, `[profile selected]\nrole_arn=${arn}\nsource_profile=base\n`);
  assumeRole
    .mockResolvedValueOnce({
      accessKeyId: "FIRST",
      secretAccessKey: "secret",
      sessionToken: "first",
      expiration: new Date(now + 3600_000),
    })
    .mockResolvedValueOnce({
      accessKeyId: "SECOND",
      secretAccessKey: "secret",
      sessionToken: "second",
      expiration: new Date(now + 7200_000),
    });
  const authenticate = await createAwsAdapter(region, await credentialProvider("selected", region));
  expect((await authenticate(request)).authorization).toContain("Credential=FIRST/");
  expect(assumeRole).toHaveBeenCalledOnce();
  expect(assumeRole.mock.calls[0]?.[0].accessKeyId).toBe("BASE");
  expect(assumeRole.mock.calls[0]?.[1].RoleArn).toBe(arn);
  vi.setSystemTime(now + 59 * 60_000);
  const results = await Promise.all([authenticate(request), authenticate(request)]);
  expect(assumeRole).toHaveBeenCalledTimes(2);
  for (const headers of results) {
    expect(headers.authorization).toContain("Credential=SECOND/");
    expect(headers["x-amz-security-token"]).toBe("second");
  }
});

it.each(["AWS", "AMAZON"])(
  "refuses already expired %s environment credentials at startup",
  async (prefix) => {
    vi.stubEnv(`${prefix}_ACCESS_KEY_ID`, "EXPIRED");
    vi.stubEnv(`${prefix}_SECRET_ACCESS_KEY`, "secret");
    vi.stubEnv("AWS_CREDENTIAL_EXPIRATION", "2001-01-01T00:00:00Z");
    const provider = await credentialProvider("default", region);
    await expect(createAwsAdapter(region, provider)).rejects.toThrow("expired");
  },
);

it("does not switch to instance credentials if the default profile cannot refresh", async () => {
  vi.stubEnv("AWS_EC2_METADATA_DISABLED", "false");
  await writeFile(credentials, "[base]\naws_access_key_id=BASE\naws_secret_access_key=secret\n");
  await writeFile(
    config,
    "[default]\nrole_arn=arn:aws:iam::123456789012:role/search\nsource_profile=base\n",
  );
  const now = Date.now();
  assumeRole
    .mockResolvedValueOnce({
      accessKeyId: "FIRST",
      secretAccessKey: "secret",
      sessionToken: "token",
      expiration: new Date(now + 3600_000),
    })
    .mockRejectedValueOnce(new Error("Role unavailable"));
  const authenticate = await createAwsAdapter(region, await credentialProvider("default", region));
  vi.setSystemTime(now + 3600_000);
  await expect(authenticate(request)).rejects.toThrow("Role unavailable");
  expect(fromInstanceMetadata).not.toHaveBeenCalled();
});
