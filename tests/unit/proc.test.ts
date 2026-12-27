// The lab may stop only its own processes. The system reuses process numbers, so an old list can name somebody else's program.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { killTree, removeRecorded, sleep, until } from '../../src/infra/proc.ts';

const dir = mkdtempSync(join(tmpdir(), 'pids-')), file = join(dir, 'pids');
const start = (...args: string[]): ChildProcess => spawn(process.execPath, args, { stdio: 'ignore', windowsHide: true, cwd: dir });
const alive = (c: ChildProcess): boolean => c.exitCode === null && c.signalCode === null;

test('a recorded number that now belongs to another program is left alone, and so is its child', async () => {
  const childFile = join(dir, 'child');
  const stranger = start('-e', `const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); require('fs').writeFileSync(${JSON.stringify(childFile)}, String(c.pid)); setInterval(() => {}, 1000)`);
  const mine = start(join(import.meta.dirname, '../fixtures/idle.ts'));
  const { readFileSync } = await import('node:fs');
  let child = 0;
  try {
    child = await until('the child of the stranger', 10_000, async () => Number(readFileSync(childFile, 'utf8')));
    writeFileSync(file, `${stranger.pid} node\n${stranger.pid} postgres\n${mine.pid} node\n`);
    await removeRecorded(file);
    await until('our own process to end', 10_000, async () => !alive(mine));
    await killTree(stranger.pid!);
    await sleep(300);
    assert.ok(alive(stranger), 'the other program still runs');
    process.kill(child, 0); // throws if it is gone
  } finally {
    stranger.kill(); mine.kill();
    if (child) process.kill(child);
    await sleep(300);
    rmSync(dir, { recursive: true, force: true });
  }
});
