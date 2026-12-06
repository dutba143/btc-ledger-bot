// BTC Ledger bot: trend following on ETH, SOL and RAY quoted in BTC.
//
// One decision per 15-minute candle line, read from stdin, answered on
// stdout as {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}.
// Prices arrive as decimal integer strings in pBTC (10^-12 BTC) per whole unit.
//
// Idea: alt/BTC ratios trend for hours at a time, so the bot rides a ratio
// while it is above its 12-hour average and rising over the last 2 hours, and
// steps aside when the trend breaks. The score is final BTC times
// (1 - worst drawdown), so the bot guards the downside as hard as it chases
// the upside: small 20% entries, one 20% pyramid only into a winning
// position, a 4% stop per position, and a portfolio circuit breaker that
// sells everything on a fresh 3% drawdown from the equity peak.
//
// The bot keeps its own exact ledger (BigInt pBTC): BTC balance, quantity and
// cost per position, and pending orders. An order fills at the next candle's
// open, so when an asset's next line arrives the bot settles the pending
// order at that line's open, with the 0.3% fee, exactly as the replay does.
// No network, no clock, no randomness: the same candles always give the same
// answers, so the two grading runs agree.

const STEP_MS = 900_000;
const START_PBTC = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const QTY_SCALE = 1_000_000_000_000n;

const SMA_LEN = 48; // 12 hours of 15-minute closes
const MOM_LOOKBACK = 8; // 2 hours
const WARMUP = 16; // closes needed before the first buy (4 hours)
const BUY_PCT = 20; // every trade is 20% of total holdings
const MAX_ASSET_PCT = 40; // cap on one asset's value, percent of holdings
const MAX_INVESTED_PCT = 60; // cap on all positions together
const ENTRY_MOM = 1.005; // buy: 2h momentum above +0.5%
const PYRAMID_MOM = 1.01; // add: 2h momentum above +1%
const PYRAMID_PROFIT = 1.02; // add: only into a position 2% in profit
const EXIT_MOM = 0.99; // exit: 2h momentum below -1%
const STOP_LOSS = 0.96; // exit: 4% below the average entry price
const DD_TRIGGER_NUM = 97n; // circuit breaker: equity below 97% of peak
const DD_TRIGGER_DEN = 100n;
const DD_REARM_NUM = 99n; // re-arm after a further 1% fall from the trigger level
const DD_REARM_DEN = 100n;
const DD_RECOVER_NUM = 985n; // re-arm after recovering to 98.5% of peak
const DD_RECOVER_DEN = 1000n;
const COOLDOWN_STEPS = 24; // no new buys for 6 hours after a breaker exit
const NO_BUY_AFTER_STEP = 276; // no new buys in the last 12 steps (3 hours)
const ASSETS: readonly string[] = ["ETH", "SOL", "RAY"];

const HOLD = '{"action":"hold"}\n';

interface AssetState {
  closes: string[]; // close prices, oldest first, capped
  lastClose: bigint; // latest close, pBTC per whole unit
  qty: bigint; // held quantity, in 10^-12 units
  cost: bigint; // pBTC spent on the current position
  pending: { side: "buy" | "sell"; t: number; spend: bigint } | null;
}

const views = new Map<string, AssetState>();
let btc = START_PBTC;
let pendingBuySpend = 0n;
let peak = START_PBTC;
let stepIndex = -1;
let lastT = -1;
let panic = false;
let breakerArmed = true;
let breakerFloor = 0n;
let cooldownUntilStep = -1;

function viewFor(asset: string): AssetState {
  let v = views.get(asset);
  if (v === undefined) {
    v = { closes: [], lastClose: 0n, qty: 0n, cost: 0n, pending: null };
    views.set(asset, v);
  }
  return v;
}

function positionValue(v: AssetState): bigint {
  if (v.qty === 0n || v.lastClose === 0n) return 0n;
  return (v.qty * v.lastClose) / QTY_SCALE;
}

function totalHoldings(): bigint {
  let e = btc;
  for (const a of ASSETS) {
    const v = views.get(a);
    if (v !== undefined) e += positionValue(v);
  }
  return e;
}

function totalInvested(): bigint {
  let s = 0n;
  for (const a of ASSETS) {
    const v = views.get(a);
    if (v !== undefined) s += positionValue(v);
  }
  return s;
}

/**
 * Settle this asset's pending order, if any, against the line just read.
 * A fill happens only when this line is the very next step: it fills at this
 * line's open, with the 0.3% fee. A later line means the asset had no candle
 * at the next step, so the order was rejected and nothing changed.
 */
