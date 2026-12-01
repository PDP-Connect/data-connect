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

test('failed initial navigation discards the new console', () => {
  const create = body('let blank_url: tauri::Url = "about:blank"', '/// Show a one-time');
  assert.match(create, /if let Err\(error\) =[\s\S]*?set_cookies_then_navigate[\s\S]*?window\.destroy\(\)[\s\S]*?return Err\(error\);/, 'failed initial navigation must discard the new console');
});

test('start minimized does not open the startup window', () => {
  const setup = body('let should_show = !crate::commands::read_start_minimized_preference()', '// Before anything is spawned');
  assert.match(setup, /if should_show\s*&&/);
});

test('bootstrap failures are not classified by message text', () => {
  const conversion = body('impl From<String> for BootstrapFailure', '/// What a launch');
  assert.doesNotMatch(conversion, /contains\(/);
});

test('show log failure is visible', async () => {
  const html = readFileSync('public/startup.html', 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const elements = Object.fromEntries(['message', 'actions', 'retry', 'logs', 'log-error'].map(id => [id, {
    hidden: true,
    addEventListener(_event, callback) { this.click = callback; },
  }]));
  const invoke = command => command === 'startup_show_logs'
    ? Promise.reject(new Error('cannot open log'))
    : Promise.resolve({ message: 'Starting', failed: false });
  runInNewContext(script, {
    document: { querySelector: selector => elements[selector.slice(1)] },
    window: { __TAURI__: { core: { invoke }, event: { listen() {} } } },
  });
  elements.logs.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements['log-error'].hidden, false);
});
