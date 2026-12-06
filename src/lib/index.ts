// The default export is the reporter, so reporter: [['stale-skips', options]] works;
// the building blocks hang off it for the CLI and for scripts.
import StaleSkipsReporter = require('./reporter');
import { analyze } from './analyze';
import { extractRefs } from './keys';
import { resolveOptions } from './options';
import { formatText, formatMarkdown, formatJson } from './format';
import { scanFiles, findFiles, scanSource } from './scan';
import { writeReports } from './outputs';
import { mask } from './mask';

Object.assign(StaleSkipsReporter, {
  default: StaleSkipsReporter,
  StaleSkipsReporter,
  analyze,
  extractRefs,
  resolveOptions,
  formatText,
  formatMarkdown,
  formatJson,
  writeReports,
  scanFiles,
  findFiles,
  scanSource,
  mask,
});

export = StaleSkipsReporter;
