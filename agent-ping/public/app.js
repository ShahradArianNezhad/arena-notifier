const state = {
  config: null,
  events: [],
  help: {},
  requiresToken: false,
  hookUrl: '',
  deployPrompt: null,
  pushSubscribed: false,
};

const TOKEN_KEY = 'agentping.dashboardToken';
let token = localStorage.getItem(TOKEN_KEY) || '';

/* ------------------------------------------------------------------ helpers */

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body) headers['content-type'] = headers['content-type'] || 'application/json';
  if (token) headers['x-dashboard-token'] = token;
  const res = await fetch(path, { ...options, headers });
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* ignore */
  }
  if (res.status === 401 && data.needToken) {
    const entered = prompt('This dashboard is protected. Paste AGENTPING_DASHBOARD_TOKEN:');
    if (entered) {
      token = entered.trim();
      localStorage.setItem(TOKEN_KEY, token);
      return api(path, options);
    }
  }
  if (!res.ok && !data.error) data.error = `HTTP ${res.status}`;
  return data;
}

function toast(message, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  document.getElementById('toasts').appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity .25s';
    setTimeout(() => el.remove(), 260);
  }, 3600);
}

function relTime(iso) {
  const diff = (Date.now() - new Date(iso).getTime()) / 1000;
  if (diff < 8) return 'just now';
  if (diff < 60) return `${Math.round(diff)}s ago`;
  if (diff < 3600) return `${Math.round(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.round(diff / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}

function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied to clipboard', 'ok');
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    area.remove();
    toast('Copied', 'ok');
  }
}

function urlB64ToUint8Array(base64) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

/* ------------------------------------------------------------------ channels */

const CHANNEL_META = {
  push: { icon: '📱', title: 'Phone (this app)' },
  ntfy: { icon: '⚡', title: 'ntfy' },
  telegram: { icon: '✈️', title: 'Telegram' },
  discord: { icon: '🎮', title: 'Discord' },
  slack: { icon: '💬', title: 'Slack' },
  pushover: { icon: '📨', title: 'Pushover' },
  webhook: { icon: '🔗', title: 'Custom webhook' },
  console: { icon: '🖥️', title: 'Terminal' },
};

const FIELD_META = {
  baseUrl: { label: 'Server', placeholder: 'https://ntfy.sh', secret: false },
  topic: { label: 'Topic (yours only)', placeholder: 'agent-ping-7f3a91', secret: false },
  token: { label: 'Access token (optional)', placeholder: 'tk_…', secret: true },
  botToken: { label: 'Bot token', placeholder: '123456:ABC-DEF…', secret: true },
  chatId: { label: 'Chat id', placeholder: '123456789', secret: false },
  webhookUrl: { label: 'Webhook URL', placeholder: 'https://…', secret: true },
  user: { label: 'User key', placeholder: 'u…', secret: false },
  url: { label: 'URL', placeholder: 'https://…', secret: false },
  proxy: { label: 'Proxy (all ntfy traffic)', placeholder: 'socks5://127.0.0.1:10808 — “off” connects directly', secret: false },
};

function channelCard(name) {
  const meta = CHANNEL_META[name] || { icon: '🔔', title: name };
  const chan = state.config.channels[name] || {};
  const help = state.help[name] || {};
  const isPush = name === 'push';
  const on = isPush ? state.pushSubscribed : Boolean(chan.enabled);

  const card = document.createElement('div');
  card.className = `chan ${chan.enabled || on ? 'on' : ''}`;
  card.dataset.channel = name;

  const fields = (help.fields || [])
    .map((field) => {
      const fm = FIELD_META[field] || { label: field, placeholder: '', secret: false };
      const type = fm.secret ? 'password' : 'text';
      return `<label class="field">${esc(fm.label)}
        <input type="${type}" data-field="${field}" value="${esc(chan[field] ?? '')}"
          placeholder="${esc(fm.placeholder)}" autocomplete="off" spellcheck="false" />
      </label>`;
    })
    .join('');

  card.innerHTML = `
    <div class="chan-head">
      <div class="chan-title"><span class="ico">${meta.icon}</span>${esc(meta.title)}</div>
      ${
        isPush
          ? `<span class="pill ${on ? 'pill--ok' : ''}">${on ? 'this device' : 'not set up'}</span>`
          : `<label class="switch" title="Enable ${esc(meta.title)}">
               <input type="checkbox" data-toggle ${chan.enabled ? 'checked' : ''} />
               <span></span>
             </label>`
      }
    </div>
    ${on ? '' : `<p class="chan-sub">${esc(help.hint || '')}</p>`}
    ${isPush ? '' : `<div class="chan-fields">${fields}</div>`}
    <div class="chan-foot">
      <span class="chan-status" data-status>${isPush ? '' : chan.enabled ? 'enabled' : 'off'}</span>
      ${
        isPush
          ? `<button class="btn btn--tiny" data-enable-push>${on ? 'Re-enable' : 'Enable'}</button>`
          : `<button class="btn btn--tiny" data-test>Test</button>`
      }
    </div>
  `;

  const toggle = card.querySelector('[data-toggle]');
  if (toggle) {
    toggle.addEventListener('change', async () => {
      card.classList.toggle('on', toggle.checked);
      const status = card.querySelector('[data-status]');
      status.textContent = toggle.checked ? 'enabled' : 'off';
      status.className = 'chan-status';
      await saveChannel(name, { enabled: toggle.checked }, status);
    });
  }

  for (const input of card.querySelectorAll('[data-field]')) {
    input.addEventListener('change', async () => {
      const patch = {};
      for (const el of card.querySelectorAll('[data-field]')) patch[el.dataset.field] = el.value.trim();
      const status = card.querySelector('[data-status]');
      await saveChannel(name, patch, status);
    });
  }

  const testBtn = card.querySelector('[data-test]');
  if (testBtn) {
    testBtn.addEventListener('click', async () => {
      const status = card.querySelector('[data-status]');
      testBtn.disabled = true;
      status.className = 'chan-status';
      status.textContent = 'sending…';
      const res = await api('/api/test', { method: 'POST', body: JSON.stringify({ channel: name }) });
      testBtn.disabled = false;
      if (res.ok) {
        status.className = 'chan-status ok';
        status.textContent = `sent${res.detail ? ` · ${res.detail}` : ''}`;
        toast(`${meta.title}: test sent`, 'ok');
      } else {
        status.className = 'chan-status err';
        status.textContent = res.error || 'failed';
        toast(`${meta.title}: ${res.error || 'failed'}`, 'err');
      }
    });
  }

  const enableBtn = card.querySelector('[data-enable-push]');
  if (enableBtn) enableBtn.addEventListener('click', enablePush);

  return card;
}

async function saveChannel(name, patch, statusEl) {
  if (statusEl) {
    statusEl.className = 'chan-status';
    statusEl.textContent = 'saving…';
  }
  const res = await api('/api/config', {
    method: 'POST',
    body: JSON.stringify({ channels: { [name]: patch } }),
  });
  if (res.ok) {
    state.config = res.config;
    if (statusEl) {
      statusEl.className = 'chan-status ok';
      statusEl.textContent = 'saved';
      setTimeout(() => {
        const chan = state.config.channels[name];
        statusEl.className = 'chan-status';
        statusEl.textContent = chan.enabled ? 'enabled' : 'off';
      }, 1400);
    }
  } else {
    if (statusEl) {
      statusEl.className = 'chan-status err';
      statusEl.textContent = res.error || 'save failed';
    }
    toast(res.error || 'Could not save', 'err');
  }
}

/* -------------------------------------------------------------------- render */

function renderChannels() {
  const wrap = document.getElementById('channels');
  wrap.innerHTML = '';
  for (const name of ['push', 'ntfy', 'telegram', 'discord', 'slack', 'pushover', 'webhook', 'console']) {
    wrap.appendChild(channelCard(name));
  }
}

function renderFeed() {
  const list = document.getElementById('feed');
  if (!state.events.length) {
    list.innerHTML = '<li class="empty">Nothing yet. Send a test, or wire up an agent below.</li>';
    return;
  }
  list.innerHTML = state.events
    .slice(0, 40)
    .map((ev) => {
      const chips = [];
      chips.push(`<span class="tag src">${esc(ev.source || 'agent')}</span>`);
      if (ev.status && ev.status !== 'done') chips.push(`<span class="tag err">${esc(ev.status)}</span>`);
      if (ev.count > 1) chips.push(`<span class="tag">×${ev.count}</span>`);
      if (ev.quiet) chips.push('<span class="tag">quiet hours</span>');
      for (const d of ev.delivered || []) {
        if (d.channel === 'none') continue;
        chips.push(
          d.ok
            ? `<span class="tag ok">${esc(d.channel)} ✓</span>`
            : `<span class="tag err" title="${esc(d.error || '')}">${esc(d.channel)} ✗</span>`
        );
      }
      const link = ev.url
        ? `<div class="body"><a href="${esc(ev.url)}" target="_blank" rel="noreferrer" style="color:#67e8f9">${esc(
            ev.url.replace(/^https?:\/\//, '').slice(0, 70)
          )}</a></div>`
        : '';
      return `<li>
        <div class="line1"><span class="title">${esc(ev.title)}</span><span class="time">${relTime(ev.ts)}</span></div>
        ${ev.body ? `<div class="body">${esc(ev.body)}</div>` : ''}
        ${link}
        <div class="tags">${chips.join('')}</div>
      </li>`;
    })
    .join('');
}

function renderHook() {
  state.hookUrl = `${location.origin}/api/ping/${state.config.key}`;
  document.getElementById('hookUrl').textContent = state.hookUrl;
  document.getElementById('dataDir').textContent = state.dataDir || './data';
  const lanHint = document.getElementById('lanHint');
  if (['localhost', '127.0.0.1', '::1', ''].includes(location.hostname)) {
    lanHint.classList.remove('hidden');
    lanHint.innerHTML =
      'Open this page from your phone using the LAN address the server prints in the terminal (e.g. <code>http://192.168.1.20:8787</code>). Installing the app from <code>localhost</code> makes the push subscription point at your laptop, not your phone.';
  }
  renderSnippets();
}

/* ------------------------------------------------------------------ snippets */

function snippets(tab) {
  const url = state.hookUrl || `${location.origin}/api/ping/<key>`;
  if (tab === 'arena') {
    return `
      <p><strong>Arena Agent Mode has no “agent finished” webhook.</strong> The reliable workaround is a
      small userscript in the browser where you run arena.ai: it watches the chat and pings this server the
      moment the agent stops working.</p>
      <ol>
        <li>Install <a href="https://www.tampermonkey.net/" target="_blank" rel="noreferrer">Tampermonkey</a> (or Violentmonkey).</li>
        <li>Open the script below — your ping URL is already baked in — and press <em>Install</em>.</li>
        <li>Reload the arena.ai tab and run an agent. You get a ping when it finishes (and a ⏸/▶ badge in the corner).</li>
      </ol>
      <div class="copybar">
        <button class="btn btn--primary" data-open="/arena.user.js">Open userscript</button>
        <button class="btn btn--ghost" data-copy-text="/arena.user.js">Copy script URL</button>
      </div>
      <p class="small" style="color:var(--dim)">Detects the “stop generating” state, ignores short pauses, and never
      pings twice for the same message. Opening or switching chats doesn’t ping — the watcher waits for the page to
      settle first. Manual ping: <code>Ctrl/Cmd + Shift + P</code>.</p>
    `;
  }
  if (tab === 'curl') {
    return `
      <p>The whole protocol is one HTTP POST. Anything that can run this can reach your phone:</p>
      <pre>curl -s -X POST "${url}" \\
  -H 'content-type: application/json' \\
  -d '{"title":"Build finished","body":"all 412 tests green","source":"ci","url":"https://example.com/run/9"}'</pre>
      <p>Short version — the body becomes the message:</p>
      <pre>curl -s -d "deploy is done" "${url}"</pre>
      <p class="small" style="color:var(--dim)">Query params work too: <code>?title=…&amp;body=…&amp;source=…&amp;status=error</code></p>
      <div class="copybar"><button class="btn btn--ghost" data-copy-text="${esc(url)}">Copy ping URL</button></div>
    `;
  }
  if (tab === 'cli') {
    return `
      <p>Wrap any command — you get a ping with exit code and duration when it ends:</p>
      <pre>node triggers/agentping-cli.js run -- npm test
node triggers/agentping-cli.js ping "refactor done" --source cursor</pre>
      <p>…or export the env vars once and forget about it:</p>
      <pre>export AGENTPING_URL="${url}"
export AGENTPING_SOURCE="terminal"</pre>
      <p><strong>Claude Code / Codex:</strong> hooks fire when the agent stops. In
      <code>~/.claude/settings.json</code>:</p>
      <pre>{
  "hooks": {
    "Stop": [{
      "hooks": [{
        "type": "command",
        "command": "curl -s -o /dev/null -X POST '${url}' -H 'content-type: application/json' -d '{\\"title\\":\\"Claude Code finished\\",\\"source\\":\\"claude-code\\"}'"
      }]
    }]
  }
}</pre>
    `;
  }
  return `
    <p>Any language, any device. JSON in, notification out:</p>
    <pre># Python
import requests
requests.post("${url}", json={"title": "Agent done", "source": "python"})</pre>
    <pre># Node / browser / Deno
await fetch("${url}", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ title: "Agent done", body: "3 files changed", source: "node" }),
});</pre>
    <p><strong>iPhone Shortcut:</strong> Shortcuts → New → <em>Get Contents of URL</em> → method POST,
    body JSON <code>{"title":"Shortcut ran"}</code>. Now anything can fire it: Siri, automations, Home Assistant.</p>
    <p><strong>Home Assistant / n8n / Zapier:</strong> use a generic “HTTP request” action with the same URL.</p>
  `;
}

function renderSnippets(activeTab = 'arena') {
  const box = document.getElementById('snippet');
  box.innerHTML = snippets(activeTab);
  for (const el of box.querySelectorAll('[data-copy-text]')) {
    el.addEventListener('click', () => copy(el.dataset.copyText));
  }
  for (const el of box.querySelectorAll('[data-open]')) {
    el.addEventListener('click', () => window.open(el.dataset.open, '_blank'));
  }
}

/* ---------------------------------------------------------------- push setup */

function isIos() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}

async function refreshPushState() {
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      state.pushSubscribed = false;
      return;
    }
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    state.pushSubscribed = Boolean(sub);
  } catch {
    state.pushSubscribed = false;
  }
}

async function enablePush() {
  if (!window.isSecureContext) {
    toast('Push needs HTTPS (or localhost). Open this page over https.', 'err');
    return;
  }
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    toast('This browser does not support Web Push. Use ntfy or Telegram instead.', 'err');
    return;
  }
  if (isIos() && !isStandalone()) {
    document.getElementById('iosHint')?.classList.remove('hidden');
    toast('iPhone: Share → Add to Home Screen, then open the app from there.', 'err');
    return;
  }

  try {
    const reg = await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      toast('Notification permission was not granted.', 'err');
      return;
    }
    const { publicKey } = await api('/api/push/public-key');
    if (!publicKey) {
      toast('Server has no VAPID key yet — restart the server and retry.', 'err');
      return;
    }
    const existing = await reg.pushManager.getSubscription();
    const sub =
      existing ||
      (await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlB64ToUint8Array(publicKey),
      }));
    const res = await api('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify({
        subscription: sub.toJSON(),
        label: isIos() ? 'iPhone' : navigator.platform || 'browser',
      }),
    });
    if (!res.ok) throw new Error(res.error || 'subscribe failed');
    await refreshPushState();
    renderChannels();
    toast('This device will buzz when an agent finishes 🎉', 'ok');
    // Prove it end to end straight away.
    const test = await api('/api/test', { method: 'POST', body: JSON.stringify({ channel: 'push' }) });
    if (!test.ok) toast(`Test push failed: ${test.error}`, 'err');
  } catch (err) {
    toast(`Push setup failed: ${err.message}`, 'err');
  }
}

/* --------------------------------------------------------------------- boot */

async function loadState() {
  const res = await api('/api/state');
  if (!res.ok) {
    document.getElementById('conn').className = 'pill pill--bad';
    document.getElementById('conn').textContent = 'offline';
    toast(res.error || 'Cannot reach the server', 'err');
    return;
  }
  state.config = res.config;
  state.events = res.events || [];
  state.help = res.help || {};
  state.requiresToken = res.requiresToken;
  state.dataDir = res.dataDir;
  await refreshPushState();
  renderHook();
  renderChannels();
  renderFeed();
  const conn = document.getElementById('conn');
  conn.className = 'pill pill--ok';
  conn.textContent = 'live';
}

function connectStream() {
  const source = new EventSource('/api/stream');
  source.addEventListener('hello', () => {
    const conn = document.getElementById('conn');
    conn.className = 'pill pill--ok';
    conn.textContent = 'live';
  });
  source.addEventListener('event', (msg) => {
    const ev = JSON.parse(msg.data);
    const existing = state.events.findIndex((e) => e.id === ev.id);
    if (existing >= 0) state.events[existing] = { ...state.events[existing], ...ev };
    else state.events.unshift(ev);
    renderFeed();
  });
  source.addEventListener('update', (msg) => {
    const ev = JSON.parse(msg.data);
    const idx = state.events.findIndex((e) => e.id === ev.id);
    if (idx >= 0) state.events[idx] = ev;
    renderFeed();
  });
  source.addEventListener('cleared', () => {
    state.events = [];
    renderFeed();
  });
  source.onerror = () => {
    const conn = document.getElementById('conn');
    conn.className = 'pill pill--bad';
    conn.textContent = 'reconnecting…';
  };
}

function wireChrome() {
  document.getElementById('testAll').addEventListener('click', async () => {
    const btn = document.getElementById('testAll');
    btn.disabled = true;
    btn.textContent = 'Sending…';
    const res = await api('/api/ping-test', { method: 'POST' });
    btn.disabled = false;
    btn.textContent = 'Send test';
    const ok = (res.report || []).filter((r) => r.ok);
    if (ok.length) toast(`Test sent to ${ok.map((r) => r.channel).join(', ')}`, 'ok');
    else toast((res.report || [])[0]?.error || 'No channel enabled yet — turn one on below', 'err');
  });

  document.getElementById('clearEvents').addEventListener('click', async () => {
    await api('/api/events/clear', { method: 'POST' });
    state.events = [];
    renderFeed();
  });

  document.getElementById('rotateKey').addEventListener('click', async () => {
    if (!confirm('Rotate the ping key? Every existing trigger stops working until you update it.')) return;
    const res = await api('/api/key/rotate', { method: 'POST' });
    if (res.ok) {
      state.config.key = res.key;
      renderHook();
      toast('New ping URL generated', 'ok');
    }
  });

  for (const btn of document.querySelectorAll('[data-copy]')) {
    btn.addEventListener('click', () => copy(document.getElementById(btn.dataset.copy).textContent));
  }

  const tabs = document.getElementById('tabs');
  tabs.addEventListener('click', (e) => {
    const tab = e.target.closest('.tab');
    if (!tab) return;
    for (const t of tabs.querySelectorAll('.tab')) t.classList.toggle('active', t === tab);
    renderSnippets(tab.dataset.tab);
  });

  if (isIos() && !isStandalone()) {
    const hint = document.createElement('p');
    hint.id = 'iosHint';
    hint.className = 'hint';
    hint.innerHTML = 'iPhone: tap <strong>Share → Add to Home Screen</strong>, then open Agent Ping from your home screen and press “Enable” again. iOS only allows web push for installed apps.';
    document.querySelector('main').prepend(hint);
  }

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    state.deployPrompt = event;
    const btn = document.getElementById('installBtn');
    btn.classList.remove('hidden');
    btn.addEventListener('click', async () => {
      state.deployPrompt?.prompt();
      await state.deployPrompt?.userChoice;
      btn.classList.add('hidden');
    });
  });
}

async function boot() {
  wireChrome();
  await loadState();
  connectStream();
  setInterval(renderFeed, 30000);
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
}

boot();
