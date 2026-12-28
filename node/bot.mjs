// Northstar Forex — live paper forex bot for predicted-forex-week-01 (Node 22+, stdlib only).
// Strategy: cross-sectional momentum rotation over EUR-USD, GBP-USD, USD-JPY (Kraken venue
// symbols on predicted.gg). Every run ranks the three pairs by 24h momentum from Kraken's
// public hourly OHLC (no key), goes long the strongest (6% of equity notional), shorts the
// weakest (3%) only if its momentum is negative, and flattens the middle. USD-JPY momentum
// is inverted so a rising score always means "long this symbol". Small sizing is deliberate:
// scoring is MPPM(gamma=10), which heavily penalizes variance and drawdown.
// Orders are market, asset_class "fx", time_in_force "gtc", tagged mf1.<commit8>.<n>.
// Required env: CT_API_KEY, RACE_COMMIT8. Optional: ONCE=1, POLL_INTERVAL_SEC (default 21600).

const PAIRS = [
  { symbol: 'EUR-USD.KRAKEN', kraken: 'EURUSD', invert: false },
  { symbol: 'GBP-USD.KRAKEN', kraken: 'GBPUSD', invert: false },
  { symbol: 'USD-JPY.MASSIVE_FX', kraken: 'USDJPY', invert: true },
];

function requiredEnv(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    signal: AbortSignal.timeout(60_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  return JSON.parse(body);
}

async function momentum24h(krakenPair) {
  const res = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${krakenPair}&interval=60`, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Kraken HTTP ${res.status} for ${krakenPair}`);
  const data = await res.json();
  const series = Object.values(data.result ?? {}).find((v) => Array.isArray(v));
  if (!series || series.length < 25) throw new Error(`Not enough candles for ${krakenPair}`);
  const closes = series.map((c) => Number(c[4]));
  const last = closes[closes.length - 1];
  const dayAgo = closes[closes.length - 25];
  const fast = closes.slice(-4).reduce((a, c) => a + c, 0) / 4;
  const slow = closes.slice(-12).reduce((a, c) => a + c, 0) / 12;
  return { price: last, mom: last / dayAgo - 1, trend: fast / slow - 1 };
}

async function step(state) {
  const [account, posList] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, '/v1/account'),
    apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? account.cash ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable');
  const symbols = PAIRS.map((p) => p.symbol);
  const positions = new Map(
    (posList.items ?? [])
      .filter((p) => symbols.includes(String(p.symbol)))
      .map((p) => [
        String(p.symbol),
        {
          qty: Number(p.qty ?? 0),
          qtyText: String(p.qty ?? '0'),
          // USD market value from the venue. qty alone is not USD:
          // USD-JPY qty is base-currency units (6000 = $6,000 long),
          // so qty * price would overstate it ~163x and every
          // rebalance order would breach the 25% size cap.
          marketValue: Number(p.market_value ?? 0),
        },
      ]),
  );

  const signals = [];
  for (const pair of PAIRS) {
    const s = await momentum24h(pair.kraken);
    const sign = pair.invert ? -1 : 1;
    signals.push({ ...pair, price: s.price, mom: sign * s.mom, score: sign * (s.mom + 0.5 * s.trend) });
    console.log(`${pair.symbol} price=${s.price} mom24h=${(sign * s.mom * 100).toFixed(3)}%`);
  }
  signals.sort((a, b) => b.score - a.score);
  const targets = new Map(symbols.map((s) => [s, 0]));
  targets.set(signals[0].symbol, equity * 0.06);
  if (signals[2].mom < 0) targets.set(signals[2].symbol, -equity * 0.03);

  let fills = 0;
  for (const { symbol, price } of signals) {
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0', marketValue: 0 };
    const current = pos.marketValue;
    const delta = targets.get(symbol) - current;
    if (Math.abs(delta) < equity * 0.003) continue;
    state.seq += 1;
    const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
    const order =
      delta > 0
        ? { client_order_id: clientOrderId, symbol, asset_class: 'fx', side: 'buy', type: 'market', notional: delta.toFixed(2), time_in_force: 'gtc' }
        : {
            client_order_id: clientOrderId,
            symbol,
            asset_class: 'fx',
            side: 'sell',
            type: 'market',
            ...(targets.get(symbol) === 0 && pos.qty > 0
              ? { qty: pos.qtyText }
              : { notional: Math.abs(delta).toFixed(2) }),
            time_in_force: 'gtc',
          };
    try {
      const accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(order),
      });
      if (Number(accepted.order?.filled_qty ?? 0) > 0) fills += 1;
      console.log(`${order.side} ${symbol} id=${clientOrderId} status=${accepted.order?.status} filled_qty=${accepted.order?.filled_qty}`);
    } catch (err) {
      console.error(`${symbol} order refused: ${err.message}`);
    }
  }
  console.log(`cycle done equity=${equity} fills_this_cycle=${fills}`);
  return fills;
}

async function main() {
  const state = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey: requiredEnv('CT_API_KEY'),
    commit8: requiredEnv('RACE_COMMIT8').toLowerCase(),
    seq: Math.floor(Date.now() / 1000),
  };
  if (!/^[0-9a-f]{8}$/.test(state.commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 21600);
  console.log(`Northstar Forex bot commit8=${state.commit8} poll=${pollSec}s`);
  while (true) {
    try {
      await step(state);
    } catch (err) {
      console.error(`cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
