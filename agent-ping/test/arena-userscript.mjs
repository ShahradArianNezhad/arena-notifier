import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SCRIPT = fs.readFileSync(path.join(ROOT, 'triggers', 'arena.user.js'), 'utf8');
const PING_URL_PLACEHOLDER = "const PING_URL = '__PING_URL__';";
const TEST_PING_URL = 'https://ping.example.com/api/ping/test-key';
// server.js serves the script with the real ping URL injected; do the same here.
const SOURCE = SCRIPT.replace(PING_URL_PLACEHOLDER, `const PING_URL = '${TEST_PING_URL}';`);

/*
 * The Arena userscript is browser code, so these tests run it in a vm context
 * against a tiny fake DOM and a virtual clock. That keeps the suite dependency
 * free (no jsdom) and makes "open a chat, watch for 20 s" take microseconds.
 *
 * The fake page exposes the two things the script looks at:
 *   - DOM mutations           (env.mutate)
 *   - a Stop/streaming marker (env.setSignal)
 */

const CHAT_URL = 'https://arena.ai/c/chat-one';
const OTHER_CHAT_URL = 'https://arena.ai/c/chat-two';
const ANSWER = 'Done — I fixed the notification bug and all 18 tests pass.';

function loadPage({ href = CHAT_URL, signal = false, values = {} } = {}) {
  const page = { href, signal, readyState: 'complete', answer: ANSWER, buttons: [], activeElement: null };
  const store = { ...values };
  const pings = [];
  const observers = [];
  const handlers = {}; // badge pill + window (hotkey)
  const docHandlers = {}; // document, capture phase (send detection)
  const intervals = [];

  // The script measures cooldowns against Date.now(), so don't start at epoch 0.
  let clock = 1_700_000_000_000;

  const label = { textContent: '' };
  const pill = {
    className: '',
    addEventListener: (type, fn) => {
      handlers[type] = fn;
    },
  };

  const isBusySelector = (sel) => /stop|cancel|streaming|aria-busy|data-state/i.test(sel);
  const marker = () => ({ offsetParent: {} });

  const document = {
    get readyState() {
      return page.readyState;
    },
    get activeElement() {
      return page.activeElement;
    },
    addEventListener: (type, fn) => {
      (docHandlers[type] = docHandlers[type] || []).push(fn);
    },
    documentElement: { nodeName: 'HTML' },
    body: { appendChild: () => {} },
    createElement: () => ({
      id: '',
      style: {},
      attachShadow: () => ({
        innerHTML: '',
        querySelector: (sel) => (sel === '.pill' ? pill : label),
      }),
    }),
    querySelector: (sel) => (isBusySelector(sel) && page.signal ? marker() : null),
    querySelectorAll: (sel) => {
      if (sel === 'button') return page.buttons;
      if (isBusySelector(sel)) return page.signal ? [marker()] : [];
      return page.answer ? [{ innerText: page.answer }] : [];
    },
  };

  const sandbox = {
    console: { warn: () => {}, log: () => {}, error: () => {} },
    Date: { now: () => clock },
    document,
    MutationObserver: class {
      constructor(callback) {
        observers.push(callback);
      }

      observe() {}

      disconnect() {}
    },
    setInterval: (fn, every) => {
      intervals.push({ fn, every, next: clock + every });
      return intervals.length;
    },
    clearInterval: () => {},
    prompt: () => null,
    localStorage: {
      getItem: () => null,
      setItem: () => {},
    },
    GM_getValue: (key, fallback) => (key in store ? store[key] : fallback),
    GM_setValue: (key, value) => {
      store[key] = value;
    },
    GM_xmlhttpRequest: (options) => {
      pings.push({ url: options.url, payload: JSON.parse(options.data) });
      options.onload({ status: 202, responseText: '' });
    },
    addEventListener: (type, fn) => {
      handlers[type] = fn;
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.location = { get href() { return page.href; } };

  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'arena.user.js' });

  const fireDoc = (type, event) => {
    for (const fn of docHandlers[type] || []) fn(event);
  };

  const env = {
    page,
    store,
    pings,
    get badge() {
      return label.textContent;
    },
    /** Click the floating badge (a manual ping). */
    badgeClick({ altKey = false } = {}) {
      handlers.click({ altKey, preventDefault() {} });
    },
    /** Ctrl/Cmd + Shift + P. */
    hotkey() {
      handlers.keydown({ ctrlKey: true, shiftKey: true, key: 'P', preventDefault() {} });
    },
    /** Focus the composer and press Enter — you sent a message. */
    send(composer = { tagName: 'TEXTAREA' }) {
      page.activeElement = composer;
      fireDoc('keydown', { key: 'Enter', shiftKey: false, preventDefault() {} });
    },
    /** Press some other key while the composer is focused — you are still typing. */
    type(key = 'k') {
      page.activeElement = { tagName: 'TEXTAREA' };
      fireDoc('keydown', { key, shiftKey: false, preventDefault() {} });
    },
    /** Click the send button. */
    clickSend(ariaLabel = 'Send message') {
      const button = {
        getAttribute: (name) => (name === 'aria-label' ? ariaLabel : null),
        textContent: '',
      };
      fireDoc('click', { target: { closest: () => button }, preventDefault() {} });
    },
    /** Wait for the script's init promise (it appends the badge, starts watching). */
    ready: new Promise((resolve) => setImmediate(resolve)),
    /** Advance the virtual clock, firing the 700 ms watcher loop on schedule. */
    advance(ms) {
      const step = 50;
      for (let t = 0; t < ms; t += step) {
        clock += step;
        for (const item of intervals) {
          if (clock >= item.next) {
            item.fn();
            item.next = clock + item.every;
          }
        }
      }
    },
    /** Emit DOM changes, like a page rendering or an agent streaming tokens. */
    mutate(records = 4) {
      for (const callback of observers) {
        callback(new Array(records).fill({ type: 'childList' }));
      }
    },
    setSignal(on) {
      page.signal = on;
    },
    navigate(to) {
      page.href = to;
    },
  };

  /** DOM churn every 250 ms for `ms` — a render burst or a streaming answer. */
  env.churn = (ms, records = 4) => {
    for (let t = 0; t < ms; t += 250) {
      env.mutate(records);
      env.advance(250);
    }
  };
  return env;
}

