const r4 = (n: number) => Math.round((n + Number.EPSILON) * 1e4) / 1e4;
const r8 = (n: number) => Math.round((n + Number.EPSILON) * 1e8) / 1e8;

/**
 * Shares ONE product's missing quantity between several people, in proportion to their weights (equal weights = an even split).
 * A whole quantity is shared in whole units (5 bottles between 2 people = 3 + 2, never 2.5 + 2.5); the person who gets the extra unit rotates
 * with `rotate` (use the line number) so the first person does not always carry the extras. A fractional quantity is shared by exact proportion.
 * The parts always add up to `qty`, so the stock taken out is exactly what was missing.
 */
export function splitQty(qty: number, weights: number[], rotate = 0): number[] {
  const n = weights.length;
  if (n === 0) return [];
  const total = weights.reduce((a, b) => a + b, 0);
  if (!(total > 0) || weights.some((w) => !Number.isFinite(w) || w <= 0)) throw new Error("Weights must be positive.");
  if (Math.abs(qty - Math.round(qty)) < 1e-8) {
    const units = Math.round(qty);
    const exact = weights.map((w) => (units * w) / total);
    const base = exact.map((x) => Math.floor(x + 1e-9));
    let left = units - base.reduce((a, b) => a + b, 0);
    const order = exact.map((x, i) => ({ i, frac: x - Math.floor(x + 1e-9) }))
      .sort((p, q) => q.frac - p.frac || (((p.i - rotate) % n) + n) % n - (((q.i - rotate) % n) + n) % n);
    for (const o of order) { if (left <= 0) break; base[o.i] += 1; left -= 1; }
    return base;
  }
  const taker = weights.indexOf(Math.max(...weights)); // the largest share takes the rounding rest
  const out = weights.map((w) => r4((qty * w) / total));
  const others = out.reduce((a, b, i) => (i === taker ? a : a + b), 0);
  out[taker] = r8(qty - others);
  return out;
}

/** qtys[line] shared over the people: result[line][person]. */
export function splitShortage(qtys: number[], weights: number[]): number[][] {
  return qtys.map((q, li) => splitQty(q, weights, li));
}
