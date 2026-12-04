import { entryCost } from "@/lib/calc";

// ---------------------------------------------------------------------------
// ทุน ป.ตรี — what a student can claim (ยอดเบิก) per section per month.
//
// Real money (hours × section rate) is converted to hours at the scholarship rate
// (50 ฿/h) and claimed in 0.5-hour steps, so each month rounds a little.
//   • Every month except the latest one that has entries: billed hours rounded to the
//     NEAREST 0.5 h (unchanged rule).
//   • The LATEST month with entries for that section settles the rounding of the whole
//     term: it gets whatever is left of the real money after the earlier months' claims,
//     rounded DOWN to 0.5 h — so the term's total claim never exceeds the real money
//     (and therefore never exceeds the section budget) and is short by less than 25 ฿.
//   • A confirmed month keeps the amount frozen in its document; later months settle
//     against that frozen amount.
// One function so every screen, document and summary agrees.
// ---------------------------------------------------------------------------
const r2 = (n) => Math.round(n * 100) / 100;
export const roundHalf = (n) => Math.round(n * 2) / 2;
export const floorHalf = (n) => Math.floor(n * 2 + 1e-9) / 2;

// entries: [{ uid, sid, month: "YYYY-MM", cost }]   (one per timesheet entry)
// frozen:  { "uid|sid|month": { hours, money } }     (confirmed documents)
// -> { "uid|sid|month": { hours, money, real, days, latest, settled } }
export function computeClaims(entries, frozen = {}, rate = 50) {
  const groups = new Map(); // "uid|sid" -> Map(month -> { real, billed, days })
  for (const e of entries || []) {
    const gk = `${e.uid}|${e.sid}`;
    if (!groups.has(gk)) groups.set(gk, new Map());
    const g = groups.get(gk);
    if (!g.has(e.month)) g.set(e.month, { real: 0, billed: 0, days: 0 });
    const m = g.get(e.month);
    m.real = r2(m.real + e.cost);
    m.billed = r2(m.billed + r2(e.cost / rate));
    m.days += 1;
  }
  const out = {};
  for (const [gk, g] of groups) {
    const months = [...g.keys()].sort();
    const totalReal = r2(months.reduce((a, m) => a + g.get(m).real, 0));
    let claimed = 0; // money claimed by the earlier months
    months.forEach((month, i) => {
      const key = `${gk}|${month}`;
      const m = g.get(month);
      const latest = i === months.length - 1;
      const fz = frozen[key];
      let hours, settled = false;
      if (fz) {
        hours = fz.hours;
      } else if (!latest) {
        hours = roundHalf(m.billed);
      } else {
        hours = Math.max(0, floorHalf(r2(totalReal - claimed) / rate));
        settled = true;
      }
      const money = fz ? fz.money : r2(hours * rate);
      claimed = r2(claimed + money);
      out[key] = { hours, money, real: m.real, days: m.days, latest, settled, frozen: !!fz };
    });
  }
  return out;
}

// frozen_rows of submissions -> { "uid|sid|month": { hours, money, days } }
export function frozenMapFrom(submissions) {
  const map = {};
  (submissions || []).forEach((x) => {
    if (Array.isArray(x.frozen_rows) && x.frozen_rows.length) {
      map[`${x.user_id}|${x.section_id}|${x.month}`] = {
        hours: r2(x.frozen_rows.reduce((a, r) => a + Number(r.hours || 0), 0)),
        money: r2(x.frozen_rows.reduce((a, r) => a + Number(r.money || 0), 0)),
        days: new Set(x.frozen_rows.map((r) => r.work_date)).size,
      };
    }
  });
  return map;
}

// Frozen snapshots of a term (optionally one user). The column comes from migration 007,
// so a database without it simply yields no snapshots.
export async function loadFrozenMap(supabase, term, userId = null) {
  try {
    let q = supabase
      .from("submissions")
      .select("user_id, section_id, month, frozen_rows")
      .eq("term", term)
      .not("frozen_rows", "is", null);
    if (userId != null) q = q.eq("user_id", userId);
    const { data } = await q;
    return frozenMapFrom(data);
  } catch {
    return {};
  }
}

// All claims of ONE scholarship student for a term -> { "sid|month": {...} }.
// `skipFrozen`: [{ section_id, month }] snapshots to ignore (used while (re)confirming
// that very unit, so it is recomputed instead of echoing its old snapshot).
export async function loadUserClaims(supabase, userId, term, rate = 50, skipFrozen = []) {
  const { data: rows } = await supabase
    .from("timesheet_entries")
    .select("id, work_date, hours, section_id, section:sections ( id, start_time, end_time, rate )")
    .eq("user_id", userId)
    .eq("semester", term);
  const frozen = await loadFrozenMap(supabase, term, userId);
  skipFrozen.forEach((s) => { delete frozen[`${userId}|${s.section_id}|${s.month}`]; });
  const entries = (rows || [])
    .filter((e) => e.section)
    .map((e) => ({ uid: userId, sid: e.section_id, month: e.work_date.slice(0, 7), cost: entryCost(e.section, e) }));
  const all = computeClaims(entries, frozen, rate);
  const out = {};
  Object.entries(all).forEach(([k, v]) => { out[k.slice(String(userId).length + 1)] = v; });
  return out;
}

// { sectionId: hours } for one month — the pooled hours the Work time sheet lays out.
export function poolHoursForMonth(userClaims, month) {
  const out = {};
  Object.entries(userClaims || {}).forEach(([k, v]) => {
    const [sid, m] = k.split("|");
    if (m === month) out[sid] = v.hours;
  });
  return out;
}
