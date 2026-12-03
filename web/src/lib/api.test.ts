import { describe, expect, it } from "vitest";

import { OPS_HEADERS } from "./api";

describe("ops request headers", () => {
  it("carries both the legacy CSRF header and the explicit ops header", () => {
    expect(OPS_HEADERS).toMatchObject({
      "Content-Type": "application/json",
      "X-Requested-With": "peer-dashboard",
      "X-Peer-Dashboard-Op": "1",
    });
  });
});
