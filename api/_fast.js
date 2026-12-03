// Actual results straight from the agencies (BLS, BEA), which publish at release time.
// FRED stays the fallback; it often lags the release by 10–25 minutes.
//   BLS: api.bls.gov (free key BLS_API_KEY recommended; without it, about 25 requests a day)
//   BEA: apps.bea.gov/api (free key BEA_API_KEY required)

// Values come back in the same units as the FRED series they stand in for.
const FAST = {
  nfp:          { src: "bls", id: "CES0000000001" },
  unrate:       { src: "bls", id: "LNS14000000" },
  ahe:          { src: "bls", id: "CES0500000003" },
  jolts:        { src: "bls", id: "JTS000000000000000JOL" },
  core_pce_mom: { src: "bea", table: "T20804", freq: "M", line: /excluding food and energy/i },
  core_pce_yoy: { src: "bea", table: "T20804", freq: "M", line: /excluding food and energy/i },
  pce_mom:      { src: "bea", table: "T20804", freq: "M", lineNumber: "1" },
  pce_yoy:      { src: "bea", table: "T20804", freq: "M", lineNumber: "1" },
  income:       { src: "bea", table: "T20600", freq: "M", lineNumber: "1" },
  spending:     { src: "bea", table: "T20600", freq: "M", line: /^personal consumption expenditures$/i },
  gdp:          { src: "bea", table: "T10101", freq: "Q", lineNumber: "1" },
  gdp_price:    { src: "bea", table: "T10104", freq: "Q", lineNumber: "1" },
};

// "2026M10" / "2026Q3" / BLS {year, period:"M10"} → first day of the period.
function periodDate(year, period) {
  const m = String(period).match(/^([MQ])(\d{1,2})$/);
  if (!m) return null;
  const month = m[1] === "M" ? Number(m[2]) : (Number(m[2]) - 1) * 3 + 1;
  if (month < 1 || month > 12) return null;
  return `${year}-${String(month).padStart(2, "0")}-01`;
}

function num(v) {
  const n = parseFloat(String(v).replace(/,/g, ""));
  return isFinite(n) ? n : null;
}

// BLS v2 answer → { seriesId: [{date, value}] newest first }
function parseBls(json) {
  const out = {};
  for (const s of json?.Results?.series || []) {
    out[s.seriesID] = (s.data || [])
      .map((d) => ({ date: periodDate(d.year, d.period), value: num(d.value) }))
      .filter((d) => d.date && d.value != null)
      .sort((a, b) => (a.date < b.date ? 1 : -1));
  }
  return out;
}

// BEA GetData answer → [{date, value}] newest first for the line asked for.
function parseBea(json, spec) {
  const rows = json?.BEAAPI?.Results?.Data || [];
  const pick = rows.filter((r) => (spec.lineNumber ? String(r.LineNumber) === spec.lineNumber : spec.line.test(String(r.LineDescription || "").trim())));
  // A description can match more than one line; keep the first line number that matches.
  const line = pick[0]?.LineNumber;
  return pick
    .filter((r) => r.LineNumber === line)
    .map((r) => {
      const m = String(r.TimePeriod).match(/^(\d{4})([MQ]\d{1,2})$/);
      return { date: m ? periodDate(m[1], m[2]) : null, value: num(r.DataValue) };
    })
    .filter((d) => d.date && d.value != null)
    .sort((a, b) => (a.date < b.date ? 1 : -1));
}

// Fetch what the given spec keys need. Returns { specKey: {source, obs:[{date,value}]} }.
async function fetchFast(keys, { fetchImpl = fetch, blsKey = process.env.BLS_API_KEY, beaKey = process.env.BEA_API_KEY, now = Date.now(), notes = [] } = {}) {
  const out = {};
  const year = new Date(now).getUTCFullYear();
  const wanted = [...new Set(keys)].filter((k) => FAST[k]);

  const blsIds = [...new Set(wanted.filter((k) => FAST[k].src === "bls").map((k) => FAST[k].id))];
  if (blsIds.length) {
    try {
      const body = { seriesid: blsIds, startyear: String(year - 1), endyear: String(year) };
      if (blsKey) body.registrationkey = blsKey;
      const r = await fetchImpl("https://api.bls.gov/publicAPI/v2/timeseries/data/", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (!r.ok) throw new Error(`BLS returned ${r.status}`);
      const json = await r.json();
      if (json.status && json.status !== "REQUEST_SUCCEEDED") throw new Error(`BLS: ${(json.message || []).join(" ") || json.status}`);
      const series = parseBls(json);
      for (const k of wanted) if (FAST[k].src === "bls" && series[FAST[k].id]?.length) out[k] = { source: "BLS", obs: series[FAST[k].id] };
    } catch (e) { notes.push(String(e.message || e)); }
  }

  const beaTables = [...new Set(wanted.filter((k) => FAST[k].src === "bea").map((k) => `${FAST[k].table}|${FAST[k].freq}`))];
  if (beaTables.length && !beaKey) notes.push("Faster PCE and GDP results need a free BEA API key (BEA_API_KEY).");
  if (beaTables.length && beaKey) {
    await Promise.all(beaTables.map(async (tf) => {
      const [table, freq] = tf.split("|");
      try {
        const q = new URLSearchParams({ UserID: beaKey, method: "GetData", datasetname: "NIPA", TableName: table, Frequency: freq, Year: `${year - 1},${year}`, ResultFormat: "JSON" });
        const r = await fetchImpl(`https://apps.bea.gov/api/data/?${q}`);
        if (!r.ok) throw new Error(`BEA returned ${r.status}`);
        const json = await r.json();
        const err = json?.BEAAPI?.Results?.Error || json?.BEAAPI?.Error;
        if (err) throw new Error(`BEA: ${err.APIErrorDescription || JSON.stringify(err).slice(0, 120)}`);
        for (const k of wanted) {
          const s = FAST[k];
          if (s.src !== "bea" || s.table !== table || s.freq !== freq) continue;
          const obs = parseBea(json, s);
          if (obs.length) out[k] = { source: "BEA", obs };
        }
      } catch (e) { notes.push(String(e.message || e)); }
    }));
  }
  return out;
}

module.exports = { FAST, periodDate, parseBls, parseBea, fetchFast };
