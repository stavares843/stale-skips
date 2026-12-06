describe('cart', () => {
  it.skip('adds an item (PROJ-10)', () => {
    expect(1).toBe(1);
  });

  // TODO: re-enable when https://github.com/example/repo/issues/77 ships
  test.skip('removes an item', () => {});

  xit('old behaviour', () => {});

  test.failing('known failing ENG-3', () => {
    throw new Error('x');
  });

  it.todo('write this later PROJ-96');
});

xdescribe('legacy', () => {
  it('a', () => {});
});

test.skip.each([[1], [2]])('table %i blocked by PROJ-11', (n) => {});
