import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { Type } from "typebox";

// Run the actual extension with mocked host/OS services, never real credentials.
const source = stripTypeScriptTypes(
  readFileSync(new URL("../extensions/index.ts", import.meta.url), "utf8"),
  { sourceUrl: new URL("../extensions/index.ts", import.meta.url).href },
)
  // Bridge this extension's named imports and default factory to the VM's
  // mocked require/exports, without depending on TypeScript's compiler API.
  .replace(
    /import\s*\{([^}]+)\}\s*from\s*("[^"]+");/g,
    "const {$1} = require($2);",
  )
  .replace("export default function", "exports.default = function");

function load({
  platform = "linux",
  env = {},
  keychain = "stored-key\n",
  response,
} = {}) {
  let tool, command;
  const notifications = [];
  const lookups = [];
  const requests = [];
  const context = {
    exports: {},
    process: { platform, env },
    URL,
    AbortSignal,
    require(name) {
      if (name === "typebox") return { Type };
      if (name === "@earendil-works/pi-tui") return { Text: class {} };
      if (name === "node:child_process")
        return {
          execFileSync(...args) {
            lookups.push(args);
            if (keychain instanceof Error) throw keychain;
            return keychain;
          },
        };
      throw new Error(`Unexpected import: ${name}`);
    },
    async fetch(url, options) {
      requests.push({ url, options });
      return response ?? { ok: true, json: async () => ({}) };
    },
  };
  vm.runInNewContext(source, context);
  context.exports.default({
    registerTool(value) {
      tool = value;
    },
    registerCommand(_name, value) {
      command = value;
    },
  });
  return {
    env,
    lookups,
    requests,
    notifications,
    search: () => tool.execute("test", { query: "test" }),
    status: () =>
      command.handler("", {
        ui: { notify: (...args) => notifications.push(args) },
      }),
  };
}

test("environment override wins on Linux and macOS, without Keychain lookup", async () => {
  for (const platform of ["linux", "darwin"]) {
    const host = load({ platform, env: { BRAVE_API_KEY: " env-key \n" } });
    await host.search();
    assert.equal(
      host.requests[0].options.headers["X-Subscription-Token"],
      "env-key",
    );
    await host.status();
    assert.match(
      host.notifications[0][0],
      /BRAVE_API_KEY environment variable/,
    );
    assert.ok(!host.notifications[0][0].includes("env-key"));
    assert.equal(host.lookups.length, 0);
  }
});

test("blank override fails rather than falling back", async () => {
  for (const platform of ["linux", "darwin"]) {
    for (const key of ["", " \n\t"]) {
      const host = load({ platform, env: { BRAVE_API_KEY: key } });
      await assert.rejects(host.search(), /BRAVE_API_KEY is set but blank/);
      await host.status();
      assert.equal(host.notifications[0][1], "warning");
      assert.match(host.notifications[0][0], /set but blank/);
      assert.equal(host.lookups.length, 0);
      assert.equal(host.requests.length, 0);
    }
  }
});

test("missing credentials on non-macOS give portable instructions", async () => {
  for (const platform of ["linux", "win32"]) {
    const host = load({ platform });
    await assert.rejects(host.search(), (error) => {
      assert.match(error.message, /Set BRAVE_API_KEY/);
      assert.ok(!error.message.includes("security add-generic-password"));
      return true;
    });
    await host.status();
    assert.match(host.notifications[0][0], /Set BRAVE_API_KEY/);
    assert.equal(host.lookups.length, 0);
    assert.equal(host.requests.length, 0);
  }
});

test("macOS retains Keychain lookup and source reporting", async () => {
  const host = load({ platform: "darwin" });
  await host.search();
  assert.equal(
    host.requests[0].options.headers["X-Subscription-Token"],
    "stored-key",
  );
  assert.equal(host.lookups[0][0], "security");
  assert.deepEqual(Array.from(host.lookups[0][1]), [
    "find-generic-password",
    "-s",
    "pi-brave-search",
    "-a",
    "brave-api-key",
    "-w",
  ]);
  await host.status();
  assert.match(host.notifications[0][0], /macOS Keychain/);
  assert.ok(!host.notifications[0][0].includes("stored-key"));
});

test("missing, locked, or empty macOS Keychain gives both setup options", async () => {
  for (const keychain of [new Error("locked"), "\n"]) {
    const host = load({ platform: "darwin", keychain });
    await assert.rejects(host.search(), (error) => {
      assert.match(error.message, /security add-generic-password/);
      assert.match(error.message, /BRAVE_API_KEY takes precedence/);
      return true;
    });
    assert.equal(host.requests.length, 0);
  }
});

test("credentials are resolved for each call", async () => {
  const host = load({ env: { BRAVE_API_KEY: "first-key" } });
  await host.search();
  host.env.BRAVE_API_KEY = "second-key";
  await host.search();
  assert.deepEqual(
    host.requests.map((r) => r.options.headers["X-Subscription-Token"]),
    ["first-key", "second-key"],
  );
});

test("invalid override is redacted and never retried with Keychain", async () => {
  const key = "secret-test-key";
  const host = load({
    platform: "darwin",
    env: { BRAVE_API_KEY: key },
    response: {
      ok: false,
      status: 401,
      text: async () => `Invalid token ${key}`,
    },
  });
  await assert.rejects(host.search(), (error) => {
    assert.match(error.message, /Brave API error 401/);
    assert.match(error.message, /\[REDACTED_API_KEY\]/);
    assert.ok(!error.message.includes(key));
    return true;
  });
  assert.equal(host.requests.length, 1);
  assert.equal(host.lookups.length, 0);
});
