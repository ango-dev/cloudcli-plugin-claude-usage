import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Finding the agents' own command-line tools. The plugin server gets the
// host's PATH and HOME only, so a binary the host was pointed at with an
// environment variable (ANTIGRAVITY_CLI_PATH) is not visible here: the
// installers' default locations are checked as well.

function isExecutable(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** First `name` on PATH, then the given fallback locations; null when none is executable. */
export function findCli(
  name: string,
  env: Record<string, string | undefined> = process.env,
  fallbacks: string[] = [],
): string | null {
  const names = process.platform === 'win32' ? [`${name}.exe`, `${name}.cmd`, name] : [name];
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const n of names) {
      const candidate = path.join(dir, n);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return fallbacks.find(isExecutable) ?? null;
}

/** ~/.local/bin/<name>, where the agy and Codex standalone installers put their binaries. */
export function localBin(name: string, home = os.homedir()): string {
  return path.join(home, '.local', 'bin', process.platform === 'win32' ? `${name}.exe` : name);
}

export function exists(p: string): boolean {
  try {
    fs.statSync(p);
    return true;
  } catch {
    return false;
  }
}
