// Apply the floor once, after division. For example, 0.3 / 0.1 must pay 3 chips.
function convertedChips(amount, fromRate, toRate) {
  if (!Number.isSafeInteger(amount) || amount < 0 ||
      ![fromRate, toRate].every(rate => Number.isFinite(rate) && rate > 0)) return NaN;

  function decimalParts(rate) {
    const [coefficient, exponent = '0'] = String(rate).split('e');
    const [whole, fraction = ''] = coefficient.split('.');
    return [BigInt(whole + fraction), Number(exponent) - fraction.length];
  }
  const [from, fromExponent] = decimalParts(fromRate);
  const [to, toExponent] = decimalParts(toRate);
  const shift = fromExponent - toExponent;
  const numerator = BigInt(amount) * from * 10n ** BigInt(Math.max(shift, 0));
  const denominator = to * 10n ** BigInt(Math.max(-shift, 0));
  const chips = Number(numerator / denominator);
  return Number.isSafeInteger(chips) ? chips : NaN;
}

if (typeof module !== 'undefined') module.exports = { convertedChips };
