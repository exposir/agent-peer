import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(HERE, "..", "scripts", "install-mac-app.sh");

function activeLines(source) {
  return source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

function codesignSignCommands(source) {
  return activeLines(source).filter(
    (line) => /\bcodesign\b/.test(line) && !/\s--verify\b/.test(line),
  );
}

test("install-mac-app.sh never passes cs.* entitlements or Hardened Runtime to ad-hoc signing", async () => {
  const source = await fs.readFile(SCRIPT_PATH, "utf8");
  assert.match(
    source,
    /if \[\[ -n "\$SIGN_ID" && "\$SIGN_ID" != "-" \]\]; then/,
    "Developer ID signing branch must exclude ad-hoc identities",
  );

  const commands = codesignSignCommands(source);
  const adHoc = commands.filter((line) => /--sign\s+-(\s|$)/.test(line));
  assert.ok(
    adHoc.length >= 2,
    `expected dedicated ad-hoc and fallback ad-hoc signing commands, got:\n${commands.join("\n")}`,
  );
  for (const line of adHoc) {
    assert.doesNotMatch(
      line,
      /--entitlements\b/,
      `ad-hoc signing must omit entitlements (AMFI exit 137): ${line}`,
    );
    assert.doesNotMatch(
      line,
      /--options\s+runtime\b/,
      `ad-hoc signing must omit --options runtime: ${line}`,
    );
  }

  const hardened = commands.filter((line) => /--options\s+runtime\b/.test(line));
  assert.ok(hardened.length >= 1, "expected Developer ID Hardened Runtime command");
  for (const line of hardened) {
    assert.match(line, /--sign\s+"\$SIGN_ID"/, `Hardened Runtime must sign with Developer ID: ${line}`);
    assert.match(
      line,
      /--entitlements\s+"\$ENTITLEMENTS"/,
      `Developer ID signing must carry entitlements: ${line}`,
    );
  }

  const entitlementLines = activeLines(source).filter((line) =>
    /--entitlements\b/.test(line),
  );
  assert.ok(entitlementLines.length >= 1);
  for (const line of entitlementLines) {
    assert.match(
      line,
      /--options\s+runtime\b/,
      `entitlements are only valid together with Hardened Runtime: ${line}`,
    );
    assert.doesNotMatch(
      line,
      /--sign\s+-(\s|$)/,
      `entitlements must never appear on an ad-hoc sign command: ${line}`,
    );
  }

  assert.match(
    source,
    /\|\|\s*codesign --force --deep --sign - "\$STAGING"/,
    "failed Developer ID signing must fall back to plain ad-hoc signing without entitlements",
  );
});
