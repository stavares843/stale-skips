import path = require('node:path');
import type StaleSkipsReporter = require('../../dist/lib');

export const ROOT = path.join(__dirname, '..', '..', 'tests', 'fake-project');

interface Annotation {
  type: string;
  description?: string;
  location?: { file: string; line: number; column: number };
}

/** Shaped like a Playwright TestCase; results: [] models a --list run. */
export function makeTest({ title, describes = [], project = 'chromium', file = 'checkout.spec.ts', line = 10, annotations = [], tags = [], results = [] }: {
  title: string;
  describes?: string[];
  project?: string;
  file?: string;
  line?: number;
  annotations?: Annotation[];
  tags?: string[];
  results?: { status?: string; annotations?: Annotation[] }[];
}) {
  return {
    title,
    tags,
    annotations,
    location: { file: path.join(ROOT, file), line, column: 5 },
    results: results.map((r) => ({ status: r.status || 'skipped', annotations: r.annotations || [] })),
    titlePath: () => ['', project, file, ...describes, title],
  };
}

export type FakeTest = ReturnType<typeof makeTest>;

/** Run a reporter over fake tests the way Playwright would. */
export async function runReporter(reporter: StaleSkipsReporter, tests: FakeTest[], { shard = null }: { shard?: { current: number; total: number } | null } = {}) {
  // The fakes carry only what the reporter reads, not whole Playwright objects.
  reporter.onBegin({ rootDir: ROOT, shard } as never, { allTests: () => tests } as never);
  return reporter.onEnd({ status: 'passed' } as never);
}
