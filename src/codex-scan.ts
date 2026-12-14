import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { RolloutData, RolloutParser } from './codex.js';

// Per-file parse cache keyed by mtime, as for Claude transcripts.
const fileCache = new Map<string, { mtimeMs: number; data: RolloutData }>();

async function readRollout(file: string, mtimeMs: number): Promise<RolloutData> {
  const cached = fileCache.get(file);
  if (cached && cached.mtimeMs === mtimeMs) return cached.data;
  const parser = new RolloutParser(file);
  const lines = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) parser.push(line);
  const data = parser.result();
  fileCache.set(file, { mtimeMs, data });
  return data;
}

/** Every rollout-*.jsonl under `dir` (sessions/YYYY/MM/DD, or the flat archived_sessions). */
async function listRollouts(dir: string, depth: number, out: string[]): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory() && depth > 0) await listRollouts(full, depth - 1, out);
    else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) out.push(full);
  }
}

/**
 * Parses the rollouts written to since `sinceMs`. A session lives in the
 * folder of the day it started, but a resumed one keeps growing there, so
 * files are picked by modification time, not by folder.
 */
async function scan(codexHome: string, sinceMs: number): Promise<RolloutData[]> {
  const files: string[] = [];
  await listRollouts(path.join(codexHome, 'sessions'), 3, files);
  await listRollouts(path.join(codexHome, 'archived_sessions'), 0, files);
  const out: RolloutData[] = [];
  for (const file of files) {
    try {
      const { mtimeMs } = await fs.promises.stat(file);
      if (mtimeMs < sinceMs) continue;
      out.push(await readRollout(file, mtimeMs));
    } catch {
      /* unreadable or vanished — skip */
    }
  }
  return out;
}

const inflight = new Map<string, Promise<RolloutData[]>>();

/** Concurrent callers for the same home and window share one scan. */
export function loadRollouts(codexHome: string, sinceMs: number): Promise<RolloutData[]> {
  const key = `${codexHome}\n${sinceMs}`;
  let p = inflight.get(key);
  if (!p) {
    p = scan(codexHome, sinceMs).finally(() => { inflight.delete(key); });
    inflight.set(key, p);
  }
  return p;
}
