import crypto = require('node:crypto');
import fs = require('node:fs');
import os = require('node:os');
import path = require('node:path');
import { errorCode, errorMessage, isObject } from './errors';
import type { RawIssue } from './provider';

// 2: entries hold the provider's raw answer, not a done flag.
const CACHE_VERSION = 2;

interface CacheEntry {
  at: number;
  result: unknown;
}

/** Next to the project's tool caches when there is node_modules, else in tmp; never in the tree, so never committed. */
export function defaultCacheFile(cwd: string = process.cwd()): string {
  if (fs.existsSync(path.join(cwd, 'node_modules'))) {
    return path.join(cwd, 'node_modules', '.cache', 'stale-skips', 'issues.json');
  }
  return path.join(os.tmpdir(), 'stale-skips', 'issues.json');
}

/**
 * Raw provider answers from earlier runs, keyed by provider identity and issue,
 * so done is judged with the current run's settings. Never holds credentials.
 */
export class Cache {
  file: string | undefined;
  ttl: number;
  now: () => number;
  uid: (() => number) | undefined;
  entries: Record<string, CacheEntry> | undefined = undefined;
  dirty = false;
  problem: string | undefined = undefined;

  constructor({
    file,
    ttl,
    now = Date.now,
    uid = process.getuid ? () => process.getuid!() : undefined,
  }: { file?: string; ttl?: number; now?: () => number; uid?: () => number } = {}) {
    this.file = file;
    this.ttl = ttl as number;
    this.now = now;
    this.uid = uid;
  }

  get enabled(): boolean {
    return Boolean(this.file) && this.ttl > 0;
  }

  /** The folder can be in the shared tmp, where another user could have planted it first. */
  unsafeDir(): string | undefined {
    const dir = path.dirname(this.file as string);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(dir);
    } catch (err: unknown) {
      return errorCode(err) === 'ENOENT' ? undefined : `cache not used: ${errorMessage(err)}`;
    }
    if (!st.isDirectory()) return `cache not used: ${dir} is not a folder`;
    if (this.uid && st.uid !== this.uid()) return `cache not used: ${dir} is not owned by the current user`;
    return undefined;
  }

  load(): Record<string, CacheEntry> {
    if (this.entries) return this.entries;
    this.entries = {};
    if (!this.enabled) return this.entries;
    const unsafe = this.unsafeDir();
    if (unsafe) {
      this.problem = unsafe;
      return this.entries;
    }
    try {
      const data = JSON.parse(fs.readFileSync(this.file as string, 'utf8'));
      if (data && data.version === CACHE_VERSION && data.entries && typeof data.entries === 'object') this.entries = data.entries;
    } catch (err: unknown) {
      if (errorCode(err) !== 'ENOENT') this.problem = `cache file ignored: ${errorMessage(err)}`;
    }
    return this.entries as Record<string, CacheEntry>;
  }

  key(identity: string | undefined, id: string): string {
    return `${identity || ''}|${id}`;
  }

  /** The stored answer, or undefined when there is none, it is older than ttl, or it is not shaped like one. */
  get(identity: string | undefined, id: string): RawIssue | undefined {
    if (!this.enabled) return undefined;
    const entry = this.load()[this.key(identity, id)];
    if (!entry || typeof entry.at !== 'number' || this.now() - entry.at > this.ttl || this.now() < entry.at) return undefined;
    const { result } = entry;
    return isObject(result) && typeof result.status === 'string' ? result as unknown as RawIssue : undefined;
  }

  set(identity: string | undefined, id: string, result: unknown): void {
    if (!this.enabled) return;
    this.load()[this.key(identity, id)] = { at: this.now(), result };
    this.dirty = true;
  }

  /** Write the file, dropping expired entries. Returns an error message or undefined. */
  save(): string | undefined {
    if (!this.enabled || !this.dirty) return undefined;
    const file = this.file as string;
    const now = this.now();
    const entries: Record<string, CacheEntry> = {};
    for (const [k, v] of Object.entries(this.entries as Record<string, CacheEntry>)) {
      if (v && now - v.at <= this.ttl) entries[k] = v;
    }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const unsafe = this.unsafeDir();
      if (unsafe) return unsafe;
      // A new file of our own, never one that already exists under that name.
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: CACHE_VERSION, entries }), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, file);
      this.dirty = false;
      return undefined;
    } catch (err: unknown) {
      return `cache not saved: ${errorMessage(err)}`;
    }
  }
}
