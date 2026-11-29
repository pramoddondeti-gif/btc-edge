# BTC Edge â€” Kalshi 15-minute Bitcoin

A free, one-page live dashboard for Kalshi's **"BTC price up in next 15 mins?"** markets (series `KXBTC15M`):

- **Target price** for the current window (official from Kalshi) and a live countdown
- **Lean**: the chance BTC finishes **above / below** the target, recalculated every second
- Kalshi's own market price next to it, so you can see where the model disagrees
- **Next 5 min / 15 min / 1 hour**: up/down probabilities
- **One order-flow bar**: aggressive buying vs selling across Coinbase, Kraken, Bitstamp, Gemini and Binance, updated every second
- Live chart with 7m / 15m / 1h / 4h candles and the target line
- A backtest on real Kalshi results plus a forward test that scores the site's live calls in your browser

## How accurate is the price?

Kalshi settles on CF Benchmarks' **BRTI**, a USD index. The site rebuilds it as the median of the live bid/ask midpoints on
Coinbase, Kraken, Bitstamp and Gemini. In a live check against Kalshi's official target for a real window, the 60-second
average differed by **$0.18** (0.03 basis points). Run the check yourself with `node tools/verify-feeds.mjs`.

## Run it locally (everything works, including Kalshi)

```bash
node tools/dev-server.mjs 8001
```
Open http://localhost:8001 (port 8001, so it can run next to the MNQ Desk on 8000). The dev server includes the Kalshi relay at `/kalshi`.

## Put it online for free

