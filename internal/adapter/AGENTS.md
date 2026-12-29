module: internal/adapter/
level: L2
parent: ../AGENTS.md
members:
  adapter.go: 多 Agent 统一调度中枢，封装 CLI 存在性检查、default_agent 优先解析、软超时重检策略、流式逐行日志迭代与日志/用量提取
  agy.go: Antigravity CLI 适配器，驱动 stream-json 流式解析、按 step_update 增量累计用量与会话续接校验
  claude.go: Claude Code CLI 适配器，驱动 stream-json 交互、只读开关与逐行流式会话/用量解析
  codex.go: Codex CLI 适配器，驱动 JSONL 流式解析、流式备份与配额限流备选模型自动降级
  dst.go: DeepSeek Harness CLI 适配器，生成临时 profile 补丁并流式提取会话结果
  opencode.go: OpenCode CLI 适配器，执行会话存在性预检与事件流式输出提取
  pi.go: Pi Agent CLI 适配器，检索本地会话目录树并驱动 JSON 模式流式问答
  qoder.go: Qoder CLI 适配器，注入最大输出 Token、UUIDv4 会话号与只读工具限制
  types.go: 单轮 Agent 调用输入配置（RunOpts）与标准化执行回执（RunResult）结构定义
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
