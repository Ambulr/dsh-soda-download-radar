# 下载雷达

DSH 里开始一个下载任务时，自动在后台盯着它：报**百分比 · 已下/总大小 · 速度**，把同一次命令里的多个分块任务合并成一个总进度；速度持续过慢会报警，并按下载域名给换镜像的建议。

## 两个模式，各自开关

1. **顶部进度条**：会话标题栏右侧那一排（会话模式、后台任务、子代理旁边）出现一个胶囊：
   `↓ 42.3% · 1.2 GB/2.9 GB · 6.3 MB/s`
   点开可以看到每个任务、合并后的总进度、最近的报警，并切换下面两个开关。
2. **会话提醒**：下载开始 / 持续过慢 / 下载完成时，往当前会话里说一句。下载跑着的时候对话在等，这三条会跟工具结果一起被模型看到。

两个开关都只在浏览器本地记住（`localStorage`）；「会话提醒」额外同步给 Host 半，不想要时直接关掉。

## 盯的是什么

只认 DSH 自己发起的下载——`pwsh` / `bash` 工具里跑的命令，命令行里出现下面任一：

| 下载器 | 认的输出参数 |
|---|---|
| `curl` | `-o` / `--output` |
| `wget` | `-O` / `--output-document` |
| `aria2c` | `-o` / `--output` |
| `Invoke-WebRequest` | `-OutFile` |
| `Start-BitsTransfer` | `-Destination` |
| `yt-dlp` / `youtube-dl` | `-o` / `--output` |
| `git clone` | 无（只看 URL，进度不可测） |

进度按输出文件大小算；总大小向 URL 发一次 `HEAD`（不支持时退回 `Range: bytes=0-0` 读 `Content-Range`）。一个命令里有多个 URL、只有一个 `-o` 时按「同一个文件的多镜像」处理，合并成一条。

## 慢速报警

默认低于 **200 KB/s** 持续 **15 秒**触发，同一次下载 30 分钟内不重复报警。报警时按域名给建议：

- GitHub → `gh-proxy.com` / `ghfast.top` 镜像或 jsDelivr
- npm → `registry.npmmirror.com`
- PyPI → 清华 / 阿里云源
- HuggingFace → `hf-mirror.com`
- Node 官方源 → npmmirror 镜像
- Docker → 国内 registry mirror

## 配置

**在 DSH 里改，不用碰文件**：设置 → 下载雷达（或插件详情页的「配置」卡片）。保存后立即生效，正在跑的下载也按新阈值算；「恢复默认」会退回内置值（patch 里显式写的基线仍然优先）。

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | true | 总开关 |
| `tickMs` | 1500 | 采样间隔（毫秒） |
| `slowMinKiBps` | 200 | 慢速阈值（KB/s） |
| `slowWindowSec` | 15 | 连续多少秒低于阈值算慢 |
| `slowCooldownSec` | 180 | 两次报警的最小间隔 |
| `sessionNotices` | true | 会话提醒总开关 |
| `progressReportSec` | 0 | >0 时每 N 秒往会话补一条进度（默认只在关键节点说） |
| `onlyMainAgent` | true | 跳过子代理 |
| `keepDoneSec` | 25 | 完成后在进度条里保留多久 |

设置存 `~/.dsh/dsh-download-radar.json`（`DSH_HOME` 存在时用它）；`cordis.patch.yml` 里写的是**基线**，设置页的值覆盖它。

## 数据从哪来

Host 半在 DSH 自己的 webServer 上挂两条同源路由（和 `dsh-startup-screen` 同款做法，不另开端口、不用 CORS）：

- `GET /dsh-download-radar/state` —— 进度快照
- `GET|POST /dsh-download-radar/config` —— 配置读写（`POST { patch }` 或 `{ action: 'reset' }`）

没有 `webServer` 的 profile 里，监测照常跑，只是顶部胶囊和设置页不可用（日志里会有一条 warn）。

## 限制（明确不做的）

- **不扫全系统进程**：只认 DSH 工具事件里的命令行，别的程序（IDM、浏览器、迅雷）下的东西不管。
- **拿不到总大小就只报已下载量**，不硬算百分比（服务器不回 `Content-Length` 时）。
- **下载器把输出写到临时文件**（如 `.part`、`aria2` 的分块文件）时，`-o` 指到临时文件才测得到；只给目录的话测不到。
- 一次工具调用 **1.5 秒内就结束**的下载可能来不及采样，只留一条完成记录。
