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

  it("toggles between grouped 主任务 scope and flat 全部 scope in Board view and hides scope toggle in Tree view", async () => {
    const user = userEvent.setup();
    const familyOverview = makeOverview([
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

    const rootsBtn = screen.getByRole("button", { name: "主任务" });
    const allBtn = screen.getByRole("button", { name: "全部" });
    expect(rootsBtn).toHaveAttribute("aria-pressed", "true");
    expect(allBtn).toHaveAttribute("aria-pressed", "false");

    await user.click(allBtn);
    expect(useDashboardStore.getState().boardScope).toBe("all");
    expect(allBtn).toHaveAttribute("aria-pressed", "true");

    await user.click(screen.getByRole("button", { name: "Tree" }));
    expect(screen.queryByRole("button", { name: "主任务" })).not.toBeInTheDocument();
  });
});
