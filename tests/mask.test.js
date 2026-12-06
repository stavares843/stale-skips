'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mask } = require('../lib/mask');
const { LookupError } = require('../lib/http');

test('masks every credential variable, and the Basic form of the Jira token', () => {
  const env = {
    JIRA_EMAIL: 'qa@example.com',
    JIRA_API_TOKEN: 'jira-secret-1',
    JIRA_PAT: 'pat-secret-2',
    LINEAR_API_KEY: 'linear-secret-3',
    GITHUB_TOKEN: 'gh-secret-4',
  };
  const basic = Buffer.from('qa@example.com:jira-secret-1').toString('base64');
  const out = mask(`a jira-secret-1 b pat-secret-2 c linear-secret-3 d gh-secret-4 e ${basic}`, env);
  assert.equal(out, 'a *** b *** c *** d *** e ***');
});

test('masks Authorization values, URL user info and known token shapes', () => {
  const env = {};
  assert.equal(mask('Authorization: Bearer abcdefgh12345', env), 'Authorization: Bearer ***');
  assert.equal(mask('Basic cWFAZXhhbXBsZS5jb206eA==', env), 'Basic ***');
  assert.equal(mask('https://user:pw@example.atlassian.net/x', env), 'https://***@example.atlassian.net/x');
  assert.equal(mask(`token ghp_${'a'.repeat(36)} and github_pat_${'b'.repeat(40)}`, env), 'token *** and ***');
  assert.equal(mask(`lin_api_${'c'.repeat(40)} ATATT${'d'.repeat(30)}`, env), '*** ***');
});

test('leaves ordinary text alone, and ignores very short values', () => {
  assert.equal(mask('PROJ-123 is Done', { JIRA_PAT: 'abc' }), 'PROJ-123 is Done');
});

test('LookupError messages are masked', () => {
  process.env.GITHUB_TOKEN = 'very-secret-value';
  try {
    assert.equal(new LookupError('http', 'failed with very-secret-value').message, 'failed with ***');
  } finally {
    delete process.env.GITHUB_TOKEN;
  }
});
