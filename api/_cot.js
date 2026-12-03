// CFTC Commitments of Traders (COT): weekly futures positioning by trader type.
// Free, no key: publicreporting.cftc.gov (Socrata). Positions are as of Tuesday, published Friday 3:30 pm ET.

const CFTC = "https://publicreporting.cftc.gov/resource";
const TFF = "gpe5-46if";      // Traders in Financial Futures (stock index futures)
const DISAGG = "72hh-3qpy";   // Disaggregated (commodities such as gold)

// What we show, per market. `scores` marks the groups that feed the NQ bias.
const MARKETS = [
  { id: "NQ", name: "Nasdaq 100 E-mini", dataset: TFF, code: "209742", groups: [
    { key: "am", label: "Asset managers", long: "asset_mgr_positions_long", short: "asset_mgr_positions_short", scores: "trend",
      about: "Pension funds, insurers and mutual funds. Slow money that tends to follow the longer trend." },
    { key: "lf", label: "Leveraged funds", long: "lev_money_positions_long", short: "lev_money_positions_short", scores: "crowding",
      about: "Hedge funds and CTAs. Fast money: extreme positioning often comes before a reversal." },
  ] },
  { id: "ES", name: "S&P 500 E-mini", dataset: TFF, code: "13874A", groups: [
    { key: "am", label: "Asset managers", long: "asset_mgr_positions_long", short: "asset_mgr_positions_short" },
    { key: "lf", label: "Leveraged funds", long: "lev_money_positions_long", short: "lev_money_positions_short" },
  ] },
  { id: "GC", name: "Gold", dataset: DISAGG, code: "088691", groups: [
    { key: "mm", label: "Managed money", long: "m_money_positions_long_all", short: "m_money_positions_short_all",
      about: "Hedge funds and CTAs trading gold." },
  ] },
];

const WEEKS = 53; // a year of reports plus the latest

function cotUrl(m) {
  const q = new URLSearchParams({
    cftc_contract_market_code: m.code,
    $order: "report_date_as_yyyy_mm_dd DESC",
    $limit: String(WEEKS),
  });
  return `${CFTC}/${m.dataset}.json?${q}`;
}

// rows: newest first, as the API returns with the order above.
function summarize(group, rows) {
  const nets = rows
    .map((r) => ({ date: String(r.report_date_as_yyyy_mm_dd || "").slice(0, 10), net: Number(r[group.long]) - Number(r[group.short]) }))
    .filter((x) => x.date && isFinite(x.net));
  if (!nets.length) return null;
  const now = nets[0].net;
  const min = Math.min(...nets.map((x) => x.net));
  const max = Math.max(...nets.map((x) => x.net));
  return {
    key: group.key, label: group.label, about: group.about || "",
    date: nets[0].date,
    net: now,
    change1w: nets[1] ? now - nets[1].net : null,
    change4w: nets[4] ? now - nets[4].net : null,
    // 0 = most short of the past year, 100 = most long.
    index52w: max > min ? Math.round(((now - min) / (max - min)) * 100) : 50,
    weeks: nets.length,
    scores: group.scores || null,
  };
}

// NQ positioning → points for the week and month calls.
function cotReasons(nq) {
  const week = [], month = [];
  if (!nq) return { week, month };
  const am = nq.groups.find((g) => g.scores === "trend");
  const lf = nq.groups.find((g) => g.scores === "crowding");
  const k = (n) => `${n > 0 ? "+" : ""}${(n / 1000).toFixed(1)}K`;
  if (am && am.change1w) {
    const e = am.change1w > 0 ? 1 : -1;
    week.push({ text: `Asset managers ${e > 0 ? "added to" : "cut"} NQ longs last week (${k(am.change1w)} net, CFTC)`, effect: e });
  }
  if (am && am.change4w) {
    const e = am.change4w > 0 ? 1 : -1;
    month.push({ text: `Asset managers' NQ net position ${e > 0 ? "up" : "down"} over 4 weeks (${k(am.change4w)}, CFTC)`, effect: e });
  }
  if (lf && lf.index52w >= 90) month.push({ text: `Leveraged funds near their most long in a year (index ${lf.index52w}): crowded`, effect: -1 });
  if (lf && lf.index52w <= 10) month.push({ text: `Leveraged funds near their most short in a year (index ${lf.index52w}): crowded`, effect: 1 });
  return { week, month };
}

let memo = { at: 0, data: null };

// Fetch all markets; cached for an hour while the server stays warm (the data changes weekly).
async function fetchCot(fetchImpl = fetch, now = Date.now()) {
  if (memo.data && now - memo.at < 3600e3) return memo.data;
  const markets = await Promise.all(MARKETS.map(async (m) => {
    try {
      const r = await fetchImpl(cotUrl(m), { headers: { "User-Agent": "Mozilla/5.0 (my-site cot)" } });
      if (!r.ok) throw new Error(`CFTC returned ${r.status}`);
      const rows = await r.json();
      return { id: m.id, name: m.name, groups: m.groups.map((g) => summarize(g, rows)).filter(Boolean) };
    } catch (e) {
      return { id: m.id, name: m.name, groups: [], error: String(e.message || e) };
    }
  }));
  const data = { markets, reportDate: markets.find((m) => m.groups[0])?.groups[0].date || null };
  if (markets.some((m) => m.groups.length)) memo = { at: now, data };
  return data;
}

module.exports = { MARKETS, cotUrl, summarize, cotReasons, fetchCot };
