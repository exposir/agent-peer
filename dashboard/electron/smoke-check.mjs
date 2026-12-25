// [INPUT]: 依赖 node:fs/promises 与 ./status-summary.mjs 的 summarizePeerOverview 状态汇总器
// [OUTPUT]: 导出 executeSmokeCheck 桌面端全交互自动化冒烟验收引擎（覆盖看板渲染、点击、折叠、清理、视图往返与截图）
// [POS]: dashboard/electron 的内置自检探针模块，在 PEER_DASHBOARD_SMOKE_EXIT_MS 模式下由 main.mjs 触发
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import fs from "node:fs/promises";

import { summarizePeerOverview } from "./status-summary.mjs";

export async function executeSmokeCheck({
  mainWindow,
  localOrigin,
  smokeConsoleErrors,
  smokeScreenshotPath,
  smokeExitMs,
  onScheduleQuit,
  requestQuit,
}) {
  try {
    const response = await fetch(`${localOrigin}/api/overview`, {
      headers: { Accept: "application/json" },
    });
    if (response.status !== 200) {
      throw new Error(`overview returned HTTP ${response.status}`);
    }
    const overview = await response.json();
    const summary = summarizePeerOverview(overview);
    const deadline = Date.now() + 5000;
    let probe = null;
    while (Date.now() < deadline) {
      probe = await mainWindow?.webContents.executeJavaScript(`
        (() => {
          const board = document.querySelector('[data-peer-board]');
          const root = document.querySelector('[data-peer-root]');
          const shell = document.querySelector('[data-peer-shell]');
          return {
            boardMounted: Boolean(board),
            boardChildren: board?.childElementCount ?? 0,
            rootChildren: root?.childElementCount ?? 0,
            columns: document.querySelectorAll('.kanban-column').length,
            overviewLoaded: shell?.getAttribute('data-overview-loaded') === 'true',
            topicCount: Number(shell?.getAttribute('data-topic-count') || 0),
            errors: window.__peerDashboardDiagnostics?.errors ?? [],
          };
        })()
      `);
      if (
        probe?.boardMounted &&
        probe.boardChildren > 0 &&
        probe.rootChildren > 0 &&
        probe.overviewLoaded
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 75));
    }
    if (
      !probe?.boardMounted ||
      probe.boardChildren < 1 ||
      probe.rootChildren < 1 ||
      !probe.overviewLoaded
    ) {
      throw new Error("React board did not mount a non-empty render tree");
    }
    if (probe.errors.length || smokeConsoleErrors.length) {
      throw new Error(
        `renderer errors: ${JSON.stringify([...probe.errors, ...smokeConsoleErrors])}`,
      );
    }
    const interaction = await mainWindow.webContents.executeJavaScript(`
      (async () => {
        const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const waitFor = async (predicate, label) => {
          const deadline = Date.now() + 1800;
          while (Date.now() < deadline) {
            if (predicate()) return;
            await delay(30);
          }
          throw new Error('interaction timeout: ' + label);
        };
        const inspectorButton = document.querySelector('[data-topbar-item="inspector"]');
        const inspectorPanel = document.querySelector('.inspector-panel');
        const inspectorTitle = () =>
          document.querySelector('[data-inspector-topic]')?.getAttribute('data-inspector-topic') ||
          document.querySelector('.inspector-title')?.textContent?.trim() ||
          '';
        const cards = [...document.querySelectorAll('[data-topic-card]')];
        const targetCard =
          cards.find((card) => card.getAttribute('data-topic-card') !== inspectorTitle()) ||
          cards[0];
        if (!targetCard) throw new Error('no topic card available');
        const targetName = targetCard.getAttribute('data-topic-card');
        targetCard.click();
        await waitFor(() => inspectorTitle() === targetName, 'card click selects topic');

        const expandedWidth = inspectorPanel.getBoundingClientRect().width;
        if (expandedWidth < 100) throw new Error('Inspector did not start expanded');
        inspectorButton.click();
        await waitFor(
          () =>
            inspectorPanel.getBoundingClientRect().width < 2 &&
            inspectorButton.getAttribute('aria-label') === '展开检视器',
          'Inspector collapses',
        );
        inspectorButton.click();
        await waitFor(
          () =>
            inspectorPanel.getBoundingClientRect().width > 100 &&
            inspectorButton.getAttribute('aria-label') === '收起检视器',
          'Inspector expands',
        );

        const transcriptTab = [...document.querySelectorAll('[role="tab"]')]
          .find((element) => String(element.textContent).trim().startsWith('Transcript'));
        if (!transcriptTab) throw new Error('Transcript tab missing');
        const detailResponse = await fetch('/api/topics/' + encodeURIComponent(targetName));
        if (detailResponse.status !== 200) {
          throw new Error('topic detail returned HTTP ' + detailResponse.status);
        }
        const topicDetail = await detailResponse.json();
        const expectedTurns = Array.isArray(topicDetail.turns) ? topicDetail.turns.length : 0;
        transcriptTab.click();
        if (expectedTurns > 0) {
          await waitFor(
            () => document.querySelectorAll('[data-turn-card]').length === expectedTurns,
            'Transcript turns render',
          );
        } else {
          await waitFor(
            () => !document.querySelector('.inspector-loading'),
            'Transcript detail settles',
          );
        }
        let transcriptFold = false;
        const transcriptCards = [...document.querySelectorAll('[data-turn-card]')];
        if (expectedTurns > 0) {
          if (transcriptCards.length !== expectedTurns) {
            throw new Error('Transcript card count mismatch');
          }
          const expandedCount = transcriptCards.filter(
            (card) => card.getAttribute('data-expanded') === 'true',
          ).length;
          const expectedExpanded = Math.min(2, expectedTurns);
          if (expandedCount !== expectedExpanded) {
            throw new Error(
              'Transcript default expansion mismatch: ' +
                expandedCount +
                '/' +
                expectedExpanded
            );
          }
          const firstCard = transcriptCards[0];
          const firstToggle = firstCard.querySelector('[data-turn-toggle]');
          if (!firstToggle) throw new Error('Transcript first-turn toggle missing');
          const initiallyExpanded = firstCard.getAttribute('data-expanded') === 'true';
          if (!initiallyExpanded) {
            const preview = firstCard.querySelector('[data-turn-preview]')?.textContent?.trim();
            if (!preview) throw new Error('Transcript collapsed preview is empty');
          }
          firstToggle.click();
          await waitFor(
            () =>
              firstCard.getAttribute('data-expanded') ===
              String(!initiallyExpanded),
            'Transcript single turn toggles',
          );
          firstToggle.click();
          await waitFor(
            () =>
              firstCard.getAttribute('data-expanded') ===
              String(initiallyExpanded),
            'Transcript single turn restores',
          );
          const collapseAll = document.querySelector('[data-transcript-action="collapse-all"]');
          const expandAll = document.querySelector('[data-transcript-action="expand-all"]');
          if (!collapseAll || !expandAll) {
            throw new Error('Transcript all-state controls missing');
          }
          collapseAll.click();
          await waitFor(
            () =>
              [...document.querySelectorAll('[data-turn-card]')].every(
                (card) => card.getAttribute('data-expanded') === 'false',
              ),
            'Transcript collapses all turns',
          );
          expandAll.click();
          await waitFor(
            () =>
              [...document.querySelectorAll('[data-turn-card]')].every(
                (card) => card.getAttribute('data-expanded') === 'true',
              ),
            'Transcript expands all turns',
          );
          transcriptFold = true;
        }

        const attentionColumn = document.querySelector('[data-column="attention"]');
        const collapseAttention = attentionColumn?.querySelector('[aria-label="折叠 Attention"]');
        if (!attentionColumn || !collapseAttention) throw new Error('Attention column missing');
        collapseAttention.click();
        await waitFor(
          () =>
            attentionColumn.getAttribute('data-collapsed') === 'true' &&
            Boolean(attentionColumn.querySelector('.collapsed-column-title')) &&
            Boolean(attentionColumn.querySelector('.collapsed-column-count')),
          'Attention column collapses with title and count',
        );
        attentionColumn.click();
        await waitFor(
          () => attentionColumn.getAttribute('data-collapsed') === 'false',
          'collapsed column rail expands',
        );

        const pinTargetCard =
          attentionColumn.querySelector('[data-topic-card]') ||
          document.querySelector('[data-topic-card]');
        if (!pinTargetCard) throw new Error('No topic card available for pin test');
        const pinnedTopicName = pinTargetCard.getAttribute('data-topic-card');
        const pinButton = pinTargetCard.querySelector('[aria-label="置顶关注"]');
        if (!pinButton) throw new Error('pin button missing');
        pinButton.click();
        const pinnedColumn = document.querySelector('[data-column="pinned"]');
        await waitFor(
          () =>
            pinnedColumn?.getAttribute('data-collapsed') === 'false' &&
            Boolean(pinnedColumn.querySelector('[data-topic-card="' + pinnedTopicName + '"]')),
          'pin expands Pinned and moves card',
        );
        const unpinButton = pinnedColumn
          .querySelector('[data-topic-card="' + pinnedTopicName + '"]')
          ?.querySelector('[aria-label="取消置顶"]');
        if (!unpinButton) throw new Error('unpin button missing');
        unpinButton.click();
        await waitFor(
          () =>
            pinnedColumn.getAttribute('data-collapsed') === 'true' &&
            !pinnedColumn.querySelector('[data-topic-card="' + pinnedTopicName + '"]'),
          'unpin collapses empty Pinned',
        );

        const alertButton = document.querySelector('[data-topbar-item="alerts"]');
        if (!alertButton) throw new Error('alert filter button missing');
        alertButton.click();
        await waitFor(
          () => Boolean(document.querySelector('[data-topbar-item="filter-status"]')),
          'filter summary appears',
        );
        const filterStatus = document.querySelector('[data-topbar-item="filter-status"]');
        if (!String(filterStatus?.textContent).includes('命中')) {
          throw new Error('filter summary has no matched count');
        }
        filterStatus.click();
        await waitFor(
          () => !document.querySelector('[data-topbar-item="filter-status"]'),
          'filter reset removes summary',
        );

        const treeButton = document.querySelector('[data-topbar-item="view-tree"]');
        const boardButton = document.querySelector('[data-topbar-item="view-board"]');
        if (!treeButton || !boardButton) throw new Error('view toggles missing');
        treeButton.click();
        await waitFor(() => Boolean(document.querySelector('.tree-view')), 'tree view renders');
        boardButton.click();
        await waitFor(() => Boolean(document.querySelector('.kanban-board')), 'board view renders');

        const flowTab = document.querySelector('[data-inspector-tab="flow"]');
        if (!flowTab) throw new Error('Inspector flow tab missing');
        flowTab.click();
        await waitFor(
          () => Boolean(document.querySelector('[data-flow-view]')),
          'Inspector embedded flow view renders',
        );

        // Verify Feishu-style single-drawer infinite routing: drill -> depth pill/menu -> back -> forward
        let drawerRouteTested = false;
        const firstFlowNode = document.querySelector('[data-flow-node]');
        if (firstFlowNode) {
          const initialDepth = Number(
            document.querySelector('[data-inspector-dock]')?.getAttribute('data-stack-depth') || '1',
          );
          firstFlowNode.click();
          await waitFor(
            () =>
              Number(
                document.querySelector('[data-inspector-dock]')?.getAttribute('data-stack-depth') || '0',
              ) === initialDepth + 1 &&
              Boolean(document.querySelector('[data-nav-action="back"]')),
            'single drawer pushes depth and shows < back button',
          );
          document.querySelector('[data-nav-action="back"]')?.dispatchEvent(
            new MouseEvent('mouseover', { bubbles: true }),
          );
          await waitFor(
            () => Boolean(document.querySelector('[data-route-stack-menu="back"]')),
            'hovering < opens route stack dropdown',
          );
          document.querySelector('[data-nav-action="back"]')?.click();
          await waitFor(
            () =>
              Number(
                document.querySelector('[data-inspector-dock]')?.getAttribute('data-stack-depth') || '0',
              ) === initialDepth &&
              Boolean(
                document.querySelector('[data-nav-action="forward"]:not(:disabled)'),
              ),
            'back button pops one layer and enables forward button',
          );
          document.querySelector('[data-nav-action="forward"]')?.click();
          await waitFor(
            () =>
              Number(
                document.querySelector('[data-inspector-dock]')?.getAttribute('data-stack-depth') || '0',
              ) === initialDepth + 1,
            'forward button restores drilled layer',
          );
          document.querySelector('[data-nav-action="back"]')?.click();
          await waitFor(
            () =>
              Number(
                document.querySelector('[data-inspector-dock]')?.getAttribute('data-stack-depth') || '0',
              ) === initialDepth,
            'back button returns to base depth',
          );
          drawerRouteTested = true;
        }

        // Verify AI summary ensure endpoint enforces CSRF and responds 200 OK with header
        const ensureSummaryNoCsrf = await fetch('/api/summaries/ensure', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ topics: [] }),
        });
        if (ensureSummaryNoCsrf.status !== 403) {
          throw new Error('/api/summaries/ensure without CSRF returned HTTP ' + ensureSummaryNoCsrf.status);
        }
        const ensureSummaryResp = await fetch('/api/summaries/ensure', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'peer-dashboard',
          },
          body: JSON.stringify({ topics: [] }),
        });
        if (ensureSummaryResp.status !== 200) {
          throw new Error('/api/summaries/ensure returned HTTP ' + ensureSummaryResp.status);
        }

        const deadlockCard = [...document.querySelectorAll('[data-topic-card]')]
          .find((card) =>
            Boolean(card.querySelector('[aria-label^="解除死锁 "]'))
          );
        const deadlockCloseAvailable = Boolean(
          deadlockCard?.querySelector('[aria-label^="解除死锁 "]')
        );
        const attentionClearDeadlocks = document.querySelector(
          '[data-column-action="clear-deadlocks"]'
        );
        if (deadlockCard && !deadlockCloseAvailable) {
          throw new Error('deadlock card close action missing');
        }
        if (deadlockCard && !attentionClearDeadlocks) {
          throw new Error('Attention bulk deadlock clear action missing');
        }
        const runningCloseAvailable = [...document.querySelectorAll('[data-topic-card]')]
          .some((card) =>
            Boolean(card.querySelector('[aria-label^="停止轮次 "]'))
          );
        let inspectorDeadlockAction = false;
        if (deadlockCard) {
          deadlockCard.click();
          await waitFor(
            () => Boolean(document.querySelector('[data-inspector-action="clear-deadlock"]')),
            'Inspector deadlock action renders',
          );
          if (document.querySelector('[role="dialog"]')) {
            throw new Error('deadlock confirmation opened without user action');
          }
          inspectorDeadlockAction = true;
        }

        return {
          passed: true,
          clickTopic: targetName,
          collapsedAndExpanded: true,
          transcriptTurns: expectedTurns,
          transcriptFold,
          pinAndUnpin: pinnedTopicName,
          filterReset: true,
          treeRoundTrip: true,
          deadlockCardAction: deadlockCloseAvailable,
          attentionBulkAction: Boolean(attentionClearDeadlocks),
          runningCloseAction: runningCloseAvailable,
          inspectorDeadlockAction,
          errors: window.__peerDashboardDiagnostics?.errors ?? [],
        };
      })()
    `);
    if (!interaction?.passed || interaction.errors.length) {
      throw new Error(`interaction audit failed: ${JSON.stringify(interaction)}`);
    }
    if (smokeConsoleErrors.length) {
      throw new Error(
        `console errors after interactions: ${JSON.stringify(smokeConsoleErrors)}`,
      );
    }
    const geometry = [];
    mainWindow.showInactive();
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (const width of [1024, 1100, 1280, 1440]) {
      mainWindow.unmaximize();
      mainWindow.setContentSize(width, 820, false);
      await new Promise((resolve) => setTimeout(resolve, 220));
      const result = await mainWindow.webContents.executeJavaScript(`
        (() => {
          const visible = (element) => {
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
          };
          const intersects = (left, right) => {
            const width = Math.min(left.right, right.right) - Math.max(left.left, right.left);
            const height = Math.min(left.bottom, right.bottom) - Math.max(left.top, right.top);
            return width > 0 && height > 0;
          };
          const topbar = document.querySelector('.topbar');
          const items = [...document.querySelectorAll('[data-topbar-item]')]
            .filter(visible)
            .map((element) => ({
              name: element.getAttribute('data-topbar-item'),
              rect: element.getBoundingClientRect(),
            }));
          const topbarButtons = [...document.querySelectorAll('.topbar button')]
            .filter(visible)
            .map((element) => ({
              name: element.getAttribute('aria-label') || element.textContent.trim(),
              rect: element.getBoundingClientRect(),
            }));
          const overlaps = [];
          for (let leftIndex = 0; leftIndex < items.length; leftIndex += 1) {
            for (let rightIndex = leftIndex + 1; rightIndex < items.length; rightIndex += 1) {
              if (intersects(items[leftIndex].rect, items[rightIndex].rect)) {
                overlaps.push([items[leftIndex].name, items[rightIndex].name]);
              }
            }
          }
          const clippedItems = items
            .filter((item) => item.rect.left < -0.5 || item.rect.right > innerWidth + 0.5)
            .map((item) => item.name);
          const clippedButtons = topbarButtons
            .filter((item) => item.rect.left < -0.5 || item.rect.right > innerWidth + 0.5)
            .map((item) => item.name);
          const blockGroups = [
            '.kanban-header',
            '.topic-card',
            '.topic-card-head',
            '.inspector-header',
            '.inspector-title-row',
            '.inspector-actions',
            '.transcript-toolbar',
            '.turn-card-header',
          ];
          const blockOverlaps = [];
          const blockClipped = [];
          for (const selector of blockGroups) {
            for (const container of [...document.querySelectorAll(selector)].filter(visible)) {
              const children = [...container.children]
                .filter(visible)
                .map((element) => ({ name: selector, rect: element.getBoundingClientRect() }));
              const containerRect = container.getBoundingClientRect();
              for (let leftIndex = 0; leftIndex < children.length; leftIndex += 1) {
                if (
                  children[leftIndex].rect.left < containerRect.left - 0.5 ||
                  children[leftIndex].rect.right > containerRect.right + 0.5
                ) {
                  blockClipped.push(selector);
                }
                for (let rightIndex = leftIndex + 1; rightIndex < children.length; rightIndex += 1) {
                  if (intersects(children[leftIndex].rect, children[rightIndex].rect)) {
                    blockOverlaps.push(selector);
                  }
                }
              }
            }
          }
          return {
            width: innerWidth,
            topbarHeight: topbar?.getBoundingClientRect().height ?? 0,
            items: items.length,
            overlaps,
            clippedItems,
            clippedButtons,
            blockOverlaps,
            blockClipped,
          };
        })()
      `);
      if (
        result.overlaps.length ||
        result.clippedItems.length ||
        result.clippedButtons.length ||
        result.blockOverlaps.length ||
        result.blockClipped.length ||
        Math.abs(result.width - width) > 1 ||
        result.topbarHeight > 86
      ) {
        throw new Error(`geometry audit failed: ${JSON.stringify(result)}`);
      }
      const overlapCount = result.overlaps.length + result.blockOverlaps.length;
      const clippedCount =
        result.clippedItems.length +
        result.clippedButtons.length +
        result.blockClipped.length;
      geometry.push(
        `${result.width}:ok(overlap=${overlapCount},clipped=${clippedCount},h=${Math.round(result.topbarHeight)})`,
      );
    }
    if (smokeScreenshotPath) {
      mainWindow.showInactive();
      await new Promise((resolve) => setTimeout(resolve, 80));
      await fs.mkdir(path.dirname(smokeScreenshotPath), { recursive: true });
      const image = await mainWindow.webContents.capturePage();
      await fs.writeFile(smokeScreenshotPath, image.toPNG());
    }
    console.log(
      `[peer-dashboard smoke] server=${localOrigin} loaded=ok overview=200 topics=${overview.topics?.length ?? 0} running=${summary.runningCount} activeAbnormal=${summary.activeAbnormalCount} failed=${summary.failedCount} render=mounted columns=${probe.columns} hydratedTopics=${probe.topicCount} interactions=passed clickTopic=${interaction.clickTopic} transcript=${interaction.transcriptTurns}:${interaction.transcriptFold ? "passed" : "no-turns"} close=card:${interaction.deadlockCardAction ? "yes" : "no"},bulk:${interaction.attentionBulkAction ? "yes" : "no"},running:${interaction.runningCloseAction ? "yes" : "no"},inspector:${interaction.inspectorDeadlockAction ? "yes" : "no"} pin=${interaction.pinAndUnpin} filters=reset view=tree-roundtrip errors=0 geometry=${geometry.join(",")}${smokeScreenshotPath ? ` screenshot=${smokeScreenshotPath}` : ""}`,
    );
    const timer = setTimeout(() => {
      void requestQuit(0);
    }, smokeExitMs);
    timer.unref?.();
    onScheduleQuit?.(timer);
  } catch (error) {
    console.error(`[peer-dashboard smoke] failed: ${error.stack || error.message}`);
    void requestQuit(1);
  }
}
