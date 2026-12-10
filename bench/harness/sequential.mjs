// Statistics of the evidence run (bench/reports/evidence-plan.md): exact McNemar, the conditional exact interval, the paired
// Newcombe score interval, and a Pocock constant for equally spaced looks. Pure functions, no dependencies.

/** Standard normal CDF (Abramowitz and Stegun 7.1.26 through erf, absolute error below 1.5e-7). */
export function normCdf(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/** Inverse standard normal CDF (Acklam's rational approximation, relative error about 1e-9). */
export function normInv(p) {
  if (!(p > 0 && p < 1)) throw new RangeError("p must be in (0, 1)");
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  const tail = (q) => (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  if (p < lo) return tail(Math.sqrt(-2 * Math.log(p)));
  if (p > 1 - lo) return -tail(Math.sqrt(-2 * Math.log(1 - p)));
  const q = p - 0.5, r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

// ---------------------------------------------------------------------------------------------- exact binomial

/** P(X >= k) for X ~ Binomial(n, p), by direct summation in log space. */
export function binomUpper(k, n, p) {
  if (k <= 0) return 1;
  if (k > n) return 0;
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  const lg = [0];
  for (let i = 1; i <= n; i++) lg.push(lg[i - 1] + Math.log(i));
  let s = 0;
  for (let i = k; i <= n; i++) s += Math.exp(lg[n] - lg[i] - lg[n - i] + i * Math.log(p) + (n - i) * Math.log(1 - p));
  return Math.min(1, s);
}

/**
 * Exact one-sided McNemar p-value: `b` pairs where only the first arm succeeded, `c` pairs where only the second did.
 * Under no difference b is Binomial(b + c, 1/2); the test rejects for a large b.
 */
export const mcnemarOneSided = (b, c) => (b + c === 0 ? 1 : binomUpper(b, b + c, 0.5));

/** Clopper-Pearson bounds for k of n at tail probability `alpha` on each side; the bound of an empty side is 0 or 1. */
export function clopperPearson(k, n, alpha) {
  const solve = (f) => { let lo = 0, hi = 1; for (let i = 0; i < 80; i++) { const mid = (lo + hi) / 2; if (f(mid)) hi = mid; else lo = mid; } return (lo + hi) / 2; };
  // lower: the p at which P(X >= k) = alpha; upper: the p at which P(X <= k) = alpha, that is P(X >= k + 1) = 1 - alpha.
  const lower = k <= 0 ? 0 : solve((p) => binomUpper(k, n, p) >= alpha);
  const upper = k >= n ? 1 : solve((p) => binomUpper(k + 1, n, p) >= 1 - alpha);
  return { lower, upper };
}

/**
 * Conditional exact interval for the paired difference of two success rates. Given the m = b + c discordant pairs, b is
 * Binomial(m, pi) and the difference is (2 pi - 1) m / n. The interval maps the Clopper-Pearson bounds of pi through that
 * line. It excludes zero exactly when the exact McNemar test rejects at the same tail probability. `alpha` is per side.
 */
export function conditionalExactInterval(b, c, n, alpha) {
  const m = b + c;
  if (m === 0) return { lo: 0, hi: 0, estimate: 0 };
  const cp = clopperPearson(b, m, alpha);
  const map = (pi) => ((2 * pi - 1) * m) / n;
  return { lo: map(cp.lower), hi: map(cp.upper), estimate: (b - c) / n };
}

// ---------------------------------------------------------------------------------------------- Tango score interval

/**
 * Tango's (1998) score statistic for H0: delta = delta0, where delta is the first arm's success rate minus the second's
 * in n pairs, `b` pairs succeeded only in the first arm and `c` only in the second. It stays defined when every pair is
 * concordant, which the Wald and Newcombe forms do not handle well.
 */
export function tangoZ(b, c, n, delta0) {
  const A = 2 * n, B = -b - c + (2 * n - b + c) * delta0, C = -c * delta0 * (1 - delta0);
  const q = (Math.sqrt(B * B - 4 * A * C) - B) / (2 * A);
  const v = n * (2 * q + delta0 * (1 - delta0));
  const num = b - c - n * delta0;
  return v <= 0 ? (num > 0 ? Infinity : num < 0 ? -Infinity : 0) : num / Math.sqrt(v);
}

/**
 * Tango score interval for the paired difference. `z` is the normal quantile of each side: 1.645 gives a one-sided 95%
 * bound at each end. The limits are the deltas where the score statistic equals +z (lower) and -z (upper).
 */
export function tangoInterval(b, c, n, z) {
  if (n === 0) return { lo: NaN, hi: NaN, estimate: NaN };
  const find = (target) => { let lo = -0.9999, hi = 0.9999; for (let i = 0; i < 70; i++) { const mid = (lo + hi) / 2; if (tangoZ(b, c, n, mid) > target) lo = mid; else hi = mid; } return (lo + hi) / 2; };
  return { lo: find(z), hi: find(-z), estimate: (b - c) / n };
}

// ---------------------------------------------------------------------------------------------- Pocock

/**
 * The probability that none of `looks` equally spaced standardised statistics crosses +-c under no effect (the Armitage,
 * McPherson and Rowe recursion on a grid). Look k has the sum S_k of k independent N(0,1) increments; Z_k = S_k / sqrt(k).
 */
export function noCrossProbability(c, looks, step = 0.02) {
  const phi = (x) => Math.exp(-(x * x) / 2) / Math.sqrt(2 * Math.PI);
  const grid = (k) => { const lim = c * Math.sqrt(k), nPts = Math.floor(lim / step); return Array.from({ length: 2 * nPts + 1 }, (_, i) => (i - nPts) * step); };
  let xs = grid(1), g = xs.map(phi);
  for (let k = 2; k <= looks; k++) {
    const next = grid(k);
    g = next.map((y) => { let s = 0; for (let i = 0; i < xs.length; i++) s += g[i] * phi(y - xs[i]); return s * step; });
    xs = next;
  }
  return g.reduce((s, v) => s + v, 0) * step;
}

/** The Pocock constant c: P(max over looks |Z_k| >= c) = `alphaTwoSided`. The nominal two-sided level of each look is 2 (1 - Phi(c)). */
export function pocockConstant(looks, alphaTwoSided) {
  let lo = 1, hi = 5;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (1 - noCrossProbability(mid, looks) > alphaTwoSided) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/** One-sided nominal level of each look for an overall one-sided level `alphaOneSided` (the overall two-sided level is twice that). */
export function pocockNominalOneSided(looks, alphaOneSided) {
  return 1 - normCdf(pocockConstant(looks, 2 * alphaOneSided));
}
