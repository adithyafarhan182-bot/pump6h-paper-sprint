# Pump6H Paper Sprint

![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/adithyafarhan182-bot/pump6h-paper-sprint/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/adithyafarhan182-bot/pump6h-paper-sprint/reward.svg)

A deterministic paper-trading bot for the make.fun bounty
[Pump.fun 6H Paper Sprint: Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
on the `pumpfun-replay/v2` harness: 10 SOL of paper capital, at most 5 open
positions, orders capped at 1% of a coin's real SOL reserve, ranked by net
PnL on an unseen 6-hour window of pump.fun bonding-curve flow.

## How it trades

The bot speaks the `agent-fun/replay/v2` protocol: it reads the `hello`
message (capital, caps, fees), then one `batch` per slot range carrying
events, marks, fills and the account, and answers each batch with `orders`.

- **Selection.** Only young bonding-curve coins (under ~10 minutes old)
  with broad, net-positive buy pressure: many distinct buyers in the last
  five minutes, buy SOL at least 2.5x sell SOL, price already lifted off
  its launch level but not exhausted, no creator dump and no whale exit
  in the recent flow — and never chasing a vertical last minute, which
  offline replay showed was the single biggest leak.
- **Sizing.** Each buy is capped well under the 1%-of-real-reserve limit
  (about half of it, and under a tenth of cash): stress copies of the
  dev window punished full-size orders, so survival across rebuilt
  windows beats squeezing one window.
- **Exits.** A +30% take-profit banked outright (holding for doubles gave
  gains back more often than it added), a hard stop-loss, a trailing
  stop, flow-flip and time stops for coins that stall, and an exit
  before graduation.
- **Guardrails.** At most two entries per coin with a cooldown. If
  distinct-coin round trips fall behind the pace needed for the 20-coin
  minimum inside the 6-hour window, eased-threshold candidates trade a
  minimum-size filler order (just over the 0.01 SOL round-trip bar) so
  meeting the guardrail costs almost nothing, while strict candidates
  always trade full size and keep a slot reserved.

No randomness and no wall clock: decisions are a pure function of the
batches seen, so repeated executions produce identical orders.

## Run

```sh
node main.ts
```

Node 22.18+ runs the TypeScript entrypoint directly. The bot reads
newline-delimited JSON on stdin and writes one reply per batch on stdout,
echoing the batch `seq`. Paper money only — it never touches a real
wallet, launches a coin, or sends anything over the network.

Built for [make.fun](https://make.fun) — join with referral code
`mgwpv082`: https://make.fun/r/mgwpv082
