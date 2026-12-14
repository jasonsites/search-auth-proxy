# search-auth-proxy

An authentication proxy for OpenSearch and Elasticsearch. The first adapter
uses AWS Signature Version 4 (`es`) for Amazon OpenSearch Service managed domains,
including supported legacy Elasticsearch domains. OpenSearch Serverless
collections (`aoss`) are not supported.

Previously `proxy-es-aws`. The npm package, executable and Compose service
are now `search-auth-proxy`. Use `search-auth-proxy:local` for the local
Docker image. There is no old-name command alias. The existing endpoint,
region and AWS credential settings still apply.

## Installing
Prerequisites:
- [Node 26 LTS](https://nodejs.org) and npm 12.2.3 for local development
- [Docker](https://www.docker.com/products/docker-desktop/) (optional)

Build and test this checkout (the renamed package and image are not published):
```shell
$ npm ci
$ npm run typecheck
$ npm run lint
$ npm run format:check
$ npm test
$ npm run build
$ node . --help
```

`npm run build` compiles only the runtime into `dist/`. Run `node .` or
`bin/search-auth-proxy` after building. The examples below use the installed
executable name. Docker builds and tests the project inside the image build;
no host npm install is needed.

### Checking the release candidate

The [CI workflow](.github/workflows/ci.yml) runs on pull requests, pushes to
`main` and manual dispatch. It installs the Node and npm versions pinned in
`.nvmrc` and `package.json`, audits dependencies and runs the development
and release checks. It does not publish packages or images.

After `npm ci`, run `npm run test:release` with `tar`, a local Docker daemon
and registry access. This checks the actual tarball contents, installs it in
a temporary directory and audits that installation. It builds the final
image and checks the non-root runtime, compiled files and production packages
against the lockfile. It runs the same forwarding cases as
`npm test` against the installed executable and the image's default command
through a randomly assigned port on `127.0.0.1`. Allow at least a minute for
the real upstream deadline. The suite uses dummy credentials and a local HTTP
fixture (host loopback on Docker Desktop, the Docker bridge on native Linux),
checks debug output and stops both processes. No AWS account is needed.

Also run `npm outdated`, `npm audit --package-lock-only --ignore-scripts`
and `npm audit --package-lock-only --ignore-scripts --omit=dev` to check the
checkout. The CLI install can resolve newer transitive versions than the
locked Docker build.

## Usage
Use `--endpoint` or `ENDPOINT` for the upstream origin, without a path or
credentials. A bare hostname uses HTTPS. Use HTTP only for local fixtures.
The CLI listens on `127.0.0.1:9200` by default. Override with `--host`/`HOST`
and `--port`/`PORT`. Keep the listener private: clients can issue requests
with the proxy's AWS permissions.

The proxy buffers up to **10 MiB per request** for signing and forwards the
original bytes, including malformed JSON and NDJSON. Larger requests return
413. Upstream status, end-to-end headers and response bytes pass through.
Before response headers arrive, connection failures return 502 and the
60-second upstream deadline returns 504. After headers, a failed or timed-out
stream is closed. `--debug` logs method and status, not URLs or credentials.

Flags override environment settings. `DEBUG=true` or `DEBUG=1` enables debug
logging. Run `search-auth-proxy --help` for all aliases and defaults.

**Changes from `proxy-es-aws` 0.1.6:** The CLI now honors the listen address. The image
listens on `0.0.0.0:9200` inside the container, replacing the old `9210`
exposure hint. Publish only on host loopback as shown below. An upstream
403 is no longer rewritten to 200, and the upstream decides whether a JSON
body is valid. Request URLs are no longer logged.

### AWS credentials

The proxy resolves credentials before listening. It uses the first applicable
source in this order:

1. `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, with `AWS_SESSION_TOKEN`
   for temporary credentials. These take precedence even with `--profile`.
2. A complete legacy `AMAZON_ACCESS_KEY_ID` and `AMAZON_SECRET_ACCESS_KEY`
   pair, with optional `AMAZON_SESSION_TOKEN`. Prefixes are never mixed.
3. The shared AWS profile selected by `--profile`, then `AWS_PROFILE`, then
   `default`. The AWS SDK v3 profile provider supports shared credentials,
   role assumption and IAM Identity Center (SSO). For SSO, run
   `aws sso login --profile <profile>` first. Use only trusted profile files:
   the SDK can run a profile's configured `credential_process`.
4. Automatic EC2 instance metadata fallback only if the selected profile is
   `default`, **both** shared files are absent and `AWS_EC2_METADATA_DISABLED`
   is not `true`. An unreadable file, a file with other profiles only or a
   failed login must not silently switch the proxy to the instance role.

Set `--region` or `REGION` to the domain's region (default `us-west-2`).
The proxy renews expiring credentials through the selected provider. If
renewal fails, the request is not forwarded. Environment variables cannot
renew themselves: restart with new credentials when they expire. Set
`AWS_CREDENTIAL_EXPIRATION` to the ISO 8601 expiration when available for
either the `AWS_*` or legacy `AMAZON_*` pair. The proxy rejects expired
EC2 credentials even if the SDK extends their expiration locally.

### Examples
Start the proxy using your configured [aws credentials profile](https://docs.aws.amazon.com/cli/latest/userguide/cli-chap-getting-started.html)
```shell
$ search-auth-proxy --port {proxy-port} --profile {aws-profile} --region {aws-region} --endpoint {aws-es-cluster-endpoint}
```

You can also `export` your AWS Access Key Id and Secret Access Key as environment variables
```shell
# credentials set using environment variables will take precedence over an AWS profile
$ export AWS_ACCESS_KEY_ID={aws-access-key-id}
$ export AWS_SECRET_ACCESS_KEY={aws-secret-access-key}

$ search-auth-proxy --port {proxy-port} --region {aws-region} --endpoint {aws-es-cluster-endpoint}
```

To run with Docker, in the root of the project directory
```shell
$ docker build -t search-auth-proxy:local .

$ docker run --init -it -p 127.0.0.1:{proxy-port}:{proxy-port}\
  -e AWS_ACCESS_KEY_ID={aws-access-key-id}\
  -e AWS_SECRET_ACCESS_KEY={aws-secret-access-key}\
  -e PORT={proxy-port}\
  -e REGION={aws-region}\
  -e ENDPOINT={aws-es-cluster-endpoint}\
  --rm search-auth-proxy:local

# For temporary credentials, also pass -e AWS_SESSION_TOKEN.
# The supplied container setup does not mount AWS profiles or SSO caches.
```

To run via docker compose, create a `.env` file in the project root, replacing the values for each variable
```
AWS_ACCESS_KEY_ID={aws-access-key-id}
AWS_SECRET_ACCESS_KEY={aws-secret-access-key}
# Optional for temporary credentials:
# AWS_SESSION_TOKEN={aws-session-token}
# AWS_CREDENTIAL_EXPIRATION={iso-8601-expiration}
DEBUG={true || false}
PORT={proxy-port}
REGION={aws-region}
ENDPOINT={aws-es-cluster-endpoint}
```
```shell
$ docker compose up
```

### Compose handoff for docker-es-kibana

Build the candidate from this checkout on the same Docker daemon the sibling
stack uses. `search-auth-proxy:local` is a local tag, not a published release.
Neither checkout needs a host npm install for this workflow.

```shell
docker build -t search-auth-proxy:local .
```

In the sibling's `compose.yml`, **replace** the old `proxy-es-aws` service
with `search-auth-proxy` below. Do not run both at the same IP. Remove the
`./node_modules/proxy-es-aws` build context and host port mapping. Keep the
existing `appnet` network and other services.

```yaml
services:
  search-auth-proxy:
    image: search-auth-proxy:local
    pull_policy: never
    init: true
    networks:
      appnet:
        ipv4_address: 172.19.0.2
    environment:
      HOST: "0.0.0.0"
      PORT: "9210"
      ENDPOINT: "${ENDPOINT:?Set the managed domain origin}"
      REGION: "${REGION:?Set the domain region}"
      AWS_ACCESS_KEY_ID: "${AWS_ACCESS_KEY_ID:?Set the AWS access key ID}"
      AWS_SECRET_ACCESS_KEY: "${AWS_SECRET_ACCESS_KEY:?Set the AWS secret access key}"
      AWS_SESSION_TOKEN: "${AWS_SESSION_TOKEN:-}"
      AWS_CREDENTIAL_EXPIRATION: "${AWS_CREDENTIAL_EXPIRATION:-}"
      DEBUG: "${DEBUG:-false}"
```

- **Local reindex source:** Keep `source.remote.host` at
  `http://172.19.0.2:9210` to match the sibling's `reindex.remote.whitelist`
  (`172.19.0.2:9210`). `PORT` changes the image's internal listener from
  9200 to 9210. Publishing a host port cannot do that. Only trusted containers
  should share `appnet`; the proxy signs requests without authenticating callers.
  If host access is needed, use `ports: ["127.0.0.1:9210:9210"]`.
- **AWS destination:** Set `ENDPOINT` to the managed domain's hostname or HTTPS
  origin, without a path or credentials, and `REGION` to its AWS region
  (for example, `us-east-1`). The proxy signs for `es`, not `aoss`.
- **Credentials:** Supply the key pair from the shell or an untracked `.env`.
  Temporary credentials also require `AWS_SESSION_TOKEN`. Pass the ISO 8601
  expiration when available. Recreate the container after rotating credentials;
  this example does not mount [AWS profiles](#aws-credentials).

## LICENSE
Copyright (c) 2018 Jason Sites.

Licensed under the [MIT License](LICENSE.md)
