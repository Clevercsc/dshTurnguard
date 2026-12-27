# dsh-turn-guard

`dsh-turn-guard` 是一个 DeepSeek Harness（DSH）插件，用于在中转站的单会话模型轮数上限之前自动压缩上下文，让长任务尽量留在同一个会话中继续执行。

## 功能

- 监听 `assistant/message` 事件，统计当前会话的模型回复轮数。
- 仅在 Agent 进入 `idle` 状态后执行压缩，避免打断正在进行的模型请求。
- 达到 `turnLimit` 后调用 DSH 的 `compaction.compactNow()`。
- 支持总开关、默认轮数、最小会话轮数和压缩后的重新设防间隔。
- 支持按 provider 单独启用/关闭，以及为每个 provider 设置独立轮数。
- provider 默认关闭，只有明确打开的渠道会触发自动压缩。
- 在 DSH 设置页提供可视化配置：
  - 自动读取当前 LLM provider 列表；
  - 新增 provider 自动显示为关闭状态；
  - 已移除的 provider 自动从轮数守卫配置中清理；
  - 总开关和渠道开关使用滑动 Switch；
  - 配置写入失败时显示具体错误。

## 运行要求

- DeepSeek Harness `>= 0.4.0-rc.1`（插件声明：`^0.4.0-rc.1`）。
- 当前 profile 已挂载 DSH 的 compaction service，例如 `dsh-compaction-basic`。
- 需要使用支持 provider 配置的 LLM 插件（通常是 `llm-pi-ai`）。

## 安装

将本项目目录作为 `dsh-turn-guard` 安装或链接到 DSH profile 的 `node_modules`，然后在 profile 的 `cordis.patch.yml` 中加入插件入口：

```yaml
- insert:
    - id: turn-guard
      name: 'dsh-turn-guard'
      config:
        turnLimit: 90
```

重新加载 profile 或在 DSH 插件管理器中重新启用插件。插件激活后，打开 **设置（Ctrl+,）→ 轮数守卫** 即可配置。

## 配置

完整配置示例：

```yaml
- id: turn-guard
  name: 'dsh-turn-guard'
  config:
    enabled: true       # 总开关
    turnLimit: 90       # 默认触发轮数
    rearmAfter: 20      # 压缩后至少再经过多少轮才允许再次压缩
    minTurns: 10        # 少于该轮数的会话不触发
    providers:
      ban:
        enabled: true
        turnLimit: 90
      wb:
        enabled: false
        turnLimit: 90
```

### provider 规则

- `providers` 中没有的 provider 默认不受保护。
- `enabled: false` 的 provider 不会触发压缩。
- provider 的 `turnLimit` 未设置时使用全局 `turnLimit`。
- 设置页会以当前 LLM provider 列表为准自动维护 `providers`：新增渠道加入关闭策略，删除渠道移除旧策略。

## 工作原理

1. Host 端监听 DSH 的 `session/event`，只处理 `assistant/message`。
2. 每个会话维护一个进程内轮数计数器。
3. Host 端监听 `agent/status`，只有状态变为 `idle` 时才检查阈值。
4. 当前 provider 已启用、轮数达到阈值且不在重新设防间隔内时，调用 `compactNow()`。
5. 压缩成功后记录本次压缩轮数，直到达到 `rearmAfter` 才允许下一次压缩。

插件不直接调用 provider API，也不创建新会话；它只复用 DSH 已挂载的 compaction service。

## 设置页实现

Client 模块通过 `remote.settings.describe()` 读取 settings 文档，并定位 `turn-guard` namespace。Host 端通过 `settings.register('turn-guard', Config, ...)` 暴露可读写配置；可编辑字段使用 DSH settings 要求的 `volatile` schema 标记。

设置页进入时会同时读取 LLM namespace 中的 `providers`，将当前渠道与已保存的轮数守卫策略对齐。渠道列表为空时不显示手动新增入口，避免配置与实际 LLM 渠道脱节。

## 故障排查

### 设置页没有“轮数守卫”

确认插件已启用，并关闭设置面板后重新按 **Ctrl+,** 打开。仍没有时，检查插件包是否导出了：

- `./client`
- `./package.json`

### 页面提示“设置服务未就绪”或“读取配置失败”

重新打开设置页，确认 DSH 的 settings service 已完成启动。插件会在 `remote.settings` 可用后再注册页面。

### 点击开关后显示保存失败

页面会保留远程返回的错误文本。常见原因是 settings revision 冲突、插件被重新加载，或当前 profile 没有可写的 `turn-guard` namespace。重新进入页面会读取最新 revision。

### 没有自动压缩

依次确认：

1. 总开关已打开；
2. 当前会话使用的 provider 在渠道列表中，并且渠道开关已打开；
3. `turnLimit` 不小于 `minTurns`；
4. DSH 已挂载 compaction service；
5. Agent 已进入 `idle`，因为插件不会在模型请求进行中强行压缩。

## 开发

主要文件：

- `index.js`：Host 端计数、策略判断、settings namespace 和自动压缩。
- `client.js`：设置页、provider 自动同步和 Switch UI。
- `cordis.patch.yml`：profile 插件入口。
- `docs/DETAIL.md`：插件市场/详情页说明。

修改后可使用以下命令做基础语法检查：

```powershell
node --check index.js
node --check client.js
```

## 许可

当前仓库未附带单独许可证文件；如需公开分发，建议在仓库中补充 `LICENSE` 并明确授权范围。
