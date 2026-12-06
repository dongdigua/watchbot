# Watchbot

按照 [SPEC.md](SPEC.md) 开发的长期事件追踪服务：读取 Memos 中机器人所在 Space 的笔记，由模型通过 Lightpanda 调查，按每条任务自己的计划复查，在目标有证据确认后发送 Memos 评论和 Gotify。

每条笔记每轮检查使用独立 Agent 和独立浏览器会话，跨轮记忆保存在该任务的 SQLite 记录中。启动时发现的每个 Space 中，任何非机器人账户（即人类作者）的有效顶层笔记都会成为任务，无需标签。停止追踪可归档笔记或将其移出该 Space。升级后，下次同步也会纳入 Space 中已有的无标签笔记。

正文与原作者评论共同定义任务：作者可通过新评论明确更换目标，无需修改正文；正文和作者评论中的有效 HTTPS 链接共同授权浏览主机名。评论链接编辑或删除后重算授权，其他账户与机器人评论不作为任务指令或授权来源。

## 开发与运行

需要 Node.js 24、pnpm 12.21.0，以及支持 `parent` 筛选和创建评论的 Memos API（已验证 26.11.2，26.11.0 不兼容）。本地用 `tsc` 编译后执行 JavaScript；镜像内由 Node 直接剥离类型运行 `src/main.ts`（官方镜像自带 Amaro，本地发行版 node 没有）。
本地 Memos 和浏览器开发环境保留在 [dev/docker-compose.yml](dev/docker-compose.yml)；正式部署使用 Containerfile 和 Quadlet。

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm lint
pnpm build
```

按 [.env.example](.env.example) 配置 Memos、Gotify 和模型。模型仅需 `OPENAI_BASE_URL`、`OPENAI_MODEL`、`OPENAI_REASONING_LEVEL`、`OPENAI_API_KEY` 四个变量，使用 Responses API。reasoning 字符串原样传给上游；限额由网关负责。环境变量在启动时加载，修改 `.env` 后需要重启服务。Gotify 配置基础地址，程序自动追加 `/message`。

在另一个终端启动已准备好的浏览器，不加载应用凭据：

```sh
env -i PATH=/usr/bin:/bin ./lightpanda-x86_64-linux mcp \
  --host 127.0.0.1 --port 8000 --block-private-networks
```

然后启动服务：

```sh
pnpm start
```

浏览器默认端点为 `http://127.0.0.1:8000/mcp`，可用 `LIGHTPANDA_MCP_URL` 指定其他受信端点。服务没有业务 HTTP 端口。启动时一次发现机器人以 Space User 身份加入的全部 Space（一个也没有则拒绝启动）并持久记录机器人身份；机器人身份变化时拒绝猜测，后续也不自动改选。Space 集合变化需重启生效，同一批 Space 内的笔记增删由每小时同步自动接管。

启动完整同步，之后每小时同步正文和评论。同步逐 Space 拉取、逐 Space 提交：某个 Space 读取失败只跳过它，其任务不会被误停用，其他 Space 照常同步；全部 Space 都失败才整轮退避。一个主循环每分钟检查一次：正常同步到点时先完整同步，同步退避期间优先领取到期任务；每轮只执行一条调查，执行及投递前重新读取正文与评论，有任务执行时立即进入下一轮。模型通过 `nextCheck: {at: "2028-02-01T09:00:00+08:00", reason: "…"}` 提交下次检查的具体时间，必须使用带时区的 ISO 8601 字符串；程序默认下限为从现在起 12 小时，上限为从现在起 30 天。同步、调查和投递失败共用一分钟起、最多一小时的指数退避（1、2、4、8、16、32、60 分钟），独立于业务周期；成功后重置连续失败计数。同步重试日志包含错误原因、HTTP 状态（如有）、连续失败次数及下次重试间隔；Memos 请求失败时另记录方法与相对 API 路径，调查重试也保留这些信息，不记录服务地址、查询参数或响应正文。缺来源直接评论请求补充，不调用模型。

