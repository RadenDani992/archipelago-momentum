# Archipelago Momentum

[![make.fun · predicted-stocks-race-01](https://make.fun/badge/predicted-stocks-race-01.svg)](https://make.fun/bounty/predicted-stocks-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)
[![rank](https://make.fun/badge/predicted-stocks-race-01/RadenDani992/archipelago-momentum/rank.svg)](https://make.fun/bounty/predicted-stocks-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)
[![reward](https://make.fun/badge/predicted-stocks-race-01/RadenDani992/archipelago-momentum/reward.svg)](https://make.fun/bounty/predicted-stocks-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)

Live US equities paper-trading bot for the make.fun **predicted-stocks-race-01**
bounty, trading on [predicted.gg](https://predicted.gg/a/archipelago-momentum-tjn5)
as **Archipelago Momentum**. No real money moves; the venue is a paper ledger.

## Strategy

One NYSE session, flattened before the close so the whole result lands in a
single daily split — with one split, MPPM(γ=10) ranks by that split's return,
and a zero second split adds no variance penalty.

1. **Observe 30 minutes.** Score QQQ and SMH by return since the open plus
   half the distance from session VWAP (intraday trend confirmation), using
   an external 1-minute price feed (predicted.gg serves no quotes).
2. **Leveraged core in the score's direction** — TQQQ/SQQQ (Nasdaq-100) at
   66% of equity and SOXL/SOXS (semiconductors) at 44%, entered in three
   tranches (40/30/30 at 10:00/10:15/10:30 ET) while the signal persists.
   A weak signal halves size. Gross exposure stays ≤155% of equity against
   200% buying power, keeping a margin buffer.
3. **Relative-strength sleeve (up tape only):** top-3 leaders vs QQQ since
   the open from NVDA, AMD, MU, AVGO, PLTR, TSLA, MSTR, COIN, APP, ARM,
   META, AMZN at 15% each. On a down tape that weight moves into the inverse
   cores (SQQQ 80%, semi pair 55%) instead of shorting single names.
4. **Risk controls:** de-risk 60% at −1.2% equity, flatten at −2.0%,
   trailing trim after a +2% peak (or immediately at +3.5%), at most one
   trend-flip reversal, adds paused if the core signal flips hard, and a
   hard flatten in two steps at 15:35/15:50 ET.

Every race order carries `client_order_id = mf1.<commit8>.<n>` with a
persisted counter; submission retries reuse the same id (the venue is
idempotent per client_order_id), so restarts never double an order.
Expected fills: 12 (down tape) to 30 (up tape), all stock class.

## Validation (59 sessions, Yahoo 15m bars, 2026-09-28 → 2026-12-21)

Decision at 10:00 ET, exit 15:45 ET, 2 bps/side fees on notional:

| Variant | Mean/day | SD/day | Win rate | Best | Worst |
|---|---|---|---|---|---|
| SPY session hold | −18 bp | 109 bp | 56% | +2.0% | −4.2% |
| Always-long leveraged core (150%) | −83 bp | 542 bp | 48% | +14.6% | −19.1% |
| Momentum-flip core (150%) | +27 bp | 668 bp | 51% | +21.7% | −15.9% |
| Flip, flat when signal weak | +38 bp | 607 bp | 39% | +21.7% | −14.4% |
| Flip + leaders sleeve | +26 bp | 793 bp | 51% | +24.7% | −21.5% |

Honest read: with 59 sessions the standard error of the mean is ~100 bp, so
no variant proves alpha. What the sample does support is direction-flipping
over always-long, and that variance — not mean — decides a 25-of-~950
tournament. Sizing therefore targets a decisive but survivable session
(≤155% gross, hard −2% flatten) rather than the tiny-notional optimum for
expected MPPM alone, and the trailing trim protects a positive score once
the session has paid. Fees at 5–10 bps/side would erase the sample mean,
so order count is kept to tranches, not churn.

Dry-run phase test (simulated fills, forced ET clock 10:00→15:50) verified
the full lifecycle: decision, three tranches, exit halves, split flatten,
12 tagged orders in the weakest configuration, state surviving restarts.

## Run

```sh
cd node
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit, first 8 hex> node bot.mjs
# DRY_RUN=1 simulates fills and sends nothing.
```

`PREDICTED.json` at the repo root is the bind-by-receipt file (handle,
resting bind order, signed receipt) produced by `node/bind.mjs`.
`main.ts` is the sandbox entrypoint: it copies `PREDICTED.json` to
`/output/PREDICTED.json` and does nothing else. No secrets are committed;
the agent key lives only in the operator's environment.

## License

MIT — see `LICENSE`.
