// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync('src-tauri/src/unified.rs', 'utf8');
const body = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));

test('startup asset is in the Vite public directory', () => {
  assert.ok(existsSync('public/startup.html'));
});

test('startup handoff creates the normal console with navigation and close handlers', () => {
  assert.match(source, /const STARTUP_WINDOW_LABEL: &str = "startup"/);
  const startup = body('fn open_startup_window(', '#[tauri::command]');
  assert.match(startup, /STARTUP_WINDOW_LABEL/);
  const console = body('async fn create_or_update_console_window(', '/// Show a one-time');
  assert.match(console, /on_navigation\(move \|url\| decide_console_navigation/);
  assert.match(console, /on_window_event\(move \|event\|/);
  const handoff = body('async fn finish_bootstrap(', 'fn credential_recovery_state_path(');
  assert.match(handoff, /close_startup_window\(app\)/);
});

test('start minimized does not open the startup window', () => {
  const setup = body('let should_show = !crate::commands::read_start_minimized_preference()', '// Before anything is spawned');
  assert.match(setup, /if should_show\s*&&/);
});

const startupPage = (invoke, timers = []) => {
  const html = readFileSync('public/startup.html', 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const elements = Object.fromEntries(['message', 'detail', 'actions', 'retry', 'logs', 'log-error'].map(id => [id, {
    hidden: true,
    addEventListener(_event, callback) { this.click = callback; },
  }]));
  runInNewContext(script, {
    document: { querySelector: selector => elements[selector.slice(1)] },
    window: { __TAURI__: { core: { invoke }, event: { listen() {} } } },
    setInterval: callback => { timers.push(callback); },
  });
  return elements;
};

test('show log failure is visible', async () => {
  const page = startupPage(command => command === 'startup_show_logs'
    ? Promise.reject(new Error('cannot open log'))
    : Promise.resolve({ message: 'Starting', failed: false }));
  page.logs.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page['log-error'].hidden, false);
});

test('a restored startup page shows the failure and Try again invokes retry', async () => {
  const commands = [];
  const message = "DataConnect couldn't start its server. Try again or show the log.";
  const page = startupPage(command => {
    commands.push(command);
    return Promise.resolve({ message, failed: true });
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.message.textContent, message);
  assert.equal(page.actions.hidden, false);
  page.retry.click();
  assert.deepEqual(commands, ['startup_window_status', 'startup_retry']);
});

test('a long start says why, in the server\'s words, and stops saying it once the note is gone', async () => {
  const sentence = 'Preparing your records. This happens once and can take a minute.';
  let answer = { message: 'Starting DataConnect on this computer', failed: false, detail: null };
  const timers = [];
  const page = startupPage(() => Promise.resolve(answer), timers);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.detail.hidden, true, 'no note until the server is preparing records');
  answer = { ...answer, detail: sentence };
  timers.forEach(tick => tick());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.message.textContent, 'Starting DataConnect on this computer');
  assert.equal(page.detail.textContent, sentence);
  assert.equal(page.detail.hidden, false);
  assert.equal(page.actions.hidden, true, 'a long start is never shown as a failure');
  answer = { ...answer, detail: null };
  timers.forEach(tick => tick());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.detail.hidden, true);
});

test('the startup page asks again only while it is not showing a failure', async () => {
  const commands = [];
  const timers = [];
  let answer = { message: 'Starting', failed: false };
  startupPage(command => { commands.push(command); return Promise.resolve(answer); }, timers);
  await new Promise(resolve => setImmediate(resolve));
  answer = { message: "DataConnect couldn't start. Try again or show the log.", failed: true };
  timers.forEach(tick => tick());
  await new Promise(resolve => setImmediate(resolve));
  const before = commands.length;
  timers.forEach(tick => tick());
  assert.equal(commands.length, before);
});
