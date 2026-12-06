'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 2: entries hold the provider's raw answer, not a done flag.
const CACHE_VERSION = 2;

/**
 * Where the cache lives when no cacheFile is given: next to the project's
 * other tool caches when there is a node_modules folder, else in the temp
 * folder. Never in the project tree, so it is not committed by accident.
 */
function defaultCacheFile(cwd = process.cwd()) {
  if (fs.existsSync(path.join(cwd, 'node_modules'))) {
    return path.join(cwd, 'node_modules', '.cache', 'stale-skips', 'issues.json');
  }
  return path.join(os.tmpdir(), 'stale-skips', 'issues.json');
}

/**
 * Issue statuses from earlier runs, so that rerunning locally does not ask
 * the same API the same question every time. Only successful lookups are
 * stored: an error is always retried. Entries are keyed by the provider's
 * identity (its base URL) and the issue, so two Jira sites never share one.
 *
 * Entries are the provider's raw answer (status, category, state type,
 * state_reason, resolution), so that done is decided after reading with the
 * doneStatuses of the current run. The file holds statuses and titles, never
 * credentials. A missing,
 * unreadable or corrupt file is treated as empty.
 */
class Cache {
  constructor({ file, ttl, now = Date.now, uid = process.getuid ? () => process.getuid() : undefined } = {}) {
    this.file = file;
    this.ttl = ttl;
    this.now = now;
    this.uid = uid;
    this.entries = undefined;
    this.dirty = false;
    this.problem = undefined;
  }

  get enabled() {
    return Boolean(this.file) && this.ttl > 0;
  }

  /**
   * Why the cache folder must not be used, or undefined. The folder can be
   * in the shared temp folder, where another user could have created it
   * first and planted entries; so it must be a real folder, not a link,
   * owned by the current user.
   */
  unsafeDir() {
    const dir = path.dirname(this.file);
    let st;
    try {
      st = fs.lstatSync(dir);
    } catch (err) {
      return err.code === 'ENOENT' ? undefined : `cache not used: ${err.message}`;
    }
    if (!st.isDirectory()) return `cache not used: ${dir} is not a folder`;
    if (this.uid && st.uid !== this.uid()) return `cache not used: ${dir} is not owned by the current user`;
    return undefined;
  }

  load() {
    if (this.entries) return this.entries;
    this.entries = {};
    if (!this.enabled) return this.entries;
    const unsafe = this.unsafeDir();
    if (unsafe) {
      this.problem = unsafe;
      return this.entries;
    }
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (data && data.version === CACHE_VERSION && data.entries && typeof data.entries === 'object') this.entries = data.entries;
    } catch (err) {
      if (err.code !== 'ENOENT') this.problem = `cache file ignored: ${err.message}`;
    }
    return this.entries;
  }

  key(identity, id) {
    return `${identity || ''}|${id}`;
  }

  /** The stored result, or undefined when there is none or it is older than ttl. */
  get(identity, id) {
    if (!this.enabled) return undefined;
    const entry = this.load()[this.key(identity, id)];
    if (!entry || typeof entry.at !== 'number' || this.now() - entry.at > this.ttl || this.now() < entry.at) return undefined;
    return entry.result;
  }

  set(identity, id, result) {
    if (!this.enabled) return;
    this.load()[this.key(identity, id)] = { at: this.now(), result };
    this.dirty = true;
  }

  /** Write the file, dropping expired entries. Returns an error message or undefined. */
  save() {
    if (!this.enabled || !this.dirty) return undefined;
    const now = this.now();
    const entries = {};
    for (const [k, v] of Object.entries(this.entries)) {
      if (v && now - v.at <= this.ttl) entries[k] = v;
    }
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const unsafe = this.unsafeDir();
      if (unsafe) return unsafe;
      // A new file of our own, never one that already exists under that name.
      const tmp = `${this.file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: CACHE_VERSION, entries }), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, this.file);
      this.dirty = false;
      return undefined;
    } catch (err) {
      return `cache not saved: ${err.message}`;
    }
  }
}

module.exports = { Cache, defaultCacheFile };
