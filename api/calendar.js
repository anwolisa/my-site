// GET /api/calendar — this week's US releases (forecast, previous, actual) and
// rules-based NQ bias calls for the day, week and month.
const C = require("./_calendar");
const { computeLevels } = require("./_levels");
const { fetchChart } = require("./_yahoo");
const COT = require("./_cot");
const FAST = require("./_fast");
const Y = require("./_yields");

async function getJson(url, fetchImpl) {
  const res = await fetchImpl(url, { headers: { "User-Agent": "Mozilla/5.0 (my-site calendar)" } });
  if (!res.ok) throw new Error(`${new URL(url).host} returned ${res.status}`);
  return res.json();
}

// FRED results kept while this server instance stays warm, so a busy page doesn't hammer FRED
// (it blocks heavy callers with HTTP 403/429). A series is refreshed every 15 minutes, or every
// minute while one of its releases is out and FRED hasn't posted it yet.
const fredMemo = new Map(); // id -> { at, data }

async function fredSeries(id, key, fetchImpl, { now = Date.now(), urgent = false } = {}) {
  const hit = fredMemo.get(id);
  const ttl = urgent ? 60e3 : 15 * 60e3;
  if (hit && now - hit.at < ttl) return hit.data;
  const q = `series_id=${id}&api_key=${key}&file_type=json`;
  try {
    const [info, obs] = await Promise.all([
      getJson(`${C.FRED}/series?${q}`, fetchImpl),
      getJson(`${C.FRED}/series/observations?${q}&sort_order=desc&limit=14`, fetchImpl),
    ]);
    const data = { lastUpdated: C.parseFredTime(info.seriess?.[0]?.last_updated), obs: obs.observations || [] };
    fredMemo.set(id, { at: now, data });
    return data;
  } catch (e) {
    if (hit) return hit.data; // FRED refused: keep using the last good copy
    throw e;
  }
}

// Last good copy of the weekly feed, kept while this server instance stays warm.
let ffMemo = null;

async function getFF(ffUrl, fetchImpl) {
  try {
    const data = await getJson(ffUrl, fetchImpl);
    if (Array.isArray(data)) ffMemo = data;
    return data;
  } catch (e) {
    if (ffMemo) return ffMemo;
    throw e;
  }
}

async function build({ fetchImpl = fetch, fredKey = process.env.FRED_API_KEY, now = Date.now(), ffUrl = C.FF_URL } = {}) {
  const notes = [];
  const ff = await getFF(ffUrl, fetchImpl);
  const rows = C.buildRows(ff);

  // Actuals from FRED (only for series this week's releases need).
  let fred = null;
  if (fredKey) {
    fred = {};
    const ids = [...new Set(rows.filter((r) => r.spec).map((r) => r.spec.series))];
    // Urgent = a release for this series came out in the last 3 hours.
    const urgentIds = new Set(rows.filter((r) => r.spec && now >= Date.parse(r.date) && now - Date.parse(r.date) < 3 * 3600e3).map((r) => r.spec.series));
    const failed = [];
    await Promise.all(ids.map(async (id) => {
      try { fred[id] = await fredSeries(id, fredKey, fetchImpl, { now, urgent: urgentIds.has(id) }); }
      catch (e) { failed.push(`${id} (${e.message.replace(/^.*returned /, "")})`); }
    }));
    if (failed.length) notes.push({ text: "FRED is busy right now, so some previous values and actual results may be missing. They'll fill in on their own.", detail: `FRED: ${failed.join(", ")}` });
  } else {
    notes.push("Actual results need a free FRED API key (set FRED_API_KEY in Vercel).");
  }
  // Faster actuals straight from BLS/BEA, only for releases out in the last 4 hours that FRED hasn't posted yet.
  let fast = {};
  const pendingKeys = rows.filter((r) => {
    if (!r.spec || !FAST.FAST[r.spec.key] || !fred?.[r.spec.series]) return false;
    const due = Date.parse(r.date), lu = fred[r.spec.series].lastUpdated;
    return now >= due && now - due < 4 * 3600e3 && !(lu && lu >= due);
  }).map((r) => r.spec.key);
  if (pendingKeys.length) fast = await FAST.fetchFast(pendingKeys, { fetchImpl, now, notes });
  const finished = rows.map((r) => C.finishRow(r, fred, now, fast[r.spec?.key]));

  let levels = null;
  try { levels = computeLevels(await fetchChart("NQ=F", fetchImpl)); }
  catch (e) { notes.push(`NQ price: ${e.message}`); }

  // CFTC positioning (weekly).
  let cot = null;
  try { cot = await COT.fetchCot(fetchImpl, now); }
  catch (e) { notes.push(`CFTC: ${e.message}`); }
  const cotPts = COT.cotReasons(cot?.markets.find((m) => m.id === "NQ" && m.groups.length));

  // Treasury yields.
  const yields = await Y.fetchYields({ fetchImpl, fredKey, notes });

  return {
    generatedAt: new Date(now).toISOString(),
    nqPrice: levels?.price ?? null,
    calls: C.buildCalls(finished, levels, now, cotPts, Y.yieldReasons(yields.ten)),
    cot,
    yields,
    events: finished,
    notes,
  };
}

module.exports = async (req, res) => {
  try {
    // Read the feed through our own hour-cached /api/ff endpoint, not the source directly.
    const host = req.headers["x-forwarded-host"] || req.headers.host;
    const ffUrl = host ? `https://${host}/api/ff` : C.FF_URL;
    const data = await build({ ffUrl });
    res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=120");
    res.status(200).json(data);
  } catch (e) {
    res.status(502).json({ error: String(e.message || e) });
  }
};
module.exports.build = build;
