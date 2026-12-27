#!/usr/bin/env node
/*
 * Agent Ping CLI
 *
 *   node triggers/agentping-cli.js run -- npm test
 *   node triggers/agentping-cli.js run --name "nightly build" -- ./build.sh
 *   node triggers/agentping-cli.js ping "refactor finished" --source cursor
 *
 * The ping URL comes from (in order): --url, AGENTPING_URL, or the server's own
 * data/config.json (so a local install works with zero configuration).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  let command = [];
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (afterDoubleDash) {
      command.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
      continue;
    }
    if (command.length) command.push(arg);
    else positional.push(arg);
  }

  return { flags, positional, command };
}

function resolvePingUrl(flags) {
  if (flags.url) return String(flags.url);
  if (process.env.AGENTPING_URL) {
    const base = process.env.AGENTPING_URL;
    if (/\/api\/ping\//.test(base)) return base;
    return `${base.replace(/\/+$/, '')}/api/ping/${process.env.AGENTPING_KEY || ''}`.replace(/\/$/, '');
  }
  const candidates = [
    path.resolve(process.env.AGENTPING_DATA || '', 'config.json'),
    path.resolve(process.cwd(), 'data/config.json'),
    path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'data/config.json'),
  ];
  for (const file of candidates) {
    try {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (cfg.key) {
        const host = process.env.AGENTPING_HOST || 'http://localhost:8787';
        return `${host.replace(/\/+$/, '')}/api/ping/${cfg.key}`;
      }
    } catch {
      /* try the next location */
    }
  }
  return '';
}

async function sendPing(url, payload) {
  if (!url) {
    console.error('✗ No ping URL. Set AGENTPING_URL or run the server once to create data/config.json.');
    process.exitCode = 2;
    return false;
  }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      console.error(`✗ Agent Ping responded ${res.status}`);
      return false;
    }
    const data = await res.json().catch(() => ({}));
    console.log(`🔔 ping delivered${data.deduped ? ' (merged with a recent one)' : ''}`);
    return true;
  } catch (err) {
    console.error(`✗ Could not reach ${url}: ${err.message}`);
    return false;
  }
}

function formatDuration(ms) {
  const total = Math.round(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m ? `${m}m ${s}s` : `${s}s`;
}

function usage() {
  console.log(`
Agent Ping CLI

  agentping run [--name "label"] [--source ci] -- <command…>   run a command, ping when it exits
  agentping ping [message] [--title "…"] [--source …] [--status done|error] [--url …]
  agentping test

Flags: --url <ping url>   override the destination
Env:   AGENTPING_URL      full ping url or http://host:port
       AGENTPING_SOURCE   default source label
       AGENTPING_DATA     data directory of the server (default ./data)
`);
}

async function main() {
  const argv = process.argv.slice(2);
  const { flags, positional, command } = parseArgs(argv);
  const mode = positional[0];
  const source = String(flags.source || process.env.AGENTPING_SOURCE || 'cli');
  const url = resolvePingUrl(flags);

  if (mode === 'run') {
    const cmd = command.length ? command : argv.slice(argv.indexOf('run') + 1).filter((a) => a !== '--');
    if (!cmd.length) {
      usage();
      process.exitCode = 2;
      return;
    }
    const label = String(flags.name || cmd.join(' '));
    const started = Date.now();
    console.log(`▶ ${label}`);
    const child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit', shell: false, env: process.env });
    const code = await new Promise((resolve) => {
      child.on('error', (err) => {
        console.error(`✗ ${err.message}`);
        resolve(127);
      });
      child.on('exit', (exitCode, signal) => resolve(signal ? 130 : exitCode ?? 0));
    });
    const duration = formatDuration(Date.now() - started);
    const ok = code === 0;
    console.log(`${ok ? '✓' : '✗'} ${label} — exit ${code} in ${duration}`);
    await sendPing(url, {
      title: ok ? `${label} finished` : `${label} failed (exit ${code})`,
      body: `${cmd[0]} finished in ${duration} on ${os.hostname()} with exit code ${code}`,
      source,
      status: ok ? 'done' : 'error',
    });
    process.exitCode = code;
    return;
  }

  if (mode === 'ping') {
    const message = positional.slice(1).join(' ');
    await sendPing(url, {
      title: String(flags.title || message || 'Agent ping'),
      body: message || String(flags.body || ''),
      source,
      status: String(flags.status || 'done'),
      url: String(flags.link || ''),
    });
    return;
  }

  if (mode === 'test') {
    await sendPing(url, { title: 'Agent Ping test from the CLI', body: 'If this reached your phone, everything works.', source });
    return;
  }

  usage();
  process.exitCode = 2;
}

main();
