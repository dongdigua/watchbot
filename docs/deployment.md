# rootless Podman 部署

使用 `Containerfile` 构建应用镜像，使用用户级 Quadlet 管理应用和浏览器。配置依据 [Podman Quadlet 官方文档](https://docs.podman.io/en/latest/markdown/podman-systemd.unit.5.html)。需要支持所用配置项的 Podman、cgroup v2 和用户级 systemd。

三个文件分别负责：

- `watchbot.pod`：统一启停入口，随用户的 `default.target` 启动。
- `watchbot.container`：应用、环境文件和持久数据目录。
- `watchbot-browser.container`：浏览器及其 512 MiB 内存限制，不加载应用凭据、不挂载应用数据。

`Pod=` 自动建立容器与 pod 的依赖，容器默认随 pod 启动。应用用 `Wants=`、`After=` 引用浏览器的 `.container`，由 Quadlet 转换为服务依赖；启动顺序不代表 MCP 已就绪，应用按已有退避逻辑处理浏览器暂时不可用。pod 共享网络命名空间，应用使用默认 `http://127.0.0.1:8000/mcp`，不发布端口。

## 首次构建与配置

以下操作由用户在沙箱外执行。应用中的 `%h/%N/` 对应 `~/watchbot/`：环境文件为 `.env`，数据目录为 `data/`。已有部署若使用其他路径，应先停服务、备份，再将原环境文件和完整数据目录迁入此处。

```sh
podman build -t localhost/watchbot:latest -f Containerfile .
mkdir -p ~/.config/containers/systemd ~/watchbot/data
cp deploy/*.container deploy/*.pod ~/.config/containers/systemd/
# 仅在目标文件不存在时复制模板，保留已有配置。
cp -n .env.example ~/watchbot/.env
chmod 600 ~/watchbot/.env
chmod 700 ~/watchbot ~/watchbot/data
# 填写实际连接信息和密钥；Gotify 使用基础地址，不带 /message。
```

挂载选项 `:Z,U` 设置 SELinux 私有标签，并按容器用户递归调整宿主机数据目录及其内容的属主，无需手动 `chown`；仅用于应用专用数据目录。宿主机需具备正常的 rootless 映射、DNS、正确时间及服务连通性；内部 HTTPS 使用正确 CA，不关闭证书校验。

```sh
systemctl --user daemon-reload
systemctl --user start watchbot-pod.service
systemctl --user status watchbot-pod.service watchbot.service watchbot-browser.service
journalctl --user -u watchbot.service -f
```

应用日志采用易读文本：首行显示时间、事件和任务/运行等摘要；模型文本保留非空正文行，工具调用及参数合并为一行，调查结果每个字段一行，不插入空白分隔行，可直接阅读，无需 `jq`。`model_output` 事件记录模型返回的普通文本和浏览工具调用参数；结果提交使用 `result_submission` 事件，只显示接受/拒绝状态和拒绝原因，不展开 `submit_result` 参数。完整结论仅在 `investigation_finished` 事件的 `result` 段记录一次，包含校验后的目标、结论、证据及下次检查理由，通过 `task`、`revision`、`run` 关联。工具调用记录表示模型的调用请求，不代表浏览器执行成功；页面正文仍保存在数据库快照中。配置中的服务地址和 API Key 会脱敏，但日志包含任务内容与模型结论，应按任务数据保护。

Quadlet 在生成服务时应用 `[Install]`，不对生成的服务执行 `systemctl enable`。需要退出登录后长期运行时，由用户按宿主机策略配置 lingering。环境变量在应用启动时加载，修改环境文件后执行 `systemctl --user restart watchbot.service`。

只运行一套使用该数据库的服务。机器人没有以 Space User 身份加入任何 Space、数据库绑定的机器人账户发生变化或配置无效时会启动失败，应处理原因，不能自动改选机器人账户。启动后新增或退出 Space 需重启才会改变跟踪范围。

## 浏览器与生命周期

浏览器保留官方镜像的 `tini` 入口，仅以 `Exec=` 替换默认 CMD 为原生 MCP，并开启私网阻止。`AutoUpdate=registry` 使用完整镜像名 `docker.io/lightpanda/browser:latest` 声明更新策略；实际更新需由 `podman auto-update` 或宿主机的 `podman-auto-update.timer` 触发，Quadlet 本身不会启用定时器，也不保证每次启动都拉取最新镜像。详见 [Podman 自动更新文档](https://docs.podman.io/en/latest/markdown/podman-auto-update.1.html)。

当前仅显式限制浏览器内存，不额外设置 CPU、进程数、只读根文件系统或停止超时。容器服务未配置 `Restart=`，故障后不会由各自的 systemd 服务自动重启。pod 使用默认退出策略；停止 pod 服务会一并停止两个容器。

## 停止、更新与备份

```sh
systemctl --user stop watchbot-pod.service
# 停止后备份 ~/watchbot/data，包含可能存在的 SQLite WAL/SHM。
# 保留备份权限，不将备份或环境文件放进 Git。
podman build -t localhost/watchbot:latest -f Containerfile .
podman pull docker.io/lightpanda/browser:latest
cp deploy/*.container deploy/*.pod ~/.config/containers/systemd/
systemctl --user daemon-reload
systemctl --user start watchbot-pod.service
```

从旧版数据库升级（旧库含 `runs` / `observations` / `comments` / `task_inputs` / `goals` / `events` 表）时，停服务、备份后用新镜像跑一次性合并脚本；脚本幂等，输出各项迁移计数，可重复执行：

```sh
podman run --rm -v ~/watchbot/data:/app/data:Z,U \
  localhost/watchbot:latest node src/migrate.ts
```

在线备份应使用 SQLite 备份接口，不能仅复制正在写入的主数据库。恢复时保持目录映射和原绑定身份，并检查计划、证据及发送去重。若进程被强制杀死，重启将遗留运行标为中断，先重新确认任务授权，不重放错过的全部周期。

Memos 评论使用稳定 ID 减少重试重复；Gotify 在发送成功、记账前崩溃的窗口仍可能重复。服务端接收不代表用户已读，后续收紧权限也不能撤回已发送消息。

## 验证范围

已在隔离目录使用官方 generator 的 `--user --dryrun` 生成三个服务，检查单元依赖、环境文件和数据路径、浏览器内存参数及自动更新标签；未构建或启动宿主机容器。需要排查生成错误时，可将 `QUADLET_UNIT_DIRS` 指向只包含这三个文件的目录，运行：

```sh
QUADLET_UNIT_DIRS=/path/to/quadlets \
  /usr/lib/systemd/system-generators/podman-system-generator --user --dryrun
```

generator 路径以发行版为准。宿主机实际构建、镜像行为、资源限制和备份恢复仍需验收。Node 基础镜像当前使用 `node:26-trixie-slim`，尚未固定摘要。开发用 `dev/docker-compose.yml` 保留；临时私网联调与恢复方式见 README。
