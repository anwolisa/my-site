// Treasury yields as a bias factor. Rising yields pressure richly valued tech, so they count bearish for NQ.
//   10-year: live, Yahoo Finance ^TNX (CBOE 10-year yield index, in percent)
//   2-year:  official Treasury daily close via FRED (DGS2), published the next business day
const { dateKey } = require("./_levels");
const { fetchChart } = require("./_yahoo");

// Move in basis points that counts as meaningful, per call.
const THRESH = { day: 5, week: 10, month: 20 };
const LOOKBACK = { day: 1, week: 5, month: 21 }; // trading sessions

// chart: Yahoo chart result. Returns live yield and its change vs N sessions back, in basis points.
function tenYear(chart) {
  const tz = chart.meta.exchangeTimezoneName || "America/New_York";
  const q = chart.indicators.quote[0];
  const bars = chart.timestamp.map((t, i) => ({ day: dateKey(t, tz), close: q.close[i] })).filter((b) => b.close != null);
  const price = chart.meta.regularMarketPrice ?? bars[bars.length - 1]?.close;
  const today = chart.meta.regularMarketTime ? dateKey(chart.meta.regularMarketTime, tz) : bars[bars.length - 1]?.day;
  const prior = bars.filter((b) => b.day < today); // completed sessions before the current one
  const chg = (n) => (prior.length >= n ? Math.round((price - prior[prior.length - n].close) * 100) : null);
  return { yield: price, asOf: chart.meta.regularMarketTime || null, change: { day: chg(1), week: chg(5), month: chg(21) } };
}

function twoYear(obs) {
  const v = obs.filter((o) => o.value !== "." && o.value != null).map((o) => ({ date: o.date, y: parseFloat(o.value) }));
  if (!v.length) return null;
  const chg = (n) => (v[n] ? Math.round((v[0].y - v[n].y) * 100) : null);
  return { yield: v[0].y, date: v[0].date, change: { day: chg(1), week: chg(5), month: chg(21) } };
}

function yieldReasons(ten) {
  const out = { day: [], week: [], month: [] };
  if (!ten) return out;
  const words = { day: "since yesterday's close", week: "over 5 sessions", month: "over 21 sessions" };
  for (const k of ["day", "week", "month"]) {
    const bp = ten.change[k];
    if (bp == null || Math.abs(bp) < THRESH[k]) continue;
    out[k].push({ text: `10-year yield ${bp > 0 ? "up" : "down"} ${Math.abs(bp)} bp ${words[k]} (${ten.yield.toFixed(2)}%)`, effect: bp > 0 ? -1 : 1 });
  }
  return out;
}

let twoMemo = { at: 0, data: null };

async function fetchYields({ fetchImpl = fetch, fredKey = process.env.FRED_API_KEY, notes = [] } = {}) {
  let ten = null, two = null;
  await Promise.all([
    (async () => {
      try { ten = tenYear(await fetchChart("^TNX", fetchImpl)); }
      catch (e) { notes.push(`10-year yield: ${e.message}`); }
    })(),
    (async () => {
      if (!fredKey) return;
      // The 2-year changes once a day: refresh it at most hourly.
      if (twoMemo.data && Date.now() - twoMemo.at < 3600e3) { two = twoMemo.data; return; }
      try {
        const r = await fetchImpl(`https://api.stlouisfed.org/fred/series/observations?series_id=DGS2&api_key=${fredKey}&file_type=json&sort_order=desc&limit=30`);
        if (!r.ok) throw new Error(`FRED returned ${r.status}`);
        two = twoYear((await r.json()).observations || []);
        if (two) twoMemo = { at: Date.now(), data: two };
      } catch (e) { two = twoMemo.data; }
    })(),
  ]);
  return { ten, two };
}

module.exports = { THRESH, LOOKBACK, tenYear, twoYear, yieldReasons, fetchYields };
