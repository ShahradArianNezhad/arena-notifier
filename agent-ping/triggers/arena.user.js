// ==UserScript==
// @name         Agent Ping for Arena
// @namespace    agent-ping
// @version      1.0.0
// @description  Pings your Agent Ping server the moment an Arena agent stops working, so your phone buzzes.
// @author       agent-ping
// @match        https://arena.ai/*
// @match        https://*.arena.ai/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      *
// @run-at       document-idle
// ==/UserScript==

/*
 * How it works
 * ------------
 * Arena has no "agent finished" webhook, so this script watches the page instead.
 *
 *   1. It treats the chat as *busy* while the page is changing (streaming tokens,
 *      spinners, tool calls) or while a Stop/Cancel control is on screen.
 *   2. When the page has been silent for `quietMs` (default 5s) after at least
 *      `minBusyMs` (default 3s) of work, it fires a single ping.
 *   3. It re-arms as soon as the page becomes busy again, so a multi-step run
 *      with long silent gaps may still ping more than once. Tune quietMs up if
 *      that happens to you.
 *
 * The ping URL below is filled in by your Agent Ping server. If you installed
 * this file by hand, paste your own URL into PING_URL.
 */

(function () {
  'use strict';

  const PING_URL = '__PING_URL__';

  const store = {
    get(key, fallback) {
      try {
        if (typeof GM_getValue === 'function') return GM_getValue(key, fallback);
        const raw = localStorage.getItem(`agentping:${key}`);
        return raw === null ? fallback : JSON.parse(raw);
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        if (typeof GM_setValue === 'function') GM_setValue(key, value);
        else localStorage.setItem(`agentping:${key}`, JSON.stringify(value));
      } catch {
        /* ignore */
      }
    },
  };

  const cfg = {
    get pingUrl() {
      return store.get('pingUrl', PING_URL);
    },
    get enabled() {
      return store.get('enabled', true);
    },
    get quietMs() {
      return Math.max(1500, Number(store.get('quietSec', 5)) * 1000);
    },
    get minBusyMs() {
      return Math.max(500, Number(store.get('minBusySec', 3)) * 1000);
    },
    cooldownMs: 20000,
    summaryMax: 220,
  };

  // Any of these on screen means "the agent is running".
  const BUSY_SELECTORS = [
    'button[aria-label*="stop" i]',
    'button[aria-label*="cancel" i]',
    'button[title*="stop" i]',
    '[data-streaming="true"]',
    '[data-state="streaming"]',
    '[aria-busy="true"]',
  ];
  const BUSY_TEXT = /^\s*(stop|stop generating|cancel|working|thinking)\s*$/i;

  // Where to look for the last answer, to put a preview in the notification.
  const SUMMARY_SELECTORS = [
    '[data-message-author-role="assistant"]',
    '[data-testid*="assistant" i]',
    '[data-role="assistant"]',
    '.prose',
    'article',
  ];

  let lastMutationAt = 0;
  let busySince = 0;
  let pingedForRun = false;
  let lastPingAt = 0;
  let hintCache = '';

  /* ---------------------------------------------------------------- detection */

  function looksBusy() {
    if (hintCache && document.querySelector(hintCache)) return true;
    for (const selector of BUSY_SELECTORS) {
      try {
        const el = document.querySelector(selector);
        if (el && el.offsetParent !== null) {
          hintCache = selector;
          return true;
        }
      } catch {
        /* bad selector on some pages — ignore */
      }
    }
    // Text-based fallback: a visible "Stop" button is the strongest signal.
    for (const button of document.querySelectorAll('button')) {
      if (button.offsetParent === null) continue;
      if (BUSY_TEXT.test(button.textContent || '')) return true;
    }
    return false;
  }

  function lastAnswerPreview() {
    for (const selector of SUMMARY_SELECTORS) {
      let nodes;
      try {
        nodes = document.querySelectorAll(selector);
      } catch {
        continue;
      }
      if (!nodes.length) continue;
      const text = (nodes[nodes.length - 1].innerText || '').replace(/\s+/g, ' ').trim();
      if (text.length > 20) return text.slice(0, cfg.summaryMax);
    }
    return '';
  }

  /* -------------------------------------------------------------------- send */

  function send(payload) {
    const url = cfg.pingUrl;
    if (!url || url.includes('__PING_URL__')) {
      setBadge('no url', 'err');
      console.warn('[agent-ping] no ping URL configured — alt-click the badge to set it');
      return;
    }
    const body = JSON.stringify(payload);
    const headers = { 'content-type': 'application/json' };

    if (typeof GM_xmlhttpRequest === 'function') {
      GM_xmlhttpRequest({
        method: 'POST',
        url,
        headers,
        data: body,
        timeout: 10000,
        onload: (res) => {
          const ok = res.status >= 200 && res.status < 300;
          setBadge(ok ? 'sent' : `err ${res.status}`, ok ? 'ok' : 'err');
          if (!ok) console.warn('[agent-ping] server said', res.status, res.responseText);
        },
        onerror: () => setBadge('unreachable', 'err'),
        ontimeout: () => setBadge('timeout', 'err'),
      });
      return;
    }

    fetch(url, { method: 'POST', headers, body, mode: 'cors', keepalive: true })
      .then((res) => setBadge(res.ok ? 'sent' : `err ${res.status}`, res.ok ? 'ok' : 'err'))
      .catch(() => setBadge('unreachable', 'err'));
  }

  function ping(reason) {
    const now = Date.now();
    if (now - lastPingAt < cfg.cooldownMs) return;
    lastPingAt = now;
    const preview = lastAnswerPreview();
    send({
      title: reason === 'manual' ? 'Arena ping (manual)' : 'Arena agent finished',
      body: preview || 'The agent stopped working in your Arena session.',
      source: 'arena',
      status: 'done',
      url: location.href,
    });
    setBadge('sent', 'ok');
  }

  /* -------------------------------------------------------------------- badge */

  const host = document.createElement('div');
  host.id = 'agent-ping-badge';
  host.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483646;';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      .pill {
        display: flex; align-items: center; gap: 7px;
        font: 600 11px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        color: #e9e6ff; background: rgba(16, 16, 24, 0.92);
        border: 1px solid rgba(255,255,255,0.14); border-radius: 999px;
        padding: 7px 11px; cursor: pointer; user-select: none;
        box-shadow: 0 8px 22px rgba(0,0,0,0.45); backdrop-filter: blur(8px);
        transition: opacity .15s, transform .1s;
      }
      .pill:hover { opacity: 0.95; }
      .pill:active { transform: scale(0.97); }
      .dot { width: 8px; height: 8px; border-radius: 50%; background: #6d6c80; box-shadow: 0 0 8px currentColor; }
      .busy .dot { background: #a78bfa; animation: pulse 1.1s infinite; }
      .ok .dot { background: #34d399; }
      .err .dot { background: #fb7185; }
      @keyframes pulse { 0%,100% { opacity: 1; transform: scale(1); } 50% { opacity: .45; transform: scale(.75); } }
      .off { opacity: .5; }
    </style>
    <div class="pill" title="Agent Ping — click to ping now, alt-click for settings">
      <span class="dot"></span><span class="label">arena</span>
    </div>
  `;
  const pill = shadow.querySelector('.pill');
  const label = shadow.querySelector('.label');

  function setBadge(text, kind) {
    label.textContent = text;
    pill.className = `pill ${kind || ''} ${cfg.enabled ? '' : 'off'}`;
  }

  pill.addEventListener('click', (event) => {
    if (event.altKey) return openSettings();
    ping('manual');
  });
  pill.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    openSettings();
  });

  function openSettings() {
    const url = prompt('Agent Ping URL', cfg.pingUrl);
    if (url !== null && url.trim()) store.set('pingUrl', url.trim());
    const quiet = prompt('Seconds of silence before "finished" (default 5)', String(store.get('quietSec', 5)));
    if (quiet !== null && quiet.trim()) store.set('quietSec', Number(quiet) || 5);
    const minBusy = prompt('Minimum seconds of work before pinging (default 3)', String(store.get('minBusySec', 3)));
    if (minBusy !== null && minBusy.trim()) store.set('minBusySec', Number(minBusy) || 3);
    const auto = prompt('Automatic pings: type "on" or "off"', cfg.enabled ? 'on' : 'off');
    if (auto !== null) store.set('enabled', /^on$/i.test(auto.trim()));
    setBadge(cfg.enabled ? 'arena' : 'off', '');
  }

  // Hotkey: Ctrl/Cmd + Shift + P → manual ping.
  window.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'p') {
      event.preventDefault();
      ping('manual');
    }
  });

  /* --------------------------------------------------------------------- loop */

  function startWatching() {
    const observer = new MutationObserver(() => {
      lastMutationAt = Date.now();
      pingedForRun = false;
      if (!busySince) {
        busySince = lastMutationAt;
        setBadge('working', 'busy');
      }
    });
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['aria-busy', 'data-streaming', 'data-state', 'class'],
    });

    setInterval(() => {
      const now = Date.now();
      const busy = looksBusy() || now - lastMutationAt < cfg.quietMs;

      if (busy) {
        if (!busySince) {
          busySince = now;
          pingedForRun = false;
          setBadge(cfg.enabled ? 'working' : 'off', 'busy');
        }
        return;
      }

      if (!busySince) {
        setBadge(cfg.enabled ? 'arena' : 'off', '');
        return;
      }

      const workedFor = lastMutationAt - busySince;
      const idleFor = now - lastMutationAt;
      const settled = idleFor >= cfg.quietMs && workedFor >= cfg.minBusyMs;

      if (settled && !pingedForRun) {
        pingedForRun = true;
        if (cfg.enabled) ping('auto');
        else setBadge('off', '');
      } else if (settled) {
        setBadge(cfg.enabled ? 'ready' : 'off', '');
      }
      busySince = settled ? 0 : busySince;
    }, 700);
  }

  (document.body ? Promise.resolve() : new Promise((r) => window.addEventListener('DOMContentLoaded', r)))
    .then(() => {
      document.body.appendChild(host);
      startWatching();
      setBadge(cfg.enabled ? 'arena' : 'off', '');
      if (cfg.pingUrl.includes('__PING_URL__')) {
        console.warn('[agent-ping] install this script from your Agent Ping dashboard so the ping URL is pre-filled');
      }
    });
})();
