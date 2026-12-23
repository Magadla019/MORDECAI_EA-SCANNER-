// Maps the instrument a signal refers to (e.g. "XAUUSD") onto the name a specific broker uses
// (e.g. "GOLD", "XAUUSDm", "XAUUSD.a"). It only ever matches the SAME instrument:
//   1. exact name, 2. known aliases of that instrument, 3. the same name plus a broker suffix.
// It never substitutes a different instrument. If nothing (or more than one thing) matches it returns null.

const ALIAS_GROUPS = [
  ['XAUUSD', 'GOLD', 'XAUUSDX', 'GOLDUSD'],
  ['XAGUSD', 'SILVER'],
  ['US30', 'DJ30', 'DOW30', 'WS30', 'DJI30', 'USA30', 'US30CASH'],
  ['US500', 'SPX500', 'SP500', 'USA500', 'US500CASH'],
  ['NAS100', 'USTEC', 'US100', 'NDX100', 'USTECH100', 'NASDAQ100', 'NAS100CASH'],
  ['GER40', 'DE40', 'DAX40', 'GER30', 'DE30', 'DAX'],
  ['UK100', 'FTSE100', 'UK100CASH'],
  ['JP225', 'JPN225', 'NIKKEI225', 'NI225', 'JP225CASH'],
  ['USOIL', 'WTI', 'XTIUSD', 'CRUDEOIL', 'USOILCASH'],
  ['UKOIL', 'BRENT', 'XBRUSD'],
  ['BTCUSD', 'BTCUSDT'],
  ['ETHUSD', 'ETHUSDT']
];

// Broker decorations that can follow an instrument name.
const SUFFIXES = ['', '.CASH', '.PRO', '.RAW', '.ECN', '.STD', '.MICRO', '.A', '.B', '.C', '.M', '.I', '.R', '.Z',
                  '_I', '_M', '_C', '_PRO', 'MICRO', 'PRO', 'RAW', 'ECN', 'M', 'C', 'I', 'Z', 'R', '+', '#', '.'];

const norm = s => String(s || '').trim().toUpperCase();

function groupOf(sym) {
  const s = norm(sym);
  return ALIAS_GROUPS.find(g => g.includes(s)) || [s];
}

export function mapSymbol(requested, available) {
  const req = norm(requested);
  if (!req || !Array.isArray(available) || available.length === 0) return { symbol: null, reason: 'NO_SYMBOL_LIST' };

  // Names the requested instrument may go by (try the request as given, then without a broker suffix).
  let names = new Set(groupOf(req));
  for (const suf of SUFFIXES) {
    if (suf && req.endsWith(suf) && req.length - suf.length >= 3) groupOf(req.slice(0, -suf.length)).forEach(n => names.add(n));
  }

  const exact = available.find(a => norm(a.name) === req);
  if (exact) return { symbol: exact.name, reason: 'EXACT', tradable: exact.trade_mode };

  let best = [];
  let bestRank = Infinity;
  for (const a of available) {
    const A = norm(a.name);
    for (const suf of SUFFIXES) {
      if (!A.endsWith(suf)) continue;
      const base = suf ? A.slice(0, -suf.length) : A;
      if (!names.has(base)) continue;
      const rank = (suf.length) + (base === req ? 0 : 1);
      if (rank < bestRank) { bestRank = rank; best = [a]; }
      else if (rank === bestRank && !best.includes(a)) best.push(a);
      break;
    }
  }
  if (best.length === 1) return { symbol: best[0].name, reason: 'MAPPED', tradable: best[0].trade_mode };
  if (best.length > 1) return { symbol: null, reason: 'AMBIGUOUS', candidates: best.map(b => b.name) };
  return { symbol: null, reason: 'UNAVAILABLE' };
}
