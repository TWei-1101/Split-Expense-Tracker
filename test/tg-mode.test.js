import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const earlyCheck = html.match(/<script>\s*(\(function detectTelegramEarly\(\)[\s\S]*?)<\/script>/)[1];
const helpers = readFileSync(new URL('../src/lib/tg-mode.js', import.meta.url), 'utf8');
const runtimeCheck = helpers.slice(0, helpers.indexOf('export function getTelegramInitData'))
  .replace('export function detectTelegramMode', 'function detectTelegramMode');

test('only a Telegram launch enables Mini App layout before and after React starts', () => {
  for (const [webApp, expected] of [
    [undefined, false],
    [{ initData: '', platform: 'unknown', version: '6.0' }, false],
    [{ version: '9.0' }, false],
    [{ initData: 'query_id=example', platform: 'unknown', version: '6.0' }, true],
    [{ initData: '', platform: 'ios', version: '9.0' }, true],
  ]) {
    const document = { documentElement: { dataset: {} } };
    const window = webApp ? { Telegram: { WebApp: webApp } } : {};
    runInNewContext(earlyCheck, { window, document });
    assert.equal(document.documentElement.dataset.tgMode, expected ? 'true' : undefined);
    assert.equal(runInNewContext(`${runtimeCheck}\ndetectTelegramMode();`, { window }), expected ? webApp : null);
  }
});
