import { afterEach, describe, expect, it, vi } from "vitest";

import {
  OPS_HEADERS,
  clearDeadlock,
  clearDeadlocks,
  ensureTopicSummaries,
  fetchOverview,
} from "./api";

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("ops request headers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("carries both the legacy CSRF header and the explicit ops header", () => {
    expect(OPS_HEADERS).toMatchObject({
      "Content-Type": "application/json",
      "X-Requested-With": "peer-dashboard",
      "X-Peer-Dashboard-Op": "1",
    });
  });

  it("posts a single deadlock clear request with the full ops header set", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        ok: true,
        topic: "deadlock-a",
        cleared: true,
        markerRemoved: true,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await clearDeadlock("deadlock-a");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/ops/clear-deadlock",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining(OPS_HEADERS),
        body: JSON.stringify({ topic: "deadlock-a" }),
      }),
    );
  });

  it("posts a batch deadlock clear request", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        ok: true,
        cleared: ["deadlock-a", "deadlock-b"],
        skipped: [],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await clearDeadlocks(["deadlock-a", "deadlock-b"]);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/ops/clear-deadlock",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining(OPS_HEADERS),
        body: JSON.stringify({ topics: ["deadlock-a", "deadlock-b"] }),
      }),
    );
  });

  it("adds force=1 to overview requests only when forced", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse({}));
    vi.stubGlobal("fetch", fetchMock);

    await fetchOverview();
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/overview",
      expect.objectContaining({ headers: expect.any(Object) }),
    );

    await fetchOverview(undefined, { force: true });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/overview?force=1",
      expect.objectContaining({ headers: expect.any(Object) }),
    );
  });

  it("sends the CSRF header on summaries/ensure POST", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ ok: true, enabled: false, queued: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await ensureTopicSummaries(["topic-a"], true);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/summaries/ensure",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "X-Requested-With": "peer-dashboard",
        }),
        body: JSON.stringify({ topics: ["topic-a"], force: true }),
      }),
    );
  });
});
