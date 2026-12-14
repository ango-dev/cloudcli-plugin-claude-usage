import { spawn } from 'node:child_process';
import readline from 'node:readline';

// A minimal JSON-RPC 2.0 client over a child process's stdio, one JSON
// message per line: the framing `codex app-server` and `agy acp` both use.
// The plugin only asks read-only questions; requests the agent sends to the
// client are answered "method not found".

export class RpcError extends Error {
  constructor(message: string, readonly code: number | null) {
    super(message);
  }
}

export interface RpcConnection {
  request(method: string, params: unknown, timeoutMs?: number): Promise<any>;
  notify(method: string, params: unknown): void;
}

/**
 * Starts `command args`, hands `run` a connection, and always stops the
 * process afterwards (stdin closed, then SIGTERM after a short grace).
 * `deadlineMs` bounds the whole exchange.
 */
export function withRpcProcess<T>(
  command: string,
  args: string[],
  options: { cwd?: string; deadlineMs: number },
  run: (rpc: RpcConnection) => Promise<T>,
): Promise<T> {
  const child = spawn(command, args, { cwd: options.cwd, env: process.env, stdio: ['pipe', 'pipe', 'ignore'] });
  const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  let nextId = 0;
  let exited = false;

  const failAll = (err: Error) => {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };
  child.on('error', (err) => { exited = true; failAll(err); });
  child.on('exit', (code) => { exited = true; failAll(new Error(`${command} exited (code ${code}) before answering.`)); });
  child.stdin.on('error', () => { /* EPIPE after exit: reported by 'exit' */ });

  const write = (msg: object) => {
    if (!exited) child.stdin.write(`${JSON.stringify(msg)}\n`);
  };

  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // log output
    }
    if (msg?.method && msg.id !== undefined && msg.id !== null) {
      write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Not supported by the usage plugin.' } });
      return;
    }
    if (typeof msg?.id !== 'number' || !pending.has(msg.id)) return;
    const p = pending.get(msg.id)!;
    pending.delete(msg.id);
    if (msg.error) p.reject(new RpcError(String(msg.error.message ?? 'Request failed.'), typeof msg.error.code === 'number' ? msg.error.code : null));
    else p.resolve(msg.result);
  });

  const rpc: RpcConnection = {
    request(method, params, timeoutMs = 30_000) {
      return new Promise((resolve, reject) => {
        if (exited) {
          reject(new Error(`${command} is not running.`));
          return;
        }
        const id = ++nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method} timed out.`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (v) => { clearTimeout(timer); resolve(v); },
          reject: (e) => { clearTimeout(timer); reject(e); },
        });
        write({ jsonrpc: '2.0', id, method, params });
      });
    },
    notify(method, params) {
      write({ jsonrpc: '2.0', method, params });
    },
  };

  let deadline: NodeJS.Timeout | undefined;
  const overall = new Promise<never>((_, reject) => {
    deadline = setTimeout(() => reject(new Error(`${command} did not answer in time.`)), options.deadlineMs);
  });

  return Promise.race([run(rpc), overall]).finally(() => {
    clearTimeout(deadline);
    if (!exited) {
      child.stdin.end();
      const kill = setTimeout(() => { if (!exited) child.kill('SIGTERM'); }, 1500);
      kill.unref();
    }
  });
}
