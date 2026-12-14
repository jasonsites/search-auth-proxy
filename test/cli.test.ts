import { expect, it } from "vitest";

import { getArguments } from "../src/cli.js";

it("provides help and version without configuration", () => {
  expect(getArguments(["--help"], {})).toBe("help");
  expect(getArguments(["--version"], {})).toBe("version");
});

it("defaults to HTTPS and listens only on loopback", () => {
  expect(getArguments(["--endpoint", "search.example"], {})).toEqual({
    endpoint: new URL("https://search.example"),
    host: "127.0.0.1",
    port: 9200,
    region: "us-west-2",
    profile: "default",
    debug: false,
  });
});

it("reads environment defaults and gives flags precedence", () => {
  const env = {
    ENDPOINT: "https://search.example",
    HOST: "localhost",
    PORT: "1234",
    REGION: "us-east-1",
    AWS_PROFILE: "fixture",
    DEBUG: "false",
  };
  expect(getArguments([], env)).toEqual({
    endpoint: new URL(env.ENDPOINT),
    host: env.HOST,
    port: 1234,
    region: env.REGION,
    profile: env.AWS_PROFILE,
    debug: false,
  });
  expect(
    getArguments(
      [
        "-e",
        "http://127.0.0.1:4567",
        "-h",
        "::1",
        "-p",
        "8888",
        "-r",
        "eu-west-1",
        "-c",
        "other",
        "-d",
      ],
      env,
    ),
  ).toEqual({
    endpoint: new URL("http://127.0.0.1:4567"),
    host: "::1",
    port: 8888,
    region: "eu-west-1",
    profile: "other",
    debug: true,
  });
});

it.each([
  { args: [], error: "Missing endpoint" },
  { args: ["--unknown"], error: "Unknown option" },
  { args: ["-e", "file:///tmp"], error: "origin" },
  { args: ["-e", "https://user:secret@search.example"], error: "origin" },
  { args: ["-e", "search.example/index"], error: "origin" },
  { args: ["-e", "search.example", "-p", "65536"], error: "Invalid port" },
  { args: ["-e", "search.example", "--host", ""], error: "Invalid host" },
])("rejects invalid configuration: $args", ({ args, error }) => {
  expect(() => getArguments(args, {})).toThrow(error);
});
