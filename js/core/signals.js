// Trade grading for Kalshi 15-minute BTC (shared by the backtest study and the live site).
// A signal is only considered when Kalshi prices our side UNDER 85¢.
//   edge  = our model's probability − Kalshi's price − Kalshi's taker fee
//   conf  = how many of 6 confluences agree with the side: price vs target, 5m flow, 15m flow, 5m momentum, acceleration,
//           key levels (15m/1h/4h support vs resistance near price, higher timeframes weigh more)
// Grade points: edge 6–8¢ = 1, 8–10¢ = 2, 10–15¢ = 3, 15–25¢ = 4; confluences 4–6 = +2, 3 = +1, 2 = 0, 0–1 = −1
// (tested against stricter cutoffs: those looked better on older windows but fell apart on newer ones).
// Edges above 25¢ are treated as suspect (the model is more likely wrong than Kalshi that far off).
import { kalshiFee } from './kalshi-model.js';

export const MAX_PRICE = 0.85, MIN_PRICE = 0.03, FIRST_MIN = 1, LAST_MIN = 13;
export const TIERS = ['A+', 'A', 'A-', 'B+', 'B', 'B-'];
const tierOf = (s) => (s >= 6 ? 'A+' : s === 5 ? 'A' : s === 4 ? 'A-' : s === 3 ? 'B+' : s === 2 ? 'B' : s === 1 ? 'B-' : null);

// x: { p (model P(above)), yesBid, yesAsk, z (sign = price vs target), f5, f15, m5, ac, zn (support − resistance nearby), e (minutes elapsed) }
export function gradeSide(x, up) {
  if (x.e < FIRST_MIN || x.e > LAST_MIN || x.yesBid == null || x.yesAsk == null) return null;
  const cost = up ? x.yesAsk : 1 - x.yesBid;
  if (!(cost > MIN_PRICE && cost < MAX_PRICE)) return null;
  const prob = up ? x.p : 1 - x.p, fee = kalshiFee(cost), edge = prob - cost - fee;
  if (edge < 0.06 || edge > 0.25) return null;
  const side = up ? 1 : -1;
  const checks = { 'Price vs target': Math.sign(x.z) === side, '5m order flow': Math.sign(x.f5) === side, '15m order flow': Math.sign(x.f15) === side, '5m momentum': Math.sign(x.m5) === side, Acceleration: Math.sign(x.ac) === side, 'Key levels': Math.sign(x.zn || 0) === side };
  const conf = Object.values(checks).filter(Boolean).length;
  const score = (edge >= 0.15 ? 4 : edge >= 0.1 ? 3 : edge >= 0.08 ? 2 : 1) + (conf >= 4 ? 2 : conf === 3 ? 1 : conf <= 1 ? -1 : 0);
  const tier = tierOf(score);
  return tier ? { up, tier, score, edge, prob, cost, fee, conf, checks } : null;
}
export function bestSignal(x) {
  const a = gradeSide(x, true), b = gradeSide(x, false);
  if (a && b) return a.score >= b.score ? a : b;
  return a || b;
}
