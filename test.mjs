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

  console.log(`\n${failures === 0 ? '全部通过' : failures + ' 项失败'}`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
