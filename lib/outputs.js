'use strict';

const { formatText } = require('./format');

/** Print what the CLI was asked for. */
function emit(report, config, { print }) {
  print(formatText(report, { maxLines: config.maxLines }));
}

module.exports = { emit };
