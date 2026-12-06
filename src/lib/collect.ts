import path = require('node:path');
import { extractRefs, refsFromTag, addRef } from './keys';
import type { Config, Entry, MarkerKind, Mode, RawRef } from './types';

export const MARKERS = ['skip', 'fixme', 'fail'];

interface Location {
  file: string;
  line: number;
  column: number;
}

export interface Annotation {
  type: string;
  description?: string;
  location?: Location;
}

/** The parts of a Playwright TestCase this package reads. */
export interface PwTest {
  title: string;
  titlePath?: () => string[];
  location?: Location;
  annotations?: Annotation[];
  results?: { annotations?: Annotation[] }[];
  tags?: string[];
}

export interface PwSuite {
  allTests(): PwTest[];
}

/** The parts of a Playwright FullConfig this package reads. */
export interface PwConfig {
  shard?: { current: number; total: number } | null;
}

/** The provider an annotation type points bare keys at, if any. */
function hintFor(type: string): 'jira' | 'linear' | undefined {
  return type === 'jira' || type === 'linear' ? type : undefined;
}

export function relative(rootDir: string | undefined, file: string | undefined): string {
  if (!file) return '';
  const rel = rootDir ? path.relative(rootDir, file) : file;
  return (rel && !rel.startsWith('..') ? rel : file).split(path.sep).join('/');
}

/** References from a test's marker reasons, issue annotations and tags. */
export function refsForTest(
  { markers, annotations, tags }: { markers: Annotation[]; annotations: Annotation[]; tags?: string[] },
  config: Pick<Config, 'keys' | 'annotationTypes'>,
): RawRef[] {
  const refs: RawRef[] = [];
  for (const m of markers) refs.push(...extractRefs(m.description, config.keys));
  for (const a of annotations) {
    if (!a || !config.annotationTypes.includes(a.type) || !a.description) continue;
    const hint = hintFor(a.type);
    for (const ref of extractRefs(a.description, config.keys)) refs.push(hint && !ref.provider ? { ...ref, hint } : ref);
  }
  for (const tag of tags || []) refs.push(...refsFromTag(tag, config.keys));
  const out: RawRef[] = [];
  for (const r of refs) addRef(out, r);
  return out;
}

/** Where a Playwright test is and what it is called, as reports show it. */
export function describeTest(test: PwTest, rootDir: string | undefined) {
  const titlePath = typeof test.titlePath === 'function' ? test.titlePath() : ['', '', '', test.title];
  return {
    titlePath,
    project: titlePath[1] || undefined,
    title: titlePath.slice(3).join(' › ') || test.title,
    file: relative(rootDir, test.location && test.location.file),
    line: test.location ? test.location.line : undefined,
    column: test.location ? test.location.column : undefined,
  };
}

/**
 * Marked tests, one entry across projects. A skip with no marker (a serial group after a
 * failure) was written by no one, so it is left out.
 */
export function collectFromSuite(
  suite: PwSuite,
  config: Pick<Config, 'keys' | 'annotationTypes'>,
  { rootDir, origin, commentRefs }: { rootDir?: string; origin: Mode; commentRefs?: (file: string, markerLine: number) => RawRef[] | undefined },
): Entry[] {
  const byKey = new Map<string, Entry & { projects: string[] }>();
  for (const test of suite.allTests()) {
    const results = test.results || [];
    const seen = new Set<string>();
    const annotations: Annotation[] = [];
    for (const a of [...(test.annotations || []), ...results.flatMap((r) => r.annotations || [])]) {
      if (!a) continue;
      const loc = a.location ? `${a.location.line}:${a.location.column}` : '';
      const k = `${a.type}\u0000${a.description || ''}\u0000${loc}`;
      if (seen.has(k)) continue;
      seen.add(k);
      annotations.push(a);
    }
    const markers = annotations.filter((a) => MARKERS.includes(a.type));
    if (!markers.length) continue;

    const { titlePath, project, title, file, line } = describeTest(test, rootDir);
    const key = `${file}:${line}:${title}`;

    const reasons = [...new Set(markers.map((m) => m.description).filter(Boolean))];
    const entry = byKey.get(key) || {
      file,
      line,
      column: test.location ? test.location.column : undefined,
      title,
      kind: markers[0].type as MarkerKind,
      reason: reasons.join('; ') || undefined,
      markerLine: markers[0].location ? markers[0].location.line : undefined,
      projects: [],
      rawRefs: [],
      origin,
    };
    if (project && !entry.projects.includes(project)) entry.projects.push(project);
    let found = refsForTest({ markers, annotations, tags: test.tags }, config);
    if (commentRefs) {
      for (const m of markers) {
        if (!m.location) continue;
        for (const r of commentRefs(file, m.location.line) || []) {
          addRef(found, r);
        }
      }
    }
    // A title can name the ticket the test covers rather than the one blocking it.
    if (!found.length) found = titlePath.slice(3).flatMap((t) => extractRefs(t, config.keys));
    for (const r of found) addRef(entry.rawRefs, r);
    byKey.set(key, entry);
  }
  return [...byKey.values()];
}
