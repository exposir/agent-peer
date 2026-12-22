import assert from "node:assert/strict";
import test from "node:test";

import {
  formatDateTime,
  formatDuration,
  formatRelativeTime,
} from "../src/formatters.mjs";

test("shared formatters preserve dashboard duration boundaries", () => {
  assert.equal(formatDuration(0), "0s");
  assert.equal(formatDuration(65), "1m 05s");
  assert.equal(formatDuration(3661), "1h 01m");
  assert.equal(formatDuration(90061), "1d 01h");
  assert.equal(formatDuration(null), "—");

  const now = Date.parse("2026-12-03T12:00:00.000Z");
  assert.equal(
    formatRelativeTime("2026-12-03T11:58:00.000Z", now),
    "2m 前",
  );
  assert.equal(formatRelativeTime("invalid", now), "invalid");
  assert.equal(formatDateTime("invalid"), "invalid");
});
