// 端到端自测：起一个限速的本地文件服务，用真正的 curl 下一次，看雷达算得对不对。
//
// 跑法：node test.mjs（用 DSH 的 Electron runtime 也行，普通 Node 20+ 也行）
// 覆盖：百分比 / MB-MB / 速度、开始与完成通知、慢速报警、多分块合并。

import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginUrl = pathToFileURL(path.join(here, 'index.js')).href;

let failures = 0;
function check(name, ok, detail) {
  if (ok) {
    console.log(`  PASS ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function startFileServer({ size, chunk, delayMs }) {
  const server = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': size });
      res.end();
      return;
    }
    const range = String(req.headers.range || '');
    let start = 0;
    let end = size - 1;
    const m = range.match(/bytes=(\d+)-(\d*)/);
    if (m) {
      start = Number(m[1]);
      if (m[2]) end = Number(m[2]);
      if (!m[2]) end = size - 1;
    }
    const length = end - start + 1;
    const headers = { 'content-type': 'application/octet-stream', 'accept-ranges': 'bytes' };
    if (range) headers['content-range'] = `bytes ${start}-${end}/${size}`;
    headers['content-length'] = length;
    res.writeHead(range ? 206 : 200, headers);
    let sent = 0;
    const timer = setInterval(() => {
      if (sent >= length) {
        clearInterval(timer);
        res.end();
        return;
      }
      const n = Math.min(chunk, length - sent);
      sent += n;
      res.write(Buffer.alloc(n, 7));
    }, delayMs);
    req.on('close', () => clearInterval(timer));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function scenario({ label, size, chunk, delayMs, slowMinKiBps, slowWindowSec, expectSlow, extraUrls = 0 }) {
  console.log(`\n[场景] ${label}`);
  const fileServer = await startFileServer({ size, chunk, delayMs });
  const filePort = fileServer.address().port;

  const { apply } = await import(pluginUrl);
  const handlers = new Map();
  const routes = new Map();
  const webServer = {
    register(route) {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
    tapIndex() {
      return () => {};
    },
  };
  let cleanup = null;
  const ctx = {
    effect(fn) {
      cleanup = fn();
      return () => { if (typeof cleanup === 'function') cleanup(); };
    },
    on(name, fn) { handlers.set(name, fn); },
    get(name) { return name === 'webServer' ? webServer : undefined; },
    logger: { warn() {} },
  };
  apply(ctx, {
    tickMs: 300,
    slowMinKiBps,
    slowWindowSec,
    slowCooldownSec: 10,
    sessionNotices: true,
    keepDoneSec: 5,
    progressReportSec: 0,
  });

  // 直接调注册好的 /state 路由，不经过 HTTP
  async function getState() {
    const route = routes.get('/dsh-download-radar/state');
    if (!route) return null;
    return new Promise((resolve) => {
      const res = {
        statusCode: 200,
        writeHead() {},
        end(body) {
          try { resolve(JSON.parse(body)); } catch { resolve(null); }
        },
      };
      const req = { method: 'GET', url: '/dsh-download-radar/state', headers: {}, on() {}, destroy() {} };
      Promise.resolve(route.handler(req, res)).catch(() => resolve(null));
    });
  }

  const notices = [];
  const agent = {
    id: 'test-session',
    status: 'running',
    inject(m) { notices.push({ mode: 'inject', text: m.content[0].text }); },
    followup(m) { notices.push({ mode: 'followup', text: m.content[0].text }); },
  };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dlr-test-'));
  const target = path.join(tmp, 'sample.bin');

  const urls = [];
  for (let i = 0; i < 1 + extraUrls; i += 1) {
    urls.push(`http://127.0.0.1:${filePort}/sample${i}.bin`);
  }
  const command = urls.length === 1
    ? `curl.exe -L -s -o "${target}" ${urls[0]}`
    : `aria2c -x16 -o "${target}" ${urls.join(' ')}`;

  const call = { name: 'pwsh', callId: 'call-' + Math.random(), arguments: { command }, agent };
  handlers.get('tools/pre-execute')(call, () => Promise.resolve({ kind: 'allow' }));

  const child = urls.length === 1
    ? spawn('curl.exe', ['-L', '-s', '-o', target, urls[0]], { windowsHide: true })
    : spawn('curl.exe', ['-L', '-s', '-o', target, urls[0]], { windowsHide: true });

  let sawRunning = false;
  let sawPercent = false;
  let maxSpeed = 0;
  let lastState = null;
  const samples = [];

  const poll = setInterval(async () => {
    try {
      const state = await getState();
      lastState = state;
      if (state.running > 0) sawRunning = true;
      if (state.totalPercent != null) sawPercent = true;
      maxSpeed = Math.max(maxSpeed, state.totalSpeed || 0);
      samples.push(state);
    } catch {}
  }, 500);

  await new Promise((resolve) => {
    child.on('exit', () => resolve());
    child.on('error', () => resolve());
  });
  clearInterval(poll);
  await new Promise((r) => setTimeout(r, 900));
  try { lastState = await getState(); } catch {}

  handlers.get('tools/result')(call, { isError: false });
  await new Promise((r) => setTimeout(r, 600));
  if (typeof cleanup === 'function') cleanup();
  fileServer.close();

  const batch = lastState?.batches?.[0];
  check('看到了进行中的任务', sawRunning);
  check('报出了百分比', sawPercent);
  check('报出了速度', maxSpeed > 0, `maxSpeed=${maxSpeed}`);
  check('任务被识别', Boolean(batch), JSON.stringify(lastState?.batches?.[0]?.label));
  if (batch) {
    check('已下载字节 > 0', batch.downloaded > 0, `downloaded=${batch.downloaded}`);
    if (urls.length === 1) {
      check('下载完成（100%）', batch.status === 'done' && batch.percent >= 99, `status=${batch.status} percent=${batch.percent}`);
      check('文件大小对得上', batch.downloaded === size, `downloaded=${batch.downloaded} size=${size}`);
    } else {
      check('多个镜像合并成一条', batch.tasks.length === 1, `tasks=${batch.tasks.length}`);
      check('镜像数也记下了', batch.tasks[0]?.mirrors?.length === urls.length - 1, JSON.stringify(batch.tasks[0]));
    }
  }
  check('发出过开始通知', notices.some((n) => n.text.includes('开始盯')), JSON.stringify(notices.map((n) => n.mode)));
  check('发出过完成通知', notices.some((n) => n.text.includes('下载完成')));

  const slow = notices.filter((n) => n.text.includes('下载慢'));
  if (expectSlow) {
    check('慢速报警触发了', slow.length > 0, JSON.stringify(notices.map((n) => n.text.slice(0, 40))));
    if (slow.length) check('报警带换渠道建议', /建议换渠道/.test(slow[0].text));
  } else {
    check('没误报慢速', slow.length === 0);
  }

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

// 场景：命令只是 `& script.ps1`，curl、变量路径、多个输出文件全写在脚本里。
// 这是 2026-12-08 补的：之前雷达只认工具参数里那条命令，脚本里的下载完全看不见。
async function scriptScenario() {
  console.log('\n[场景] 脚本里的下载（变量输出路径 · 多个输出文件）');
  const size = 1024 * 1024;
  const fileServer = await startFileServer({ size, chunk: 32 * 1024, delayMs: 30 });
  const port = fileServer.address().port;
  const urlA = `http://127.0.0.1:${port}/a.bin`;
  const urlB = `http://127.0.0.1:${port}/b.bin`;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dlr-script-'));
  const incoming = path.join(tmp, 'incoming');
  fs.mkdirSync(incoming, { recursive: true });
  const script = path.join(tmp, 'dl.ps1');
  fs.writeFileSync(script, [
    `$tmp = '${incoming}'`,
    `curl.exe -L -s -o "$tmp\\part0.bin" ${urlA}`,
    `curl.exe -L -s -o "$tmp\\part1.bin" ${urlB}`,
    '',
  ].join('\n'), 'utf8');

  const { apply } = await import(pluginUrl);
  const handlers = new Map();
  const routes = new Map();
  const webServer = {
    register(route) {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
    tapIndex() {
      return () => {};
    },
  };
  let cleanup = null;
  const ctx = {
    effect(fn) {
      cleanup = fn();
      return () => { if (typeof cleanup === 'function') cleanup(); };
    },
    on(name, fn) { handlers.set(name, fn); },
    get(name) { return name === 'webServer' ? webServer : undefined; },
    logger: { warn() {} },
  };
  apply(ctx, {
    tickMs: 300,
    slowMinKiBps: 0,
    slowWindowSec: 4,
    slowCooldownSec: 10,
    sessionNotices: true,
    keepDoneSec: 5,
    progressReportSec: 0,
  });

  async function getState() {
    const route = routes.get('/dsh-download-radar/state');
    if (!route) return null;
    return new Promise((resolve) => {
      const res = {
        statusCode: 200,
        writeHead() {},
        end(body) {
          try { resolve(JSON.parse(body)); } catch { resolve(null); }
        },
      };
      const req = { method: 'GET', url: '/dsh-download-radar/state', headers: {}, on() {}, destroy() {} };
      Promise.resolve(route.handler(req, res)).catch(() => resolve(null));
    });
  }

  const notices = [];
  const agent = {
    id: 'test-session',
    status: 'running',
    inject(m) { notices.push({ mode: 'inject', text: m.content[0].text }); },
    followup(m) { notices.push({ mode: 'followup', text: m.content[0].text }); },
  };

  const call = {
    name: 'pwsh',
    callId: 'call-script-' + Math.random(),
    arguments: { command: `& "${script}"` },
    agent,
  };
  handlers.get('tools/pre-execute')(call, () => Promise.resolve({ kind: 'allow' }));

  const spawnOne = (out, url) => new Promise((resolve) => {
    const child = spawn('curl.exe', ['-L', '-s', '-o', out, url], { windowsHide: true });
    child.on('exit', () => resolve());
    child.on('error', () => resolve());
  });

  let lastState = null;
  let sawRunning = false;
  const poll = setInterval(async () => {
    try {
      const state = await getState();
      lastState = state;
      if (state.running > 0) sawRunning = true;
    } catch {}
  }, 250);

  await Promise.all([
    spawnOne(path.join(incoming, 'part0.bin'), urlA),
    spawnOne(path.join(incoming, 'part1.bin'), urlB),
  ]);
  clearInterval(poll);
  await new Promise((r) => setTimeout(r, 1200));
  try { lastState = await getState(); } catch {}

  handlers.get('tools/result')(call, { isError: false });
  await new Promise((r) => setTimeout(r, 600));
  if (typeof cleanup === 'function') cleanup();
  fileServer.close();

  const batch = lastState?.batches?.[0];
  check('识别出脚本里的下载', Boolean(batch), JSON.stringify(lastState?.batches?.[0]?.label));
  check('看到过进行中的任务', sawRunning);
  if (batch) {
    check('按目录统计（outPath 是目录）', batch.tasks[0]?.outPath === incoming, JSON.stringify(batch.tasks[0]?.outPath));
    check('两个文件都算进已下载', batch.downloaded === size * 2, `downloaded=${batch.downloaded}`);
    check('总大小用两个地址相加', batch.status === 'done' && batch.percent >= 99,
      `status=${batch.status} percent=${batch.percent} total=${batch.tasks[0]?.total}`);
  }
  check('发出过开始通知', notices.some((n) => n.text.includes('开始盯')));

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

// 场景：`curl -o NUL` 只是丢弃输出（只取状态码 / 测速），不是下载任务。
// 之前会当成下载盯上一个永远不变的「文件」，标题栏挂一颗 0% 的胶囊
// （2026-12-08 主人实测：我跑 curl 测速时右上角冒出了胶囊）。
async function discardScenario() {
  console.log('\n[场景] 丢弃型输出（-o NUL / -o /dev/null）不建任务');
  const { apply } = await import(pluginUrl);
  const handlers = new Map();
  const routes = new Map();
  const webServer = {
    register(route) {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
    tapIndex() {
      return () => {};
    },
  };
  let cleanup = null;
  const ctx = {
    effect(fn) {
      cleanup = fn();
      return () => { if (typeof cleanup === 'function') cleanup(); };
    },
    on(name, fn) { handlers.set(name, fn); },
    get(name) { return name === 'webServer' ? webServer : undefined; },
    logger: { warn() {} },
  };
  apply(ctx, { tickMs: 300, sessionNotices: true, progressReportSec: 0 });

  async function getState() {
    const route = routes.get('/dsh-download-radar/state');
    if (!route) return null;
    return new Promise((resolve) => {
      const res = {
        statusCode: 200,
        writeHead() {},
        end(body) {
          try { resolve(JSON.parse(body)); } catch { resolve(null); }
        },
      };
      const req = { method: 'GET', url: '/dsh-download-radar/state', headers: {}, on() {}, destroy() {} };
      Promise.resolve(route.handler(req, res)).catch(() => resolve(null));
    });
  }

  const agent = { id: 'test-session', status: 'running', inject() {}, followup() {} };
  const commands = [
    'curl.exe -s -o NUL -w "%{http_code}" https://example.com',
    'curl -s -o /dev/null -w "%{http_code}" https://example.com',
    'curl.exe -s --output NUL https://example.com',
  ];
  for (const command of commands) {
    const call = { name: 'pwsh', callId: 'call-' + Math.random(), arguments: { command }, agent };
    handlers.get('tools/pre-execute')(call, () => Promise.resolve({ kind: 'allow' }));
  }
  await new Promise((r) => setTimeout(r, 500));
  const state = await getState();
  const batches = state?.batches || [];
  check('丢弃型输出不建任务', batches.length === 0, JSON.stringify(batches.map((b) => b.label)));

  // 真下载（普通路径）仍要认，别为了 NUL 把正常任务也丢了。
  const real = {
    name: 'pwsh',
    callId: 'call-real-' + Math.random(),
    arguments: { command: 'curl.exe -s -o "Z:\\tmp-out.bin" https://example.com/x.bin' },
    agent,
  };
  handlers.get('tools/pre-execute')(real, () => Promise.resolve({ kind: 'allow' }));
  await new Promise((r) => setTimeout(r, 300));
  const state2 = await getState();
  check('普通 -o 仍被识别', (state2?.batches?.length ?? 0) === 1, JSON.stringify(state2?.batches?.map((b) => b.label)));
  if (typeof cleanup === 'function') cleanup();
}

// 场景：文件没下满（断流）不能冒充「下载完成」（2026-12-17 修）。
// 已知总大小时按下载量核；同步路径、后台「15 秒没长就收工」路径都要能报 incomplete。
async function incompleteScenario({ background }) {
  console.log(`\n[场景] 断流没下满不冒充完成（${background ? '后台任务' : '同步任务'}）`);
  const size = 2 * 1024 * 1024;
  const fileServer = await startFileServer({ size, chunk: 1024 * 1024, delayMs: 1 });
  const port = fileServer.address().port;
  const url = `http://127.0.0.1:${port}/cut.bin`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dlr-cut-'));
  const target = path.join(tmp, 'cut.bin');

  const { apply } = await import(pluginUrl);
  const handlers = new Map();
  const routes = new Map();
  const webServer = {
    register(route) { routes.set(route.path, route); return () => routes.delete(route.path); },
    tapIndex() { return () => {}; },
  };
  let cleanup = null;
  const ctx = {
    effect(fn) { cleanup = fn(); return () => { if (typeof cleanup === 'function') cleanup(); }; },
    on(name, fn) { handlers.set(name, fn); },
    get(name) { return name === 'webServer' ? webServer : undefined; },
    logger: { warn() {} },
  };
  apply(ctx, { tickMs: 300, slowMinKiBps: 0, slowWindowSec: 4, slowCooldownSec: 10, sessionNotices: true, keepDoneSec: 5, progressReportSec: 0 });

  async function getState() {
    const route = routes.get('/dsh-download-radar/state');
    if (!route) return null;
    return new Promise((resolve) => {
      const res = { statusCode: 200, writeHead() {}, end(body) { try { resolve(JSON.parse(body)); } catch { resolve(null); } } };
      const req = { method: 'GET', url: '/dsh-download-radar/state', headers: {}, on() {}, destroy() {} };
      Promise.resolve(route.handler(req, res)).catch(() => resolve(null));
    });
  }

  const notices = [];
  const agent = {
    id: 'test-session',
    status: 'running',
    inject(m) { notices.push({ mode: 'inject', text: m.content[0].text }); },
    followup(m) { notices.push({ mode: 'followup', text: m.content[0].text }); },
  };
  const call = {
    name: 'pwsh',
    callId: 'call-cut-' + Math.random(),
    arguments: { command: `curl.exe -s -o "${target}" ${url}`, ...(background ? { run_in_background: true } : {}) },
    agent,
  };
  handlers.get('tools/pre-execute')(call, () => Promise.resolve({ kind: 'allow' }));
  // 模拟落盘一半（总大小 2 MB，只下来 1 MB）
  fs.writeFileSync(target, Buffer.alloc(size / 2, 7));
  await new Promise((r) => setTimeout(r, 800)); // 等 HEAD 探测拿到 total
  handlers.get('tools/result')(call, { isError: false }); // 后台：命令已交出去；同步：命令回来
  if (background) await new Promise((r) => setTimeout(r, 16200)); // 后台等「15 秒没长」收工
  else await new Promise((r) => setTimeout(r, 200));

  const state = await getState();
  const batch = state?.batches?.[0];
  check('没下满不算完成', batch?.status === 'incomplete', `status=${batch?.status}`);
  check('通知写的是未完成', notices.some((n) => n.text.includes('下载未完成')), JSON.stringify(notices.map((n) => n.text.slice(0, 30))));
  check('没冒充「下载完成」', !notices.some((n) => n.text.includes('【下载完成】')));

  if (typeof cleanup === 'function') cleanup();
  fileServer.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

async function main() {
  // 配置读写隔离到临时目录，别碰主人真实的 ~/.dsh/dsh-download-radar.json
  process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dlr-home-'));

  // 16 MB，每 12ms 写 64KB → 约 5 MB/s，8 秒左右下完
  await scenario({
    label: '正常下载（约 5 MB/s）',
    size: 16 * 1024 * 1024,
    chunk: 64 * 1024,
    delayMs: 12,
    slowMinKiBps: 200,
    slowWindowSec: 4,
    expectSlow: false,
  });

  // 1 MB，每 80ms 写 8KB → 约 100 KB/s，10 秒左右下完
  await scenario({
    label: '慢速下载（约 100 KB/s，阈值 200 KB/s）',
    size: 1024 * 1024,
    chunk: 8 * 1024,
    delayMs: 80,
    slowMinKiBps: 200,
    slowWindowSec: 4,
    expectSlow: true,
  });

  // 一个 aria2c 风格的命令带两个镜像 URL，应合并成一条（镜像不算独立任务）
  await scenario({
    label: '两个镜像 URL（合并成一条）',
    size: 12 * 1024 * 1024,
    chunk: 64 * 1024,
    delayMs: 40,
    slowMinKiBps: 0,
    slowWindowSec: 4,
    expectSlow: false,
    extraUrls: 1,
  });

  await scriptScenario();
  await discardScenario();
  await incompleteScenario({ background: false });
  await incompleteScenario({ background: true });

  console.log(`\n${failures === 0 ? '全部通过' : failures + ' 项失败'}`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
