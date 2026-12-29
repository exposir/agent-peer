import React from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  resetDashboardStoreForTests,
  useDashboardStore,
} from "../store/use-dashboard-store";
import { makeOverview, makeTopic } from "../test/fixtures";
import { TopBar } from "./TopBar";

const overview = makeOverview([
  makeTopic("running-a", "running"),
  makeTopic("deadlock-b", "deadlock"),
  makeTopic("failed-c", "failed"),
]);

describe("@partition topbar filters and telemetry", () => {
  beforeEach(() => {
    resetDashboardStoreForTests();
  });

  it("shows the matched count and resets all filters in one click", async () => {
    const user = userEvent.setup();
    render(
      <TopBar
        overview={overview}
        connection="live"
        agentOptions={["codex"]}
        repoOptions={["repo"]}
        onGc={vi.fn()}
        onToggleInspector={vi.fn()}
        searchInputRef={React.createRef<HTMLInputElement>()}
      />,
    );
    await user.type(
      screen.getByRole("textbox", { name: "全局搜索" }),
      "deadlock",
    );
    expect(
      screen.getByRole("button", { name: /命中 1\/3/ }),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: /命中 1\/3/ }));
    expect(useDashboardStore.getState().filters).toMatchObject({
      query: "",
      agent: "all",
      repo: "all",
      attentionOnly: false,
    });
    expect(screen.queryByRole("button", { name: /命中/ })).not.toBeInTheDocument();
  });

  it("collapses equal primary/fallback routes to one short model label", () => {
    render(
      <TopBar
        overview={overview}
        connection="live"
        agentOptions={["codex"]}
        repoOptions={["repo"]}
        onGc={vi.fn()}
        onToggleInspector={vi.fn()}
        searchInputRef={React.createRef<HTMLInputElement>()}
      />,
    );
    expect(
      screen.getByText("deepseek-flash-max-1m#max"),
    ).toBeVisible();
    expect(screen.queryByText(/→/)).not.toBeInTheDocument();
  });

  it("shows the configured default_agent model route instead of hardcoded codex_model", () => {
    const routedOverview = {
      ...overview,
      config: {
        default_agent: "agy",
        agy_model: "gemini-4-neon-high",
        codex_model: "group/deepseek1214#max",
      },
    };
    const { container } = render(
      <TopBar
        overview={routedOverview}
        connection="live"
        agentOptions={["agy", "codex"]}
        repoOptions={["repo"]}
        onGc={vi.fn()}
        onToggleInspector={vi.fn()}
        searchInputRef={React.createRef<HTMLInputElement>()}
      />,
    );
    const modelPill = container.querySelector(
      '[data-topbar-item="model"]',
    ) as HTMLElement;
    expect(modelPill).toHaveTextContent("agy · gemini-4-neon-high");
    expect(modelPill.textContent).not.toContain("deepseek1214#max");
    expect(modelPill).toHaveAttribute(
      "title",
      expect.stringContaining("agy_model: gemini-4-neon-high"),
    );
    expect(modelPill).toHaveAttribute(
      "title",
      expect.stringContaining("codex_model: group/deepseek1214#max"),
    );
  });

  it("falls back to codex_model or the first configured *_model without default_agent", () => {
    const codexFallbackOverview = {
      ...overview,
      config: {
        codex_model: "codex/gpt-6.2-sol#high",
        codex_fallback_model: "group/deepseek1214#max",
      },
    };
    const first = render(
      <TopBar
        overview={codexFallbackOverview}
        connection="live"
        agentOptions={["codex"]}
        repoOptions={["repo"]}
        onGc={vi.fn()}
        onToggleInspector={vi.fn()}
        searchInputRef={React.createRef<HTMLInputElement>()}
      />,
    );
    expect(
      first.container.querySelector('[data-topbar-item="model"]'),
    ).toHaveTextContent("gpt-6.2-sol#high → deepseek1214#max");
    first.unmount();

    const claudeOnlyOverview = {
      ...overview,
      config: {
        claude_model: "claude-opus-5-5",
        agy_model: "gemini-4-neon-high",
      },
    };
    render(
      <TopBar
        overview={claudeOnlyOverview}
        connection="live"
        agentOptions={["claude", "agy"]}
        repoOptions={["repo"]}
        onGc={vi.fn()}
        onToggleInspector={vi.fn()}
        searchInputRef={React.createRef<HTMLInputElement>()}
      />,
    );
    expect(screen.getByText("claude-opus-5-5")).toBeVisible();
    expect(screen.queryByText(/gemini-4-neon-high/)).not.toBeInTheDocument();
  });

  it("toggles between 含子Peer, 主任务, and 全部 scopes in Board view and keeps 含子Peer in Tree view", async () => {
    const user = userEvent.setup();
    const familyOverview = makeOverview([
      makeTopic("solo-root", "idle"),
      makeTopic("root-a", "idle", { branches: ["root-a.b1"] }),
      makeTopic("root-a.b1", "running", { parent: "root-a" }),
    ]);
    render(
      <TopBar
        overview={familyOverview}
        connection="live"
        agentOptions={["codex"]}
        repoOptions={["repo"]}
        onGc={vi.fn()}
        onToggleInspector={vi.fn()}
        searchInputRef={React.createRef<HTMLInputElement>()}
      />,
    );

    const orchestratedBtn = screen.getByRole("button", { name: "含子Peer" });
    const rootsBtn = screen.getByRole("button", { name: "主任务" });
    const allBtn = screen.getByRole("button", { name: "全部" });
    expect(orchestratedBtn).toHaveAttribute("aria-pressed", "false");
    expect(rootsBtn).toHaveAttribute("aria-pressed", "true");
    expect(allBtn).toHaveAttribute("aria-pressed", "false");

    await user.click(orchestratedBtn);
    expect(useDashboardStore.getState().boardScope).toBe("orchestrated");
    expect(orchestratedBtn).toHaveAttribute("aria-pressed", "true");

    await user.click(allBtn);
    expect(useDashboardStore.getState().boardScope).toBe("all");
    expect(allBtn).toHaveAttribute("aria-pressed", "true");

    await user.click(screen.getByRole("button", { name: "Tree" }));
    expect(screen.getByRole("button", { name: "含子Peer" })).toBeVisible();
    expect(screen.getByRole("button", { name: "主任务" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "全部" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Canvas" }));
    expect(useDashboardStore.getState().view).toBe("canvas");
    expect(screen.getByRole("button", { name: "含子Peer" })).toBeVisible();
    expect(screen.getByRole("button", { name: "主任务" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "全部" })).not.toBeInTheDocument();
  });
});
