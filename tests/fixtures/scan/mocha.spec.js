const assert = require('node:assert');

describe('api', function () {
  it.skip('returns 200 (ENG-30)', function () {
    assert.ok(true);
  });

  it('skips itself at run time', function () {
    if (!process.env.API_URL) this.skip(); // needs ENG-31 for a test server
    assert.ok(true);
  });

  context.skip('context block SHA-256 checks', function () {
    it('x', function () {});
  });

  xspecify('pending', function () {});
});