/** Let a freshly loaded chat finish rendering, then go quiet. */
async function openChat(env, { renderMs = 6000, signal = false } = {}) {
  await env.ready;
  env.setSignal(signal);
  env.churn(renderMs);
  env.setSignal(false);
  env.advance(15_000);
  return env;
}

/* ------------------------------------------------------------------ the bug */

test('opening a chat does not ping (the render burst is not an agent run)', async () => {
  const env = await openChat(loadPage());
  assert.equal(env.pings.length, 0, `unexpected ping: ${JSON.stringify(env.pings)}`);
  assert.equal(env.badge, 'arena', 'badge is idle once the page has settled');
});

test('opening a long chat that renders slowly does not ping', async () => {
  const env = await openChat(loadPage(), { renderMs: 20_000 });
  assert.equal(env.pings.length, 0);
});

test('switching to another chat does not ping', async () => {
  const env = await openChat(loadPage());
  assert.equal(env.pings.length, 0);

  // SPA navigation: new URL, whole conversation re-rendered, then silence.
  env.navigate(OTHER_CHAT_URL);
  env.churn(7000);
  env.advance(15_000);

  assert.equal(env.pings.length, 0, 'navigating between chats must not look like a finished run');
});

test('small DOM noise after settling does not ping', async () => {
  const env = await openChat(loadPage());

  // A caret blink / tooltip: a handful of mutations spread over several seconds,
  // with no Stop or streaming marker anywhere.
  for (let i = 0; i < 4; i += 1) {
    env.mutate(1);
    env.advance(1500);
  }
  env.advance(15_000);

  assert.equal(env.pings.length, 0);
  assert.equal(env.badge, 'arena');
});

test('a run shorter than minBusySec does not ping', async () => {
  const env = await openChat(loadPage());

  env.setSignal(true);
  env.churn(1200);
  env.setSignal(false);
  env.advance(15_000);

  assert.equal(env.pings.length, 0, 'a one-second blip is not a finished agent');
});

/* ------------------------------------------------------- what should still work */

test('an agent run pings once when it stops', async () => {
  const env = await openChat(loadPage());

  env.setSignal(true);
  env.churn(9000, 6);
  assert.equal(env.badge, 'working');

  env.setSignal(false);
  env.advance(6000); // 5 s of silence is what counts as "finished"

  assert.equal(env.pings.length, 1);
  const { payload, url } = env.pings[0];
  assert.equal(payload.title, 'Arena agent finished');
  assert.equal(payload.body, ANSWER);
  assert.equal(payload.source, 'arena');
  assert.equal(payload.status, 'done');
  assert.equal(payload.url, CHAT_URL);
  assert.equal(url, TEST_PING_URL);
  assert.equal(env.badge, 'sent');

  env.advance(6000);
  assert.equal(env.badge, 'arena', 'the badge goes back to idle once the status has been shown');
});

test('a Stop marker that outlives the streaming still pings', async () => {
  const env = await openChat(loadPage());

  env.setSignal(true);
  env.churn(6000, 6); // the answer streams in
  env.advance(3000); // …then the agent finalises: no DOM changes, marker still up
  assert.equal(env.pings.length, 0, 'it has not finished yet');
  env.setSignal(false);
  env.advance(10_000);

  assert.equal(env.pings.length, 1, 'the run must not be dropped when the marker goes away');
  assert.equal(env.pings[0].payload.title, 'Arena agent finished');
});

