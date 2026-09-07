import { describe, expect, it } from "vitest";
import { createMinimalEnvironment } from "../../../server/validation/environment.ts";

describe("minimal validation environment", () => {
  it("constructs a private allowlisted environment without inherited secrets or controls", () => {
    const environment = createMinimalEnvironment({
      home: "/private/home",
      temp: "/private/tmp",
      executableDirectory: "/work/node_modules/.bin",
      runtimeDirectory: "/trusted/node/bin",
      source: {
        LANG: "en_US.UTF-8",
        PATH: "/host/bin",
        JIRA_API_TOKEN: "secret",
        HTTPS_PROXY: "http://proxy",
        NODE_OPTIONS: "--require evil.js",
        BASH_ENV: "/evil",
        npm_config_registry: "http://evil",
      },
    });

    expect(environment).toEqual({
      HOME: "/private/home",
      LANG: "en_US.UTF-8",
      LC_ALL: "C",
      NO_COLOR: "1",
      PATH: "/work/node_modules/.bin:/trusted/node/bin:/usr/bin:/bin",
      TMPDIR: "/private/tmp",
    });
    expect(JSON.stringify(environment)).not.toMatch(/secret|proxy|NODE_OPTIONS|BASH_ENV|npm_/);
  });

  it("uses a deterministic locale when the inherited locale is invalid", () => {
    expect(
      createMinimalEnvironment({
        home: "/home",
        temp: "/tmp",
        executableDirectory: "/bin",
        source: { LANG: "bad locale; injected" },
      }).LANG,
    ).toBe("C.UTF-8");
  });
});
