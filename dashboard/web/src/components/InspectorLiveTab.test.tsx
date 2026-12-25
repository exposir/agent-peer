import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeRound, makeTopic } from "../test/fixtures";
import type { LogState } from "../lib/log-state";
import { LiveTab } from "./InspectorLiveTab";

const mocks = vi.hoisted(() => ({
  streamArgs: { topic: "", file: null as string | null, enabled: false },
  log: {
    file: "001-codex.log",
    offset: 10,
    events: [],
    rawText: "",
    sequenceGap: false,
    awaitingSnapshot: false,
  } as LogState,
}));

vi.mock("../hooks/use-log-stream", () => ({
  useLogStream: (topic: string, file: string | null, enabled: boolean) => {
    mocks.streamArgs = { topic, file, enabled };
    return { log: mocks.log, status: "live", error: null };
  },
}));

describe("LiveTab latest log tracking", () => {
  beforeEach(() => {
    mocks.streamArgs = { topic: "", file: null, enabled: false };
  });

  it("prefers active running.latestLogFile over stale detail rounds and switches when a new round starts", async () => {
    const user = userEvent.setup();
    const baseRounds = [makeRound("001-codex.log", 1), makeRound("002-codex.log", 2)];
    const runningTopic = makeTopic("t-live", "running", {
      turns: 2,
      running: {
        pid: 1,
        alive: true,
        elapsedSec: 10,
        timeoutSec: 1800,
        uses: [],
        lastLogAgeSec: 2,
        stalled: false,
        latestLogFile: "003-codex.log",
        sid: 2,
        token: "tok",
        children: [],
      },
    });

    const { rerender } = render(
      <LiveTab
        topic={runningTopic}
        rounds={baseRounds}
        turns={[]}
        familyProgress={null}
        parentTopic={null}
        onDrill={vi.fn()}
        onRequestKill={vi.fn()}
      />,
    );

    expect(mocks.streamArgs.file).toBe("003-codex.log");
    const select = screen.getByRole("combobox", {
      name: "选择轮次日志",
    }) as HTMLSelectElement;
    expect(select.value).toBe("003-codex.log");
    expect([...select.options].map((option) => option.value)).toEqual([
      "001-codex.log",
      "002-codex.log",
      "003-codex.log",
    ]);

    // External peer ask starts round 4 -> immediately follow the new latestLogFile
    rerender(
      <LiveTab
        topic={{
          ...runningTopic,
          turns: 3,
          running: { ...runningTopic.running!, latestLogFile: "004-codex.log" },
        }}
        rounds={baseRounds}
        turns={[]}
        familyProgress={null}
        parentTopic={null}
        onDrill={vi.fn()}
        onRequestKill={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(mocks.streamArgs.file).toBe("004-codex.log");
    });

    // Manual historical selection remains sticky while that file still exists
    const manualSelect = screen.getByRole("combobox", {
      name: "选择轮次日志",
    }) as HTMLSelectElement;
    await user.selectOptions(manualSelect, "001-codex.log");
    expect(mocks.streamArgs.file).toBe("001-codex.log");
    rerender(
      <LiveTab
        topic={{
          ...runningTopic,
          turns: 3,
          running: { ...runningTopic.running!, latestLogFile: "005-codex.log" },
        }}
        rounds={baseRounds}
        turns={[]}
        familyProgress={null}
        parentTopic={null}
        onDrill={vi.fn()}
        onRequestKill={vi.fn()}
      />,
    );
    expect(mocks.streamArgs.file).toBe("001-codex.log");
  });
});
