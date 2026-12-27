// Results are added to a file after every episode, so an interrupted experiment continues where it stopped.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { cpus, freemem, platform, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { CheckFailed } from '../src/episode.ts';

const DIR = resolve(import.meta.dirname, '../results');
export interface Problem { id: string; at: string; error: string }
export interface Run<T> { id: string; at: string; result: T }
export interface ResultFile<T> { about: string; machine: Record<string, unknown>; runs: Run<T>[]; spoiled: Problem[];
  /** Something went wrong after the loss: a check failed, or a design did not come back. Never repeated, always reported. */
  failed: Problem[] }

export async function series<T>(file: string, about: string, jobs: { id: string; run: () => Promise<T>; show: (r: T) => string }[], minutes = 18): Promise<ResultFile<T>> {
  mkdirSync(DIR, { recursive: true });
  const path = join(DIR, file), end = Date.now() + minutes * 60_000;
  const all: ResultFile<T> = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as ResultFile<T>
    : { about, machine: { cpu: cpus()[0]?.model.trim(), logicalCores: cpus().length, memoryGb: Math.round(totalmem() / 1e8) / 10, os: `${platform()} ${release()}`, node: process.version }, runs: [], spoiled: [], failed: [] };
  const save = (): void => { writeFileSync(`${path}.tmp`, `${JSON.stringify(all, null, 1)}\n`); renameSync(`${path}.tmp`, path); };
  for (const j of jobs) {
    if ([...all.runs, ...all.failed].some((r) => r.id === j.id)) continue;
    for (let attempt = 1; ; attempt++) {
      if (Date.now() > end) { console.log('time is up, start again to continue'); return all; }
      const t = Date.now();
      try {
        const result = await j.run();
        all.runs.push({ id: j.id, at: new Date(t).toISOString(), result }); save();
        console.log(`${j.id}  ${((Date.now() - t) / 1000).toFixed(0)} s, ${(freemem() / 1e9).toFixed(1)} GB free  ${j.show(result)}`);
        break;
      } catch (e) {
        if (e instanceof CheckFailed) {
          all.failed.push({ id: j.id, at: new Date(t).toISOString(), error: String(e.message).slice(0, 300) }); save();
          console.log(`${j.id}  FAILED: ${e.message.slice(0, 200)}`);
          break;
        }
        // A run that broke down before the loss says nothing about the design. It is recorded and repeated.
        all.spoiled.push({ id: j.id, at: new Date(t).toISOString(), error: String(e).slice(0, 300) }); save();
        console.log(`${j.id}  spoiled: ${String(e).slice(0, 200)}`);
        if (attempt === 3) throw e;
      }
    }
  }
  return all;
}
