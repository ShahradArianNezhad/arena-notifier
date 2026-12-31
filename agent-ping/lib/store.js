import fs from 'node:fs';
import path from 'node:path';
import { randomToken, patchKnown, isPlainObject } from './util.js';

const DATA_DIR = process.env.AGENTPING_DATA
  ? path.resolve(process.env.AGENTPING_DATA)
  : path.resolve(process.cwd(), 'data');

const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const EVENTS_FILE = path.join(DATA_DIR, 'events.json');
const MAX_EVENTS = 300;

function defaults() {
  return {
    version: 1,
    // Secret that is part of the webhook URL: /api/ping/<key>
    key: randomToken(15),
    createdAt: new Date().toISOString(),
    prefs: {
      // Skip a notification when an identical one (same source + title) just fired.
      mergeWindowSec: 12,
      // Optional quiet hours, e.g. { "from": "23:00", "to": "07:30" } in server local time.
      quietHours: { enabled: false, from: '23:00', to: '07:30' },
      titlePrefix: '',
    },
    channels: {
      push: { enabled: true, label: 'Phone (this app)' },
      ntfy: {
        enabled: false,
        label: 'ntfy',
        baseUrl: 'https://ntfy.sh',
        topic: '',
        token: '',
        priority: 4,
        tags: 'bell',
        // Every ntfy request is sent through this proxy; "off" means direct.
        proxy: 'socks5://127.0.0.1:10808',
      },
      telegram: { enabled: false, label: 'Telegram', botToken: '', chatId: '' },
      discord: { enabled: false, label: 'Discord', webhookUrl: '' },
      slack: { enabled: false, label: 'Slack', webhookUrl: '' },
      pushover: { enabled: false, label: 'Pushover', token: '', user: '' },
      webhook: { enabled: false, label: 'Custom webhook', url: '', method: 'POST' },
      console: { enabled: false, label: 'Console log' },
    },
    push: {
      subject: process.env.AGENTPING_PUSH_SUBJECT || 'mailto:agent-ping@example.com',
      vapid: { publicKey: '', privateKey: '' },
    },
    subscriptions: [],
  };
}

function ensureDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  ensureDir();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

let config = null;
let events = [];

export function loadConfig() {
  if (config) return config;
  ensureDir();
  const base = defaults();
  const stored = readJson(CONFIG_FILE, null);
  config = stored ? mergeConfig(base, stored) : base;
  if (!config.key) config.key = randomToken(15);
  if (!stored) writeJson(CONFIG_FILE, config);
  return config;
}

function mergeConfig(base, stored) {
  const merged = { ...base, ...stored };
  merged.prefs = { ...base.prefs, ...(isPlainObject(stored.prefs) ? stored.prefs : {}) };
  merged.prefs.quietHours = {
    ...base.prefs.quietHours,
    ...(isPlainObject(stored.prefs?.quietHours) ? stored.prefs.quietHours : {}),
  };
  merged.channels = {};
  for (const [name, def] of Object.entries(base.channels)) {
    merged.channels[name] = { ...def, ...(isPlainObject(stored.channels?.[name]) ? stored.channels[name] : {}) };
  }
  merged.push = {
    ...base.push,
    ...(isPlainObject(stored.push) ? stored.push : {}),
  };
  merged.push.vapid = { ...base.push.vapid, ...(isPlainObject(stored.push?.vapid) ? stored.push.vapid : {}) };
  merged.subscriptions = Array.isArray(stored.subscriptions) ? stored.subscriptions : [];
  return merged;
}

export function getConfig() {
  return loadConfig();
}

/** Patch only keys that already exist, so a bad request can never add fields. */
export function updateConfig(patch) {
  const current = getConfig();
  const next = patchKnown(current, patch);
  next.key = current.key;
  next.createdAt = current.createdAt;
  next.version = current.version;
  config = next;
  writeJson(CONFIG_FILE, config);
  return config;
}

export function rotateKey() {
  const current = getConfig();
  config = { ...current, key: randomToken(15) };
  writeJson(CONFIG_FILE, config);
  return config.key;
}

export function loadEvents() {
  if (events.length) return events;
  const stored = readJson(EVENTS_FILE, []);
  events = Array.isArray(stored) ? stored.slice(0, MAX_EVENTS) : [];
  return events;
}

export function addEvent(event) {
  loadEvents();
  events.unshift(event);
  if (events.length > MAX_EVENTS) events.length = MAX_EVENTS;
  writeJson(EVENTS_FILE, events);
  return event;
}

export function updateEvent(id, patch) {
  const ev = events.find((e) => e.id === id);
  if (!ev) return null;
  Object.assign(ev, patch);
  writeJson(EVENTS_FILE, events);
  return ev;
}

export function clearEvents() {
  events = [];
  writeJson(EVENTS_FILE, []);
  return events;
}

export function getSubscriptions() {
  return getConfig().subscriptions || [];
}

export function saveSubscription(sub) {
  const current = getConfig();
  const list = current.subscriptions.filter((s) => s.endpoint !== sub.endpoint);
  list.push(sub);
  config = { ...current, subscriptions: list.slice(-10) };
  writeJson(CONFIG_FILE, config);
  return config.subscriptions;
}

export function removeSubscription(endpoint) {
  const current = getConfig();
  config = { ...current, subscriptions: (current.subscriptions || []).filter((s) => s.endpoint !== endpoint) };
  writeJson(CONFIG_FILE, config);
  return config.subscriptions;
}

export function dataDir() {
  return DATA_DIR;
}

/** Public-safe view of the config for the dashboard. */
export function publicConfig() {
  const cfg = getConfig();
  return {
    key: cfg.key,
    createdAt: cfg.createdAt,
    prefs: cfg.prefs,
    channels: cfg.channels,
    push: { subject: cfg.push.subject, vapidPublicKey: cfg.push.vapid.publicKey || '' },
    subscriptionCount: (cfg.subscriptions || []).length,
  };
}
