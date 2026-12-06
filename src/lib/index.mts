// ESM entry. The package is CommonJS; this re-exports it.
import StaleSkipsReporter from './index.js';

export default StaleSkipsReporter;
export const {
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
} = StaleSkipsReporter;
export { StaleSkipsReporter };
