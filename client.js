// Client 半：顶部工具条的实时下载进度 + 设置页里的配置面板。
//
// 数据走 DSH 自己的 webServer 路由（Host 半注册）：
//   GET  /dsh-download-radar/state   进度快照
//   GET  /dsh-download-radar/config  当前配置 + 默认值
//   POST /dsh-download-radar/config  { patch } 或 { action: 'reset' }
// 不另开端口——和 dsh-startup-screen 一个路数，同源、不用 CORS。
window.__ModuleLoader__.load({
  id: 'dsh-soda-download-radar',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const BASE = '/dsh-download-radar';
    const LS_SHOW = 'dlr.show';

    const CSS = [
      /* 顶部胶囊 */
      '.dlr-chip{display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 8px;border-radius:12px;',
      'border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);',
      'color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1;cursor:pointer;white-space:nowrap;',
      'font-variant-numeric:tabular-nums;}',
      '.dlr-chip:hover{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);}',
      '.dlr-chip .pct{color:var(--dsw-alias-brand-primary);font-weight:600;}',
      '.dlr-chip.slow{border-color:var(--dsw-alias-state-warn-primary);}',
      '.dlr-chip.slow .pct{color:var(--dsw-alias-state-warn-primary);}',
      '.dlr-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-brand-primary);flex:0 0 auto;}',
      '.dlr-pop{position:fixed;z-index:2147483000;width:320px;max-height:60vh;overflow:auto;padding:10px 12px;',
      'border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay);',
      'box-shadow:0 8px 28px rgba(0,0,0,.22);color:var(--dsw-alias-label-primary);font-size:12px;}',
      '.dlr-pop h4{margin:0 0 8px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary);}',
      '.dlr-row{margin:0 0 8px;padding:8px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);}',
      '.dlr-row .t{font-weight:600;margin-bottom:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dlr-row .m{color:var(--dsw-alias-label-secondary);font-size:11px;font-variant-numeric:tabular-nums;}',
      '.dlr-bar{height:4px;border-radius:2px;background:var(--dsw-alias-border-l1);overflow:hidden;margin:6px 0 0;}',
      '.dlr-bar i{display:block;height:100%;background:var(--dsw-alias-brand-primary);}',
      '.dlr-bar i.done{background:var(--dsw-alias-state-success-primary);}',
      '.dlr-alert{margin-top:6px;font-size:11px;line-height:1.5;color:var(--dsw-alias-state-warn-primary);}',
      '.dlr-empty{color:var(--dsw-alias-label-secondary);}',

      /* 设置面板 */
      '.dlr-set{max-width:760px;color:var(--dsw-alias-label-primary);font-size:13px;}',
      '.dlr-set h3{margin:0 0 4px;font-size:15px;font-weight:600;}',
      '.dlr-set .lead{margin:0 0 14px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);}',
      '.dlr-set-card{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);',
      'padding:4px 14px;margin:0 0 14px;}',
      '.dlr-set-row{display:flex;align-items:center;gap:16px;padding:10px 0;',
      'border-top:1px solid var(--dsw-alias-border-l1);}',
      '.dlr-set-row:first-child{border-top:none;}',
      '.dlr-set-label{flex:1 1 auto;min-width:0;line-height:1.5;}',
      '.dlr-set-hint{margin-top:2px;font-size:11px;color:var(--dsw-alias-label-secondary);line-height:1.5;}',
      '.dlr-set-ctl{flex:0 0 auto;display:flex;align-items:center;gap:6px;}',
      '.dlr-num{width:96px;padding:4px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);',
      'background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:12px;',
      'font-variant-numeric:tabular-nums;text-align:right;outline:none;}',
      '.dlr-num:focus{border-color:var(--dsw-alias-border-l2);}',
      '.dlr-unit{font-size:11px;color:var(--dsw-alias-label-secondary);width:44px;}',
      /* 开关：跟宿主设置页的复选框一致，不自己造滑钮 */
      '.dlr-check{width:16px;height:16px;margin:0;cursor:pointer;accent-color:var(--dsw-alias-label-primary);',
      'flex:0 0 auto;vertical-align:middle;}',
      '.dlr-actions{display:flex;align-items:center;gap:10px;}',
      '.dlr-btn{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:6px 16px;font-size:12px;',
      'background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;}',
      '.dlr-btn:hover{border-color:var(--dsw-alias-border-l2);}',
      '.dlr-btn.primary{border-color:var(--dsw-alias-label-primary);font-weight:600;}',
      '.dlr-btn:disabled{opacity:.5;cursor:default;}',
      '.dlr-note{font-size:11px;color:var(--dsw-alias-label-secondary);}',
      '.dlr-note.err{color:var(--dsw-alias-state-error-primary);}',
      '.dlr-note.ok{color:var(--dsw-alias-state-success-primary);}',
    ].join('');

    function formatBytes(bytes) {
      const n = Number(bytes);
      if (!Number.isFinite(n) || n < 0) return '?';
      if (n < 1024) return Math.round(n) + ' B';
      const units = ['KB', 'MB', 'GB', 'TB'];
      let value = n / 1024;
      let i = 0;
      while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1; }
      return (value >= 100 ? value.toFixed(0) : value.toFixed(1)) + ' ' + units[i];
    }

    function formatSpeed(bps) {
      const n = Number(bps);
      if (!Number.isFinite(n) || n <= 0) return '0 KB/s';
      return formatBytes(n) + '/s';
    }

    function formatDuration(sec) {
      const s = Math.max(0, Math.round(Number(sec) || 0));
      if (s < 60) return s + 's';
      const m = Math.floor(s / 60);
      if (m < 60) return m + 'm' + (s % 60 ? (s % 60) + 's' : '');
      return Math.floor(m / 60) + 'h' + (m % 60 ? (m % 60) + 'm' : '');
    }

    async function getJson(path) {
      const res = await fetch(BASE + path, { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }

    async function postJson(path, payload) {
      const res = await fetch(BASE + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return res.json();
    }

    function useRadarState() {
      const [state, setState] = React.useState(null);
      React.useEffect(function () {
        let alive = true;
        let timer = null;
        const load = function () {
          getJson('/state')
            .then(function (data) { if (alive) setState(data); })
            .catch(function (err) {
              if (alive) setState(null);
              // 别静默：读不到状态时把原因留在控制台，方便一眼定位
              try { console.warn('[下载雷达] 读取 /dsh-download-radar/state 失败：', err); } catch {}
            })
            .finally(function () { if (alive) timer = window.setTimeout(load, 1000); });
        };
        load();
        return function () { alive = false; if (timer) window.clearTimeout(timer); };
      }, []);
      return state;
    }

    function useConfig() {
      const [config, setConfig] = React.useState(null);
      const [defaults, setDefaults] = React.useState(null);
      const [error, setError] = React.useState(null);
      const load = React.useCallback(function () {
        getJson('/config')
          .then(function (data) {
            if (!data || data.ok !== true) throw new Error('bad payload');
            setConfig(data.config);
            setDefaults(data.defaults);
            setError(null);
          })
          .catch(function (err) { setError(String(err && err.message || err)); });
      }, []);
      React.useEffect(function () { load(); }, [load]);
      return { config, defaults, error, reload: load };
    }

    function Check(props) {
      return h('input', {
        type: 'checkbox',
        className: 'dlr-check',
        checked: props.value !== false,
        'aria-label': props.label || '',
        onChange: function (event) { props.onChange(event.target.checked); },
      });
    }

    const FIELDS = [
      { key: 'enabled', kind: 'toggle', label: '启用下载监测', hint: '总开关。关掉后不再跟任何下载，顶部胶囊也不显示。' },
      { key: 'sessionNotices', kind: 'toggle', label: '会话提醒', hint: '下载开始、速度过慢、下载完成时往当前会话说一条。' },
      { key: 'onlyMainAgent', kind: 'toggle', label: '只提醒主会话', hint: '跳过子代理，避免多开时刷屏。' },
      { key: 'slowMinKiBps', kind: 'number', label: '慢速阈值', hint: '平均速度低于这个值、并且持续够久，就报警并建议换渠道。', unit: 'KB/s', min: 0, step: 10 },
      { key: 'slowWindowSec', kind: 'number', label: '连续多少秒算「过慢」', hint: '每秒采样一次，连续低于阈值达到这个秒数才报警。', unit: '秒', min: 3, step: 1 },
      { key: 'slowCooldownSec', kind: 'number', label: '两次报警的最小间隔', hint: '同一次下载在这段时间内只报一次，免得刷屏。', unit: '秒', min: 10, step: 10 },
      { key: 'progressReportSec', kind: 'number', label: '定时进度播报', hint: '大于 0 时每 N 秒往会话补一条进度；0 = 只在开始/慢速/完成时说。', unit: '秒', min: 0, step: 5 },
      { key: 'tickMs', kind: 'number', label: '采样间隔', hint: '越小曲线越细，但 250ms 以下意义不大。', unit: '毫秒', min: 250, step: 250 },
      { key: 'keepDoneSec', kind: 'number', label: '完成后保留在胶囊里', hint: '下载完成后还能在顶部看到「完成」多久。', unit: '秒', min: 3, step: 1 },
    ];

    function SettingsPanel() {
      const { config, defaults, error, reload } = useConfig();
      const [draft, setDraft] = React.useState(null);
      const [notice, setNotice] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      // 顶部胶囊的显隐是本地偏好，不进 Host 配置；但必须在设置页也能改回来 ——
      // 否则在胶囊弹层里关掉之后就再没有入口打开它了。
      const [showChip, setShowChip] = React.useState(function () {
        try { return window.localStorage.getItem(LS_SHOW) !== '0'; } catch { return true; }
      });

      const persistShowChip = function (next) {
        setShowChip(next);
        try { window.localStorage.setItem(LS_SHOW, next ? '1' : '0'); } catch {}
        try { window.dispatchEvent(new Event('dlr-show')); } catch {}
      };

      React.useEffect(function () {
        if (config && !draft) setDraft(Object.assign({}, config));
      }, [config, draft]);

      if (error) {
        return h('div', { className: 'dlr-set' },
          h('h3', null, '下载雷达'),
          h('p', { className: 'dlr-note err' }, '读不到配置：' + error),
          h('button', { className: 'dlr-btn', type: 'button', onClick: reload }, '重试'));
      }
      if (!draft) {
        return h('div', { className: 'dlr-set' },
          h('h3', null, '下载雷达'),
          h('p', { className: 'dlr-note' }, '读取配置中…'));
      }

      const setValue = function (key, value) {
        setDraft(function (prev) { const next = Object.assign({}, prev); next[key] = value; return next; });
        setNotice(null);
      };

      const save = function () {
        setBusy(true);
        postJson('/config', { patch: draft })
          .then(function (data) {
            if (!data || data.ok !== true) throw new Error((data && data.error) || '保存失败');
            setDraft(Object.assign({}, data.config));
            setNotice({ kind: 'ok', text: '已保存，立即生效（正在进行的下载也按新阈值算）。' });
          })
          .catch(function (err) {
            setNotice({ kind: 'err', text: '没保存上：' + String(err && err.message || err) });
          })
          .finally(function () { setBusy(false); });
      };

      const reset = function () {
        setBusy(true);
        postJson('/config', { action: 'reset' })
          .then(function (data) {
            if (!data || data.ok !== true) throw new Error('恢复失败');
            setDraft(Object.assign({}, data.config));
            setNotice({ kind: 'ok', text: '已恢复默认值。' });
          })
          .catch(function (err) {
            setNotice({ kind: 'err', text: '恢复失败：' + String(err && err.message || err) });
          })
          .finally(function () { setBusy(false); });
      };

      const rows = FIELDS.map(function (field) {
        const value = draft[field.key];
        return h('div', { className: 'dlr-set-row', key: field.key },
          h('div', { className: 'dlr-set-label' },
            field.label,
            field.hint ? h('div', { className: 'dlr-set-hint' }, field.hint) : null),
          h('div', { className: 'dlr-set-ctl' },
            field.kind === 'toggle'
              ? h(Check, { value: value !== false, label: field.label, onChange: function (next) { setValue(field.key, next); } })
              : h('input', {
                  className: 'dlr-num',
                  type: 'number',
                  value: value == null ? '' : value,
                  min: field.min,
                  step: field.step,
                  onChange: function (event) {
                    const raw = event.target.value;
                    setValue(field.key, raw === '' ? 0 : Number(raw));
                  },
                }),
            field.kind === 'number' ? h('span', { className: 'dlr-unit' }, field.unit) : null));
      });

      return h('div', { className: 'dlr-set' },
        h('style', null, CSS),
        h('h3', null, '下载雷达'),
        h('p', { className: 'lead' },
          'DSH 里跑 curl / wget / aria2c / Invoke-WebRequest -OutFile / Start-BitsTransfer / yt-dlp / git clone 时自动跟进度：',
          '顶部胶囊显示百分比和 MB/MB，速度过慢报警并建议换镜像。这里的改动保存后立即生效，不用重启。'),
        h('div', { className: 'dlr-set-card' },
          h('div', { className: 'dlr-set-row', key: '__showChip' },
            h('div', { className: 'dlr-set-label' },
              '顶部进度条',
              h('div', { className: 'dlr-set-hint' }, '关掉后顶部胶囊不显示；随时能在这里再打开（只影响这台机器的这个浏览器）。')),
            h('div', { className: 'dlr-set-ctl' },
              h(Check, { value: showChip, label: '顶部进度条', onChange: persistShowChip }))),
          rows),
        h('div', { className: 'dlr-actions' },
          h('button', { className: 'dlr-btn primary', type: 'button', disabled: busy, onClick: save },
            busy ? '保存中…' : '保存'),
          h('button', { className: 'dlr-btn', type: 'button', disabled: busy, onClick: reset }, '恢复默认'),
          notice ? h('span', { className: 'dlr-note ' + notice.kind }, notice.text) : null));
    }

    function ProgressChip() {
      const state = useRadarState();
      const [show, setShow] = React.useState(function () {
        try { return window.localStorage.getItem(LS_SHOW) !== '0'; } catch { return true; }
      });
      const [open, setOpen] = React.useState(false);
      const [anchor, setAnchor] = React.useState(null);
      const [noticeBusy, setNoticeBusy] = React.useState(false);
      const chipRef = React.useRef(null);
      const popRef = React.useRef(null);

      React.useEffect(function () {
        const sync = function () {
          try { setShow(window.localStorage.getItem(LS_SHOW) !== '0'); } catch {}
        };
        window.addEventListener('dlr-show', sync);
        window.addEventListener('storage', sync);
        return function () {
          window.removeEventListener('dlr-show', sync);
          window.removeEventListener('storage', sync);
        };
      }, []);

      const styleTag = h('style', null, CSS);

      React.useEffect(function () {
        if (!open) return undefined;
        const onDown = function (event) {
          const inChip = chipRef.current && chipRef.current.contains(event.target);
          const inPop = popRef.current && popRef.current.contains(event.target);
          if (!inChip && !inPop) setOpen(false);
        };
        const onKey = function (event) { if (event.key === 'Escape') setOpen(false); };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return function () {
          document.removeEventListener('mousedown', onDown);
          document.removeEventListener('keydown', onKey);
        };
      }, [open]);

      const batches = (state && state.batches) || [];
      const running = batches.filter(function (b) { return b.status === 'running'; });

      if (!show || !state || batches.length === 0) return styleTag;

      const doneOnly = running.length === 0;
      const totalPercent = state.totalPercent;
      const crashed = running.some(function (b) {
        return (b.alerts || []).some(function (a) { return a.kind === 'slow'; });
      });
      const anyIncomplete = batches.some(function (b) { return b.status === 'incomplete'; });
      const anyFailed = batches.some(function (b) { return b.status === 'failed'; });
      const percentText = doneOnly
        ? (anyIncomplete ? '未下完' : anyFailed ? '失败' : '完成')
        : totalPercent == null ? '下载中' : Math.min(100, totalPercent).toFixed(1) + '%';
      const sizeText = doneOnly
        ? formatBytes(batches.reduce(function (sum, b) { return sum + (b.downloaded || 0); }, 0))
        : state.totalSize
          ? formatBytes(state.totalDownloaded) + '/' + formatBytes(state.totalSize)
          : formatBytes(state.totalDownloaded);

      const noticesOn = !(state.config && state.config.sessionNotices === false);

      const toggleNotices = function () {
        if (noticeBusy) return;
        setNoticeBusy(true);
        postJson('/config', { patch: { sessionNotices: !noticesOn } })
          .catch(function () {})
          .finally(function () { setNoticeBusy(false); });
      };

      const chip = h('button', {
        ref: chipRef,
        className: 'dlr-chip' + (crashed ? ' slow' : ''),
        title: 'DSH 下载雷达 · 点击查看任务与开关',
        onClick: function () {
          const rect = chipRef.current ? chipRef.current.getBoundingClientRect() : null;
          setAnchor(rect);
          setOpen(function (v) { return !v; });
        },
        type: 'button',
      },
        h('span', { className: 'dlr-dot' }),
        h('span', null, '\u2193'),
        h('span', { className: 'pct' }, percentText),
        h('span', null, sizeText),
        h('span', null, formatSpeed(state.totalSpeed))
      );

      if (!open) return h(React.Fragment, null, styleTag, chip);

      const popStyle = anchor
        ? { right: Math.max(8, window.innerWidth - anchor.right) + 'px', top: (anchor.bottom + 6) + 'px' }
        : { right: '16px', top: '56px' };

      const rows = batches.map(function (batch) {
        const percent = batch.percent == null ? null : Math.min(100, batch.percent);
        const isRunning = batch.status === 'running';
        const alert = (batch.alerts || []).slice(-1)[0];
        return h('div', { className: 'dlr-row', key: batch.id },
          h('div', { className: 't' }, batch.label),
          h('div', { className: 'm' },
            (percent == null ? '总大小未知' : percent.toFixed(1) + '%') + ' · ' +
            formatBytes(batch.downloaded) + (batch.total ? '/' + formatBytes(batch.total) : '') +
            (isRunning ? ' · ' + formatSpeed(batch.speed) : ' · ' + formatDuration(batch.elapsedSec))
          ),
          h('div', { className: 'dlr-bar' },
            h('i', {
              className: isRunning ? '' : 'done',
              style: { width: (percent == null ? (isRunning ? 12 : 100) : percent) + '%' },
            })
          ),
          batch.tasks.length > 1
            ? h('div', { className: 'm', style: { marginTop: 4 } },
                batch.tasks.length + ' 个分块合并 · ' + batch.tasks.filter(function (t) { return t.status === 'running'; }).length + ' 个在跑')
            : null,
          alert ? h('div', { className: 'dlr-alert' }, alert.text) : null
        );
      });

      const pop = h('div', { className: 'dlr-pop', style: popStyle, ref: popRef, role: 'dialog' },
        h('h4', null, '下载雷达 · ' + running.length + ' 个进行中'),
        rows.length ? rows : h('div', { className: 'dlr-empty' }, '当前没有下载任务。'),
        h('div', { className: 'dlr-set-row', style: { borderTop: '1px solid var(--dsw-alias-border-l1)' } },
          h('div', { className: 'dlr-set-label' }, '顶部进度条'),
          h(Check, {
            value: show,
            label: '顶部进度条',
            onChange: function (next) {
              setShow(next);
              try { window.localStorage.setItem(LS_SHOW, next ? '1' : '0'); } catch {}
            },
          })
        ),
        h('div', { className: 'dlr-set-row' },
          h('div', { className: 'dlr-set-label' }, '会话提醒'),
          h(Check, { value: noticesOn, label: '会话提醒', onChange: toggleNotices })
        )
      );

      return h(React.Fragment, null, styleTag, chip, pop);
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // 总设置页：设置 → 下载雷达
        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register(
            { name: 'settings.section', id: 'dsh-download-radar', order: 34, label: '下载雷达' },
            SettingsPanel
          );
        });
        // 插件详情页：配置卡片。本地 link 装的是 @local/…，开源后是 dsh-soda-…，
        // 两个 key 都注册，哪边装都能在详情页看到配置。
        ;['dsh-soda-download-radar', '@local/dsh-download-radar'].forEach(function (pkgKey) {
          ctx.slots.inject('plugins.bundle.config', function () {
            return ctx.slots.register(
              { name: 'plugins.bundle.config', key: pkgKey },
              SettingsPanel
            );
          });
        });
        // 顶部工具条：进度胶囊
        ctx.slots.inject('conversation.session.header.utilities', function () {
          return ctx.slots.register({
            name: 'conversation.session.header.utilities',
            id: 'dsh-download-radar',
            order: 90,
            label: '下载雷达',
          }, ProgressChip);
        });
      },
    };
  },
});
