# stale-skips

[![npm](https://img.shields.io/npm/v/stale-skips)](https://www.npmjs.com/package/stale-skips)

Find skipped tests (`test.skip`, `it.skip`, `fixme`) in Playwright, Jest,
Vitest, Mocha or Cypress whose blocking Jira, Linear or GitHub issue is
already resolved.

![Terminal animation of stale-skips running](https://raw.githubusercontent.com/stavares843/stale-skips/main/docs/stale-skips.gif)

Tests get skipped or marked `fixme` "until PROJ-123 is fixed". PROJ-123 ships,
nobody turns the test back on, and the coverage is quietly lost. Skips with no
reason at all are worse: nothing will ever tell anyone to look at them again.

`stale-skips` reads every skipped, `fixme` and fail-marked test, finds the
issue it names, asks Jira, Linear or GitHub whether that issue is resolved,
and sorts the tests into five buckets:

| Bucket | Meaning | What to do |
|---|---|---|
| **STALE** | every issue the test names is resolved with a fix | turn the test back on |
| **RESOLVED_NOT_FIXED** | its issues are closed, at least one without a fix: Won't Do, Duplicate, Linear canceled, GitHub not planned or duplicate, a pull request closed without merging | decide: delete the test, rewrite it, or find the new blocker |
| **BLOCKED** | at least one of its issues is still open | nothing, the skip is fine |
| **UNTRACKED** | the skip names no issue | add one, or allow it |
| **UNKNOWN** | the issue could not be checked: not found, no access, or the lookup failed | look at the note |

It comes as two tools that share the providers and the output:

- a **Playwright reporter**, which sees skips exactly as Playwright does, at the
  end of a normal run or of a `--list` run that executes nothing;
- a **CLI** that reads test files without running them, so it also covers
  Jest, Vitest, Mocha and Cypress.

There is also a small GitHub Action wrapping the CLI.

## Install

```sh
npm install --save-dev stale-skips
```


Node 20 or later. `@playwright/test` 1.42 or later is an optional peer
dependency: the CLI does not need it. The package ships its own TypeScript
types for both `require` and `import`.

## Playwright reporter

Add it next to your usual reporter:

```js
// playwright.config.js
module.exports = defineConfig({
  reporter: [
    ['list'],
    ['stale-skips', { failOn: ['stale'] }],
  ],
});
```

Set the credentials for your tracker in the environment (see
[Providers](#providers)), and run your tests. At the end you get:

```
stale-skips: 6 marked tests, 5 issues checked (2 from cache)

  STALE               2
  RESOLVED_NOT_FIXED  1
  BLOCKED             1
  UNTRACKED           1
  UNKNOWN             1

STALE: the blocking issue is resolved, turn these back on
  tests/checkout.spec.ts:10  checkout › applies a discount code  [fixme]
      PROJ-1  Done (Fixed)  "Discount codes are rejected on Safari"
  tests/search.spec.ts:23  search › filters › by price  [skip]
      example/repo#7  closed (completed)  "Price filter flakes"

RESOLVED_NOT_FIXED: the issue was closed without a fix, needs a decision
  tests/checkout.spec.ts:16  checkout › pays with a saved card  [skip]
      PROJ-3  Done (Won't Do)  "Saved cards time out"

UNKNOWN: the issue could not be checked
  tests/login.spec.ts:30  login › remembers the user  [fail]
      PROJ-404  not found: Jira PROJ-404: HTTP 404: Issue does not exist or you do not have permission to see it.

UNTRACKED: no issue reference
  tests/login.spec.ts:26  login › with SSO  [fixme]
      no reason given

BLOCKED: the issue is still open, the skip is fine
  tests/cart.spec.ts:12  cart › shows the total  [skip]
      PROJ-2  In Progress  "Totals ignore tax"

stale-skips: failing the run: 2 stale skips: the blocking issue is resolved

stale-skips: reports written to stale-skips-report/stale-skips.json and stale-skips-report/stale-skips.md
```

With `failOn: ['stale']` the run's exit code is 1 because of the two stale
skips, even if every test passed. RESOLVED_NOT_FIXED is reported but does not
count for `failOn: ['stale']`; add `'resolved_not_fixed'` to fail on it too.
Without `failOn` it only reports.

### List mode

`npx playwright test --list` loads every test file and calls the reporter
without running a single test. It takes seconds, needs no browser and no
application to test against, and is the recommended way to run this check in
CI, as its own step:

```sh
npx playwright test --list --reporter=stale-skips
```

`--reporter` on the command line replaces the reporters of the config, so
this prints only the Playwright listing and the stale-skips summary. To pass
options, keep the reporter in the config instead and run `--list` on its own.
`failOn` works in list mode: the exit code is 1 when the condition is met.

What Playwright itself knows in list mode, tested on Playwright 1.65:

| Marker | Visible with `--list` |
|---|---|
| `test.skip('title', fn)`, `test.fixme(...)`, `test.fail(...)` | yes |
| `test.describe.skip(...)`, `test.describe.fixme(...)` | yes |
| `test.skip(true, 'reason')` or `test.skip(condition, 'reason')` directly in a `describe` or at file level | yes, when the condition is true while loading |
| `{ annotation: { type: 'issue', ... } }` and `{ tag: ... }` | yes |
| `test.skip()`, `test.fixme()`, `test.fail()` inside a test body or a hook | **no**: they run only when the test runs |
| `test.skip(({ browserName }) => ..., 'reason')` (a fixture condition) | **no**: evaluated in the worker |

So the reporter does not rely on Playwright alone. With `scanSources` (on by
default) it also reads each test file with the same scanner as the CLI and
adds the skips Playwright cannot see in list mode, marked `found by scan` and,
when they have a condition, `conditional`. They are reported the way a real
run reports them:

- a skip in a test body is reported at that test;
- a skip in a `describe` callback or a hook, with a fixture condition, is
  reported once for every test in that `describe` (or in the file, when it is
  at file level), not as one "every test" entry;
- a test that already carries a static `skip`, `fixme` or `fail` marker never
  runs its body, so a skip inside it is not counted a second time.

What still differs: a conditional skip found this way is reported whether or
not its condition would be true at run time, and for every project, while a
real run reports only the ones that actually fired. The tests a `describe`
covers are worked out from its lines in the file, which matches Playwright
except for tests that a helper function defined elsewhere adds to it.

In a real run every marker is visible, because the tests execute.

### Shards

In a sharded run each shard only knows its own tests, so each prints its own
summary and writes `stale-skips-shard-1-of-3.json` and `.md`, which do not
overwrite each other. `failOn` applies per shard. Two ways to get one report
for the whole suite:

- run list mode once, in a job of its own, without `--shard`;
- or merge blob reports and use this reporter there:
  `npx playwright merge-reports --reporter=stale-skips ./all-blob-reports`.

## CLI

```sh
npx stale-skips                                # every *.spec.*, *.test.*, *.cy.* and __tests__ file
npx stale-skips tests e2e                      # only these folders
npx stale-skips 'test/**/*.js'                 # a glob matches any JS or TS file (Mocha's test/ folders)
npx stale-skips --fail-on stale,untracked --allow-untracked 'tests/legacy/**'
npx stale-skips --json > stale-skips.json      # JSON on stdout
npx stale-skips --markdown=stale-skips.md      # write the markdown report to a file
```

It finds, in any of the usual runners:

- Playwright: `test.skip`, `test.fixme`, `test.fail`, `test.describe.skip`
  and `.fixme`, in all their forms (title and body, condition and reason, in
  a body or a hook), with the `{ tag, annotation }` details object;
- Jest and Vitest: `test.skip`, `it.skip`, `describe.skip`, `xit`, `xtest`,
  `xdescribe`, `test.failing`, `test.skip.each(...)`, `test.skipIf(...)`;
- Mocha: `it.skip`, `describe.skip`, `context.skip`, `xit`, `xspecify`,
  `this.skip()`;
- Cypress: the same as Mocha.

`test.todo` and `it.runIf` are not skips and are left out, as is a skip whose
condition is the literal `false`. Strings, template literals, regular
expressions and comments are tokenized, so `"test.skip("` in a string is not a
call. The scanner is not a full parser: see [Limits](#limits).

Exit codes: 0 when fine, 1 when a `--fail-on` condition is met, 2 for a usage
error. `npx stale-skips --help` lists every flag; they mirror the options
below.

## GitHub Action

```yaml
- uses: actions/checkout@v4
- uses: stavares843/stale-skips@v0
  with:
    paths: tests
    fail-on: stale
    jira-base-url: https://example.atlassian.net
    jira-email: ${{ secrets.JIRA_EMAIL }}
    jira-api-token: ${{ secrets.JIRA_API_TOKEN }}
```

It appends the markdown report to the job summary and sets `stale`,
`resolved_not_fixed`, `untracked`, `unknown` and `blocked` as step outputs.

The action runs the CLI with the runner's own `node`, which must be Node 20
or later. GitHub-hosted runners have it. On a self-hosted runner, add
`actions/setup-node@v4` with `node-version: 20` (or later) before this step;
without it the step stops with a message saying so. The action does not set
up Node itself, so it never changes the Node version your later steps use.
The repository holds TypeScript source, so on its first step the action
compiles itself with TypeScript 6.0.3 through `npx`, which needs access to the npm
registry. `github-token` defaults
to the workflow token, which is enough for issues in the same repository, and
`GITHUB_REPOSITORY` gives `see #123` its repository.

## Naming the issue

Any of these, in any combination:

```js
// 1. in the skip reason
test.fixme(true, 'blocked by PROJ-123');
test.skip(browserName === 'webkit', 'https://github.com/example/repo/issues/42');

// 2. in an annotation of type issue, jira, blocked-by, linear or github
test('checkout', { annotation: { type: 'blocked-by', description: 'PROJ-123' } }, async () => {
  test.skip();
});

// 3. in a tag
test('checkout', { tag: '@PROJ-123' }, async () => { /* ... */ });

// 4. in a comment in the skip call itself, or in the comment block directly
//    above it (read from the file)
// PROJ-123: the payment iframe never loads on webkit
test.skip(browserName === 'webkit');
```

Only those comments count: the ones between the call's name and the `{` that
opens its callback (or its closing parenthesis, plus a comment after it on the
same line, when it has no callback), and the comment block directly above it.
Comments inside a test or `describe` body are about the code there, such as
`// regression guard for PROJ-9`, and are never read as the blocker. A
comment never gives a bare `#123`; write `owner/repo#123` or the URL.

Annotations and tags on a `describe` apply to every test in it, as in
Playwright. For Jest, Mocha and Cypress, whose skips take no reason, the title
is read too: `it.skip('adds an item (PROJ-10)', ...)`. A title is read only
when nothing else names an issue (no reason, annotation, tag or comment),
because a title can also name the ticket the test covers rather than the one
blocking it.

Supported forms:

| Form | Example | Provider |
|---|---|---|
| Jira or Linear key | `PROJ-123` | Jira or Linear, see routing below |
| Jira URL | `https://example.atlassian.net/browse/PROJ-123` | Jira |
| Linear URL | `https://linear.app/example/issue/ENG-42/fix-login` | Linear |
| GitHub issue or pull request URL | `https://github.com/example/repo/issues/7` | GitHub |
| GitHub reference | `example/repo#7` | GitHub |
| Short GitHub reference | `see #7`, `fixes #7` or `GH-7` | GitHub, in `githubRepo` or `$GITHUB_REPOSITORY` |

**A bare `#7`** is a GitHub issue only when a word in front of it says so:
`issue #7`, `fixes #7`, `closes #7`, `blocked by #7`, `see #7` or `gh #7`
(and their plurals and past tenses). Without one, `step #1`, `shard #2` and
colours such as `#333` would all become issues. Passing `githubRepo`
explicitly turns bare numbers on everywhere; `$GITHUB_REPOSITORY` alone only
supplies the repository. `#0` and numbers with a leading zero (`#007`,
`#000000`) are never issues, and a comment never gives a bare number: write
`owner/repo#7` or the URL there.

Things that look like keys and are not are ignored: `ISO-8601`, `UTF-8`,
`UTF-16`, `SHA-256`, `MD-5`, `RFC-7231`, `CVE-2024-12345`, `ES-2015`,
`IEEE-754`, `HTTP-2`, `Q3-2025`, `COVID-19` and similar, dates such as
`2024-01-15`, lowercase words, and parts of longer tokens (`ABC-2024-01-15`,
`build/PROJ-9`). Browser, platform and test-kind names are ignored too, since
`WEBKIT-2` or `IOS-17` in a skip reason is a target, not a ticket: `IE`, `IOS`,
`E2E`, `K8S`, `WEBKIT`, `CHROME`, `FIREFOX`, `SAFARI`, `EDGE`, `ANDROID`,
`WIN`, `MACOS`, `ARM`, `X86`, `NODE`, `CSS`, `HTML`, `JS`, `TS`.

Some of those can be real project keys: a mobile team called `IOS` or
`ANDROID`, a browser team called `EDGE` or `CHROME`, a platform team called
`K8S`, or a `SOC` or `PCI` compliance project. Keys with a prefix on the built-in list are ignored unless the prefix
is listed in `projects`. The full list is `NOT_PROJECTS` in `src/lib/keys.ts`.

**Setting `projects` is strongly recommended.** `projects: ['PROJ', 'ENG']`
turns matching into an allow-list: only those prefixes are read, including
ones on the built-in list. It is the reliable fix for any false positive, and
it stops a stray `ABC-12` in prose from becoming an UNKNOWN lookup.
`ignorePrefixes` adds prefixes to the built-in list instead.

## Providers

Credentials come from the environment and nowhere else.

| Provider | Variables | Resolved when |
|---|---|---|
| Jira Cloud | `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN` (Basic auth) | the status category is `done`; not fixed when the resolution is in `notFixedResolutions` |
| Jira Server / Data Center | `JIRA_BASE_URL`, `JIRA_PAT` (Bearer) | the same |
| Linear | `LINEAR_API_KEY`; `LINEAR_API_URL` to override the endpoint | the state type is `completed`; `canceled` is not fixed |
| GitHub Issues | `GITHUB_TOKEN` (optional for public repositories); `GITHUB_API_URL` for GitHub Enterprise | the issue is `closed` as `completed`; `not_planned` and `duplicate` are not fixed |

- **Jira** needs an `https://` `JIRA_BASE_URL`. Credentials go with every
  request, so `http://` is accepted only for a server on the same machine
  (`localhost`, `127.0.0.1`, `[::1]`); any other `http://` URL leaves Jira
  not configured, and the summary says why.
- **Jira** uses REST API v2 by default (`jiraApiVersion: 3` for v3) and reads
  the status category, which is what Jira itself uses for the green "Done"
  lozenge, so a workflow whose last status is called "Shipped" or "Released"
  works without configuration. The resolution is shown next to the status,
  and a resolution in `notFixedResolutions` puts the test in
  RESOLVED_NOT_FIXED. The default list is `Won't Do`, `Won't Fix`,
  `Duplicate`, `Cannot Reproduce`, `Incomplete`, `Declined`, `Rejected` and
  `Obsolete`, compared without regard to case; setting the option replaces it.
- **Linear** reports `completed` and `canceled` as different resolutions; a
  canceled issue is RESOLVED_NOT_FIXED.
- **GitHub** reports the `state_reason`: an issue closed as `not_planned` or
  `duplicate` is RESOLVED_NOT_FIXED, because a test blocked by it needs a
  decision, not just a re-enable. A pull request (`.../pull/7`, or a number
  that turns out to be one) is done when it was merged, with resolution
  `merged`; one closed without merging is `closed-unmerged` and
  RESOLVED_NOT_FIXED. Without `GITHUB_TOKEN` the API allows 60 lookups an
  hour.
- **GitHub Enterprise.** On GitHub Enterprise Server, Actions sets
  `GITHUB_API_URL` and `GITHUB_SERVER_URL`, and both are used: issue URLs on
  that host are read, and `owner/repo#7` and `see #7` point at it. Every
  GitHub reference records its host. One on a different host than the API
  serves (a github.com link in an Enterprise repository, say) is not sent to
  the wrong API: it is reported as `other host` and the test is UNKNOWN.
  Links fall back to the reference's own host.
- `doneStatuses: ['Done', 'Released']` replaces the built-in notion with a
  list of status names, for every provider or per provider:
  `{ jira: ['Released'], linear: ['Merged'] }`.

**Routing a bare key.** `PROJ-123` could be Jira or Linear. A prefix listed in
`linearTeams` goes to Linear and one in `jiraProjects` to Jira; an annotation
of type `jira` or `linear` decides for its own keys, also when the same key
appears elsewhere without one; otherwise the key goes to Jira when
`JIRA_BASE_URL` is set, else to Linear when `LINEAR_API_KEY` is set. With
`JIRA_BASE_URL` set but no Jira credentials, keys still go to Jira and the
summary says which variables are missing, rather than being sent to Linear.

### Why credentials are never options

Playwright copies every reporter's options into the output of the other
reporters: the JSON reporter and blob reports keep the whole config. A token
passed as a reporter option ends up in files that get uploaded as CI
artifacts. So options whose names look like credentials (`token`, `apiKey`,
`password`, `email` and the like) are refused at startup with an error, and
the values of `JIRA_API_TOKEN`, `JIRA_PAT`, `LINEAR_API_KEY` and
`GITHUB_TOKEN`, Authorization headers, user info in URLs and well-known token
shapes are masked in every line printed and every file written.

## Options

The reporter takes these as its options; the CLI takes the same as flags.

| Option | Default | |
|---|---|---|
| `failOn` | `[]` | fail the run on any of `'stale'`, `'resolved_not_fixed'`, `'untracked'`, `'unknown'` |
| `allowUntracked` | none | a number of untracked skips to allow, or file globs whose untracked skips do not count |
| `failOnLookupError` | `false` | fail when any issue lookup did not return a status |
| `failOnBudget` | `false` | fail when the time budget ran out before every issue was checked |
| `projects` | all | accept only keys with these prefixes; strongly recommended |
| `ignorePrefixes` | none | more prefixes that are never keys |
| `linearTeams`, `jiraProjects` | none | route key prefixes to a provider |
| `githubRepo` | `$GITHUB_REPOSITORY` | the repository of a bare `#123`; set explicitly, it also reads `#123` without a context word |
| `doneStatuses` | per provider | status names that count as resolved |
| `notFixedResolutions` | `Won't Do`, `Duplicate` and others, see above | Jira resolutions that close an issue without a fix |
| `jiraApiVersion` | `2` | `2` or `3` |
| `annotationTypes` | `issue`, `jira`, `blocked-by`, `linear`, `github` | annotation types that name an issue |
| `timeout` | `10000` | milliseconds per request |
| `totalTimeout` | `30000` | milliseconds for all lookups together |
| `outputDir` | `'stale-skips-report'` | where the JSON and markdown go; `false` for none (the CLI's default) |
| `cacheFile` | `node_modules/.cache/stale-skips/issues.json` | where statuses are cached |
| `cacheTtl` | `900000` (15 minutes) | how long a status is reused; `0` turns the cache off |
| `stepSummary` | `true` | append the markdown to `$GITHUB_STEP_SUMMARY` when it is set |
| `includeTitles` | `true`, except in a public repository's step summary | show issue titles; `false` leaves them out of every output |
| `scanSources` | `true` | also read the test files (comments, and runtime skips in list mode) |
| `maxLines` | `50` | tests listed per bucket in the summary and the markdown |

Bad values throw when the reporter is created, so a typo stops the run before
any test runs. An unknown option name is a warning.

## Output

- **The summary** above, printed at the end of the run.
- **`stale-skips.json`**: every marked test with its bucket, file, line,
  marker, reason and issue ids, every issue with its status, resolution,
  title, URL, whether it came from the cache, and the error when the lookup
  failed, and `budget` with the issues the time budget left unchecked. The shape is in `src/lib/types.ts` (`Report`).
- **`stale-skips.md`**: the counts and a table per bucket, with links to the
  issues and blocked tests folded into a `<details>` block. It is written to
  read well as a pull request comment, and is appended to
  `$GITHUB_STEP_SUMMARY` automatically when that variable is set.

### Issue titles in public places

Issue titles come from your tracker and can say more than you want in
public: "Payments outage for a named customer", an unannounced feature. They
are shown by default, with one exception: in GitHub Actions, when the event
payload (`$GITHUB_EVENT_PATH`) says the repository is public
(`repository.private` is `false`), the step summary leaves them out, because
anyone can read it. Issue keys, statuses and links stay.

- `includeTitles: true` (`--include-titles`) shows titles everywhere, the
  public step summary included.
- `includeTitles: false` (`--no-titles`) leaves them out of everything: the
  printed summary, the JSON, the markdown and the step summary. Use it in a
  public repository that uploads the report files as artifacts, which anyone
  signed in can download.

## When the tracker is down

A lookup problem never fails the run unless you ask for it with
`failOnLookupError` (or `failOn: ['unknown']`). The affected tests are
UNKNOWN and the summary says why.

- **Each issue is looked up once per run**, however many tests name it.
  Each provider has its own four requests in flight and runs beside the
  others, so a slow Jira cannot hold up GitHub or Linear.
- **Cache.** Successful lookups are kept for `cacheTtl` in a file outside your
  source tree, keyed by site and issue, so rerunning locally does not ask
  again. Errors are never cached. The file holds what the tracker answered
  (status, category, state type, state reason, resolution and title), never
  whether that counts as done, so a change to `doneStatuses` or
  `notFixedResolutions` applies to cached issues at once. It never holds
  credentials. Without a `node_modules` folder the cache goes to the system
  temp folder, which other users share: the cache folder is created readable
  by you alone, the file is written through a new temporary file of its own,
  and a cache folder that is a link or belongs to another user is neither
  read nor written. Linear entries are also keyed by a hash of the API key,
  so two workspaces never share them.
- **Circuit breaker.** The first network error, timeout, 5xx or rate-limit
  answer from a provider stops all further calls to that provider for the
  run; they are reported as `not sent`. A provider that is down costs one
  timeout, not one per issue. A rate limit is any 429, a GitHub 403 with
  `x-ratelimit-remaining: 0`, a `retry-after` header or a "secondary rate
  limit" message, and a Linear answer whose error code is `RATELIMITED`. Any
  other 404 or 403 is about one issue and does not stop the others. Each
  provider has its own breaker.
- **Time budget.** `totalTimeout` caps all lookups together. Since the
  providers run side by side, each one gets the whole budget, not what a
  slower one left over. Anything left when it runs out is reported as
  `budget`, and the summary lists those issues in a `BUDGET:` line under the
  counts, because a stale skip can hide behind any of them. They are
  UNKNOWN; budget exhaustion fails the run only with `failOnBudget: true`
  (`--fail-on-budget`), whatever `failOn` says.

## Limits

- **The scanner is not a parser.** It tokenizes JavaScript and TypeScript and
  matches calls by name (`test`, `it`, `describe`, `context`, `specify`,
  `suite` and the `x` forms). A test function imported under another name
  (`const e2e = test.extend(...)`, then `e2e.skip(...)`) is not found by the
  scanner; the Playwright reporter in a real run still sees it. Dynamic titles
  are shown as written. In `.js`, `.jsx` and `.tsx` files a JSX element is
  read as one unit, so its text (an apostrophe, a lone backtick, the `/` of
  `</div>`) is never taken for code; `.ts` files are read without JSX, since
  `<T>x` is a type assertion there. A `<` that does not form a well-formed
  tag, or an element that never closes, is treated as a plain `<`. Very
  unusual syntax may still confuse it.
- **List mode and conditions.** A conditional skip that Playwright evaluates
  at run time is reported in list mode whatever its condition would be. It
  is marked `conditional`. See [List mode](#list-mode) for the rest.
- **Titles can mislead.** When nothing else names an issue, a key in the title
  is taken as the blocker. If your titles name the ticket a test covers, give
  the skip a reason, an annotation or a comment above it, which take
  precedence.
- **Bare `#123`** needs a context word (`see #123`) or an explicit
  `githubRepo`, and a repository: `githubRepo`, `$GITHUB_REPOSITORY`, or write
  `owner/repo#123`.
- **One status per issue.** A test blocked by several issues is STALE only
  when all are resolved. Whether a resolved issue has actually been deployed
  where your tests run is not something any tracker reports reliably; use
  `doneStatuses` if your workflow has a "Released" status that means it.
- **GitHub without a token** is limited to 60 requests an hour, and private
  repositories need a token.
- **Not covered:** GitLab, Azure DevOps, YouTrack and other trackers.

## How this compares

| Tool | What it does | What it does not |
|---|---|---|
| [pytest-jira](https://github.com/rhevm-qe-automation/pytest_jira) | Python: a `@pytest.mark.jira('PROJ-1')` marker gates the test on the issue at run time. While it is unresolved the test is skipped or xfailed; once resolved it runs normally | Python only. It needs Jira on every test run, and does not report skips that name no ticket or the markers left behind after the issue closed |
| [eslint-plugin-playwright](https://github.com/mskelton/eslint-plugin-playwright) `require-annotation-reason` | requires a reason on `.skip()` and `.fixme()` | never checks whether the ticket in that reason is still open |
| [todo-or-die](https://github.com/searls/todo_or_die) and its ports | make a TODO fail after a date | dates, not tickets: the deadline is a guess, the ticket status is a fact |
| Xray, Zephyr and Allure Jira integrations | push test results into Jira | never read an issue's status back to tell you a skip is stale |

`stale-skips` fills the gap between them for JavaScript test runners: it reads
the ticket behind each skip and tells you when the skip has outlived it.

## Contributing

The source is TypeScript in `src/`, compiled to `dist/` by `npm run build`.
`npm test` builds the package, compiles the tests in `tests/` against the
build, and runs them with `node --test`. The tests never contact a real
tracker: they use local mock servers.

`src/lib/mask.ts` and its table of cases in `tests/mask-table.test.ts` are
shared with playwright-jira-comments. Change both packages together.

## Related tools

- [playwright-jira-comments](https://github.com/stavares843/playwright-jira-comments): post Playwright results as one Jira comment per issue
- [layout-guards](https://github.com/stavares843/layout-guards): catch broken mobile and responsive layouts
- [inbox-otp](https://github.com/stavares843/inbox-otp): wait for the sign-in email and pull out the code or link
- [playwright-cross-tab](https://github.com/stavares843/playwright-cross-tab): act in one tab, check the other tabs update

## License

MIT. See [LICENSE](LICENSE).
