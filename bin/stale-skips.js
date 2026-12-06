#!/usr/bin/env node
'use strict';

const { resolveOptions, FAIL_ON } = require('../lib/options');
const { findFiles, scanFiles } = require('../lib/scan');
const { analyze } = require('../lib/analyze');
const { mask } = require('../lib/mask');
const outputs = require('../lib/outputs');

const HELP = `Usage: stale-skips [paths or globs...] [options]

Find skipped, fixme and fail-marked tests by reading the test files, look up
the issue each one names, and report which skips are stale. Works on
Playwright, Jest, Vitest, Mocha and Cypress files. Nothing is executed.

A folder is searched for *.spec.*, *.test.*, *.cy.* and __tests__ files.
A glob ('test/**/*.js') matches any JavaScript or TypeScript file.
With no paths, the current folder is searched.

Options:
  --fail-on <list>           exit 1 on any of: ${FAIL_ON.join(', ')} (comma separated)
  --allow-untracked <n|glob> untracked skips to allow: a count, or a file glob (repeatable)
  --fail-on-lookup-error     exit 1 when an issue could not be looked up
  --fail-on-budget           exit 1 when the total time budget left issues unchecked
  --json[=file]              print the JSON report, or write it to file
  --markdown[=file]          print the markdown report, or write it to file
  --output-dir <dir>         also write stale-skips.json and stale-skips.md there
  --no-step-summary          do not append to $GITHUB_STEP_SUMMARY
  --include-titles           show issue titles everywhere, also in a public repository's step summary
  --no-titles                never show issue titles
  --projects <list>          accept only keys with these prefixes, such as PROJ,ENG
  --ignore-prefixes <list>   more prefixes that are never issue keys
  --linear-teams <list>      key prefixes that are Linear teams
  --jira-projects <list>     key prefixes that are Jira projects
  --github-repo <owner/repo> the repository for a bare #123 (default $GITHUB_REPOSITORY)
  --done-statuses <list>     status names that count as resolved, replacing the defaults
  --not-fixed-resolutions <list>
                             Jira resolutions that close an issue without a fix
  --jira-api-version <2|3>   Jira REST API version (default 2)
  --timeout <ms>             per request (default 10000)
  --total-timeout <ms>       for all lookups together (default 30000)
  --cache-ttl <ms>           how long a looked-up status is reused (default 900000)
  --cache-file <file>        where the cache is kept
  --no-cache                 do not read or write the cache
  --max-lines <n>            tests listed per section in the summary (default 50)
  -h, --help                 show this help
  -v, --version              show the version

Credentials are read from the environment only:
  JIRA_BASE_URL with JIRA_EMAIL and JIRA_API_TOKEN, or JIRA_PAT
  LINEAR_API_KEY
  GITHUB_TOKEN (optional for public repositories)

Exit codes: 0 fine, 1 a --fail-on condition was met, 2 a usage error.`;

const LIST_FLAGS = {
  '--projects': 'projects',
  '--ignore-prefixes': 'ignorePrefixes',
  '--linear-teams': 'linearTeams',
  '--jira-projects': 'jiraProjects',
  '--done-statuses': 'doneStatuses',
  '--not-fixed-resolutions': 'notFixedResolutions',
};
const NUMBER_FLAGS = {
  '--timeout': 'timeout',
  '--total-timeout': 'totalTimeout',
  '--cache-ttl': 'cacheTtl',
  '--max-lines': 'maxLines',
  '--jira-api-version': 'jiraApiVersion',
};
const STRING_FLAGS = { '--github-repo': 'githubRepo', '--output-dir': 'outputDir', '--cache-file': 'cacheFile' };

class UsageError extends Error {}

function splitList(v) {
  return v.split(',').map((s) => s.trim()).filter(Boolean);
}

function parseArgs(argv) {
  // The CLI writes files only when asked to.
  const options = { outputDir: false };
  const out = { paths: [], options, json: undefined, markdown: undefined, help: false, version: false };
  const allow = [];
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let value;
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    if (eq !== -1) {
      value = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    const next = () => {
      if (value !== undefined) return value;
      if (i + 1 >= argv.length) throw new UsageError(`${arg} needs a value`);
      i++;
      return argv[i];
    };
    if (arg === '-h' || arg === '--help') out.help = true;
    else if (arg === '-v' || arg === '--version') out.version = true;
    else if (arg === '--json') out.json = value === undefined || value === '' ? true : value;
    else if (arg === '--markdown') out.markdown = value === undefined || value === '' ? true : value;
    else if (arg === '--fail-on') options.failOn = [...(options.failOn || []), ...splitList(next())];
    else if (arg === '--allow-untracked') allow.push(next());
    else if (arg === '--fail-on-lookup-error') options.failOnLookupError = true;
    else if (arg === '--fail-on-budget') options.failOnBudget = true;
    else if (arg === '--no-step-summary') options.stepSummary = false;
    else if (arg === '--include-titles') options.includeTitles = true;
    else if (arg === '--no-titles') options.includeTitles = false;
    else if (arg === '--no-cache') options.cacheTtl = 0;
    else if (LIST_FLAGS[arg]) options[LIST_FLAGS[arg]] = splitList(next());
    else if (NUMBER_FLAGS[arg]) {
      const v = next();
      if (!/^\d+$/.test(v)) throw new UsageError(`${arg} needs a whole number, got ${JSON.stringify(v)}`);
      options[NUMBER_FLAGS[arg]] = Number(v);
    } else if (STRING_FLAGS[arg]) options[STRING_FLAGS[arg]] = next();
    else if (arg.startsWith('-') && arg !== '-') throw new UsageError(`unknown option ${arg}`);
    else out.paths.push(arg);
  }
  if (allow.length) {
    const counts = allow.filter((a) => /^\d+$/.test(a));
    if (counts.length && counts.length !== allow.length) throw new UsageError('--allow-untracked takes either one count or globs, not both');
    if (counts.length > 1) throw new UsageError('--allow-untracked takes one count');
    options.allowUntracked = counts.length ? Number(counts[0]) : allow;
  }
  return out;
}

/**
 * Run the CLI. Returns the exit code. env, cwd and the streams can be
 * replaced, which is how the tests run it.
 */
async function main(argv, { env = process.env, cwd = process.cwd(), stdout = process.stdout, stderr = process.stderr } = {}) {
  const print = (s) => stdout.write(`${mask(s, env)}\n`);
  const fail = (message, usage) => {
    stderr.write(`stale-skips: ${mask(message, env)}\n${usage ? 'Run stale-skips --help for usage.\n' : ''}`);
    return 2;
  };
  let args;
  let config;
  try {
    args = parseArgs(argv);
    if (args.help) {
      print(HELP);
      return 0;
    }
    if (args.version) {
      print(require('../package.json').version);
      return 0;
    }
    config = resolveOptions({ ...args.options, cwd }, env);
  } catch (err) {
    return fail(err.message, err instanceof UsageError);
  }

  let files;
  try {
    files = findFiles(args.paths, cwd);
  } catch (err) {
    return fail(err.message, false);
  }
  const entries = scanFiles(files, config, cwd);
  const report = await analyze(entries, config, { env, mode: 'scan' });
  report.files = files.length;
  outputs.emit(report, config, { args, env, cwd, print, warn: (m) => stderr.write(`stale-skips: ${mask(m, env)}\n`) });
  return report.failures.length ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, (err) => {
    process.stderr.write(`stale-skips: ${mask(err && err.stack ? err.stack : String(err))}\n`);
    process.exitCode = 2;
  });
}

module.exports = { main, parseArgs, HELP };
