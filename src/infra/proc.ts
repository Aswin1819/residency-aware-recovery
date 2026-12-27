// Starts child processes and kills them the hard way.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

export const run = promisify(execFile);
export const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

/** Deletes a directory. Windows releases the files of a killed process a moment later. */
export async function wipe(dir: string): Promise<void> {
  for (let left = 50; ; left--) {
    try { await rm(dir, { recursive: true, force: true }); return; } catch (e) { if (left === 0) throw e; await sleep(100); }
  }
}

const HERE = resolve(import.meta.dirname, '../..').replaceAll('\\', '/');
const powershell = (script: string): Promise<unknown> => run('powershell', ['-NoProfile', '-Command', script]).catch(() => undefined);
/** A PowerShell condition: the command line of $_ names a file inside this repository. */
const OURS = `($_.CommandLine -and $_.CommandLine.Replace('\\', '/').ToLower().Contains('${HERE.toLowerCase().replaceAll("'", "''")}/'))`;

/**
 * Kills processes and their direct children without giving them a chance to clean up.
 * The system reuses process numbers, so a number alone proves nothing: a process whose command line does not lie in this
 * repository is left alone, and so are its children.
 */
export async function killTree(...pids: number[]): Promise<void> {
  if (pids.length === 0) return;
  if (process.platform === 'win32') {
    const any = (field: string, list: string): string => `@(${list} | ForEach-Object { "${field}=$_" }) -join ' OR '`;
    // Parents first: a dying PostgreSQL standby may start one more child, and an orphan would keep files locked.
    await powershell(`$mine = @(Get-CimInstance Win32_Process -Filter (${any('ProcessId', pids.join(','))}) | Where-Object { ${OURS} } | ForEach-Object { $_.ProcessId })
      if ($mine.Count) {
        Stop-Process -Id $mine -Force -ErrorAction SilentlyContinue
        Get-CimInstance Win32_Process -Filter (${any('ParentProcessId', '$mine')}) | Where-Object { ${OURS} } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
      }`);
  } else {
    const all = (await run('ps', ['-eo', 'pid=,ppid=,args='])).stdout.split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter((m) => m !== null);
    const mine = new Set(all.filter((m) => pids.includes(Number(m[1])) && m[3]!.includes(`${HERE}/`)).map((m) => m[1]!));
    // PostgreSQL children rename themselves, so there the parent is the proof.
    for (const m of all) if (mine.has(m[1]!) || mine.has(m[2]!)) { try { process.kill(Number(m[1]), 'SIGKILL'); } catch { /* already gone */ } }
  }
}

// A lab that is interrupted leaves its processes behind. They are written down, so the next one can remove them.
let pidFile = '';
export function record(pid: number | undefined, name: string): void { if (pidFile && pid) appendFileSync(pidFile, `${pid} ${name}\n`); }
const own = (): void => { record(process.pid, `${Math.round(Date.now() - process.uptime() * 1000)} owner`); };
/** Two labs would use the same ports. The start time is part of the owner's name, because numbers are reused. */
async function refuseIfOwned(file: string): Promise<void> {
  let owner: string | undefined;
  try { owner = readFileSync(file, 'utf8').split('\n').find((l) => l.endsWith(' owner')); } catch { return; }
  const [pid, started] = owner?.split(' ') ?? [];
  const now = pid && Number(pid) !== process.pid ? await startTime(Number(pid)) : null;
  if (now !== null && Math.abs(now - Number(started)) < 3000) throw new Error(`another lab is running (process ${pid}); it uses the same ports`);
}
/** Milliseconds since 1970, or null if no such process runs. */
async function startTime(pid: number): Promise<number | null> {
  const r = process.platform === 'win32' ? run('powershell', ['-NoProfile', '-Command', `([DateTimeOffset](Get-Process -Id ${pid} -ErrorAction SilentlyContinue).StartTime).ToUnixTimeMilliseconds()`])
    : run('ps', ['-o', 'etimes=', '-p', String(pid)]).then((x) => ({ stdout: x.stdout.trim() && String(Date.now() - 1000 * Number(x.stdout)) }));
  return Number((await r.catch(() => null))?.stdout.trim()) || null;
}

/** Removes what an interrupted lab wrote down, as far as it can still be recognised. */
export async function removeRecorded(file: string): Promise<void> {
  let old: string[] = [];
  try { old = readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { return; }
  await killTree(...old.filter((l) => !l.endsWith(' owner')).map((l) => Number(l.split(' ')[0])));
}
/** After a clean end there is nothing to look for next time. */
export function release(): void { if (pidFile) rmSync(pidFile, { force: true }); pidFile = ''; }
export async function claim(file: string): Promise<void> {
  if (!existsSync(file)) { mkdirSync(dirname(file), { recursive: true }); pidFile = file; own(); return; }
  await refuseIfOwned(file);
  await removeRecorded(file);
  // A server child can outlive a parent that is no longer running. Its command line starts with its executable, which lies in this folder.
  if (process.platform === 'win32') await powershell(`Get-CimInstance Win32_Process -Filter "Name='postgres.exe' OR Name='etcd.exe'" | Where-Object { ${OURS} } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`);
  rmSync(file, { force: true });
  pidFile = file;
  own();
}

/**
 * Output goes straight to a file. With pipes, killing a child could reset the pipe and bring the parent down with it,
 * on Windows without any message.
 */
export function startProcess(name: string, file: string, args: string[], log: string, env: Record<string, string> = {}): ChildProcess {
  const fd = openSync(log, 'a');
  const child = spawn(file, args, { env: { ...process.env, ...env }, stdio: ['ignore', fd, fd], windowsHide: true });
  closeSync(fd);
  child.on('error', () => undefined);
  record(child.pid, name);
  return child;
}

export async function startNode(script: string, env: Record<string, string>, log: string, port: number): Promise<ChildProcess> {
  const child = startProcess('node', process.execPath, [script], log, env);
  await until(`${script} on port ${port}, see ${log}`, 20_000, () => {
    if (child.exitCode !== null) throw new Error(`it ended with ${child.exitCode}`);
    return listening(port);
  }, 30);
  return child;
}
const listening = (port: number): Promise<boolean> => new Promise((ok) => {
  const s = connect(port, '127.0.0.1', () => { s.destroy(); ok(true); }).on('error', () => { ok(false); });
});

export async function until<T>(what: string, ms: number, f: () => Promise<T | false | null | undefined>, step = 50): Promise<T> {
  const end = performance.now() + ms;
  let last: unknown;
  while (performance.now() < end) {
    try { const v = await f(); if (v) return v; } catch (e) { last = e; }
    await sleep(step);
  }
  throw new Error(`timed out after ${ms} ms: ${what}${last ? ` (${String(last)})` : ''}`);
}
