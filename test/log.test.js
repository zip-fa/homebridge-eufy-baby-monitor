import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { EventLog, createLogger, maskSerial, redact } from '../src/util/log.js';

function recorder() {
  const lines = [];
  const at =
    (level) =>
    (...a) =>
      lines.push([level, ...a]);

  return {
    lines,
    base: {
      debug: at('debug'),
      info: at('info'),
      warn: at('warn'),
      error: at('error'),
    },
  };
}

test('debug mode promotes debug lines to info', () => {
  const { lines, base } = recorder();

  createLogger(base, { debug: true, prefix: 'E21' }).debug('notify', {
    cmd: 7000,
  });
  createLogger(base, { prefix: 'E21' }).debug('quiet');
  assert.deepEqual(lines, [
    ['info', '[E21] [debug]', 'notify', { cmd: 7000 }],
    ['debug', '[E21] quiet'],
  ]);
});

test('redact masks secrets and serials, keeps payloads', () => {
  assert.equal(maskSerial('T8354X0000000000'), 'T8354…0000');
  assert.deepEqual(
    redact({
      device_sn: 'T8354X0000000000',
      token: 'abcdefghijk',
      payload: { value: 72 },
    }),
    {
      device_sn: 'T8354…0000',
      token: 'abcde…hijk',
      payload: { value: 72 },
    },
  );
});

test('event log writes JSONL and rotates', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'evlog-'));
  const file = path.join(dir, 'events.jsonl');
  const ev = new EventLog({ file, maxBytes: 200 });

  for (let i = 0; i < 5; i++)
    ev.write('p2p.notify', { cmd: 7000, payload: { value: 70 + i } });
  await ev.flush();
  const current = (await readFile(file, 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const backup = await readFile(`${file}.1`, 'utf8');

  assert.equal(current.at(-1).payload.value, 74);
  assert.equal(current[0].source, 'p2p.notify');
  assert.ok(backup.length > 0);
});
