import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import { cpus } from 'node:os';
import { parseFile } from './index.js';
import { treeSitterManager } from './treesitter.js';
import { readFileSafe, computeContentHash, ENV } from '../core/utils.js';
import type { FileOverview } from '../types/index.js';

export interface ParseTask {
  filePath: string;
  /** Optional pre-read content; when omitted, worker reads from disk in parallel */
  content?: string;
}

export interface ParseResult {
  filePath: string;
  parsed: Omit<FileOverview, 'file' | 'lastModified'>;
  contentHash?: string;
}

interface WorkerRequest {
  id: number;
  tasks: ParseTask[];
}

interface WorkerResponse {
  id: number;
  results: ParseResult[];
}

// ─── Persistent Worker Thread Loop ────────────────────────────────
if (!isMainThread && parentPort) {
  parentPort.on('message', async (msg: WorkerRequest | ParseTask[]) => {
    const reqId = Array.isArray(msg) ? 0 : msg.id;
    const tasks = Array.isArray(msg) ? msg : msg.tasks;

    try {
      // Lazy-load ONLY the languages present in this chunk (NOT all 18 grammars!)
      await treeSitterManager.ensureLanguagesForFiles(tasks.map(t => t.filePath));
    } catch {
      // Fallback to regex if WASM init fails
    }

    const results: ParseResult[] = [];
    for (const task of tasks) {
      try {
        const content = task.content ?? readFileSafe(task.filePath);
        if (content === null) continue;
        const parsed = parseFile(task.filePath, content);
        results.push({
          filePath: task.filePath,
          parsed,
          contentHash: computeContentHash(content),
        });
      } catch {
        // Skip parsing errors
      }
    }

    if (Array.isArray(msg)) {
      parentPort!.postMessage(results);
    } else {
      parentPort!.postMessage({ id: reqId, results } satisfies WorkerResponse);
    }
  });
}

// ─── Persistent Pooled Worker Wrapper ─────────────────────────────
interface PooledWorker {
  worker: Worker;
  busy: boolean;
  pending: Map<number, { resolve: (r: ParseResult[]) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>;
}

const IDLE_SHUTDOWN_MS = 30_000;

export class WorkerPool {
  private static instance: WorkerPool | null = null;
  private maxWorkers: number;
  private pool: PooledWorker[] = [];
  private nextReqId = 1;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(maxWorkers?: number) {
    const availableCpus = cpus().length;
    this.maxWorkers = maxWorkers ?? Math.max(1, Math.min(availableCpus - 1, 6));
  }

  static getInstance(): WorkerPool {
    if (!WorkerPool.instance) {
      WorkerPool.instance = new WorkerPool();
    }
    return WorkerPool.instance;
  }

