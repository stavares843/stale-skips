import { describe, it, test, expect } from 'vitest';

describe.skip('vitest suite, UTF-8 handling, waiting on PROJ-20', () => {
  it('a', () => {});
});

test.skipIf(process.platform === 'win32')('paths on windows, PROJ-21', () => {
  expect(true).toBe(true);
});

it.runIf(process.env.CI)('only in CI', () => {});

describe.skipIf(true)('always skipped', () => {});

test.fails = undefined;
