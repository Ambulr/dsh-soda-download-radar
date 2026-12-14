# dsh-soda-download-radar · 下载雷达

[English](README.md) | **中文**

> DSH 里开始下载，它自动跟着报：**百分比 · 已下/总大小 · 速度**；拆分/多任务合并成一个总进度；速度持续过慢会报警并给换镜像建议。

插件形态：Host + Client bundle，装进 profile 后在会话标题栏右侧多一个进度胶囊。

## 界面长什么样

- **顶部进度条**：`↓ 42.3% · 1.2 GB/2.9 GB · 6.3 MB/s`，点开是任务列表 + 两个开关。
- **会话提醒**：下载开始、慢速报警、下载完成时，往当前会话说一句（走 `agent.inject` / `agent.followup`，不写会话日志）。

两个模式各自开关，可以单开也可以同时开。开关记在浏览器 `localStorage`；会话提醒的开关额外会同步给 Host。

## 它是怎么盯的

不扫全系统进程，也不注入新的事件类型：

1. 监听 `tools/pre-execute`，从 `pwsh` / `bash` 的参数里认下载命令：`curl`、`wget`、`aria2c`、`Invoke-WebRequest -OutFile`、`Start-BitsTransfer -Destination`、`yt-dlp`、`git clone`。没有输出文件的 `Invoke-WebRequest` / 不带 `-o` 的 curl 不算（那是读接口，不是下载）。
2. 起一个 1.5s 的采样循环：`fs.stat` 输出文件大小算已下载量；向 URL 发一次 `HEAD`（不支持就 `Range: bytes=0-0` 读 `Content-Range`）拿总大小；滑动窗口算速度。
3. 同一次命令里多个 URL、只给一个 `-o` → 按「同一文件的多镜像」合并成一条，不重复计数。
4. 低于 `slowMinKiBps` 持续 `slowWindowSec` 秒 → 报警一次（冷却 `slowCooldownSec`），按域名给镜像建议（GitHub / npm / PyPI / HuggingFace / Node / Docker）。
5. 状态和设置走 DSH 自己的 webServer 同源路由（`/dsh-download-radar/state`、`/dsh-download-radar/config`），不另开端口——和 `dsh-startup-screen` 同款做法。

## 装

```
dsh plugin --profile desktop add dsh-soda-download-radar
```

还没发 npm 的时候，从 GitHub 源码装：

```
dsh plugin --profile desktop add github:Ambulr/dsh-soda-download-radar
```

装完重启一次 DSH（Host 半要加载新模块）。之后只改 `client.js` 不用重启，刷新页面即可。

卸载：`dsh plugin --profile desktop remove dsh-soda-download-radar`。

## 自测

```
node test.mjs
```

三个场景，全绿：正常下载（16 MB @ ~5 MB/s）、慢速下载（1 MB @ ~100 KB/s，触发报警）、两个镜像 URL 合并。测试会起本地限速 HTTP 服务、真的用 `curl.exe` 下一遍，然后检查 `/state` 和注入的通知文本。

## 配置

**在 DSH 里改**：设置 → 下载雷达（也可以从插件详情页的「配置」卡片进）。九个字段，开关 + 数字输入，保存后立即生效，不用重启；「恢复默认」退回内置值。

设置存 `~/.dsh/dsh-download-radar.json`；`cordis.patch.yml` 里写的是基线，设置页的值覆盖它。

「顶部进度条」这个开关不进 Host 配置，是**这台机器这个浏览器的本地偏好**（`localStorage['dlr.show']`）——顶部胶囊和它的弹层里都能开关，设置页顶部那一行也能改回来（2026-12-05 补：先前只在弹层里有入口，关掉之后就没有地方能再打开了）。

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | true | 总开关 |
| `tickMs` | 1500 | 采样间隔（毫秒） |
| `slowMinKiBps` | 200 | 慢速阈值 KB/s |
| `slowWindowSec` | 15 | 连续多少秒低于阈值算慢 |
| `slowCooldownSec` | 180 | 两次报警最小间隔 |
| `sessionNotices` | true | 会话提醒总开关 |
| `progressReportSec` | 0 | >0 时每 N 秒往会话补一条进度 |
| `onlyMainAgent` | true | 跳过子代理 |
| `keepDoneSec` | 25 | 完成后在进度条里留多久 |

## 限制（写清楚，别指望）

- **只认 DSH 发起的下载**：IDM、浏览器、迅雷下的东西不管。
- `curl`/`wget` 不带 `-o`、`Invoke-WebRequest` 不带 `-OutFile` → 不算下载任务（内容进 stdout / 内存）。
- 服务器不回 `Content-Length` 时只报已下载量，不硬算百分比。
- 输出参数指向临时文件（`.part`）时测的是临时文件；只给目录（`aria2 -d dir`）测不到。
- 后台任务（`run_in_background`）：命令返回不算完成，靠「文件 15 秒没长」收工——下载完但命令还在等的情况会晚 15 秒报完成。
- **后台下载中途断流（文件没下满）也会被标成完成**：判定只看「文件不再增长」，不比总大小。2026-12-05 实测 Cloudflare 测速端点半路停流（3.8/5 MB）就被记成完成——看到「完成」但文件明显偏小时要自己核一下。
- 一次工具调用里 1.5 秒内跑完的下载可能采不到速度，只留完成记录。

