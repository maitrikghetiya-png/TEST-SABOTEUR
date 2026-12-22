/**
 * Pure business-rule helpers used as the demo target for Test Saboteur.
 */

export function applyDiscount(price, discount) {
  if (typeof price !== 'number' || typeof discount !== 'number') {
    throw new TypeError('price and discount must be numbers');
  }
  if (price < 0 || discount < 0) {
    throw new RangeError('price and discount must be non-negative');
  }

  const finalPrice = price - discount;
  return finalPrice < 0 ? 0 : finalPrice;
}

export function calculateOrderTotal(subtotal, shipping, isMember) {
  if (typeof subtotal !== 'number' || typeof shipping !== 'number') {
    throw new TypeError('subtotal and shipping must be numbers');
  }
  if (subtotal < 0 || shipping < 0) {
    throw new RangeError('subtotal and shipping must be non-negative');
  }

  const freeShipping = isMember || subtotal >= 100;
  return freeShipping ? subtotal : subtotal + shipping;
}

export function isEligibleForOffer(age, isActive) {
  if (typeof age !== 'number' || typeof isActive !== 'boolean') {
    throw new TypeError('age must be a number and isActive must be a boolean');
  }

  return age > 18 && isActive;
}

export function clampScore(score, min, max) {
  if (typeof score !== 'number' || typeof min !== 'number' || typeof max !== 'number') {
    throw new TypeError('score, min, and max must be numbers');
  }
  if (min > max) {
    throw new RangeError('min must not be greater than max');
  }

  if (score < min) {
    return min;
  }
  if (score > max) {
    return max;
  }
  return score;
}