在笔记正文或原作者评论中写 `min_interval(10m)` 可手动调整该任务的检查下限，适用于调试或急事，duration 不加引号并由 `parse-duration` 解析。多处设置按 `updateTime` 取最新有效值，同一段文字取最后一个；删除后重新使用仍存在的最新有效设置，全部删除则恢复默认 12 小时。无法解析、小于 1 毫秒或超过 30 天的设置会被忽略。设置变化会触发重新规划，下限不代表固定检查频率；实际周期仍由模型决定。

Gotify 标题由模型在确认结果的 `notification: {title}` 中撰写，正文由程序用结论与证据生成，校验证据后投递，并补充任务链接。未确认目标不会发送 Gotify。调查结论、完成状态和两路发送记录原子保存；评论与 Gotify 各自重试，不因投递失败重复调查。评论指定稳定 ID，Gotify 仍有成功后记账前崩溃可能重复的窗口。

已有机器人评论仅在成功重读有效笔记后，按 Space 与 SPACE/PROTECTED/PUBLIC 的实际差异同步权限；读取失败、停用或删除不改已有评论权限，不自动转为 PRIVATE。用户评论有独立的 Space 和可见性，由用户自行确保机器人可读；服务不修改用户评论权限。

数据保存在 `data/tracker.sqlite`，只有 `scope`、`tasks`、`snapshots`、`outbox` 四张表，页面快照也存入 SQLite；`scope` 一行保存机器人与已发现 Space 列表，旧版单 Space 结构在首次打开时自动升级。SIGINT/SIGTERM 会停止领取新任务、中断当前浏览器与模型调用后退出。重启先重新确认权限，再按已保存的计划恢复任务；只运行一个服务实例。

从旧版（含 `runs` / `observations` / `comments` / `task_inputs` / `goals` / `events` 表）升级时，停服务并备份数据库后执行一次性合并脚本；脚本幂等，可重复运行：

```sh
pnpm migrate                 # 默认 data/tracker.sqlite
pnpm migrate -- /path/to/tracker.sqlite
```

容器部署时用同一数据卷运行 `node src/migrate.ts`，见 [docs/deployment.md](docs/deployment.md)。

## 临时私网联调

用户授权的临时例外必须显式启用：

```sh
# 测试浏览器：不传 --block-private-networks，仍不继承应用凭据。
env -i PATH=/usr/bin:/bin ./lightpanda-x86_64-linux mcp \
  --host 127.0.0.1 --port 8000

pnpm start -- --test-mode
```

此模式允许正文和原作者评论中的 HTTP、IP 和非默认端口链接，仍拒绝凭据 URL、逐次校验精确主机名，且每条任务会话独立。此开关不改变检查周期；调试时在正文或原作者评论中手动写 `min_interval(10m)` 等设置，不快进时钟。

恢复正常运行时，应用去掉 `--test-mode`，浏览器恢复 `--block-private-networks`。手动设置的下限在重启和切换模式后仍有效；调试结束后删除设置即可恢复默认。来源会在重读时按当前模式重新验证。测试期间浏览器可访问私网，只应用于这次已授权联调。

## 验证与预览

```sh
pnpm test:integration
pnpm model:check -- memos/笔记UID
```

普通测试只访问临时 SQLite 和本机协议服务，不调用真实模型或业务服务。它们包含真实服务入口的本机端到端测试，覆盖模型工具循环、证据、完成事务、双路交付和重启去重。

集成测试需要真实浏览器和 Memos；会创建少量明确标记的机器人自有样本，结束后仅清理本次数据，不发送 Gotify。正式作者筛选不放宽。单任务预览只读 Memos，输出结构化结果与快照元数据，不保存计划、不发送评论或通知。预览同样可传 `--test-mode`。

测试与尚未验证的边界见 [开发说明](docs/development.md)，容器与 Quadlet 使用方式见 [部署说明](docs/deployment.md)。rootless Podman 的实际构建、资源和恢复验收由用户在沙箱外执行。

## 凭据

服务连接信息和密钥仅通过环境变量使用。`.env`、数据和编译产物均不提交。不要把实际服务地址、Token 或 `.env` 内容放入代码、文档、日志、模型输入、浏览器环境或镜像。
