# dsh-go-token-usage

[English](README.en.md) | 中文

在 [dsh-go](https://github.com/ccch1mneyyy/dsh-Go) 的「插件」页签查看 Token 用量。默认只统计当前主机的 DSH 会话，可单独开启 **Codex CLI、Antigravity CLI（反重力）和 Claude Code**。面板、输入框上方的状态条和回复脚注都使用本地数据。

<p align="center">
  <img src="https://raw.githubusercontent.com/boyexquisite/dsh-go-token-usage/main/docs/controls.png" width="323" alt="客户端选择与常用操作布局示例">
  <img src="https://raw.githubusercontent.com/boyexquisite/dsh-go-token-usage/main/docs/preview.png" width="323" alt="四个客户端的用量卡，使用示例数据">
</p>

[查看 App 入口（旧版截图）](https://raw.githubusercontent.com/boyexquisite/dsh-go-token-usage/main/docs/panel.jpg)

## 安装与升级

在运行 DSH Web 的主机上，用引擎所属用户执行。先装好 `dsh` 和 `pnpm`。

```sh
npx dsh-go-token-usage@latest install
npx dsh-go-token-usage@latest status
```

安装后在 App 切换一次主机或重开 App。升级了代码或桥接时，重启 DSH Web 后再看面板。显式停用的插件会保持停用，可在插件管理中开启。

- **手机本机引擎**自带桥接。远程主机通过 SSH 接入时需要桥接，安装器会按需下载。DSH Remote 连接不显示原生插件界面。
- **已有桥接**时，可执行 `dsh plugin --profile web add dsh-go-token-usage`，或使用安装器的 `plugin` 子命令。`bridge` 只处理桥接，`install --no-bridge` 跳过桥接。
- **预览变更**用 `install --dry-run`。`--profile <名称>` 默认是 `web`。`--from` 接受 npm 包、压缩包或本地目录，目录会先复制到 `$DSH_HOME/dsh-go/plugins/dsh-go-token-usage`。
- **桥接升级**会校验[固定版本](https://github.com/ccch1mneyyy/dsh-Go/tree/a043d6df6afbe773ac643c2e166096b5beec5675/runtime/bridge/dsh-go-bridge)的逐文件 SHA-256。安装器识别未修改的旧版并备份升级，保留自定义桥接和另行安装的桥接。若旧版导致 DSH 0.3 面板返回 HTTP 400，先看 `status`。只有确定要替换本地改动时才用 `bridge --force`。原目录会保留为 `dsh-go-bridge.bak-<时间戳>`，注册失败时会尝试还原。即使指定 `--force` 也会跳过手机内置桥接。

## 在对话侧栏打开

在同一台主机安装一次即可。打开 DSH Go 的对话侧栏，进入「插件」里的「Token 用量」。DSH 的普通对话和 ACP 入口都支持。Codex 和反重力使用各自的会话编号，原有的「用量」页签仍保留。

外部会话面板需要支持这项功能的 App 和桥接，且该连接能访问同一台主机的 DSH Web。已验证 DSH Go 2.3.3 和桥接 0.5.0。这里的安装器固定提供较早的桥接 0.4.0，可能只显示 DSH 入口。已配好新版桥接时，用 `install --no-bridge` 只装插件。

在 DSH 中默认查看「全部」。在 Codex 和反重力中，已开启统计时默认查看当前客户端，也可以手动选「全部」。侧栏不会自动开启外部日志统计。状态条、每轮脚注和峰谷价面板保留在原生 DSH 对话中。

「客户端」只筛选累计和各时段统计。「本对话」始终跟随当前对话，跨客户端查看时会标明来源。同一对话在多台设备上打开时会同步筛选，重启主机服务后恢复默认。选择「全部」时，客户端占比在近 30 天统计下方。

## 选择客户端

首次只检测日志目录是否存在、能否访问。展开面板底部的「多客户端统计」或检测提示，按需开启。**全部开启**也包含将来检测到的客户端。升级保留已保存的选择，原先只启用了 Codex 和反重力的用户可以单独开启 Claude。

| 客户端 | 默认读取位置 | 指定日志目录 |
|---|---|---|
| DSH | `$DSH_HOME/sessions/` | `DSH_HOME` 指定引擎目录 |
| Codex CLI | `${CODEX_HOME:-~/.codex}/sessions/**/*.jsonl` | `DSH_TOKEN_USAGE_CODEX_DIR` |
| 反重力 | `${ANTIGRAVITY_APP_DATA_DIR:-~/.gemini/antigravity-cli}/conversations/*.db` | `DSH_TOKEN_USAGE_ANTIGRAVITY_DIR` |
| Claude Code | `${CLAUDE_CONFIG_DIR:-~/.claude}/projects/**/*.jsonl` | `DSH_TOKEN_USAGE_CLAUDE_DIR` |

未保存选择时，可在启动引擎前设置 `DSH_TOKEN_USAGE_SOURCES=codex,claude`，或设为 `all`。检测到且启用的客户端会出现在顶部下拉框。选择「全部」可查看累计占比。停用某端后会从合计中移除，保留本地历史缓存。使用同一 `DSH_HOME` 的引擎共享已保存的选择，复制和出图前会复查设置。

「本对话」始终指正在查看的会话。没有匹配记录时显示「—」。切到其他客户端后，面板会标出会话归属，复制和出图会省略筛选范围外的会话。DSH 子智能体仅计入时间窗口与累计。

## 阅读统计

- **用量**等于未缓存输入、缓存读取、缓存写入与输出之和。输出已含的推理 token 不重复加。今日、近 7 天和近 30 天按主机本地日期分组，日均按有记录的天数计算。
- **命中率**使用同一批有完整计数的调用，按 `缓存读取 ÷（未缓存输入 + 缓存读取 + 缓存写入）` 计算，面板最多显示两位小数。极小的非零值和接近全命中的值会保留边界提示。只有部分调用上报时显示「已报命中率」和「已报 / 总调用」。缺少分母的记录仍计入用量，命中率的分子和分母同时排除这些记录。没有有效分母时显示 `—`。
- **常用操作**将「复制统计」「生成图片」「核对」「刷新」收在同一折叠区。dsh-go 1.9.2 使用普通字号时，操作区达到 284 dp 即每行两个按钮。窄屏或大字模式会自动换行。复制结果包含完整整数、命中量和分母。图片按对话和筛选项分别显示，可截图保存。较旧的桥接可能先显示占位图。
- **核对**独立重读所选日志，逐会话比较 token 明细、调用数、日期、模型及缓存覆盖。日志已删除或变短时单列保留的历史。扫描时日志有更新会提示再试。核对较慢时会转入后台，完成后更新面板。
- **状态条与脚注**显示本对话、今日用量和每轮统计。峰谷价面板使用北京时间，节假日表覆盖 2026–2027 年。超出范围时，无法确认的时段不显示峰价或倒计时。价格表是本地快照，实际计价见 [DeepSeek 官方说明](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)。

## 数据和隐私

插件运行时不联网，不保存聊天正文或凭据。外部统计只读取已启用的日志。设置、计数、时间、模型、文件路径和去重标识保存在 `$DSH_HOME/cache/dsh-go-token-usage/`。切换主机或 `DSH_HOME` 会切换账本。日志删除后会保留已记录的用量，安装前已经消失且没有缓存的历史无法恢复。

首次扫描或解析器升级后可能需要重读大量文件，耗时随日志量和设备而变。打开面板后，每 20 秒检查一次变化。短暂的数据库锁或文件占用解除后，下一轮会自动重试。「刷新」也会立即重试读取失败的文件和恢复访问权限的索引。面板区分无数据、零用量、仅缓存、部分异常和读失败。

卡片由主机上的 Python 3 和 Pillow 生成。可用 `DSH_TOKEN_USAGE_PYTHON` 指定可信解释器的绝对路径。没有中文字体时自动使用英文。图片留在插件的 `assets/` 目录，保留最近三张和面板缓存中的卡片。共用插件目录时，其他引擎退出后，其卡片才参与下一次清理。发布包只包含占位图。

<details>
<summary>统计细节与兼容性</summary>

- DSH 按引擎的用量规则处理多代 JSONL 和 zstd 日志。同一次尝试的重复结算覆盖旧值，单独计费的重试保留，跳过继承前缀和压缩摘要。相同会话的多份副本只计一次。旧索引缺少命中率分母时，会尝试用可读日志或可核实的日期和回合明细恢复。
- Codex 默认逐行读到扫描开始时的文件末尾，图片和工具输出撑大的日志也能统计。扫描期间追加的内容留到下次刷新。手动指定的文件大小上限仍然生效。
- Codex 遇到超过 32 MiB 的行会跳过该行并提示「部分异常」，继续读取后面的用量。如果单个文件的超长行合计超过 1 GiB、用量记录合计超过 128 MiB 或行数超过 200 万，插件会停止读取该文件，保留已有统计并提示异常。
- Codex 读取 `token_count`，结合累计值与单次用量处理状态回显、重置和子会话继承。输入内含的缓存读取会先拆出。只有一笔缺少读取量时，可用前后累计值和能对上的单次明细补回原日期。子会话缺少首笔明细时，如果无法判断累计值是否已清零，仅保留能确认的增量，提示部分异常，并将这笔排除在命中率之外。
- 反重力通过 `node:sqlite` 只读访问 `gen_metadata`，统计时兼顾活跃 WAL。如果非空 WAL 暂时缺少配套的共享内存文件，保留已有统计并稍后重试。宿主缺少 SQLite 支持时只影响这一端。
- Claude 按响应合并流式计数，优先使用缓存创建总量，缺失时合计两个有效期的写入量。某个分段缺少消息 ID 时，Claude 会用日志中能唯一对应的请求 ID 或分段 UUID 补齐，索引只保留这些标识的摘要。对应关系有冲突时会提示部分异常。没有稳定 ID 的导出可能无法识别所有副本。
- 反重力和 Claude 按响应 ID 跨文件去重。有稳定 ID 和完整计数时，同一会话的多个数据库副本可逐笔核对，先后写入不同日志的 Claude 分段也能合并。输入、输出分开记录时，只补齐有依据的字段。旧缓存只有文件合计时无法拆出单笔用量。
- 外部索引默认上限为 64 MiB。接近上限时，优先省略仍能重读的旧日志的逐笔明细，保留汇总。如果汇总也放不下，原索引保持不变，面板会提示容量不足。
- DSH 索引为 `index.json` v11，可读 v6–v10。外部索引为 `external-index.json` v1，选择保存在 `external-config.json`。遇到更高版本或权限不匹配会保留原文件。请使用同一用户管理引擎和缓存。
- 插件要求 Node 22.19+，还需满足所装 DSH 的要求。DSH `0.3.0-rc.2` 和 `0.4.0-rc.1` 均声明 Node `^24.22.3 || >=26.13.1`。安卓 proot / FUSE 按实际文件类型检查路径，支持目录内链接。请将 `DSH_HOME` 指向可写的普通目录。Windows 建议使用 WSL，安装器无法直接执行 `.cmd` 和 `.bat` 启动器。

</details>

## 卸载

```sh
dsh plugin --profile web remove dsh-go-token-usage
```

<details>
<summary>开发与发布</summary>

```sh
npm install
npm test
node "$DSH_HOME/skills/dsh-go-plugin/kit/bin/check.mjs" "$PWD" --load
node scripts/release.mjs <version> --dry-run
node scripts/release.mjs <version>
```

`npm test` 会先做引用和 inode 身份检查。发布脚本要求干净的工作树、递增版本、非空变更记录以及未使用的标签，检查本地与远程分支后一起推送提交和标签。默认分支为 `main`，可通过 `--branch` 指定。GitHub Actions 负责发布 npm 包和 GitHub Release。

</details>

## 许可

[MIT](LICENSE)。桥接从 [dsh-Go](https://github.com/ccch1mneyyy/dsh-Go) 上游下载。
