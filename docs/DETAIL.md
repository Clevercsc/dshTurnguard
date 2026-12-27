# 轮数守卫 (Turn Guard)

`dsh-turn-guard` 在模型中转站的单会话轮数上限之前自动压缩上下文，让长任务尽量留在同一会话中继续执行。插件按 `assistant/message` 事件计数，在 Agent 进入 `idle` 后调用 DSH 的 `compactNow`，不会打断正在进行的模型请求。

## 配置

在 profile 的 `cordis.patch.yml` 中覆盖本插件行：

```yaml
- id: turn-guard
  name: 'dsh-turn-guard'
  config:
    turnLimit: 90      # 达到该轮数时压缩
    rearmAfter: 20     # 压缩后再过多少轮重新设防
    minTurns: 10       # 小于该轮数的会话不压缩
    providers:
      ban:
        enabled: true  # provider 默认关闭，需明确打开
        turnLimit: 90
```

## 行为

- 只处理 DSH 投递的 `assistant/message` 事件；插件不直接扫描日志文件。
- 只有明确启用的 provider 才会触发压缩，未配置的 provider 默认关闭。
- 压缩只在 `agent/status=idle` 时检查，避免在模型请求中途调用维护操作。
- 压缩失败不会中断会话，会记录警告并等待后续 idle 检查。
- 设置页会自动读取当前 LLM provider 列表，新增渠道显示为关闭，移除渠道会自动清理旧策略。
- 依赖已挂载的压缩后端（`dsh-compaction-basic`）。

## 设置页

在 DSH 中打开 **设置（Ctrl+,）→ 轮数守卫**。页面提供总开关、默认触发轮数和每个 provider 的 Switch 与独立轮数。

provider 列表来自当前 LLM 配置，不需要手动添加渠道；页面进入或配置发生变化时会自动重新读取并对齐策略。
