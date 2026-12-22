import { describe, expect, it } from "vitest";

import {
  buildStackUrl,
  buildTopicUrl,
  getDeepLinkedStack,
  getDeepLinkedTopic,
} from "./deep-link";
import {
  EMPTY_FILTERS,
  filterTopics,
  getAgentOptions,
  getRepoOptions,
} from "./filters";
import type { TopicSummary } from "../types";
import { formatModelRoute } from "./format";

function topic(overrides: Partial<TopicSummary> & { name: string }): TopicSummary {
  return {
    status: "idle",
    agent: "codex",
    session: null,
    cwd: "/repo",
    repoName: "repo",
    created: null,
    updatedAt: "2026-12-03T10:00:00.000Z",
    turns: 0,
    parent: null,
    branches: [],
    merged: null,
    hasPlan: false,
    quotaFallbackCount: 0,
    metaMissing: false,
    deadlock: null,
    running: null,
    ...overrides,
  };
}

describe("deep links", () => {
  it("prefers query topic over legacy hash and rejects unsafe names", () => {
    expect(getDeepLinkedTopic("?topic=query", "#topic=hash")).toBe("query");
    expect(getDeepLinkedTopic("", "#topic=legacy")).toBe("legacy");
    expect(getDeepLinkedTopic("?topic=../bad", "")).toBeNull();
    expect(buildTopicUrl("topic.a", "/")).toBe("/?topic=topic.a");
  });

  it("round-trips multi-level infinite route stacks cleanly", () => {
    const url = buildStackUrl(["root", "root.b1", "root.b1.c1"], "/");
    expect(url).toBe("/?topic=root.b1.c1&stack=root%2Croot.b1%2Croot.b1.c1");
    expect(getDeepLinkedStack(url.slice(1))).toEqual([
      "root",
      "root.b1",
      "root.b1.c1",
    ]);
    expect(getDeepLinkedStack("?stack=root,../evil,child")).toEqual([
      "root",
      "child",
    ]);
    expect(buildStackUrl(["only-one"], "/")).toBe("/?topic=only-one");
    expect(buildStackUrl([], "/")).toBe("/");
    // Preserves same-topic split stacks and cyclic infinite route paths
    const cyclicUrl = buildStackUrl(["b1", "b2", "b1"], "/");
    expect(getDeepLinkedStack(cyclicUrl.slice(1))).toEqual(["b1", "b2", "b1"]);
    const selfSplitUrl = buildStackUrl(["b1", "b1"], "/");
    expect(getDeepLinkedStack(selfSplitUrl.slice(1))).toEqual(["b1", "b1"]);
  });
});

describe("filters", () => {
  it("combines query, agent, repo and active-alert filters", () => {
    const topics = [
      topic({ name: "run", status: "running", agent: "codex", repoName: "yike" }),
      topic({ name: "stuck", status: "stalled", agent: "qoder", repoName: "yike" }),
      topic({ name: "old", status: "failed", agent: "codex", repoName: "other" }),
    ];
    expect(
      filterTopics(topics, {
        ...EMPTY_FILTERS,
        query: "yike",
        agent: "qoder",
        attentionOnly: true,
      }).map((item) => item.name),
    ).toEqual(["stuck"]);
    expect(filterTopics(topics, { ...EMPTY_FILTERS, repo: "other" })).toHaveLength(1);
    expect(getAgentOptions(topics)).toEqual(["codex", "qoder"]);
    expect(getRepoOptions(topics)).toEqual(["other", "yike"]);

    const summarized = [
      topic({
        name: "claude-20261222-173329",
        displayTitle: "全球与国内要闻 3 路并行检索",
        displaySummary: "产出 21 条核实新闻简报",
      }),
    ];
    expect(
      filterTopics(summarized, { ...EMPTY_FILTERS, query: "要闻" }),
    ).toHaveLength(1);
    expect(
      filterTopics(summarized, { ...EMPTY_FILTERS, query: "21 条核实" }),
    ).toHaveLength(1);
  });
});

describe("model route formatting", () => {
  it("strips provider prefixes and does not duplicate equal primary/fallback", () => {
    const same = formatModelRoute(
      "group/deepseek-flash-max-1m#max",
      "group/deepseek-flash-max-1m#max",
    );
    expect(same.label).toBe("deepseek-flash-max-1m#max");
    expect(same.label).not.toContain("→");
    expect(same.fullTitle).toContain("group/deepseek-flash-max-1m#max");

    const different = formatModelRoute(
      "codex/gpt-6.2-sol#high",
      "group/deepseek-flash-max-1m#max",
    );
    expect(different.label).toBe(
      "gpt-6.2-sol#high → deepseek-flash-max-1m#max",
    );
  });
});
