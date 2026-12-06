describe('checkout', () => {
  it.skip('pays with a card, see https://linear.app/example/issue/ENG-40/card-flow', () => {
    cy.visit('/');
  });

  it('applies a coupon', () => {
    cy.get('.coupon').type('SAVE10');
  });

  /*
   * Disabled until PROJ-41 is fixed.
   */
  it.skip('refunds', () => {});
});
