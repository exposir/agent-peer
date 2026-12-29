import { describe, expect, it } from "vitest";

import { makeTopic } from "../test/fixtures";
import {
  buildScopeLookup,
  formatHostCoordinator,
  resolveTopicHost,
} from "./host-scope";

describe("host-scope", () => {
  it("maps known host scope prefixes and UUID scopes to their host agent", () => {
    expect(formatHostCoordinator("claude-sess1234567890")).toEqual({
      hostAgent: "claude",
      label: "主 Agent · claude (sess1234)",
      shortLabel: "claude (sess1234)",
    });
    expect(formatHostCoordinator("agy-10de8786-ec8b")).toMatchObject({
      hostAgent: "agy",
      shortLabel: "agy (10de8786)",
    });
    expect(formatHostCoordinator("85e33496-70e9-4a3b-b1ab-92fcdee4f433")).toEqual(
      {
        hostAgent: "claude",
        label: "主 Agent · claude (85e33496)",
        shortLabel: "claude (85e33496)",
      },
    );
    expect(formatHostCoordinator("mystery")).toMatchObject({
      hostAgent: "host",
      shortLabel: "mystery",
    });
  });

  it("builds scope lookups from topics and current maps while skipping default", () => {
    const lookup = buildScopeLookup([
      { scope: "default", lastAgent: "claude", current: { claude: "skip-me" } },
      {
        scope: "codex-host",
        lastAgent: "codex",
        current: { codex: "topic-current" },
        topics: ["topic-a", "topic-b"],
      },
    ]);
    expect(lookup.get("topic-a")).toBe("codex-host");
    expect(lookup.get("topic-b")).toBe("codex-host");
    expect(lookup.get("topic-current")).toBe("codex-host");
    expect(lookup.has("skip-me")).toBe(false);
  });

  it("resolves host coordinators only through peer scopes, never synthesizing an Ensemble host", () => {
    const scoped = makeTopic("claude-20261224-100000", "running", {
      cwd: "/Users/expo/ai-home/repos/agent-peer",
      repoName: "agent-peer",
    });
    const lookup = buildScopeLookup([
      {
        scope: "agy-sess",
        lastAgent: "claude",
        current: { claude: scoped.name },
        topics: [scoped.name],
      },
    ]);
    expect(resolveTopicHost(scoped, lookup)).toEqual({
      key: "scope:agy-sess::/Users/expo/ai-home/repos/agent-peer",
      hostAgent: "agy",
      label: "主 Agent · agy (sess)",
      shortLabel: "agy (sess)",
      repoLabel: "agent-peer",
    });

    const ensembleWorker = makeTopic("ens-run_abc123", "running", {
      cwd: "/Users/expo/.ensemble/worktrees/run_9ccf15a3",
      repoName: "run_9ccf15a3",
    });
    expect(resolveTopicHost(ensembleWorker, new Map())).toBeNull();
  });
});
