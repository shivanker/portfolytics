/**
 * Money-weighted return (XIRR), TECH_PLAN 5.3.
 *
 * Investor sign convention: money paid in (a deposit, an opening value, a purchase) is
 * negative; money taken out (a withdrawal, a sale, a dividend, the closing value) is positive.
 * The rate r solves Σ CFᵢ · (1+r)^(−tᵢ) = 0 with tᵢ = days from the first flow / basisDays.
 */
import { daysBetween } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";

export type CashFlow = { date: LocalDate; amount: number };
export type XirrStatus = "OK" | "NO_FLOWS" | "NO_SIGN_CHANGE" | "NO_ROOT" | "TOTAL_LOSS";
export type XirrResult = {
  rate: number | null;
  status: XirrStatus;
  multipleRoots: boolean;
  /** The running sum of time-ordered flows changes sign exactly once (Norström), which
   *  guarantees a single root. */
  uniqueByNorstrom: boolean;
};

const SCAN_POINTS = 400;
const MIN_GROWTH = 1e-4; // 1 + r at r = −0.9999
const MAX_GROWTH = 1001; // 1 + r at r = 1,000
const RATE_TOLERANCE = 1e-10;
const MAX_ITERATIONS = 100;

type Prepared = { t: number[]; cf: number[] };

/** Sums same-day flows and orders them by date. */
export function consolidateFlows(flows: CashFlow[]): CashFlow[] {
  const byDate = new Map<LocalDate, number>();
  for (const flow of flows) {
    if (!Number.isFinite(flow.amount)) throw new RangeError(`Non-finite cash flow on ${flow.date}`);
    byDate.set(flow.date, (byDate.get(flow.date) ?? 0) + flow.amount);
  }
  return [...byDate.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([date, amount]) => ({ date, amount }));
}

function npvInLog(x: number, p: Prepared): number {
  let sum = 0;
  for (let i = 0; i < p.t.length; i++) sum += p.cf[i] * Math.exp(-x * p.t[i]);
  return sum;
}

/** Brent's method on f over [a, b] where f(a) and f(b) have opposite signs. */
function brent(f: (x: number) => number, a0: number, b0: number, fa0: number, fb0: number): number {
  let a = a0;
  let b = b0;
  let fa = fa0;
  let fb = fb0;
  let c = a;
  let fc = fa;
  let d = b - a;
  let e = d;
  for (let i = 0; i < MAX_ITERATIONS; i++) {
    if ((fb > 0 && fc > 0) || (fb < 0 && fc < 0)) {
      c = a;
      fc = fa;
      d = b - a;
      e = d;
    }
    if (Math.abs(fc) < Math.abs(fb)) {
      a = b;
      b = c;
      c = a;
      fa = fb;
      fb = fc;
      fc = fa;
    }
    // x = ln(1+r), so |Δr| = e^x |Δx|; stop on a rate step below RATE_TOLERANCE.
    const tol = (0.5 * RATE_TOLERANCE) / Math.max(Math.exp(b), 1e-12);
    const m = 0.5 * (c - b);
    if (Math.abs(m) <= tol || fb === 0) return b;
    if (Math.abs(e) >= tol && Math.abs(fa) > Math.abs(fb)) {
      let p: number;
      let q: number;
      const s = fb / fa;
      if (a === c) {
        p = 2 * m * s;
        q = 1 - s;
      } else {
        const qa = fa / fc;
        const r = fb / fc;
        p = s * (2 * m * qa * (qa - r) - (b - a) * (r - 1));
        q = (qa - 1) * (r - 1) * (s - 1);
      }
      if (p > 0) q = -q;
      else p = -p;
      if (2 * p < Math.min(3 * m * q - Math.abs(tol * q), Math.abs(e * q))) {
        e = d;
        d = p / q;
      } else {
        d = m;
        e = m;
      }
    } else {
      d = m;
      e = m;
    }
    a = b;
    fa = fb;
    b += Math.abs(d) > tol ? d : m > 0 ? tol : -tol;
    fb = f(b);
  }
  return b;
}

/**
 * Modified Dietz estimate of the rate per basis period for the same flows: total gain over
 * time-weighted capital, compounded to the basis. Used only to choose between several roots.
 */
export function modifiedDietzRate(flows: CashFlow[], basisDays = 365): number | null {
  const ordered = consolidateFlows(flows).filter((f) => f.amount !== 0);
  if (ordered.length < 2) return null;
  const first = ordered[0].date;
  const span = daysBetween(first, ordered[ordered.length - 1].date);
  if (span <= 0) return null;
  const gain = ordered.reduce((s, f) => s + f.amount, 0);
  let capital = 0;
  for (const f of ordered) capital += -f.amount * ((span - daysBetween(first, f.date)) / span);
  if (capital === 0) return null;
  const periodReturn = gain / capital;
  const periods = span / basisDays;
  return 1 + periodReturn > 0 ? Math.pow(1 + periodReturn, 1 / periods) - 1 : periodReturn / periods;
}

