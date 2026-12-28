// Northstar Forex — live paper forex bot for predicted-forex-week-01.
// Node 22+, standard library only, no dependencies to install.
//
// Strategy, in plain words: every cycle the bot looks at three major
// pairs (EUR-USD, GBP-USD, USD-JPY), measures each one's 24-hour
// momentum from Kraken's public hourly candles, and ranks them.
// It holds the strongest pair long at 6% of equity, shorts the
// weakest at 3% only when that pair is actually falling, and keeps
// the middle pair flat. USD-JPY momentum is flipped before ranking,
// so a higher score always means "long this symbol" for every pair.
//
// Sizing stays small on purpose. The race scores MPPM at gamma 10,
// which punishes variance and drawdown far more than it rewards a
// lucky swing, so a quiet book that compounds beats a loud one.
//
// Orders are market orders in asset_class "fx", good-till-cancelled,
// tagged mf1.<commit8>.<seq> so the race can attribute every fill
// to the exact commit that produced it.
//
// Required env: CT_API_KEY, RACE_COMMIT8.
// Optional env: ONCE=1 (single cycle), POLL_INTERVAL_SEC (21600),
// PREDICTED_API_URL (defaults to the public predicted.gg API).

const PAIRS = [
  { symbol: "EUR-USD.KRAKEN", kraken: "EURUSD", invert: false },
  { symbol: "GBP-USD.KRAKEN", kraken: "GBPUSD", invert: false },
  { symbol: "USD-JPY.MASSIVE_FX", kraken: "USDJPY", invert: true },
];

const LONG_WEIGHT = 0.06; // strongest pair, share of equity
const SHORT_WEIGHT = 0.03; // weakest pair, only when falling
const REBALANCE_BAND = 0.003; // ignore drifts under 0.3% of equity
const DEFAULT_POLL_SEC = 21600; // six hours between cycles

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

// One JSON call to predicted.gg with the agent's bearer key.
// Any non-2xx answer becomes an Error carrying the status, the
// path, and the first slice of the body, so a refused order logs
// the venue's own reason instead of a bare failure.
async function apiJson(baseUrl, apiKey, path, init = {}) {
  const response = await fetch(`${baseUrl.replace(/\/+$/, "")}${path}`, {
    ...init,
    signal: AbortSignal.timeout(60_000),
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${path}: ${body.slice(0, 400)}`);
  }
  return JSON.parse(body);
}

function average(numbers) {
  return numbers.reduce((sum, n) => sum + n, 0) / numbers.length;
}

// 24h momentum for one Kraken pair from public hourly OHLC.
// Needs at least 25 candles: the last close against the close
// 24 hours earlier, plus a fast/slow trend tilt (4h vs 12h mean)
// so a pair that only just spiked ranks below one still climbing.
async function momentum24h(krakenPair) {
  const url = `https://api.kraken.com/0/public/OHLC?pair=${krakenPair}&interval=60`;
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`Kraken HTTP ${response.status} for ${krakenPair}`);
  }
  const data = await response.json();
  const series = Object.values(data.result ?? {}).find((v) => Array.isArray(v));
  if (!series || series.length < 25) {
    throw new Error(`Not enough candles for ${krakenPair}`);
  }
  const closes = series.map((candle) => Number(candle[4]));
  const last = closes[closes.length - 1];
  const dayAgo = closes[closes.length - 25];
  const fast = average(closes.slice(-4));
  const slow = average(closes.slice(-12));
  return { price: last, mom: last / dayAgo - 1, trend: fast / slow - 1 };
}

// Current positions for our three symbols, keyed by symbol.
// marketValue is the venue's own USD figure and is the only
// number safe to size against: qty alone is not USD. USD-JPY
// qty counts base-currency units (6000 means a $6,000 long),
// so qty times price would overstate that leg roughly 163x
// and every rebalance would breach the venue's 25% size cap.
function positionBook(posList) {
  const symbols = PAIRS.map((pair) => pair.symbol);
  const book = new Map();
  for (const position of posList.items ?? []) {
    const symbol = String(position.symbol);
    if (!symbols.includes(symbol)) continue;
    book.set(symbol, {
      qty: Number(position.qty ?? 0),
      qtyText: String(position.qty ?? "0"),
      marketValue: Number(position.market_value ?? 0),
    });
  }
  return book;
}

