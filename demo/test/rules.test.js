import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyDiscount,
  calculateOrderTotal,
  isEligibleForOffer,
  clampScore,
} from '../src/rules.js';

describe('demo rules (deliberately incomplete test suite)', () => {
  it('applies a normal discount', () => {
    assert.equal(applyDiscount(100, 20), 80);
  });

  it('floors discounted price at zero when discount exceeds price', () => {
    assert.equal(applyDiscount(10, 25), 0);
  });

  it('adds shipping for a non-member below the free-shipping threshold', () => {
    assert.equal(calculateOrderTotal(50, 10, false), 60);
  });

  it('waives shipping for a non-member well above the threshold', () => {
    assert.equal(calculateOrderTotal(120, 10, false), 120);
  });

  it('approves an active adult for the offer', () => {
    assert.equal(isEligibleForOffer(25, true), true);
  });

  it('rejects an underage user for the offer', () => {
    assert.equal(isEligibleForOffer(15, true), false);
  });

  it('returns the score when it is safely inside the range', () => {
    assert.equal(clampScore(50, 0, 100), 50);
  });
});