test('opening a chat whose agent is still running pings when it finishes', async () => {
  // You come back to the tab mid-run: the Stop marker is on screen while the page
  // is still rendering, so the run must be tracked instead of dismissed as a load.
  const env = loadPage({ signal: true });
  await env.ready;
  env.churn(9000, 6);
  env.setSignal(false);
  env.advance(12_000);

  assert.equal(env.pings.length, 1);
  assert.equal(env.pings[0].payload.title, 'Arena agent finished');
});

test('a run without a Stop marker still pings when the page changed a lot', async () => {
  const env = await openChat(loadPage());

  env.churn(9000, 6); // plenty of DOM changes, no marker
  env.advance(12_000);

  assert.equal(env.pings.length, 1);
  assert.equal(env.pings[0].payload.title, 'Arena agent finished');
});

test('a second run pings again after the cooldown', async () => {
  const env = await openChat(loadPage());

  env.setSignal(true);
  env.churn(6000, 6);
  env.setSignal(false);
  env.advance(12_000);
  assert.equal(env.pings.length, 1);

  env.advance(15_000); // cooldown is 20 s
  env.setSignal(true);
  env.churn(6000, 6);
  env.setSignal(false);
  env.advance(12_000);

  assert.equal(env.pings.length, 2);
});

test('manual ping works even before the page has settled', async () => {
  const env = loadPage();
  await env.ready;
  env.churn(1000); // still rendering

  env.badgeClick();

  assert.equal(env.pings.length, 1);
  assert.equal(env.pings[0].payload.title, 'Arena ping (manual)');
});

test('the hotkey pings manually', async () => {
  const env = await openChat(loadPage());

  env.hotkey();

  assert.equal(env.pings.length, 1);
  assert.equal(env.pings[0].payload.title, 'Arena ping (manual)');
});

test('automatic pings can be turned off, manual pings still work', async () => {
  const env = await openChat(loadPage({ values: { enabled: false } }));

  env.setSignal(true);
  env.churn(9000, 6);
  env.setSignal(false);
  env.advance(12_000);
  assert.equal(env.pings.length, 0, 'auto pings are off');
  assert.equal(env.badge, 'off');

  env.badgeClick();
  assert.equal(env.pings.length, 1, 'the manual ping is still sent');
});

test('sending before the page has settled still pings when the agent stops', async () => {
  // Open a chat and send straight away: the render never goes quiet, so the settle
  // gate alone would write the whole run off as "still rendering".
  const env = loadPage();
  await env.ready;
  env.churn(1500); // page still rendering
  env.send();
  assert.equal(env.badge, 'working');

  env.churn(9000, 6); // the agent answers
  env.setSignal(false);
  env.advance(12_000);

  assert.equal(env.pings.length, 1);
  assert.equal(env.pings[0].payload.title, 'Arena agent finished');
});

test('clicking the send button arms the watcher too', async () => {
  const env = loadPage();
  await env.ready;
  env.churn(1500);
  env.clickSend();

  env.churn(9000, 6);
  env.advance(12_000);

  assert.equal(env.pings.length, 1);
});

test('sending the first message of a chat survives the URL change', async () => {
  // A new chat usually rewrites the URL once the first message is sent.
  const env = loadPage({ href: 'https://arena.ai/new' });
  await env.ready;
  env.churn(1500);
  env.send();
  env.advance(500);
  env.navigate(CHAT_URL); // the app routes to the new conversation

  env.churn(9000, 6);
  env.advance(12_000);

  assert.equal(env.pings.length, 1, 'the run must not be dropped by the navigation');
  assert.equal(env.pings[0].payload.url, CHAT_URL);
});

test('typing without sending does not arm the watcher', async () => {
  const env = loadPage();
  await env.ready;
  env.churn(1500); // still rendering
  env.type('h');
  env.type('i');
  env.churn(4500); // the rest of the render burst
  env.advance(20_000);

  assert.equal(env.pings.length, 0, 'rendering a chat is not a finished agent');
});

test('tuning settleSec covers a page that keeps rendering', async () => {
  // A chat whose render burst pauses for 4 s: the default 3 s settle window would
  // arm too early, a longer one stays quiet through the whole load.
  const env = loadPage({ values: { settleSec: 8 } });
  await env.ready;
  env.churn(6000);
  env.advance(5000); // a 5 s gap in the render, still not settled
  env.churn(6000);
  env.advance(20_000);

  assert.equal(env.pings.length, 0);
  assert.equal(env.badge, 'arena');
});

test('the userscript is valid JavaScript with the version and ping URL placeholder intact', () => {
  assert.match(SCRIPT, /==UserScript==/);
  assert.match(SCRIPT, /@version\s+\d+\.\d+\.\d+/);
  assert.ok(SCRIPT.includes(PING_URL_PLACEHOLDER), 'server.js injects the URL into this line');
  assert.ok(SOURCE.includes(TEST_PING_URL), 'the placeholder line is the one that gets replaced');
  new vm.Script(SCRIPT, { filename: 'arena.user.js' }); // parses
});