## 踩过的坑

| 坑 | 现象 | 修法 |
|---|---|---|
| `Invoke-WebRequest` 读接口被当成下载 | 每次查 `/state` 都触发一条「开始盯 http://127.0.0.1/state」 | 没有 `-OutFile`/`-o` 的命令一律不认 |
| 后台任务提前报完成 | `run_in_background` 的 curl 命令立刻返回，文件还在长 | 记 `toolEnded` 等文件静止 15s 再收 |
| 多镜像重复计数 | `aria2c -o f url1 url2` 两个任务读同一个文件，进度翻倍 | 合并成一条，镜像记在 `mirrors` |
| 顶部进度条拿不到数据 | bundle 的 Client 半没有 Host Remote 通道 | 一开始用独立端口（同 douyin-panel 的 ws 思路），2026-12-05 改成 webServer 同源路由，端口冲突和 CORS 一起没了 |
| 改完版本重启，插件整个消失、路由 404、设置项也没有 | `package.json` 被 PowerShell 的 `Set-Content -Encoding UTF8` 改过，写成带 BOM 的 UTF-8；loader 的 `JSON.parse` 直接抛错，整包静默跳过 | **别用 PowerShell 改 `package.json`**（PS 5.1 会加 BOM）。用 write 工具或 Node 写；改完 `node -e "JSON.parse(fs.readFileSync(...))"` 验一遍 |
| 设置页「保存」白底白字、开关样式跟宿主不像 | 设置面板里 `--dsw-alias-brand-primary` 是浅色，填充后文字看不清；自造滑钮跟宿主不一致 | 按钮改描边（`label-primary` 边框 + 加粗），开关改宿主同款复选框（`accent-color: var(--dsw-alias-label-primary)`） |
| 命令是 `& dl.ps1`，curl 写在脚本里 | 雷达完全没反应（没有胶囊、没有通知） | 以前只看 `tools/pre-execute` 里那条命令文本。1.2.0 起会读被调用的脚本内容再认（`.ps1 .sh .cmd .bat .mjs .js .py`） |
| `-o "$tmp\part$i.bin"` 变量路径 | 路径被当成相对路径接到 cwd 后面，或 stat 不到 → 进度永远 0 | 先按脚本里的 `$var = '值'` 还原，再拼 cwd；还还原不掉就退成「目录模式」，按该目录里那批文件总大小算 |

## 验证状态

- 2026-12-05：Host 端到端测试全绿（`node test.mjs`）；装进 profile `application: applied`。
- 2026-12-05 重启后**真实下载实测三次**：
  - 20 MB @ 1 MB/s：进度 20% → 41.9% → 63.7% → 100%，速度 0.9 MB/s，开始/完成通知都到；
  - 20 MB @ 500 KB/s：顶部胶囊实测渲染（截图 `↓ 26.6% · 5.3 MB/20.0 MB · 500 KB/s`），位置在标题栏右侧那排最后；
  - 3 MB @ 100 KB/s：第 15 秒触发慢速报警（`54.2% · 1.6 MB/3.0 MB · 97.3 KB/s` + 换渠道建议），完成统计 `33s · 平均 93.1 KB/s`。
- 未验证：`keepDoneSec` 内「完成态胶囊常驻」那版 `client.js` 还没在页面上刷新看过（改动很小，刷新页面即生效）。
- 2026-12-05 v1.1.0：配置搬进 DSH 设置页（设置 → 下载雷达 / 插件详情页配置卡片）。路由的 GET / POST / reset 与 `~/.dsh/dsh-download-radar.json` 落盘已用探针跑通；**页面里的表单渲染待重启后看一眼**。
- 2026-12-05 v1.1.1 / v1.1.2：设置页实测通过——保存与恢复默认都正确落到 `~/.dsh/dsh-download-radar.json`，改阈值立即生效；开关改成宿主同款复选框；「顶部进度条」的开关补进设置页（先前只在胶囊弹层里，关掉就没有入口重开）。12 MB @ ~100 KB/s 实测胶囊全程可见。
- 2026-12-08 v1.2.0：脚本里的下载也能认 —— `node test.mjs` 四个场景全绿（新增《脚本里的下载（变量输出路径 · 多个输出文件）》）。**Host 改动要重启 DSH 才加载**；目录模式会把同目录里的无关文件一起算，分块下载最好用专用目录。

## 作者其他项目

- [dsh-soda-todo-nag](https://github.com/Ambulr/dsh-soda-todo-nag) —— DSH todo 纪律守卫：连续偏离 todo 列表时在工具结果后注入提醒
- [dsh-soda-authoring](https://github.com/Ambulr/dsh-soda-authoring) —— DSH 插件 / skill 制作手册
- [soda-persona-seed](https://github.com/Ambulr/soda-persona-seed) —— DSH 通用底层人格 + 基本记忆
- [soda-memory-seed](https://github.com/Ambulr/soda-memory-seed) —— 记忆框架脱敏版

## 许可

MIT。
