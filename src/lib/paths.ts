import path = require('node:path');

/** file relative to root with forward slashes, or as given when it is outside root. */
export function displayPath(root: string | undefined, file: string | undefined): string {
  if (!file) return '';
  const rel = root ? path.relative(root, file) : file;
  return (rel && !rel.startsWith('..') ? rel : file).split(path.sep).join('/');
}
