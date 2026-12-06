'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { formatText, formatMarkdown, formatJson } = require('./format');

/** File names for a report; a shard gets its own, so shards do not overwrite each other. */
function fileNames(report) {
  const suffix = report.shard ? `-shard-${report.shard.current}-of-${report.shard.total}` : '';
  return { json: `stale-skips${suffix}.json`, markdown: `stale-skips${suffix}.md` };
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
  const markdown = formatMarkdown(report, { maxLines: config.maxLines });
  if (config.outputDir) {
    const dir = path.resolve(cwd, config.outputDir);
    const names = fileNames(report);
    for (const [name, text] of [[names.json, formatJson(report)], [names.markdown, markdown]]) {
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
    try {
      fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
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
function emit(report, config, { args = {}, env, cwd, print, warn }) {
  const toStdout = [args.json === true && 'json', args.markdown === true && 'markdown'].filter(Boolean);
  if (toStdout.length > 1) warn('--json and --markdown both print to stdout; printing JSON only');
  if (args.json === true) print(formatJson(report).trimEnd());
  else if (args.markdown === true) print(formatMarkdown(report, { maxLines: config.maxLines }).trimEnd());
  else print(formatText(report, { maxLines: config.maxLines }));

  for (const [flag, value, render] of [
    ['--json', args.json, () => formatJson(report)],
    ['--markdown', args.markdown, () => formatMarkdown(report, { maxLines: config.maxLines })],
  ]) {
    if (typeof value !== 'string') continue;
    try {
      writeFile(path.resolve(cwd, value), render());
    } catch (err) {
      warn(`${flag}: could not write ${value}: ${err.message}`);
    }
  }
  const { problems } = writeReports(report, config, { env, cwd });
  for (const p of problems) warn(p);
}

module.exports = { emit, writeReports, fileNames };
