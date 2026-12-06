'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { formatText, formatMarkdown, formatJson, withoutTitles } = require('./format');

/** File names for a report; a shard gets its own, so shards do not overwrite each other. */
function fileNames(report) {
  const suffix = report.shard ? `-shard-${report.shard.current}-of-${report.shard.total}` : '';
  return { json: `stale-skips${suffix}.json`, markdown: `stale-skips${suffix}.md` };
}

/**
 * True when the GitHub event payload says the repository is public. Its step
 * summaries can be read by anyone, so issue titles are left out of them
 * unless includeTitles is set explicitly.
 */
function isPublicRepository(env) {
  if (!env.GITHUB_EVENT_PATH) return false;
  try {
    const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    return Boolean(event && event.repository && event.repository.private === false);
  } catch {
    return false;
  }
}

/** The report as it may be shown: without issue titles when includeTitles is false. */
function forOutput(report, config) {
  return config.includeTitles === false ? withoutTitles(report) : report;
}

function writeFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/**
 * Write the JSON and markdown reports to outputDir (unless it is false), and
 * append the markdown to $GITHUB_STEP_SUMMARY when that is set and
 * stepSummary is not turned off. Returns { written, problems }; a problem
 * writing a file never throws.
 */
function writeReports(report, config, { env = process.env, cwd = config.cwd || process.cwd() } = {}) {
  const written = [];
  const problems = [];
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
      } catch (err) {
        problems.push(`could not write ${file}: ${err.message}`);
      }
    }
  }
  if (config.stepSummary && env.GITHUB_STEP_SUMMARY) {
    const hide = config.includeTitles === undefined && isPublicRepository(env);
    const summary = hide ? formatMarkdown(withoutTitles(report), { maxLines: config.maxLines, env }) : markdown;
    try {
      fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
      written.push(env.GITHUB_STEP_SUMMARY);
    } catch (err) {
      problems.push(`could not append to GITHUB_STEP_SUMMARY: ${err.message}`);
    }
  }
  return { written, problems };
}

/**
 * The CLI's output. --json and --markdown with no file print that format
 * instead of the text summary; with a file they write it there. outputDir
 * and the step summary work as in the reporter.
 */
function emit(fullReport, config, { args = {}, env, cwd, print, warn }) {
  const report = forOutput(fullReport, config);
  const toStdout = [args.json === true && 'json', args.markdown === true && 'markdown'].filter(Boolean);
  if (toStdout.length > 1) warn('--json and --markdown both print to stdout; printing JSON only');
  if (args.json === true) print(formatJson(report, { env }).trimEnd());
  else if (args.markdown === true) print(formatMarkdown(report, { maxLines: config.maxLines, env }).trimEnd());
  else print(formatText(report, { maxLines: config.maxLines, env }));

  for (const [flag, value, render] of [
    ['--json', args.json, () => formatJson(report, { env })],
    ['--markdown', args.markdown, () => formatMarkdown(report, { maxLines: config.maxLines, env })],
  ]) {
    if (typeof value !== 'string') continue;
    try {
      writeFile(path.resolve(cwd, value), render());
    } catch (err) {
      warn(`${flag}: could not write ${value}: ${err.message}`);
    }
  }
  const { problems } = writeReports(fullReport, config, { env, cwd });
  for (const p of problems) warn(p);
}

module.exports = { emit, writeReports, fileNames, forOutput, isPublicRepository };
