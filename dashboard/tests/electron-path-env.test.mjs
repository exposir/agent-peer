import assert from "node:assert/strict";
import test from "node:test";

import { buildGuiPath, installGuiPath } from "../electron/path-env.mjs";

test("buildGuiPath restores macOS GUI process tools and preserves existing entries", () => {
  const result = buildGuiPath("/custom/bin:/usr/bin", {
    platform: "darwin",
    homeDir: "/Users/linus",
  });
  const entries = result.split(":");

  assert.equal(entries[0], "/opt/homebrew/bin");
  assert.ok(entries.includes("/usr/local/bin"));
  assert.ok(entries.includes("/Users/linus/.local/bin"));
  assert.ok(entries.includes("/usr/bin"));
  assert.ok(entries.includes("/custom/bin"));
  assert.equal(new Set(entries).size, entries.length);
});

test("installGuiPath mutates the supplied environment only on macOS", () => {
  const env = { PATH: "/usr/bin:/bin" };
  installGuiPath(env, {
    platform: "darwin",
    homeDir: "/Users/linus",
  });
  assert.match(env.PATH, /^\/opt\/homebrew\/bin:/);
  assert.match(env.PATH, /\/Users\/linus\/\.local\/bin/);

  const linuxEnv = { PATH: "/usr/bin:/bin" };
  installGuiPath(linuxEnv, { platform: "linux" });
  assert.equal(linuxEnv.PATH, "/usr/bin:/bin");
});
