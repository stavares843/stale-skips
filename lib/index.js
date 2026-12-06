'use strict';

// The default export is the Playwright reporter, so that
// reporter: [['stale-skips', options]] works. The building blocks are
// attached to it for the CLI and for anyone who wants to script a check.
const StaleSkipsReporter = require('./reporter');
const { analyze } = require('./analyze');
const { extractRefs } = require('./keys');
const { resolveOptions } = require('./options');
const { formatText, formatMarkdown, formatJson } = require('./format');
const { scanFiles, findFiles, scanSource } = require('./scan');
const { writeReports } = require('./outputs');
const { mask } = require('./mask');

module.exports = StaleSkipsReporter;
module.exports.default = StaleSkipsReporter;
module.exports.StaleSkipsReporter = StaleSkipsReporter;
module.exports.analyze = analyze;
module.exports.extractRefs = extractRefs;
module.exports.resolveOptions = resolveOptions;
module.exports.formatText = formatText;
module.exports.formatMarkdown = formatMarkdown;
module.exports.formatJson = formatJson;
module.exports.writeReports = writeReports;
module.exports.scanFiles = scanFiles;
module.exports.findFiles = findFiles;
module.exports.scanSource = scanSource;
module.exports.mask = mask;
