import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { resetDashboardStoreForTests } from "../store/use-dashboard-store";
import { makeDetail, makeRound, makeTopic } from "../test/fixtures";
import type { LogState } from "../lib/log-state";
import { Inspector } from "./Inspector";

const mocks = vi.hoisted(() => ({
  detail: null as unknown,
  log: {
    file: "002-codex.log",
    offset: 100,
    events: [{ seq: 1, kind: "text", title: "event" }],
    rawText: "",
    sequenceGap: false,
    awaitingSnapshot: false,
  } as LogState,
  reload: vi.fn(),
}));

vi.mock("../hooks/use-topic-detail", () => ({
  useTopicDetail: () => ({
    detail: mocks.detail,
    loading: false,
    error: null,
    reload: mocks.reload,
  }),
}));

vi.mock("../hooks/use-log-stream", () => ({
  useLogStream: () => ({
    log: mocks.log,
    status: "live",
    error: null,
  }),
}));

const runningTopic = makeTopic("running-topic", "running");
const plannedTopic = makeTopic("planned-topic", "idle", { hasPlan: true });
const idleTopic = makeTopic("idle-topic", "idle");
const topics = [runningTopic, plannedTopic, idleTopic];

describe("@partition inspector interactions", () => {
  beforeEach(() => {
    resetDashboardStoreForTests();
    mocks.detail = makeDetail(runningTopic, [
      makeRound("001-codex.log", 1),
      makeRound("002-codex.log", 2),
    ]);
    mocks.log = {
      file: "002-codex.log",
      offset: 100,
      events: [{ seq: 1, kind: "text", title: "event" }],
      rawText: "",
      sequenceGap: false,
      awaitingSnapshot: false,
    };
  });

  it("preserves a manually selected historical log when rounds refresh", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <Inspector
        topics={topics}
        selectedTopic="running-topic"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );
    const select = screen.getByRole("combobox", { name: "选择轮次日志" });
    await user.selectOptions(select, "001-codex.log");

    mocks.detail = makeDetail(runningTopic, [
      makeRound("002-codex.log", 2),
      makeRound("001-codex.log", 1),
    ]);
    rerender(
      <Inspector
        topics={topics}
        selectedTopic="running-topic"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(
        screen.getByRole("combobox", { name: "选择轮次日志" }),
      ).toHaveValue("001-codex.log");
    });
  });

  it("pauses auto-scroll when the user moves upward and resumes from the bottom button", async () => {
    const { container } = render(
      <Inspector
        topics={topics}
        selectedTopic="running-topic"
        onSelect={vi.fn()}
        onRefresh={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );
    const stream = container.querySelector(".log-stream") as HTMLElement;
    Object.defineProperties(stream, {
      scrollHeight: { value: 1000, configurable: true },
      clientHeight: { value: 200, configurable: true },
      scrollTop: { value: 0, writable: true, configurable: true },
    });
    fireEvent.scroll(stream);
    expect(screen.getByRole("button", { name: "回到底部" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "回到底部" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "回到底部" })).not.toBeInTheDocument();
    });
  });

  it("chooses the default tab by status but preserves a manual tab within the same topic", async () => {
    const user = userEvent.setup();
    const props = {
      topics,
      selectedTopic: "running-topic",
      onSelect: vi.fn(),
      onRefresh: vi.fn(),
      onCollapse: vi.fn(),
    };
    const { rerender } = render(<Inspector {...props} />);
    expect(screen.getByRole("tab", { name: /Live/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    await user.click(screen.getByRole("tab", { name: /Branches/ }));
    mocks.detail = makeDetail(runningTopic, [makeRound("002-codex.log", 2)]);
    rerender(<Inspector {...props} />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Branches/ })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    });

    mocks.detail = makeDetail(plannedTopic, [], {
      plan: { raw: "# plan", nodes: [], decisions: [] },
    });
    rerender(<Inspector {...props} selectedTopic="planned-topic" />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Plan/ })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    });

    mocks.detail = makeDetail(idleTopic);
    rerender(<Inspector {...props} selectedTopic="idle-topic" />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Transcript/ })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    });
  });
});
