/**
 * dsh-download-radar — DSH 下载雷达（Host 半）
 *
 * 做什么：DSH 里开始下载任务时自动盯着它，定期算「百分比 + 已下/总大小 + 速度」，
 * 多个分块/多个任务合并成一个总进度；速度持续过慢就报警，并按域名给换渠道建议。
 *
 * 怎么盯：不注入新的事件类型、不碰会话日志，走两条官方通道——
 *   1. tools/pre-execute  —— 从 pwsh/bash 的参数里认出下载命令（curl / wget / aria2c /
 *      Invoke-WebRequest / Start-BitsTransfer / yt-dlp / git clone），拿到 URL 和输出路径；
 *   2. 自己起一个 1.5s 的采样循环 —— 轮询输出文件大小，HEAD 一次拿总大小，算速度。
 * 会话提醒用 agent 自带的 inject / followup；顶部进度条由 client.js 读本地 HTTP 状态。
 *
 * 为什么不用「扫全系统进程」：DSH 里的下载就是 DSH 自己 spawn 的，命令行在
 * tools 事件里就有，比按名字猜进程准得多，也不引入 PowerShell 轮询开销。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = path.dirname(fileURLToPath(import.meta.url));
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const CONFIG_FILE = path.join(DSH_HOME, 'dsh-download-radar.json');
const ROUTE_BASE = '/dsh-download-radar';

export const name = 'dsh-download-radar';
// webServer/connection 用来挂状态与设置路由；没有它们时插件仍可监测，只是 UI 不可用。
export const inject = ['webServer', 'connection'];

const DEFAULTS = {
  enabled: true,
  tickMs: 1500,
  slowMinKiBps: 200,
  slowWindowSec: 15,
  slowCooldownSec: 180,
  sessionNotices: true,
  progressReportSec: 0,
  onlyMainAgent: true,
  keepDoneSec: 25,
};

/** 认得出「这是下载」的命令关键字。 */
const DOWNLOADER_RE = /(^|[\s;&|(])(curl|wget|aria2c|Invoke-WebRequest|Start-BitsTransfer|yt-dlp|youtube-dl|git\s+clone)\b/i;

/** URL 里的尾部标点不算地址。 */
const URL_RE = /https?:\/\/[^\s"'`<>()[\]{}|;^]+/g;

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) dsh-download-radar/0.1';

export function apply(ctx, config) {
  const patchConfig = config && typeof config === 'object' ? config : {};
  // 设置页写的那份优先于 patch；patch 优先于内置默认值。
  const cfg = normalize({ ...DEFAULTS, ...patchConfig, ...readConfigFile() });
  if (!cfg.enabled) return;
  const radar = new DownloadRadar(ctx, cfg, patchConfig);
  ctx.effect(() => radar.start());
  ctx.on('tools/pre-execute', (exec, next) => {
    try {
      radar.onToolStart(exec);
    } catch {}
    return next();
  });
  ctx.on('tools/result', (exec, result) => {
    try {
      radar.onToolEnd(exec, result);
    } catch {}
  });
}

function normalize(config) {
  const raw = { ...DEFAULTS, ...(config && typeof config === 'object' ? config : {}) };
  const num = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  return {
    enabled: raw.enabled !== false,
    tickMs: Math.max(250, Math.trunc(num(raw.tickMs, DEFAULTS.tickMs))),
    slowMinKiBps: num(raw.slowMinKiBps, DEFAULTS.slowMinKiBps),
    slowWindowSec: Math.max(3, num(raw.slowWindowSec, DEFAULTS.slowWindowSec)),
    slowCooldownSec: Math.max(10, num(raw.slowCooldownSec, DEFAULTS.slowCooldownSec)),
    sessionNotices: raw.sessionNotices !== false,
    progressReportSec: num(raw.progressReportSec, DEFAULTS.progressReportSec),
    onlyMainAgent: raw.onlyMainAgent !== false,
    keepDoneSec: Math.max(3, num(raw.keepDoneSec, DEFAULTS.keepDoneSec)),
  };
}

/* ------------------------------------------------------------------ */
/* 命令行解析：从一条 pwsh/bash 命令里拆出「下载了什么、存到哪」        */
/* ------------------------------------------------------------------ */

function stripQuotes(value) {
  const s = String(value || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function trimUrlPunct(url) {
  return String(url).replace(/[),.;:!?'"]+$/g, '');
}

const OUT_PATH_PATTERNS = [
  /-OutFile\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i,
  /-Destination\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i,
  /--output-document\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i,
  /--output\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i,
  /(?:^|\s)-O\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i,
  /(?:^|\s)-o\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i,
];

// 丢弃型输出（NUL、/dev/null…）不是文件，别当下载任务盯 ——
// 否则 `curl -o NUL -w "%{http_code}" ...` 这种测速 / 只取状态码的命令，
// 会在标题栏挂一个永远停在 0% 的胶囊（2026-12-08 主人实测撞到）。
function isDiscardOut(value) {
  const v = String(value || '').trim().toLowerCase();
  return v === 'nul' || v === 'nul:' || v === '/dev/null'
    || v === '/dev/stdout' || v === '/dev/stderr';
}

/** 一条命令（或展开后的脚本文本）里所有的输出路径，按出现顺序去重。 */
function findAllOutPaths(command) {
  const found = [];
  for (const re of OUT_PATH_PATTERNS) {
    const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
    let match;
    while ((match = global.exec(command)) !== null) {
      const value = stripQuotes(match[1] || match[2] || match[3] || '');
      if (!value || value.startsWith('-')) continue;
      if (isDiscardOut(value)) continue;
      if (found.includes(value)) continue;
      found.push(value);
    }
  }
  return found;
}

function findOutPath(command) {
  // 顺序有讲究：先认长参数，再认 -o / -O，避免 -OutFile 被 -o 抢先吃掉。
  return findAllOutPaths(command)[0] || null;
}

/* ---- 脚本里的下载：命令是 `& "xxx.ps1"` 时也要认得出来 ---- */

/** 命令里引用的脚本文件（绝对路径），扩展名限定成会被执行的几类。 */
const SCRIPT_REF_RE = /([A-Za-z]:[\\/][^"'|;&()\r\n]*?\.(?:ps1|sh|cmd|bat|mjs|js|py))\b/gi;
const SCRIPT_MAX_BYTES = 256 * 1024;

/**
 * 命令本身没有 curl/wget 字眼时，看一眼它调用的脚本里写了什么。
 * 只读、只读第一个命中的脚本；文件不存在或太大就放弃。
 */
function expandScriptCommand(command, exec) {
  if (!command) return command;
  if (DOWNLOADER_RE.test(command)) return command;
  const base = agentCwd(exec) || process.cwd();
  for (const match of command.matchAll(SCRIPT_REF_RE)) {
    const ref = match[1];
    const file = path.isAbsolute(ref) ? ref : path.resolve(base, ref);
    try {
      const st = fs.statSync(file);
      if (!st.isFile() || st.size > SCRIPT_MAX_BYTES) continue;
      const text = fs.readFileSync(file, 'utf8');
      if (!DOWNLOADER_RE.test(text)) continue;
      // 命令 + 脚本文本拼在一起继续解析：URL / 变量 / -o 都在脚本文本里
      return `${command}\n${text}`;
    } catch {}
  }
  return command;
}

/** 从脚本文本里扒 `$var = '值'` 这种简单赋值，够拼出静态目录就行。 */
function scriptVariables(text) {
  const vars = new Map();
  const re = /(?:^|\n)[ \t]*\$([A-Za-z_][\w]*)[ \t]*=[ \t]*(?:'([^'\r\n]*)'|"([^"\r\n]*)")/g;
  for (const match of text.matchAll(re)) {
    const value = match[2] ?? match[3] ?? '';
    if (!vars.has(match[1])) vars.set(match[1], value);
  }
  return vars;
}

function applyVariables(text, vars) {
  if (!text || !vars || vars.size === 0) return text;
  return text.replace(/\$([A-Za-z_][\w]*)/g, (whole, name) => (vars.has(name) ? vars.get(name) : whole));
}

/** 还剩 `$var` / `%VAR%` / `*` / `{` 之类就是没法直接 stat 的路径。 */
function hasUnresolved(text) {
  return /[$%{}*]/.test(String(text || ''));
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * `Z:\dir\part$i.bin` 这种：目录是死的，文件名是活的 ->
 * 按「目录里匹配的一批文件总大小」算进度（分块下载每段一个文件正是这样）。
 */
function toDirPlan(rawPath) {
  const match = /^(.*[\\/])([^\\/]*)$/.exec(String(rawPath || ''));
  if (!match) return null;
  const dir = match[1].replace(/[\\/]+$/, '');
  if (!dir || hasUnresolved(dir)) return null;
  const name = match[2] || '*';
  const star = '\u0000';
  const pattern = name.replace(/\$[A-Za-z_:][\w:]*|%[A-Za-z_][\w]*%/g, star).replace(/[*?{}\[\]()]/g, star);
  const body = pattern.split(star).map(escapeRegExp).join('.*');
  try {
    return { dirPath: dir, nameRe: new RegExp(`^${body}$`, 'i') };
  } catch {
    return null;
  }
}

/** 目录模式下把「目录里匹配的一批文件」大小加起来（分块下载各写各的段）。 */
function sumDir(dir, nameRe) {
  try {
    let sum = 0;
    for (const entry of fs.readdirSync(dir)) {
      if (nameRe && !nameRe.test(entry)) continue;
      try {
        const st = fs.statSync(path.join(dir, entry));
        if (st.isFile()) sum += st.size;
      } catch {}
    }
    return sum;
  } catch {
    return null;
  }
}

function agentCwd(exec) {
  try {
    const session = exec?.agent?.session;
    const candidates = [
      session?.header?.cwd,
      session?.meta?.cwd,
      session?.cwd,
      exec?.arguments?.workdir,
      exec?.agent?.workingDirectory,
    ];
    for (const value of candidates) {
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  } catch {}
  return null;
}

function resolveOutPath(raw, exec) {
  if (!raw) return null;
  if (path.isAbsolute(raw)) return raw;
  const base = agentCwd(exec) || process.cwd();
  return path.resolve(base, raw);
}

function planBatch(exec) {
  if (!exec || typeof exec.name !== 'string') return null;
  const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
  let command = typeof args.command === 'string'
    ? args.command
    : typeof args.cmd === 'string'
      ? args.cmd
      : typeof args.input === 'string'
        ? args.input
        : '';
  if (!command) return null;
  // 命令只是 `& script.ps1` / `node x.mjs` 时，把脚本内容读出来继续认（2026-12-08 补）
  command = expandScriptCommand(command, exec);
  if (!DOWNLOADER_RE.test(command)) return null;

  const urls = [];
  const seen = new Set();
  for (const match of command.matchAll(URL_RE)) {
    const url = trimUrlPunct(match[0]);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  if (urls.length === 0) return null;

  const rawOut = findOutPath(command);
  const isClone = /git\s+clone\b/i.test(command);

  // 输出路径可能有三种情况：
  //   1. 普通静态路径 —— 直接 stat 那个文件；
  //   2. 一次写好几个文件（分块 / 多段）—— 目录相同就按目录汇总；
  //   3. -o 后面是脚本变量（$tmp\part$i.bin）—— 先按简单赋值还原，还原不掉再按目录汇总。
  const vars = scriptVariables(command);
  const resolvedOuts = findAllOutPaths(command)
    .map((raw) => {
      // 顺序要紧：先还原变量再拼 cwd，否则 $tmp 会被当成相对路径接到工作目录后面。
      const expanded = applyVariables(raw, vars);
      if (hasUnresolved(expanded)) return expanded;
      return resolveOutPath(expanded, exec);
    })
    .filter(Boolean);
  const staticOuts = resolvedOuts.filter((p) => !hasUnresolved(p));
  const dynamicOuts = resolvedOuts.filter((p) => hasUnresolved(p));

  let outPath = null;
  let dirPlan = null;
  if (staticOuts.length >= 2) {
    const dirs = [...new Set(staticOuts.map((p) => path.dirname(p).toLowerCase()))];
    if (dirs.length === 1) {
      dirPlan = { dirPath: path.dirname(staticOuts[0]), nameRe: null };
    } else {
      outPath = staticOuts[0];
    }
  } else if (staticOuts.length === 1) {
    outPath = staticOuts[0];
  } else if (dynamicOuts.length > 0) {
    dirPlan = toDirPlan(resolveOutPath(dynamicOuts[0], exec));
  }
  // curl -O / --remote-name：文件名取 URL 尾巴，落在 cwd
  if (!outPath && !dirPlan && /(?:^|\s)(?:-O|--remote-name)(?:\s|$)/.test(command)) {
    const guess = fileNameOf(urls[0]);
    if (guess && !/[\\/]/.test(guess)) {
      const candidate = resolveOutPath(decodeURIComponent(guess), exec);
      if (candidate && !hasUnresolved(candidate)) outPath = candidate;
    }
  }

  // Invoke-WebRequest / curl 不带 -OutFile / -o 时是把内容读进内存或打到 stdout，
  // 那不是「下载任务」——不认，否则一次接口查询就会被当成下载盯上。
  if (!outPath && !dirPlan && !isClone) return null;

  // 一个命令里多个 URL 但只有一个 -o：那是 aria2c 的多镜像（同一份文件），
  // 别拆成多个任务重复计数，只留第一条 URL，其余记成镜像。
  const multipleUrls = urls.length > 1;
  const sharedOutput = multipleUrls && outPath !== null;

  const dirPath = dirPlan ? dirPlan.dirPath : null;
  const nameRe = dirPlan ? dirPlan.nameRe : null;
  let tasks;
  if (dirPlan) {
    // 目录模式：分块下载每段一个文件、名字还是变量，文件名对不上号 ——
    // 合并成一个任务，总大小 = 各 URL 的 Content-Length 之和。
    tasks = [{ url: urls[0], urls: urls.slice(), outPath: null, dirPath, nameRe, index: 0, mirrors: [] }];
  } else if (sharedOutput) {
    tasks = [{ url: urls[0], outPath, dirPath: null, nameRe: null, index: 0, mirrors: urls.slice(1) }];
  } else {
    tasks = urls.map((url, index) => ({
      url,
      outPath: multipleUrls ? null : outPath,
      dirPath: null,
      nameRe: null,
      index,
    }));
  }

  const first = tasks[0];
  const labelBase = dirPath
    ? path.basename(dirPath)
    : rawOut
      ? path.basename(rawOut)
      : fileNameOf(urls[0]);
  return {
    command,
    outPath,
    tasks,
    background: args.run_in_background === true,
    label: labelBase || hostOf(urls[0]) || '下载任务',
    multipleUrls,
  };
}

function fileNameOf(url) {
  try {
    const u = new URL(url);
    const tail = u.pathname.split('/').filter(Boolean).pop();
    return tail ? decodeURIComponent(tail) : u.hostname;
  } catch {
    return null;
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 诊断 / 文案                                                         */
/* ------------------------------------------------------------------ */

const MIRROR_HINTS = [
  [/github\.com|githubusercontent\.com|codeload\.github/i,
    'GitHub 直连经常被掐：在地址前加 https://gh-proxy.com/ 或 https://ghfast.top/ 走镜像，或改用 jsDelivr 的 CDN 链接。'],
  [/registry\.npmjs\.org|npmjs\.com/i,
    'npm 源慢：换成 https://registry.npmmirror.com/（.npmrc 里 registry= 那行），或者 pnpm config set registry。'],
  [/pypi\.org|files\.pythonhosted\.org/i,
    'PyPI 慢：换清华源 https://pypi.tuna.tsinghua.edu.cn/simple，或阿里云 https://mirrors.aliyun.com/pypi/simple/。'],
  [/huggingface\.co|hf\.co/i,
    'HuggingFace 慢：用 https://hf-mirror.com 替换域名，或设 HF_ENDPOINT=https://hf-mirror.com。'],
  [/nodejs\.org/i,
    'Node 官方源慢：换 https://npmmirror.com/mirrors/node/（或阿里云镜像）。'],
  [/download\.deepseek\.com/i,
    'DeepSeek 官方下载源慢：先试试换网络（移动热点/VPN 出口），没有镜像可换。'],
  [/docker\.com|docker\.io|ghcr\.io/i,
    'Docker 拉取慢：配国内 registry mirror（阿里云/腾讯云容器镜像服务），别直连 docker.io。'],
];

function channelHint(url) {
  const host = hostOf(url);
  if (!host) return '换个镜像或代理再下一次。';
  for (const [re, hint] of MIRROR_HINTS) {
    if (re.test(host)) return hint;
  }
  return `换一个更近的镜像 / 代理再试（当前走 ${host}）。`;
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '?';
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[i]}`;
}

function formatSpeed(bps) {
  const n = Number(bps);
  if (!Number.isFinite(n) || n <= 0) return '0 KB/s';
  return `${formatBytes(n)}/s`;
}

/* ------------------------------------------------------------------ */
/* 主体                                                                */
/* ------------------------------------------------------------------ */

class DownloadRadar {
  constructor(ctx, cfg, patchConfig = {}) {
    this.ctx = ctx;
    this.cfg = cfg;
    this.patchConfig = patchConfig;
    /** batchId -> batch */
    this.batches = new Map();
    /** toolCallId -> batchId */
    this.byCall = new Map();
    this.timer = null;
    this.server = null;
    this.portInUse = false;
  }

  start() {
    this.startTimer();
    const disposeRoutes = this.registerRoutes();
    return () => {
      try {
        clearInterval(this.timer);
      } catch {}
      this.timer = null;
      try {
        disposeRoutes();
      } catch {}
      this.batches.clear();
      this.byCall.clear();
    };
  }

  startTimer() {
    if (this.timer) {
      try {
        clearInterval(this.timer);
      } catch {}
    }
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch {}
    }, this.cfg.tickMs);
    this.timer.unref?.();
  }

  /* ---------------- tools 事件 ---------------- */

  onToolStart(exec) {
    if (!this.cfg.enabled) return;
    if (!exec || typeof exec.name !== 'string') return;
    const plan = planBatch(exec);
    if (!plan) return;
    const callId = String(exec.callId || randomUUID());
    if (this.byCall.has(callId)) return;

    const now = Date.now();
    const batch = {
      id: randomUUID(),
      callId,
      agent: exec.agent || null,
      agentId: exec.agent?.id ? String(exec.agent.id) : null,
      tool: exec.name,
      command: plan.command.slice(0, 500),
      label: plan.label,
      startedAt: now,
      endedAt: null,
      status: 'running',
      tasks: plan.tasks.map((item) => ({
        url: item.url,
        urls: Array.isArray(item.urls) && item.urls.length > 1 ? item.urls.slice() : undefined,
        outPath: item.outPath,
        dirPath: item.dirPath || null,
        nameRe: item.nameRe || null,
        mirrors: Array.isArray(item.mirrors) ? item.mirrors : [],
        downloaded: 0,
        total: null,
        speed: 0,
        samples: [],
        probed: false,
        probing: false,
        startedAt: now,
        doneAt: null,
        status: 'running',
      })),
      alerts: [],
      lastWarnAt: 0,
      lastReportAt: 0,
      slowTicks: 0,
      startNotified: false,
      doneNotified: false,
      background: plan.background === true,
      toolEnded: false,
      toolFailed: false,
      lastGrowthAt: now,
    };
    this.batches.set(batch.id, batch);
    this.byCall.set(callId, batch.id);
    this.trim();
  }

  onToolEnd(exec, result) {
    const callId = String(exec?.callId || '');
    const batchId = callId ? this.byCall.get(callId) : null;
    if (!batchId) return;
    this.byCall.delete(callId);
    const batch = this.batches.get(batchId);
    if (!batch || batch.status !== 'running') return;

    const failed = Boolean(result?.isError);
    if (batch.background) {
      // 后台任务（run_in_background）只代表「命令已经交出去了」，下载本身还在跑：
      // 别在这里判完成，等文件不再增长 / 追平总大小再收。
      batch.toolEnded = true;
      batch.toolFailed = failed;
      return;
    }
    this.finishBatch(batch, failed ? 'failed' : 'done');
  }

  finishBatch(batch, status) {
    if (batch.status !== 'running') return;
    const endedAt = Date.now();
    // 先把 batch.status 置成终态：sampleBatch 末尾发现所有 task 都结束时还会
    // 调一次 finishBatch，batch.status 不是 running 就会被它直接挡回去。
    batch.status = status;
    batch.endedAt = endedAt;
    // 最后再采一次文件大小（task 还是 running，sampleBatch 才会读 stat）。
    // 原来这里是先改 task.status 再 sampleBatch，循环里直接 continue，等于没采。
    this.sampleBatch(batch, endedAt);
    // 2026-12-17：后台任务靠「文件 15 秒没长」收工，中途断流（文件没下满）也会被记成完成。
    // 已知总大小时按下载量核一遍：没下满 = incomplete，不冒充「下载完成」。
    if (status === 'done') {
      const summary = this.summaryOf(batch);
      if (summary.knownTotal && summary.total > 0 && summary.downloaded < summary.total) {
        status = 'incomplete';
        batch.status = 'incomplete';
      }
    }
    for (const task of batch.tasks) {
      if (task.status === 'running') {
        task.status = status;
        task.doneAt = endedAt;
      }
    }
    if (!batch.doneNotified) {
      batch.doneNotified = true;
      this.notifyDone(batch);
    }
  }

  /* ---------------- 采样 ---------------- */

  tick() {
    const now = Date.now();
    for (const batch of this.batches.values()) {
      if (batch.status !== 'running') continue;
      this.sampleBatch(batch, now);
      if (batch.status !== 'running') continue;
      // 后台任务：命令早就返回了，靠「文件 15 秒没长」判定收工
      if (batch.background && batch.toolEnded && now - batch.lastGrowthAt > 15000) {
        this.finishBatch(batch, batch.toolFailed ? 'failed' : 'done');
        continue;
      }
      this.maybeWarn(batch, now);
      this.maybeReport(batch, now);
      if (!batch.startNotified) {
        batch.startNotified = true;
        this.notifyStart(batch);
      }
    }
    this.pruneDone(now);
  }

  sampleBatch(batch, now) {
    for (const task of batch.tasks) {
      if (task.status !== 'running') continue;
      let size = null;
      if (task.dirPath) {
        size = sumDir(task.dirPath, task.nameRe);
      } else if (task.outPath) {
        try {
          const st = fs.statSync(task.outPath);
          if (st.isFile()) size = st.size;
        } catch {}
      }
      if (size === null) {
        // 还没有落盘文件：拿上一次的值占位，别把速度打成负的
        size = task.downloaded;
      }
      if (size > task.downloaded) {
        task.downloaded = size;
        batch.lastGrowthAt = now;
      }

      task.samples.push({ t: now, bytes: task.downloaded });
      while (task.samples.length > 10) task.samples.shift();

      const first = task.samples[0];
      const dt = (now - first.t) / 1000;
      if (dt >= 2) {
        task.speed = Math.max(0, (task.downloaded - first.bytes) / dt);
      }

      if (!task.probed && !task.probing) this.probeTotal(batch, task);

      if (task.total && task.downloaded >= task.total) {
        task.status = 'done';
        task.doneAt = now;
      }
    }

    if (batch.tasks.every((task) => task.status !== 'running')) {
      this.finishBatch(batch, 'done');
    }
  }

  probeTotal(batch, task) {
    task.probing = true;
    const urls = Array.isArray(task.urls) && task.urls.length > 1 ? task.urls : [task.url];
    Promise.all(urls.map((url) => probeContentLength(url).catch(() => null)))
      .then((totals) => {
        const known = totals.filter((n) => Number.isFinite(n) && n > 0);
        if (known.length === 0) return;
        // 多段下载时每段地址都 HEAD 一次，总大小相加
        task.total = known.reduce((sum, n) => sum + n, 0);
      })
      .catch(() => {})
      .finally(() => {
        task.probed = true;
        task.probing = false;
      });
  }

  /* ---------------- 汇总 ---------------- */

  summaryOf(batch) {
    let downloaded = 0;
    let total = 0;
    let knownTotal = false;
    let speed = 0;
    let running = 0;
    for (const task of batch.tasks) {
      downloaded += task.downloaded || 0;
      if (task.total && task.total > 0) {
        total += task.total;
        knownTotal = true;
      }
      speed += task.speed || 0;
      if (task.status === 'running') running += 1;
    }
    const percent = knownTotal && total > 0
      ? Math.max(0, Math.min(100, (downloaded / total) * 100))
      : null;
    return { downloaded, total: knownTotal ? total : null, knownTotal, speed, running, percent };
  }

  maybeWarn(batch, now) {
    const summary = this.summaryOf(batch);
    if (summary.running === 0) return;
    const elapsed = now - batch.startedAt;
    // 刚启动的几秒速度不稳，跳过
    if (elapsed < 3000) {
      batch.slowTicks = 0;
      return;
    }
    const threshold = this.cfg.slowMinKiBps * 1024;
    // 有明确总大小且已经下完的，不算慢
    const finished = summary.knownTotal && summary.downloaded >= summary.total;
    const isSlow = !finished && summary.speed > 0 && summary.speed < threshold;
    // 速度一直是 0（还没落盘 / 卡住）也算慢，但要等久一点
    const stalledAfterMs = Math.max(15000, this.cfg.slowWindowSec * 2000);
    const isStalled = !finished && summary.speed === 0 && elapsed > stalledAfterMs;

    if (isSlow || isStalled) batch.slowTicks += 1;
    else batch.slowTicks = 0;

    const tickSec = this.cfg.tickMs / 1000;
    if (batch.slowTicks * tickSec < this.cfg.slowWindowSec) return;
    if (now - batch.lastWarnAt < this.cfg.slowCooldownSec * 1000) return;
    batch.slowTicks = 0;
    batch.lastWarnAt = now;

    const slowTask = batch.tasks.find((task) => task.status === 'running' && (task.speed || 0) < threshold);
    const url = slowTask?.url || batch.tasks[0]?.url || '';
    const text = [
      `【下载慢】「${batch.label}」持续 ${Math.round(this.cfg.slowWindowSec)} 秒低于 ${this.cfg.slowMinKiBps} KB/s。`,
      `当前：${summary.knownTotal ? `${((summary.downloaded / summary.total) * 100).toFixed(1)}% · ` : ''}${formatBytes(summary.downloaded)}${summary.knownTotal ? `/${formatBytes(summary.total)}` : ''} · ${formatSpeed(summary.speed)}`,
      `建议换渠道：${channelHint(url)}`,
    ].join('\n');

    batch.alerts.push({ kind: 'slow', text, at: now });
    this.notify(batch, text, 'followup');
  }

  maybeReport(batch, now) {
    const intervalSec = this.cfg.progressReportSec;
    if (!intervalSec || intervalSec <= 0) return;
    if (now - batch.lastReportAt < intervalSec * 1000) return;
    if (!batch.startNotified) return;
    batch.lastReportAt = now;
    const summary = this.summaryOf(batch);
    const text = `【下载进度】${describeLine(batch, summary)}`;
    this.notify(batch, text, 'inject');
  }

  /* ---------------- 会话提醒 ---------------- */

  notifyStart(batch) {
    const summary = this.summaryOf(batch);
    const firstTask = batch.tasks[0];
    const target = firstTask?.outPath || firstTask?.dirPath || firstTask?.url || batch.label;
    const text = [
      `【下载雷达】开始盯「${batch.label}」→ ${shortPath(target)}`,
      `进度：${describeLine(batch, summary)}`,
      `速度低于 ${this.cfg.slowMinKiBps} KB/s 持续 ${this.cfg.slowWindowSec} 秒会报警；顶部进度条可以随时看。`,
    ].join('\n');
    this.notify(batch, text, 'inject');
  }

  notifyDone(batch) {
    const summary = this.summaryOf(batch);
    if (!summary.total && summary.downloaded === 0) return;
    const elapsedSec = Math.max(0, Math.round(((batch.endedAt || Date.now()) - batch.startedAt) / 1000));
    const avg = elapsedSec > 0 ? summary.downloaded / elapsedSec : 0;
    const failed = batch.status === 'failed';
    const incomplete = batch.status === 'incomplete';
    const head = failed ? '【下载失败】' : incomplete ? '【下载未完成】' : '【下载完成】';
    const tail = failed ? '（失败）' : incomplete ? '（文件没下满，可能中途断流）' : '';
    const text = [
      `${head}「${batch.label}」${tail}`,
      `${summary.knownTotal ? `${((summary.downloaded / summary.total) * 100).toFixed(0)}% · ` : ''}${formatBytes(summary.downloaded)}${summary.knownTotal ? `/${formatBytes(summary.total)}` : ''} · 用时 ${formatDuration(elapsedSec)} · 平均 ${formatSpeed(avg)}`,
    ].join('\n');
    this.notify(batch, text, (failed || incomplete) ? 'followup' : 'auto');
  }

  notify(batch, text, mode) {
    if (!this.cfg.sessionNotices) return;
    const agent = batch.agent;
    if (!agent) return;
    if (this.cfg.onlyMainAgent && isSubagent(agent)) return;

    let finalMode = mode;
    if (mode === 'auto') {
      // 工具还在跑（turn 没结束）就 inject，下一步模型自己会看到；
      // 已经 idle 了才 followup 唤醒，免得白开一轮。
      finalMode = agent.status === 'idle' ? 'followup' : 'inject';
    }
    if (finalMode === 'followup' && agent.status !== 'idle') finalMode = 'inject';

    const message = createUserMessage(text);
    try {
      if (finalMode === 'followup' && typeof agent.followup === 'function') {
        agent.followup(message);
      } else if (typeof agent.inject === 'function') {
        agent.inject(message);
      }
    } catch {}
  }

  /* ---------------- 清理 ---------------- */

  pruneDone(now) {
    for (const [id, batch] of this.batches) {
      if (batch.status === 'running') continue;
      const endedAt = batch.endedAt || now;
      if (now - endedAt > this.cfg.keepDoneSec * 1000) this.batches.delete(id);
    }
  }

  trim() {
    const max = 40;
    if (this.batches.size <= max) return;
    const sorted = [...this.batches.values()].sort((a, b) => a.startedAt - b.startedAt);
    while (this.batches.size > max && sorted.length) {
      const victim = sorted.shift();
      if (victim.status === 'running') continue;
      this.batches.delete(victim.id);
    }
    // 被清掉的批次别在 byCall 里留死映射（没有 result 的调用只进不出）
    for (const [callId, batchId] of this.byCall) {
      if (!this.batches.has(batchId)) this.byCall.delete(callId);
    }
  }

  /* ---------------- 状态快照 ---------------- */

  snapshot() {
    const now = Date.now();
    const batches = [...this.batches.values()]
      .sort((a, b) => (a.status === 'running' ? -1 : b.status === 'running' ? 1 : b.startedAt - a.startedAt))
      .map((batch) => {
        const summary = this.summaryOf(batch);
        return {
          id: batch.id,
          label: batch.label,
          status: batch.status,
          startedAt: batch.startedAt,
          endedAt: batch.endedAt,
          elapsedSec: Math.round((((batch.endedAt || now) - batch.startedAt) / 1000)),
          downloaded: summary.downloaded,
          total: summary.total,
          percent: summary.percent,
          speed: summary.speed,
          running: summary.running,
          tasks: batch.tasks.map((task) => ({
            url: task.url,
            host: hostOf(task.url),
            outPath: task.outPath || task.dirPath || null,
            mirrors: Array.isArray(task.mirrors) ? task.mirrors : [],
            downloaded: task.downloaded,
            total: task.total,
            percent: task.total ? Math.max(0, Math.min(100, (task.downloaded / task.total) * 100)) : null,
            speed: task.speed,
            status: task.status,
          })),
          alerts: batch.alerts.slice(-3),
        };
      });
    const running = batches.filter((batch) => batch.status === 'running');
    const totalDownloaded = running.reduce((sum, batch) => sum + batch.downloaded, 0);
    const totalSize = running.every((batch) => batch.total != null) && running.length > 0
      ? running.reduce((sum, batch) => sum + batch.total, 0)
      : null;
    const totalSpeed = running.reduce((sum, batch) => sum + batch.speed, 0);
    return {
      ok: true,
      updatedAt: now,
      batches,
      running: running.length,
      totalDownloaded,
      totalSize,
      totalPercent: totalSize ? (totalDownloaded / totalSize) * 100 : null,
      totalSpeed,
      config: {
        slowMinKiBps: this.cfg.slowMinKiBps,
        slowWindowSec: this.cfg.slowWindowSec,
        sessionNotices: this.cfg.sessionNotices,
      },
    };
  }

  /* ---------------- 路由（状态 + 设置），挂在 DSH 自己的 webServer 上 ---------------- */

  webServer() {
    try {
      const viaGet = typeof this.ctx.get === 'function' ? this.ctx.get('webServer') : undefined;
      if (viaGet) return viaGet;
    } catch {}
    return this.ctx.webServer;
  }

  rejectUntrusted(req, res) {
    try {
      const conn = (typeof this.ctx.get === 'function' ? this.ctx.get('connection') : undefined) || this.ctx.connection;
      if (!conn || typeof conn.requestRejection !== 'function') return false;
      const code = conn.requestRejection(req);
      if (code === undefined || code === null || code === false) return false;
      res.statusCode = typeof code === 'number' ? code : 403;
      res.end();
      return true;
    } catch {
      return false;
    }
  }

  registerRoutes() {
    const server = this.webServer();
    if (!server || typeof server.register !== 'function') {
      this.ctx?.logger?.warn?.('[download-radar] 当前 profile 没有 webServer：顶部进度条和设置页不可用（监测本身照常）');
      return () => {};
    }
    const wrap = (route) => {
      const inner = route.handler;
      return {
        ...route,
        handler: async (req, res) => {
          if (this.rejectUntrusted(req, res)) return;
          try {
            return await inner(req, res);
          } catch (error) {
            this.sendJson(res, 500, { ok: false, error: String(error?.message || error) });
          }
        },
      };
    };
    const disposers = [];
    disposers.push(server.register(wrap({
      kind: 'exact',
      path: ROUTE_BASE + '/state',
      handler: (req, res) => this.sendJson(res, 200, this.snapshot()),
    })));
    disposers.push(server.register(wrap({
      kind: 'exact',
      path: ROUTE_BASE + '/config',
      handler: (req, res) => this.handleConfig(req, res),
    })));
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      for (const dispose of disposers) {
        try {
          dispose?.();
        } catch {}
      }
    };
  }

  sendJson(res, code, payload) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': String(body.length),
    });
    res.end(body);
  }

  async handleConfig(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'GET') {
      this.sendJson(res, 200, { ok: true, config: publicConfig(this.cfg), defaults: publicConfig(normalize(DEFAULTS)) });
      return;
    }
    if (method !== 'POST') {
      this.sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return;
    }
    const body = await readJson(req);
    if (!body || typeof body !== 'object') {
      this.sendJson(res, 400, { ok: false, error: 'invalid json' });
      return;
    }
    if (body.action === 'reset') {
      const defaults = publicConfig(normalize(DEFAULTS));
      writeConfigFile(defaults);
      this.cfg = normalize({ ...DEFAULTS, ...this.patchConfig });
      this.startTimer();
      this.sendJson(res, 200, { ok: true, config: publicConfig(this.cfg), defaults });
      return;
    }
    const patch = body.patch && typeof body.patch === 'object' ? body.patch : body;
    const next = { ...publicConfig(this.cfg), ...pickKnown(patch) };
    const saved = writeConfigFile(next);
    this.cfg = normalize({ ...DEFAULTS, ...this.patchConfig, ...saved });
    // 采样间隔可能在设置页改了，重建 timer
    this.startTimer();
    this.sendJson(res, 200, { ok: true, config: publicConfig(this.cfg), defaults: publicConfig(normalize(DEFAULTS)) });
  }
}

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

const CONFIG_KEYS = [
  'enabled',
  'tickMs',
  'slowMinKiBps',
  'slowWindowSec',
  'slowCooldownSec',
  'sessionNotices',
  'progressReportSec',
  'onlyMainAgent',
  'keepDoneSec',
];

function publicConfig(cfg) {
  const out = {};
  for (const key of CONFIG_KEYS) out[key] = cfg[key];
  return out;
}

function pickKnown(patch) {
  const out = {};
  for (const key of CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) out[key] = patch[key];
  }
  return out;
}

function readConfigFile() {
  try {
    const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeConfigFile(next) {
  try {
    fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
    const tmp = CONFIG_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, CONFIG_FILE);
  } catch {}
  return next;
}

function createUserMessage(text) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'download-radar',
      form: 'notice',
      summary: '下载进度',
    },
  });
}

function isSubagent(agent) {
  try {
    if (agent.parent != null) return true;
    if (typeof agent.depth === 'number' && agent.depth > 0) return true;
    if (typeof agent.delegationDepth === 'number' && agent.delegationDepth > 0) return true;
    if (typeof agent.parentSessionId === 'string' && agent.parentSessionId) return true;
  } catch {}
  return false;
}

function describeLine(batch, summary) {
  const percent = summary.knownTotal && summary.total > 0
    ? `${((summary.downloaded / summary.total) * 100).toFixed(1)}%`
    : '总大小未知';
  const size = summary.knownTotal
    ? `${formatBytes(summary.downloaded)}/${formatBytes(summary.total)}`
    : formatBytes(summary.downloaded);
  return `${percent} · ${size} · ${formatSpeed(summary.speed)}`;
}

function shortPath(value) {
  const text = String(value || '');
  if (text.length <= 72) return text;
  return `${text.slice(0, 34)}…${text.slice(-34)}`;
}

function formatDuration(sec) {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rest = s % 60;
  if (m < 60) return `${m}m${rest ? `${rest}s` : ''}`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60 ? `${m % 60}m` : ''}`;
}

async function probeContentLength(url) {
  const init = {
    redirect: 'follow',
    headers: { 'user-agent': USER_AGENT, accept: '*/*' },
    signal: AbortSignal.timeout(20000),
  };
  try {
    const head = await fetch(url, { ...init, method: 'HEAD' });
    const length = Number(head.headers.get('content-length'));
    try {
      head.body?.cancel?.();
    } catch {}
    if (Number.isFinite(length) && length > 0) return length;
  } catch {}
  try {
    const ranged = await fetch(url, { ...init, headers: { ...init.headers, range: 'bytes=0-0' } });
    const range = ranged.headers.get('content-range');
    if (range) {
      const match = range.match(/\/(\d+)\s*$/);
      if (match) {
        const total = Number(match[1]);
        if (Number.isFinite(total) && total > 0) return total;
      }
    }
    const length = Number(ranged.headers.get('content-length'));
    try {
      ranged.body?.cancel?.();
    } catch {}
    if (Number.isFinite(length) && length > 0) return length;
  } catch {}
  return null;
}

function readJson(req) {
  return new Promise((resolve) => {
    let data = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 65536) {
        req.destroy();
        resolve(null);
        return;
      }
      data += chunk;
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(data || 'null'));
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}
