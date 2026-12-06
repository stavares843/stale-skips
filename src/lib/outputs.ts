import fs = require('node:fs');
import path = require('node:path');
import { formatText, formatMarkdown, formatJson, withoutTitles } from './format';
import type { Config, Env, Report } from './types';
import { errorMessage } from './errors';

/** A shard gets its own file names, so shards do not overwrite each other. */
function fileNames(report: Report): { json: string; markdown: string } {
  const suffix = report.shard ? `-shard-${report.shard.current}-of-${report.shard.total}` : '';
  return { json: `stale-skips${suffix}.json`, markdown: `stale-skips${suffix}.md` };
}

/** A public repository's step summaries can be read by anyone, so titles stay out of them by default. */
function isPublicRepository(env: Env): boolean {
  if (!env.GITHUB_EVENT_PATH) return false;
  try {
    const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    return Boolean(event && event.repository && event.repository.private === false);
  } catch {
    return false;
  }
}

/** The report as it may be shown: without issue titles when includeTitles is false. */
export function forOutput(report: Report, config: Pick<Config, 'includeTitles'>): Report {
  return config.includeTitles === false ? withoutTitles(report) : report;
}

function writeFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** Write the reports to outputDir and the step summary. A problem writing a file is returned, never thrown. */
export function writeReports(
  report: Report,
  config: Pick<Config, 'includeTitles' | 'maxLines' | 'outputDir' | 'stepSummary'> & { cwd?: string },
  { env = process.env, cwd = config.cwd || process.cwd() }: { env?: Env; cwd?: string } = {},
): { written: string[]; problems: string[] } {
  const written: string[] = [];
  const problems: string[] = [];
  const shown = forOutput(report, config);
  const markdown = formatMarkdown(shown, { maxLines: config.maxLines, env });
  if (config.outputDir) {
    const dir = path.resolve(cwd, config.outputDir);
    const names = fileNames(report);
    for (const [name, text] of [[names.json, formatJson(shown, { env })], [names.markdown, markdown]]) {
      const file = path.join(dir, name);
      try {
        writeFile(file, text);
        written.push(file);
      } catch (err: unknown) {
        problems.push(`could not write ${file}: ${errorMessage(err)}`);
      }
    }
  }
  if (config.stepSummary && env.GITHUB_STEP_SUMMARY) {
    const hide = config.includeTitles === undefined && isPublicRepository(env);
    const summary = hide ? formatMarkdown(withoutTitles(report), { maxLines: config.maxLines, env }) : markdown;
    try {
      fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
      written.push(env.GITHUB_STEP_SUMMARY);
    } catch (err: unknown) {
      problems.push(`could not append to GITHUB_STEP_SUMMARY: ${errorMessage(err)}`);
    }
  }
  return { written, problems };
}

/** The CLI's output: --json or --markdown with no file print instead of the summary; with a file they write it. */
export function emit(fullReport: Report, config: Config, { args = {}, env, cwd, print, warn }: {
  args?: { json?: string | boolean; markdown?: string | boolean };
  env: Env;
  cwd: string;
  print: (s: string) => void;
  warn: (s: string) => void;
}): void {
  const report = forOutput(fullReport, config);
  const toStdout = [args.json === true && 'json', args.markdown === true && 'markdown'].filter(Boolean);
  if (toStdout.length > 1) warn('--json and --markdown both print to stdout; printing JSON only');
  if (args.json === true) print(formatJson(report, { env }).trimEnd());
  else if (args.markdown === true) print(formatMarkdown(report, { maxLines: config.maxLines, env }).trimEnd());
  else print(formatText(report, { maxLines: config.maxLines, env }));

  const files: [string, string | boolean | undefined, () => string][] = [
    ['--json', args.json, () => formatJson(report, { env })],
    ['--markdown', args.markdown, () => formatMarkdown(report, { maxLines: config.maxLines, env })],
  ];
  for (const [flag, value, render] of files) {
    if (typeof value !== 'string') continue;
    try {
      writeFile(path.resolve(cwd, value), render());
    } catch (err: unknown) {
      warn(`${flag}: could not write ${value}: ${errorMessage(err)}`);
    }
  }
  const { problems } = writeReports(fullReport, config, { env, cwd });
  for (const p of problems) warn(p);
}
