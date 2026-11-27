# Market-data fixtures

Real provider responses recorded once on 2026-11-21 (Yahoo with the default Windows Chrome
User-Agent, Frankfurter, OpenFIGI), trimmed where noted. Public market prices only; nothing from
any ledger. Tests never touch the network.

| File | Source |
|---|---|
| `yahoo/NVDA-2024-06.json` | NVDA 2024-05-31..2024-06-14, untrimmed: the 10:1 split on 2024-06-10 |
| `yahoo/ACB-reverse-split.json` | ACB 2021-01-15..2024-03-01, bars trimmed to 2021-01-15..22 and 2024-02-14..23: the 1:10 reverse split on 2024-02-20 |
| `yahoo/IITU.L-GBp.json` | IITU.L, quoted in pence (`GBp`); the last bar's close is null, as Yahoo served it |
| `yahoo/USD-quoted-LSE.json` | XDWH.L, a London listing quoted in USD |
| `yahoo/MGT.PA-EUR.json` | MGT.PA on Euronext Paris |
| `yahoo/EXAS-null-currency.json` | EXAS: `currency: null`, a 2026-only history (the ticker now belongs to a different listing than in 2021), every close null from 2026-11-10; trimmed to 2026-11-10 onwards |
| `yahoo/not-found.json` | PSTH: HTTP 404 "No data found, symbol may be delisted" |
| `yahoo/429.txt` | The 429 body Yahoo returns to a Linux Chrome User-Agent |
| `yahoo/intraday-current-session.json` | Derived from `IITU.L-GBp.json`: the null close of the 2026-11-20 session bar is filled with that response's `regularMarketPrice`, to exercise the current-session rule (no live in-session response could be recorded on a Saturday) |
| `frankfurter/range.json` | EUR→CHF,GBP,USD 2024-06-03..2024-06-14 |
| `frankfurter/range-unsupported-currency.json` | EUR→GBP,ARS: Frankfurter silently omits ARS |
| `openfigi/mapping.json` | NVDA's FIGI, VWRP's ISIN (trimmed to the first four of 179 listings), and an unknown FIGI |
