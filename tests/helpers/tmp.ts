import fs = require('node:fs');
import os = require('node:os');
import path = require('node:path');
import type test = require('node:test');

/** A new temp folder, removed when the test ends. */
export function tmpDir(t: test.TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `stale-skips-${prefix}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