function norstromUnique(ordered: CashFlow[]): boolean {
  let running = 0;
  let previousSign = 0;
  let changes = 0;
  for (const f of ordered) {
    running += f.amount;
    const sign = Math.sign(running);
    if (sign === 0) continue;
    if (previousSign !== 0 && sign !== previousSign) changes += 1;
    previousSign = sign;
  }
  return changes === 1;
}

/** Solves XIRR. Same-day flows are summed; input order does not matter. */
export function xirr(flows: CashFlow[], opts: { basisDays?: number } = {}): XirrResult {
  const basisDays = opts.basisDays ?? 365;
  if (!(basisDays > 0)) throw new RangeError(`basisDays must be positive, got ${basisDays}`);
  const consolidated = consolidateFlows(flows);
  const nonZero = consolidated.filter((f) => f.amount !== 0);
  const none: XirrResult = { rate: null, status: "NO_FLOWS", multipleRoots: false, uniqueByNorstrom: false };

  // A terminal value of exactly zero after only money paid in is a total loss.
  const last = consolidated[consolidated.length - 1];
  const explicitZeroTerminal = last !== undefined && last.amount === 0 && flows.some((f) => f.date === last.date && f.amount === 0);
  if (explicitZeroTerminal && nonZero.length >= 1 && nonZero.every((f) => f.amount < 0)) {
    return { rate: -1, status: "TOTAL_LOSS", multipleRoots: false, uniqueByNorstrom: false };
  }
  if (nonZero.length < 2) return none;
  const uniqueByNorstrom = norstromUnique(nonZero);
  if (!nonZero.some((f) => f.amount > 0) || !nonZero.some((f) => f.amount < 0)) {
    return { rate: null, status: "NO_SIGN_CHANGE", multipleRoots: false, uniqueByNorstrom };
  }

  const first = nonZero[0].date;
  const prepared: Prepared = {
    t: nonZero.map((f) => daysBetween(first, f.date) / basisDays),
    cf: nonZero.map((f) => f.amount)
  };
  const f = (x: number) => npvInLog(x, prepared);

  // Scan log-spaced growth factors for sign changes, then refine each bracket. On the uniform
  // grid in x, each term e^(−x·t) advances by a constant factor, so the scan multiplies
  // instead of calling exp for every flow at every point.
  const lo = Math.log(MIN_GROWTH);
  const hi = Math.log(MAX_GROWTH);
  const step = (hi - lo) / SCAN_POINTS;
  const n = prepared.t.length;
  const terms = new Float64Array(n);
  const ratios = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    terms[i] = prepared.cf[i] * Math.exp(-lo * prepared.t[i]);
    ratios[i] = Math.exp(-step * prepared.t[i]);
  }
  const scanValue = () => {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += terms[i];
    return sum;
  };
  const roots: number[] = [];
  let prevX = lo;
  let prevF = scanValue();
  if (prevF === 0) roots.push(lo);
  for (let k = 1; k <= SCAN_POINTS; k++) {
    for (let i = 0; i < n; i++) terms[i] *= ratios[i];
    const x = lo + step * k;
    const fx = scanValue();
    if (!Number.isFinite(fx) || !Number.isFinite(prevF)) {
      prevX = x;
      prevF = fx;
      continue;
    }
    if (fx === 0) roots.push(x);
    else if (prevF !== 0 && Math.sign(fx) !== Math.sign(prevF)) {
      // Refine from exactly evaluated endpoints (the scan's products carry rounding).
      const fa = f(prevX);
      const fb = f(x);
      if (fa === 0) roots.push(prevX);
      else if (fb === 0) roots.push(x);
      else if (Math.sign(fa) !== Math.sign(fb)) roots.push(brent(f, prevX, x, fa, fb));
    }
    prevX = x;
    prevF = fx;
  }
  if (roots.length === 0) return { rate: null, status: "NO_ROOT", multipleRoots: false, uniqueByNorstrom };

  const rates = roots.map((x) => Math.expm1(x));
  if (rates.length === 1) return { rate: rates[0], status: "OK", multipleRoots: false, uniqueByNorstrom };
  const estimate = modifiedDietzRate(nonZero, basisDays) ?? 0;
  const chosen = rates.reduce((best, r) => (Math.abs(r - estimate) < Math.abs(best - estimate) ? r : best), rates[0]);
  return { rate: chosen, status: "OK", multipleRoots: true, uniqueByNorstrom };
}
