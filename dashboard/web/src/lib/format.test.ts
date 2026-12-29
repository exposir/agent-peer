import { describe, expect, it } from "vitest";

import {
  formatModelRoute,
  resolveDefaultModelRoute,
  shortModelName,
} from "./format";

describe("model route helpers", () => {
  it("strips group/, codex/ and magpie: prefixes in shortModelName", () => {
    expect(shortModelName("group/deepseek1214#max")).toBe("deepseek1214#max");
    expect(shortModelName("codex/gpt-6.2-sol#high")).toBe("gpt-6.2-sol#high");
    expect(shortModelName("magpie:gemini-4-neon-high")).toBe(
      "gemini-4-neon-high",
    );
    expect(shortModelName("magpie:group/deepseek1214#max")).toBe(
      "deepseek1214#max",
    );
    expect(shortModelName("")).toBe("未配置");
  });

  it("resolves default_agent aliases to canonical <agent>_model entries", () => {
    const cases = [
      ["agy", "agy", "agy_model", "gemini-4-neon-high"],
      ["antigravity", "agy", "agy_model", "gemini-4-neon-high"],
      ["agy-cli", "agy", "agy_model", "gemini-4-neon-high"],
      ["claude", "claude", "claude_model", "claude-opus-5-5"],
      ["claude-code", "claude", "claude_model", "claude-opus-5-5"],
      ["codex", "codex", "codex_model", "gpt-6.2-sol#high"],
      ["codex-cli", "codex", "codex_model", "gpt-6.2-sol#high"],
      ["qoder", "qoder", "qoder_model", "qoder-max"],
      ["qodercli", "qoder", "qoder_model", "qoder-max"],
      ["dst", "dst", "dst_model", "dst-pro"],
      ["dsh", "dst", "dst_model", "dst-pro"],
      ["opencode", "opencode", "opencode_model", "oc-fast"],
      ["oc", "opencode", "opencode_model", "oc-fast"],
      ["pi", "pi", "pi_model", "pi-1"],
    ] as const;
    for (const [alias, canonical, key, model] of cases) {
      const config: Record<string, string> = {
        default_agent: alias,
        [key]: model,
      };
      if (key !== "codex_model") {
        config.codex_model = "group/deepseek1214#max";
      }
      const resolved = resolveDefaultModelRoute(config);
      expect(resolved.label).toBe(`${canonical} · ${model}`);
      expect(resolved.agent).toBe(canonical);
      expect(resolved.fullTitle).toContain(`${canonical}_model: ${model}`);
      if (key !== "codex_model") {
        expect(resolved.fullTitle).toContain(
          "codex_model: group/deepseek1214#max",
        );
      }
    }
  });

  it("attaches codex_fallback_model only for codex and exposes all entries in fullTitle", () => {
    const resolved = resolveDefaultModelRoute({
      default_agent: "codex-cli",
      codex_model: "codex/gpt-6.2-sol#high",
      codex_fallback_model: "group/deepseek1214#max",
      agy_model: "magpie:gemini-4-neon-high",
    });
    expect(resolved.label).toBe("codex · gpt-6.2-sol#high → deepseek1214#max");
    expect(resolved.fallback).toBe("deepseek1214#max");
    expect(resolved.fullTitle).toContain(
      "默认路由：codex · codex/gpt-6.2-sol#high → group/deepseek1214#max",
    );
    expect(resolved.fullTitle).toContain(
      "codex_fallback_model: group/deepseek1214#max",
    );
    expect(resolved.fullTitle).toContain(
      "agy_model: magpie:gemini-4-neon-high",
    );

    const nonCodex = resolveDefaultModelRoute({
      default_agent: "agy",
      agy_model: "gemini-4-neon-high",
      codex_fallback_model: "group/deepseek1214#max",
    });
    expect(nonCodex.fallback).toBeNull();
    expect(nonCodex.label).toBe("agy · gemini-4-neon-high");
  });

  it("shows only the agent name when default_agent has no configured model", () => {
    const resolved = resolveDefaultModelRoute({
      default_agent: "claude",
      codex_model: "group/deepseek1214#max",
    });
    expect(resolved.label).toBe("claude");
    expect(resolved.primary).toBe("未配置");
    expect(resolved.fullTitle).toContain("未配置 claude_model");
    expect(resolved.fullTitle).toContain(
      "codex_model: group/deepseek1214#max",
    );
  });

  it("falls back to codex_model/fallback or the first configured *_model without default_agent", () => {
    const codexRoute = resolveDefaultModelRoute({
      codex_model: "codex/gpt-6.2-sol#high",
      codex_fallback_model: "group/deepseek1214#max",
    });
    expect(codexRoute.label).toBe("gpt-6.2-sol#high → deepseek1214#max");
    expect(codexRoute.agent).toBe("codex");

    const firstModel = resolveDefaultModelRoute({
      codex_fallback_model: "group/deepseek1214#max",
      claude_model: "magpie:claude/claude-opus-5-5",
      agy_model: "gemini-4-neon-high",
    });
    expect(firstModel.label).toBe("claude/claude-opus-5-5");
    expect(firstModel.agent).toBe("claude");

    const empty = resolveDefaultModelRoute({});
    expect(empty.label).toBe("未配置");
    expect(empty.fullTitle).toBe("model route not configured");
    expect(resolveDefaultModelRoute(null).label).toBe("未配置");
  });

  it("keeps legacy formatModelRoute behavior for backward compatibility", () => {
    const same = formatModelRoute(
      "magpie:group/deepseek-flash-max-1m#max",
      "group/deepseek-flash-max-1m#max",
    );
    expect(same.label).toBe("deepseek-flash-max-1m#max");
    expect(same.same).toBe(true);
    const different = formatModelRoute(
      "codex/gpt-6.2-sol#high",
      "group/deepseek-flash-max-1m#max",
    );
    expect(different.label).toBe(
      "gpt-6.2-sol#high → deepseek-flash-max-1m#max",
    );
  });
});
