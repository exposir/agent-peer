import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as api from "../lib/api";
import { makeTopic } from "../test/fixtures";
import { InspectorComposer } from "./InspectorComposer";

describe("InspectorComposer interactive control plane", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends messages on Cmd+Enter, preserves per-topic drafts, and auto-queues (--wait) when running", async () => {
    const sendSpy = vi.spyOn(api, "sendTopicMessage").mockResolvedValue({
      ok: true,
      topic: "t-idle",
      queued: false,
      message: "已派发",
    });
    const onLive = vi.fn();
    const onCompleted = vi.fn();

    const idleTopic = makeTopic("t-idle", "idle", {
      agent: "claude",
      session: "sess-1",
    });
    const otherTopic = makeTopic("t-running", "running", {
      agent: "codex",
      session: "sess-2",
    });

    const { rerender } = render(
      <InspectorComposer
        topic={idleTopic}
        branches={[]}
        onSwitchToLive={onLive}
        onCompleted={onCompleted}
      />,
    );

    const input = screen.getByPlaceholderText(/发送续聊指令/) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "保留草稿测试" } });

    // Switch to running topic -> draft starts empty, sends with wait: true on Cmd+Enter
    rerender(
      <InspectorComposer
        topic={otherTopic}
        branches={[]}
        onSwitchToLive={onLive}
        onCompleted={onCompleted}
      />,
    );
    expect(screen.getByText("排队")).toBeInTheDocument();
    const runInput = screen.getByPlaceholderText(/自动排队/) as HTMLTextAreaElement;
    expect(runInput.value).toBe("");
    fireEvent.change(runInput, { target: { value: "排队补充检查" } });
    fireEvent.keyDown(runInput, { key: "Enter", metaKey: true });

    await waitFor(() => {
      expect(sendSpy).toHaveBeenCalledWith("t-running", {
        message: "排队补充检查",
        wait: true,
      });
    });
    expect(onLive).toHaveBeenCalledTimes(1);
    expect(onCompleted).toHaveBeenCalledTimes(1);

    // Switch back to idleTopic -> original unsent draft is preserved intact!
    rerender(
      <InspectorComposer
        topic={idleTopic}
        branches={[]}
        onSwitchToLive={onLive}
        onCompleted={onCompleted}
      />,
    );
    expect(
      (screen.getByPlaceholderText(/发送续聊指令/) as HTMLTextAreaElement).value,
    ).toBe("保留草稿测试");
  });

  it("disables silent archive-only merge when only the git branch remains", () => {
    const mergeSpy = vi.spyOn(api, "mergeTopicBranch").mockResolvedValue({
      ok: true,
      topic: "root.b1",
      message: "已合入",
    });
    const branchOnlyTopic = makeTopic("root.b1", "unmerged", {
      parent: "root",
      session: "sess-b1",
      worktreeBranch: "peer/root.b1",
      worktreePath: null,
      worktreeState: "branch-only",
    });
    render(
      <InspectorComposer
        topic={branchOnlyTopic}
        branches={[]}
        onSwitchToLive={vi.fn()}
        onCompleted={vi.fn()}
      />,
    );

    const mergeButton = screen.getByRole("button", { name: /合入主话题/ });
    expect(mergeButton).toBeDisabled();
    expect(mergeButton).toHaveAttribute(
      "title",
      "仅余分支，请用 CLI 恢复或清理",
    );
    expect(
      screen.getByText("仅余分支，请用 CLI 恢复或清理"),
    ).toBeVisible();
    fireEvent.click(mergeButton);
    expect(mergeSpy).not.toHaveBeenCalled();
    expect(screen.getByText("丢弃分支")).toBeEnabled();
  });

  it("triggers 1-click timeout resume, branch merge/drop confirmation, root unmerged rollup, and anchor readonly guard", async () => {
    const sendSpy = vi.spyOn(api, "sendTopicMessage").mockResolvedValue({
      ok: true,
      topic: "t-timeout",
      message: "已续跑",
    });
    const mergeSpy = vi.spyOn(api, "mergeTopicBranch").mockResolvedValue({
      ok: true,
      topic: "root.b1",
      message: "已合入",
    });
    const dropSpy = vi.spyOn(api, "dropTopicBranch").mockResolvedValue({
      ok: true,
      topic: "root.b1",
      message: "已丢弃",
    });

    const timeoutTopic = makeTopic("t-timeout", "failed", {
      session: "sess-to",
      failureReason: "timeout",
    });
    const onLive = vi.fn();
    const onCompleted = vi.fn();

    const { rerender } = render(
      <InspectorComposer
        topic={timeoutTopic}
        branches={[]}
        onSwitchToLive={onLive}
        onCompleted={onCompleted}
      />,
    );

    fireEvent.click(screen.getByText("超时续跑"));
    await waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1);
    });

    // Unmerged branch with worktree -> merge with land: true + drop via ConfirmDialog
    const branchTopic = makeTopic("root.b1", "unmerged", {
      parent: "root",
      session: "sess-b1",
      worktreePath: "/tmp/wt-b1",
    });
    rerender(
      <InspectorComposer
        topic={branchTopic}
        branches={[]}
        onSwitchToLive={onLive}
        onCompleted={onCompleted}
      />,
    );

    fireEvent.click(screen.getByText("合入代码与结论"));
    await waitFor(() => {
      expect(mergeSpy).toHaveBeenCalledWith("root.b1", {
        unmerged: false,
        land: true,
      });
    });

    fireEvent.click(screen.getByText("丢弃分支"));
    fireEvent.click(screen.getByText("确认丢弃"));
    await waitFor(() => {
      expect(dropSpy).toHaveBeenCalledWith("root.b1", false);
    });

    // Root topic with unmerged branch + anchor session
    const anchorRoot = makeTopic("root", "idle", {
      session: "anchor",
      branches: ["root.b1"],
    });
    rerender(
      <InspectorComposer
        topic={anchorRoot}
        branches={[branchTopic]}
        onSwitchToLive={onLive}
        onCompleted={onCompleted}
      />,
    );

    expect(screen.getByText(/锚点主话题仅承载并行分支/)).toBeInTheDocument();
    fireEvent.click(screen.getByText("汇总未合入 (1)"));
    await waitFor(() => {
      expect(mergeSpy).toHaveBeenCalledWith("root", {
        unmerged: true,
        land: false,
      });
    });
  });
});
