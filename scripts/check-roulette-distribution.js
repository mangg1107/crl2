const { settleRoulette } = require('../lib/dealer-rules');

const trials = 100000;
const counts = Array(38).fill(0);
for (let i = 0; i < trials; i++) {
  const { result } = settleRoulette(1, [0]);
  counts[result === '00' ? 37 : result]++;
}

const expected = trials / counts.length;
const chiSquare = counts.reduce((sum, n) => sum + (n - expected) ** 2 / expected, 0);
// Upper 1% critical value with 37 degrees of freedom.
console.log({ trials, zero: counts[0], doubleZero: counts[37], min: Math.min(...counts), max: Math.max(...counts), chiSquare });
if (!Number.isFinite(chiSquare) || chiSquare > 59.893) {
  console.error('룰렛 번호 분포 이상 징후. 난수 생성 및 정산 규칙을 확인하세요.');
  process.exitCode = 1;
}
