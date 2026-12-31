// ==UserScript==
// @name         Agent Ping for Arena
// @namespace    agent-ping
// @version      1.1.0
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
 *   1. Rendering a chat looks exactly like an agent working — both change the DOM
 *      for seconds on end. So the watcher stays *unarmed* until the page has been
 *      silent for `settleMs` (default 3s) after a load, and it disarms again on
 *      every URL change (opening another chat in the SPA). Nothing that happens
 *      while unarmed can ping.
 *   2. Once armed, the chat is *busy* while a Stop/Cancel/streaming marker is on
 *      screen or while the page is still changing.
 *   3. When the page has been silent for `quietMs` (default 5s) after at least
 *      `minBusyMs` (default 3s) of work, it fires a single ping. A burst that
 *      never showed a Stop/streaming marker also has to be substantial
 *      (`minMutations`, default 8 DOM changes) so caret blinks, tooltips and hover
 *      styles don't count as work.
 *   4. It re-arms as soon as the page becomes busy again, so a multi-step run
 *      with long silent gaps may still ping more than once. Tune quietMs up if
 *      that happens to you.
 *
 * Opening a chat that is *still working* is handled by step 2: a real Stop/
 * streaming marker present during the settle window starts a run immediately, so
 * you still get the ping when that run ends.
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
    // Silence required after a load/navigation before DOM changes count as work.
    get settleMs() {
      return Math.max(1000, Number(store.get('settleSec', 3)) * 1000);
    },
    // DOM changes a burst needs to count as work when no Stop/streaming marker was seen.
    get minMutations() {
      return Math.max(1, Number(store.get('minMutations', 8)));
    },
    // Don't wait forever for `load` if a resource hangs.
    loadGraceMs: 15000,
    // How long "sent" / "err …" stays on the badge before it goes back to idle.
    badgeHoldMs: 4000,
    // Sending the first message of a chat often rewrites the URL; keep tracking a
    // run through that navigation instead of treating it as a fresh page load.
    sendGraceMs: 5000,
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

  const startedAt = Date.now();

  let lastMutationAt = startedAt; // last DOM change; also starts the settle window
  let lastSignalAt = 0; // last time a Stop/streaming marker was on screen
  let mutationCount = 0; // DOM changes in the current burst
  let busySince = 0; // when the current run started, 0 = no run in progress
  let sawBusySignal = false; // the current run showed a real Stop/streaming marker
  let pingedForRun = false;
  let lastPingAt = 0;
  let hintCache = '';

  let armed = false; // false until the page has settled after a load/navigation
  let lastSendAt = 0; // last time you sent a message
  let lastHref = href();
  let badgeHoldUntil = 0; // keep a delivery status on the badge for a moment

  function href() {
    try {
      return location.href;
    } catch {
      return '';
    }
  }

  function lastActivityAt() {
    return Math.max(lastMutationAt, lastSignalAt);
  }

  function resetRun() {
    busySince = 0;
    mutationCount = 0;
    sawBusySignal = false;
    pingedForRun = false;
  }

  function startRun(now) {
    busySince = now;
    mutationCount = 0;
    sawBusySignal = false;
    pingedForRun = false;
    busyBadge();
  }

  function idleBadge() {
    if (Date.now() < badgeHoldUntil) return; // let "sent"/"err" be seen first
    setBadge(cfg.enabled ? 'arena' : 'off', '');
  }

  function busyBadge() {
    setBadge(cfg.enabled ? 'working' : 'off', 'busy');
  }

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
          setBadge(ok ? 'sent' : `err ${res.status}`, ok ? 'ok' : 'err', cfg.badgeHoldMs);
          if (!ok) console.warn('[agent-ping] server said', res.status, res.responseText);
        },
        onerror: () => setBadge('unreachable', 'err', cfg.badgeHoldMs),
        ontimeout: () => setBadge('timeout', 'err', cfg.badgeHoldMs),
      });
      return;
    }

    fetch(url, { method: 'POST', headers, body, mode: 'cors', keepalive: true })
      .then((res) => setBadge(res.ok ? 'sent' : `err ${res.status}`, res.ok ? 'ok' : 'err', cfg.badgeHoldMs))
      .catch(() => setBadge('unreachable', 'err', cfg.badgeHoldMs));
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
    setBadge('sent', 'ok', cfg.badgeHoldMs);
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

  function setBadge(text, kind, holdMs) {
    label.textContent = text;
    pill.className = `pill ${kind || ''} ${cfg.enabled ? '' : 'off'}`;
    badgeHoldUntil = holdMs ? Date.now() + holdMs : 0;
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
    const settle = prompt(
      'Seconds to ignore page changes after a chat loads or you switch chats (default 3)',
      String(store.get('settleSec', 3))
    );
    if (settle !== null && settle.trim()) store.set('settleSec', Number(settle) || 3);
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

  /* --------------------------------------------------------- you sent a message */

  // The settle gate stops a chat that is merely rendering from pinging. But if you
  // send before the page has settled, the answer would be written off as "still
  // rendering". A send is unambiguous, so it arms the watcher and opens the run.
  const SEND_HINT = /(^|[\s-])(send|submit)([\s-]|$)/i;

  function isComposer(el) {
    if (!el) return false;
    const tag = String(el.tagName || '').toLowerCase();
    return tag === 'textarea' || tag === 'input' || el.isContentEditable === true;
  }

  function markSend() {
    lastSendAt = Date.now();
    armed = true;
    lastMutationAt = lastSendAt;
    startRun(lastSendAt);
  }

  document.addEventListener(
    'keydown',
    (event) => {
      if (!event || event.key !== 'Enter' || event.shiftKey) return;
      if (isComposer(document.activeElement)) markSend();
    },
    true
  );

  document.addEventListener('submit', () => markSend(), true);

  document.addEventListener(
    'click',
    (event) => {
      const target = event && event.target;
      const el =
        target && typeof target.closest === 'function'
          ? target.closest('button, [role="button"], input[type="submit"]')
          : null;
      if (!el) return;
      const attr = (name) => (typeof el.getAttribute === 'function' ? el.getAttribute(name) : '');
      const label = [attr('aria-label'), attr('title'), el.textContent].filter(Boolean).join(' ');
      if (SEND_HINT.test(label)) markSend();
    },
    true
  );

  /* --------------------------------------------------------------------- loop */

  function disarm(now) {
    armed = false;
    resetRun();
    lastMutationAt = now;
    lastSignalAt = 0;
    setBadge('loading', '');
  }

  /**
   * Opening another chat re-renders the whole conversation, which is
   * indistinguishable from an agent working, so a URL change means: disarm and wait
   * for the page to settle again. Exception — a run already in flight survives,
   * because sending the first message of a new chat usually rewrites the URL.
   * Returns true when a navigation was handled.
   */
  function syncNavigation(now) {
    const url = href();
    if (url === lastHref) return false;
    lastHref = url;
    const keepRun = busySince !== 0 || now - lastSendAt < cfg.sendGraceMs;
    disarm(now);
    if (keepRun) {
      armed = true;
      startRun(now);
    }
    return true;
  }

  function tick() {
    const now = Date.now();
    if (syncNavigation(now)) return;

    const signal = looksBusy();

    if (!armed) {
      // A real Stop/streaming marker while still settling means the agent is
      // genuinely mid-run (you opened a chat that is still working) — track it.
      if (signal) {
        armed = true;
        lastSignalAt = now;
        startRun(now);
        sawBusySignal = true;
        return;
      }
      const loaded = document.readyState !== 'loading' || now - startedAt > cfg.loadGraceMs;
      if (!loaded || now - lastMutationAt < cfg.settleMs) {
        setBadge('loading', '');
        return;
      }
      // The page finished rendering and has been silent since: from here on, new
      // activity is the agent doing something.
      armed = true;
      resetRun();
      idleBadge();
      return;
    }

    if (signal) {
      lastSignalAt = now;
      sawBusySignal = true;
      if (!busySince) startRun(now);
      return;
    }

    if (now - lastMutationAt < cfg.quietMs) {
      // Still changing. The observer normally opens the run; this covers a burst
      // that started before the watcher armed.
      if (!busySince) startRun(lastMutationAt);
      return;
    }

    if (!busySince) {
      idleBadge();
      return;
    }

    const lastActive = lastActivityAt();
    const workedFor = lastActive - busySince;
    const idleFor = now - lastActive;
    // Without a Stop/streaming marker, insist on a substantial burst: a caret
    // blink, a tooltip or a hover style is not an agent run.
    const looksLikeWork = sawBusySignal || mutationCount >= cfg.minMutations;
    const finished = idleFor >= cfg.quietMs && workedFor >= cfg.minBusyMs && looksLikeWork;

    if (!finished) {
      // The Stop marker may have vanished only a moment ago, so the quiet period can
      // still be running: keep the run and let a later tick decide. Only drop it
      // once the page has been quiet and it still looks too small to be a run.
      if (idleFor >= cfg.quietMs) {
        resetRun();
        idleBadge();
      }
      return;
    }

    if (!pingedForRun) {
      pingedForRun = true;
      if (cfg.enabled) ping('auto');
      else setBadge('off', '');
    } else {
      setBadge(cfg.enabled ? 'ready' : 'off', '');
    }
    resetRun();
  }

  function startWatching() {
    const observer = new MutationObserver((records) => {
      const now = Date.now();
      // A navigation burst starts before the next tick, so check for it here too —
      // otherwise the first mutations of the new chat look like the old run.
      if (syncNavigation(now)) return;
      lastMutationAt = now;
      // While unarmed the page is still rendering a chat we just opened: record the
      // silence but never let it open a run.
      if (!armed) return;
      if (!busySince) startRun(now);
      mutationCount += records && records.length ? records.length : 1;
    });
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['aria-busy', 'data-streaming', 'data-state', 'class'],
    });

    setInterval(tick, 700);
  }

  (document.body ? Promise.resolve() : new Promise((r) => window.addEventListener('DOMContentLoaded', r)))
    .then(() => {
      document.body.appendChild(host);
      startWatching();
      setBadge('loading', '');
      if (cfg.pingUrl.includes('__PING_URL__')) {
        console.warn('[agent-ping] install this script from your Agent Ping dashboard so the ping URL is pre-filled');
      }
    });
})();