// Rank the three pairs by signed momentum score. The score is
// 24h momentum plus half the trend tilt, flipped for USD-JPY.
async function rankedSignals() {
  const signals = [];
  for (const pair of PAIRS) {
    const reading = await momentum24h(pair.kraken);
    const sign = pair.invert ? -1 : 1;
    const mom = sign * reading.mom;
    const score = sign * (reading.mom + 0.5 * reading.trend);
    signals.push({ ...pair, price: reading.price, mom, score });
    console.log(
      `${pair.symbol} price=${reading.price} mom24h=${(mom * 100).toFixed(3)}%`,
    );
  }
  signals.sort((a, b) => b.score - a.score);
  return signals;
}

// Dollar targets per symbol: long the strongest, short the
// weakest only if it is falling, flat everything else.
function targetBook(signals, equity) {
  const targets = new Map(PAIRS.map((pair) => [pair.symbol, 0]));
  targets.set(signals[0].symbol, equity * LONG_WEIGHT);
  const weakest = signals[signals.length - 1];
  if (weakest.mom < 0) {
    targets.set(weakest.symbol, -equity * SHORT_WEIGHT);
  }
  return targets;
}

// Build one market order moving a symbol toward its target.
// Flattening a long sells the exact held quantity; every other
// move trades a USD notional, which is how the venue sizes fx.
function buildOrder(state, symbol, delta, target, position) {
  state.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
  const base = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: "fx",
    type: "market",
    time_in_force: "gtc",
  };
  if (delta > 0) {
    return { ...base, side: "buy", notional: delta.toFixed(2) };
  }
  if (target === 0 && position.qty > 0) {
    return { ...base, side: "sell", qty: position.qtyText };
  }
  return { ...base, side: "sell", notional: Math.abs(delta).toFixed(2) };
}

// One full cycle: read equity and positions, rank the pairs,
// then trade each symbol whose drift clears the rebalance band.
// A refused order is logged and skipped, never retried blindly
// inside the same cycle; the next cycle re-reads fresh state.
async function step(state) {
  const [account, posList] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, "/v1/account"),
    apiJson(state.baseUrl, state.apiKey, "/v1/positions"),
  ]);
  const equity = Number(account.equity ?? account.cash ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error("Account equity unavailable");
  }

  const positions = positionBook(posList);
  const signals = await rankedSignals();
  const targets = targetBook(signals, equity);

  let fills = 0;
  for (const { symbol } of signals) {
    const position = positions.get(symbol) ?? {
      qty: 0,
      qtyText: "0",
      marketValue: 0,
    };
    const target = targets.get(symbol);
    const rawDelta = target - position.marketValue;
    if (Math.abs(rawDelta) < equity * REBALANCE_BAND) continue;
    // Hard safety cap: never send one order above 20% of equity,
    // safely under the venue's 25% size cap, whatever the book
    // says. A clamped move still heads the right way and the
    // next cycle finishes the rebalance from fresh state.
    const cap = equity * 0.2;
    const delta = Math.max(-cap, Math.min(cap, rawDelta));

    const order = buildOrder(state, symbol, delta, target, position);
    try {
      const accepted = await apiJson(state.baseUrl, state.apiKey, "/v1/orders", {
        method: "POST",
        body: JSON.stringify(order),
      });
      if (Number(accepted.order?.filled_qty ?? 0) > 0) fills += 1;
      console.log(
        `${order.side} ${symbol} id=${order.client_order_id} ` +
          `status=${accepted.order?.status} filled_qty=${accepted.order?.filled_qty}`,
      );
    } catch (err) {
      console.error(`${symbol} order refused: ${err.message}`);
    }
  }

  console.log(`cycle done equity=${equity} fills_this_cycle=${fills}`);
  return fills;
}

async function main() {
  const state = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || "https://api.predicted.gg",
    apiKey: requiredEnv("CT_API_KEY"),
    commit8: requiredEnv("RACE_COMMIT8").toLowerCase(),
    // Sequence starts at the current epoch second so order ids
    // stay unique across restarts without any stored state.
    seq: Math.floor(Date.now() / 1000),
  };
  if (!/^[0-9a-f]{8}$/.test(state.commit8)) {
    throw new Error("RACE_COMMIT8 must be 8 hex chars");
  }
  const pollSec = Math.max(
    60,
    Number(process.env.POLL_INTERVAL_SEC) || DEFAULT_POLL_SEC,
  );
  console.log(`Northstar Forex bot commit8=${state.commit8} poll=${pollSec}s`);

  while (true) {
    try {
      await step(state);
    } catch (err) {
      console.error(`cycle error: ${err.message}`);
    }
    if (process.env.ONCE === "1") break;
    await new Promise((resolve) => setTimeout(resolve, pollSec * 1000));
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