1. Push to GitHub â†’ **Settings â†’ Pages â†’ Source: GitHub Actions**. The workflow retrains the model daily and deploys.
2. **Kalshi relay (needed for the official target and Kalshi's price on the hosted site).** Kalshi blocks requests from
   web pages, so the site reads Kalshi through a tiny relay you own:
   1. Create a free account at https://dash.cloudflare.com
   2. **Workers & Pages â†’ Create â†’ Create Worker** â†’ name it e.g. `kalshi-relay` â†’ **Deploy**
   3. **Edit code** â†’ replace everything with the contents of `worker/kalshi-relay.js` â†’ **Deploy**
   4. Copy the URL (`https://kalshi-relay.<you>.workers.dev`), paste it into the site's **Kalshi connection** box â†’ **Save**

   The relay only forwards read-only public market data for `KXBTC15M`. It needs no keys and does no trading.
   The site polls Kalshi's price about twice a second, which is ~7,200 relay requests per hour the page is open. Cloudflare's
   free tier allows 100,000 per day (â‰ˆ14 hours of viewing). Kalshi only offers a pushed live stream (WebSocket) to logged-in API users.
   Without it, the site still works, but the target is *estimated* the same way Kalshi computes it.

## Live Kalshi prices with your own read-only API key (optional, local only)

Without a key the site polls Kalshi twice a second. With a key, the local server subscribes to Kalshi's live
order-book stream and every price change shows up instantly (marked "âš¡ live stream").

1. On kalshi.com: **Account â†’ Profile settings â†’ API Keys â†’ Create New API Key**. Copy the **Key ID** and save the
   **private key** file it downloads (Kalshi shows it only once). Save it OUTSIDE this project, e.g. `~/.kalshi/setup.pem`.
2. Turn it into a read-only key (cannot trade, cancel or move money):
   ```bash
   node tools/make-readonly-key.mjs <KEY_ID> ~/.kalshi/setup.pem
   ```
   This creates `~/.kalshi/readonly.pem` + `~/.kalshi/readonly.json` (readable only by your user account).
3. Back on kalshi.com, **delete the setup key**, then delete `~/.kalshi/setup.pem`.
4. Start the site as usual: `node tools/dev-server.mjs`. It finds the read-only key in `~/.kalshi/` by itself.

Safety: the key never goes into this folder, GitHub, or the web page; the server only listens on your own computer
(127.0.0.1); `.gitignore` blocks key files; and the read-only key cannot place orders even if it leaked. If you think
it leaked, delete it on kalshi.com; it stops working immediately.

## Auto-trading (optional, local only, one-click on/off)

When ON, every **A+ or A setup** places a Kalshi order automatically. It only works with `node tools/dev-server.mjs`
on your own computer, and only while the page is open.

**Paper mode (default, no key needed):** with no `~/.kalshi/trading.json`, or with `"env": "paper"` in it, auto-trading uses
fake money against Kalshi's *real* public prices and results (the same markets the page shows). Fills are simulated at
Kalshi's current price and logged to `~/.kalshi/trades-paper.json`. Just run the server and click **AUTO-TRADE**.

Note for Kalshi's demo/live: Kalshi splits accounts into exchange shards, and KXBTC15M trades on shard 2. If your cash
sits on shard 0, orders fail with `insufficient_shard_balance`, so move the cash on kalshi.com first. The trading key
can't move it on purpose: it has no transfer permission. Kalshi's demo exchange also has its own prices, not the live ones the page shows.

**Hosted site's Kalshi relay:** built in as `DEFAULT_RELAY` in `js/live/kalshi.js` (`https://kalshi-relay.pramoddondeti.workers.dev`),
so every browser connects automatically. A relay saved in the page's box, or `?relay=` in the URL, overrides it.

1. Make a demo account at https://demo.kalshi.co, then **Account â†’ API Keys â†’ Create New API Key**. Save the private
   key file as `~/.kalshi/demo-setup.pem` and copy the Key ID.
2. Create a trading-only key (it can place orders but **cannot withdraw or transfer money**) and your limits file:
   ```bash
   node tools/make-trading-key.mjs demo <KEY_ID> ~/.kalshi/demo-setup.pem
   ```
3. Delete the setup key on the demo site, then delete `~/.kalshi/demo-setup.pem`.
4. Run `node tools/dev-server.mjs`, open http://localhost:8000, and click **AUTO-TRADE** in the header.
5. For real money later: repeat steps 1â€“3 on kalshi.com with `live` instead of `demo` (it switches `~/.kalshi/trading.json`
   to live). Turning it on with real money asks you to confirm first.

Limits (edit `~/.kalshi/trading.json`; they apply to automatic orders only, not to the website's flashes):
grades `["A+","A"]`, `minMinute` 8 (no auto-trades before minute 8 of the window),
`minConfluences` 3 (at least 3 of the 5 core confluences agree: price vs target, 5m flow, 15m flow, 5m momentum, acceleration), `maxDollarsPerTrade` 5, `dailyLossLimit` 5, `maxTradesPerWindow` 2.
Rules the server enforces no matter what the page says:
- Always **OFF** when the server starts; one click turns it on or off.
- Immediate-or-cancel limit orders only: fills at the signal's price (+1Â¢ at most) or cancels, so nothing is left on the book.
- Kalshi's price is re-checked right before each order: under 85Â¢, at least 60 seconds left in the window.
- Daily stop: new trades are refused while losses plus money still at risk would exceed the limit, and auto-trading
  switches itself off once realized losses reach it (resets the next day, New York time).
- Security: the key stays in `~/.kalshi/`; the server listens on 127.0.0.1 only, refuses requests addressed to any other host,
  and requires a per-session token plus your page's origin for every trading action. Orders are logged to `~/.kalshi/trades-<env>.json`.

## Rebuild the model

```bash
node --max-old-space-size=6000 pipeline/build.mjs
```
This downloads every settled Kalshi window, Kalshi's per-minute prices and two years of 1-minute BTC data, runs the
walk-forward backtest, and writes `data/kalshi.json`. Behind an HTTPS proxy, add `NODE_USE_ENV_PROXY=1`.

## Code map

- `js/core/kalshi-model.js`: the probability math (Brownian motion with Kalshi's 60-second averaging, features, calibration)
- `js/core/math.js`: statistics and linear algebra (logistic regression via Newton's method, Cholesky, Brier/AUC)
- `js/live/feeds.js`: exchange WebSockets â†’ USD composite price and taker buy/sell flow
- `js/live/kalshi.js`, `js/live/bars.js`, `js/live/forward.js`: Kalshi client, candles, forward-test log
- `pipeline/`: data download + backtest; `worker/`: Kalshi relay; `tools/`: dev server and feed verifier

Not financial advice. The numbers are probabilities, not promises.