function settlePending(v: AssetState, t: number, open: bigint): void {
  const p = v.pending;
  if (p === null) return;
  if (t === p.t + STEP_MS) {
    if (p.side === "buy") {
      const afterFee = (p.spend * FEE_NUM) / FEE_DEN;
      const qty = (afterFee * QTY_SCALE) / open;
      if (qty > 0n) {
        v.qty += qty;
        v.cost += p.spend;
        btc -= p.spend;
      }
      pendingBuySpend -= p.spend;
    } else if (v.qty > 0n) {
      const gross = (v.qty * open) / QTY_SCALE;
      btc += (gross * FEE_NUM) / FEE_DEN;
      v.qty = 0n;
      v.cost = 0n;
    }
  } else if (t > p.t + STEP_MS) {
    if (p.side === "buy") pendingBuySpend -= p.spend;
  }
  v.pending = null;
}

function sma(closes: string[]): number {
  const n = Math.min(SMA_LEN, closes.length);
  let sum = 0;
  for (let i = closes.length - n; i < closes.length; i++) sum += Number(closes[i]);
  return sum / n;
}

function momentum(closes: string[]): number {
  if (closes.length <= MOM_LOOKBACK) return 1;
  return Number(closes[closes.length - 1]) / Number(closes[closes.length - 1 - MOM_LOOKBACK]);
}

function avgEntry(v: AssetState): number {
  if (v.qty === 0n) return 0;
  return Number(v.cost) / Number(v.qty);
}

/**
 * The decision for one candle line. Every line is answered; a line the bot
 * cannot read is answered with a hold so the lockstep never breaks.
 */
function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== "object") return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== "string" ||
    !ASSETS.includes(asset) ||
    !Number.isSafeInteger(t) ||
    typeof open !== "string" ||
    typeof close !== "string" ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const v = viewFor(asset);
  const openBig = BigInt(open);
  const closeBig = BigInt(close);
  const tt = t as number;
  if (tt !== lastT) {
    stepIndex += 1;
    lastT = tt;
  }
  settlePending(v, tt, openBig);
  v.lastClose = closeBig;
  v.closes.push(close);
  if (v.closes.length > 64) v.closes.splice(0, v.closes.length - 64);

  const e = totalHoldings();
  if (e > peak) peak = e;
  if (breakerArmed && e * DD_TRIGGER_DEN < peak * DD_TRIGGER_NUM) {
    panic = true;
    breakerArmed = false;
    breakerFloor = e;
    cooldownUntilStep = stepIndex + COOLDOWN_STEPS;
  } else if (!breakerArmed && e * DD_REARM_DEN < breakerFloor * DD_REARM_NUM) {
    breakerArmed = true;
  } else if (!breakerArmed && e * DD_RECOVER_DEN > peak * DD_RECOVER_NUM) {
    breakerArmed = true;
  }
  if (panic) {
    let flat = true;
    for (const a of ASSETS) {
      const w = views.get(a);
      if (w !== undefined && (w.qty > 0n || w.pending !== null)) {
        flat = false;
        break;
      }
    }
    if (flat) panic = false;
  }

  if (v.pending !== null) return HOLD;

  const held = v.qty > 0n;
  const closeNum = Number(close);
  const s = sma(v.closes);
  const mom = momentum(v.closes);

  if (panic && held) {
    v.pending = { side: "sell", t: tt, spend: 0n };
    return '{"action":"sell","pct":100}\n';
  }
  if (held) {
    const entry = avgEntry(v);
    if (closeNum < s || mom < EXIT_MOM || closeNum < entry * STOP_LOSS) {
      v.pending = { side: "sell", t: tt, spend: 0n };
      return '{"action":"sell","pct":100}\n';
    }
    if (closeNum > entry * PYRAMID_PROFIT && mom > PYRAMID_MOM && closeNum > s) {
      const spend = (e * BigInt(BUY_PCT)) / 100n;
      const valueAfter = positionValue(v) + spend;
      if (
        spend <= btc - pendingBuySpend &&
        valueAfter <= (e * BigInt(MAX_ASSET_PCT)) / 100n &&
        totalInvested() + spend <= (e * BigInt(MAX_INVESTED_PCT)) / 100n
      ) {
        v.pending = { side: "buy", t: tt, spend };
        pendingBuySpend += spend;
        return '{"action":"buy","pct":20}\n';
      }
    }
    return HOLD;
  }
  if (stepIndex >= NO_BUY_AFTER_STEP) return HOLD;
  if (stepIndex < cooldownUntilStep) return HOLD;
  if (v.closes.length < WARMUP) return HOLD;
  if (closeNum > s && mom > ENTRY_MOM) {
    const spend = (e * BigInt(BUY_PCT)) / 100n;
    if (
      spend <= btc - pendingBuySpend &&
      totalInvested() + spend <= (e * BigInt(MAX_INVESTED_PCT)) / 100n
    ) {
      v.pending = { side: "buy", t: tt, spend };
      pendingBuySpend += spend;
      return '{"action":"buy","pct":20}\n';
    }
  }
  return HOLD;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line, an empty line is a line, and a last line with no newline
 * is yielded too. Each is answered before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString("utf8");
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString("utf8");
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per
  // line in, in lockstep.
  if (!process.stdout.write(decide(line))) {
    await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
  }
}
