# Strategy

## What it trades

The bot trades ETH, SOL and RAY against BTC on 15-minute candles, starting
from 1 BTC of paper money. Every decision is one JSON line per candle line:
hold, buy N% or sell N% of total holdings. It never trades anything else and
never uses anything but the candle lines it is sent.

## The core idea

Alt/BTC ratios trend for hours at a time. The bot rides a ratio while it is
in an uptrend and steps aside when the trend breaks. The score is final BTC
times (1 − worst drawdown), so the bot guards the downside as hard as it
chases the upside.

## Entry

For each asset the bot keeps the last 48 closes and computes:

- a 12-hour simple moving average (48 closes),
- 2-hour momentum: the current close divided by the close 8 candles ago.

It buys 20% of total holdings when all of these hold:

- at least 16 closes have been seen (4-hour warm-up),
- the close is above the 12-hour average,
- 2-hour momentum is above +0.5%.

## Adding to a winner

When a position is already held, the bot adds another 20% only when the
position is at least 2% in profit, 2-hour momentum is above +1% and the close
is still above the 12-hour average. One asset never exceeds 40% of total
holdings, and all positions together never exceed 60%, so at least 40% stays
in BTC as a buffer.

## Exits

A position is sold in full (100%) when any of these is true:

- the close falls below the 12-hour average (trend broken),
- 2-hour momentum falls below −1%,
- the close falls 4% below the position's average entry price (stop-loss).

## Circuit breaker

The bot tracks total holdings (BTC balance plus positions at their latest
closes) and its peak. On a fresh 3% drawdown from the peak it sells every
position and stops opening new ones for 24 steps (6 hours). The breaker
re-arms only if holdings fall a further 1% below the trigger level or
recover to 98.5% of the peak, so a flat market after an exit does not keep
re-triggering it.

## Late window

No new buys are opened in the last 12 steps (3 hours): a position opened
there pays the 0.3% fee twice with almost no time to earn it back. Exits
still work until the end, and any position left at the end is sold by the
replay at its latest close.

## Ledger

The bot keeps an exact ledger in integer pBTC: the BTC balance, each
position's quantity and cost, and pending orders. An order fills at the next
candle's open with the 0.3% fee, so when an asset's next line arrives the bot
settles the pending order at that line's open. A buy is only placed when the
spend fits the BTC balance after pending buys, so a buy is never rejected for
insufficient funds. If an asset has no candle at the next step the order is
rejected and the ledger is unchanged.

## Determinism

No clock, no network, no randomness. Every decision is a pure function of
the candle lines seen so far, so the two grading runs always agree.