  private scheduleIdleShutdown(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.pool.every(w => !w.busy)) {
        this.shutdown();
      }
    }, IDLE_SHUTDOWN_MS);
    this.idleTimer.unref?.();
  }

  /** Cleanly terminate all idle/active pooled workers */
  shutdown(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    for (const pw of this.pool) {
      for (const p of pw.pending.values()) {
        clearTimeout(p.timer);
      }
      pw.pending.clear();
      pw.worker.terminate().catch(() => {});
    }
    this.pool = [];
  }

  private spawnWorker(): PooledWorker {
    const worker = new Worker(new URL(import.meta.url), {
      execArgv: process.execArgv,
    });
    worker.unref?.();

    const pw: PooledWorker = {
      worker,
      busy: false,
      pending: new Map(),
    };

    worker.on('message', (msg: WorkerResponse | ParseResult[]) => {
      if (Array.isArray(msg)) {
        const first = pw.pending.entries().next().value;
        if (first) {
          const [id, p] = first;
          clearTimeout(p.timer);
          pw.pending.delete(id);
          pw.busy = pw.pending.size > 0;
          p.resolve(msg);
        }
        return;
      }
      const p = pw.pending.get(msg.id);
      if (p) {
        clearTimeout(p.timer);
        pw.pending.delete(msg.id);
        pw.busy = pw.pending.size > 0;
        p.resolve(msg.results);
      }
    });

    const failAll = (err: Error) => {
      for (const [id, p] of pw.pending.entries()) {
        clearTimeout(p.timer);
        pw.pending.delete(id);
        p.reject(err);
      }
      this.pool = this.pool.filter(w => w !== pw);
    };

    worker.on('error', (err) => failAll(err instanceof Error ? err : new Error(String(err))));
    worker.on('exit', (code) => {
      if (pw.pending.size > 0) {
        failAll(new Error(`Worker exited unexpectedly with code ${code}`));
      } else {
        this.pool = this.pool.filter(w => w !== pw);
      }
    });

    this.pool.push(pw);
    return pw;
  }

  private acquireWorker(): PooledWorker {
    const idle = this.pool.find(w => !w.busy);
    if (idle) return idle;
    if (this.pool.length < this.maxWorkers) {
      return this.spawnWorker();
    }
    // Pick worker with smallest queue
    return this.pool.reduce((a, b) => (a.pending.size <= b.pending.size ? a : b));
  }

  private dispatchChunk(chunk: ParseTask[], timeoutMs = 30_000): Promise<ParseResult[]> {
    return new Promise((resolve, reject) => {
      const pw = this.acquireWorker();
      const id = this.nextReqId++;
      pw.busy = true;

      const timer = setTimeout(() => {
        pw.pending.delete(id);
        pw.busy = pw.pending.size > 0;
        pw.worker.terminate().catch(() => {});
        this.pool = this.pool.filter(w => w !== pw);
        reject(new Error(`Worker timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      pw.pending.set(id, { resolve, reject, timer });
      pw.worker.postMessage({ id, tasks: chunk } satisfies WorkerRequest);
    });
  }

  /** Convenience helper passing only file paths so workers read directly from disk in parallel */
  async parseFiles(filePaths: string[], concurrencyThreshold = 40): Promise<ParseResult[]> {
    return this.parseBatch(filePaths.map(filePath => ({ filePath })), concurrencyThreshold);
  }

  /**
   * Parse a batch of files in parallel using persistent worker threads if batch exceeds threshold,
   * otherwise parse on main thread with lazy per-language WASM loading.
   */
  async parseBatch(tasks: ParseTask[], concurrencyThreshold = 40): Promise<ParseResult[]> {
    if (tasks.length === 0) return [];

    // Main-thread fast path for small batches or disabled workers
    if (tasks.length < concurrencyThreshold || this.maxWorkers <= 1 || ENV.disableWorkers) {
      try {
        await treeSitterManager.ensureLanguagesForFiles(tasks.map(t => t.filePath));
      } catch {
        // Non-fatal
      }
      const results: ParseResult[] = [];
      for (const t of tasks) {
        try {
          const content = t.content ?? readFileSafe(t.filePath);
          if (content === null) continue;
          const parsed = parseFile(t.filePath, content);
          results.push({
            filePath: t.filePath,
            parsed,
            contentHash: computeContentHash(content),
          });
        } catch {
          // Skip
        }
      }
      return results;
    }

    const workerCount = Math.min(this.maxWorkers, Math.ceil(tasks.length / 20));
    const chunkSize = Math.ceil(tasks.length / workerCount);
    const chunks: ParseTask[][] = [];
    for (let i = 0; i < tasks.length; i += chunkSize) {
      chunks.push(tasks.slice(i, i + chunkSize));
    }

    try {
      const chunkResults = await Promise.all(chunks.map(chunk => this.dispatchChunk(chunk)));
      this.scheduleIdleShutdown();
      return chunkResults.flat();
    } catch {
      // Graceful fallback to main thread
      try {
        await treeSitterManager.ensureLanguagesForFiles(tasks.map(t => t.filePath));
      } catch {}
      const fallbackResults: ParseResult[] = [];
      for (const t of tasks) {
        try {
          const content = t.content ?? readFileSafe(t.filePath);
          if (content === null) continue;
          const parsed = parseFile(t.filePath, content);
          fallbackResults.push({
            filePath: t.filePath,
            parsed,
            contentHash: computeContentHash(content),
          });
        } catch {}
      }
      return fallbackResults;
    }
  }
}

export const workerPool = WorkerPool.getInstance();
