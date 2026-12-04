import { NextResponse } from "next/server";
import { getSupabase } from "@/lib/supabase";
import { getSession } from "@/lib/auth";
import { getActiveTerm } from "@/lib/term";
import { entryCost } from "@/lib/calc";
import { selectAll } from "@/lib/selectAll";
import { EMP_LABELS } from "@/lib/constants";
import { buildCostSummaryWorkbook } from "@/lib/buildCostSummaryXlsx";
import { readSignatories } from "@/lib/signatories";
import { computeClaims, loadFrozenMap } from "@/lib/scholarshipClaims";

export const runtime = "nodejs";

// GET /api/admin/summary?month=YYYY-MM&term=<code>&curriculum=<id>&type=<emp>
// Downloads an .xlsx cost summary for the month, broken down by employment
// type — ONLY confirmed (ยืนยันนำส่งแล้ว) user×section units of that month.
// Same data + scholarship conversion as the admin overview.
export async function GET(req) {
  const s = await getSession();
  if (!s || s.role !== "admin") return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const supabase = getSupabase();
  const sp = req.nextUrl.searchParams;
  const month = sp.get("month") || new Date().toISOString().slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(month)) return NextResponse.json({ error: "รูปแบบเดือนไม่ถูกต้อง" }, { status: 400 });
  const curriculum = sp.get("curriculum") || "";
  const type = sp.get("type") || "";

  const active = await getActiveTerm(supabase);
  const term = sp.get("term") || active.code;

  const [yy, mm] = month.split("-").map(Number);
  const monthStart = `${month}-01`;
  const monthEnd = new Date(Date.UTC(yy, mm, 0)).toISOString().slice(0, 10);

  const [entriesRes, subsRes, cfgRes, curRes] = await Promise.all([
    // paged: a busy month can pass PostgREST's 1,000-row cap
    selectAll(() => supabase
      .from("timesheet_entries")
      .select(
        `id, work_date, remark, hours,
         user:users ( id, title, full_name, employment_type, email, student_id, tor_number ),
         section:sections (
           id, section, teaching_type, curriculum_id, start_time, end_time, rate, tor_number,
           course:courses ( code, name ),
           curriculum:curricula ( id, code, name )
         )`
      )
      .eq("semester", term)
      .gte("work_date", monthStart)
      .lte("work_date", monthEnd)),
    supabase.from("submissions").select("user_id, section_id").eq("term", term).eq("month", month),
    supabase.from("settings").select("key, value").in("key", ["scholarship_rate"]),
    supabase.from("curricula").select("id, code"),
  ]);
  if (entriesRes.error) return NextResponse.json({ error: entriesRes.error.message }, { status: 500 });
  if (subsRes.error) return NextResponse.json({ error: "submissions: " + subsRes.error.message }, { status: 500 });

  let rows = (entriesRes.data || []).sort((a, b) => a.work_date.localeCompare(b.work_date) || a.id - b.id);
  if (curriculum) rows = rows.filter((r) => String(r.section?.curriculum_id) === String(curriculum));
  if (type) rows = rows.filter((r) => r.user?.employment_type === type);

  // ---- scholarship conversion (same rule as /api/admin/timesheets) ----
  const kv = Object.fromEntries((cfgRes.data || []).map((x) => [x.key, x.value]));
  const RATE = Number(kv.scholarship_rate) || 50;
  const round2 = (n) => Math.round(n * 100) / 100;

  const confirmed = new Set((subsRes.data || []).map((x) => `${x.user_id}|${x.section_id}`));
  // Only units the TA (or admin) has confirmed for this month are included.
  rows = rows.filter((r) => confirmed.has(`${r.user?.id}|${r.section?.id}`));

  // ทุน ป.ตรี: ยอดเบิก of every (user, section, month) of the term — the same rule as every
  // other screen (nearest 0.5 h per month, the latest month settles the term rounded down,
  // confirmed months keep their frozen amount).
  const termEntRes = await selectAll(() =>
    supabase
      .from("timesheet_entries")
      .select("id, user_id, section_id, work_date, hours, section:sections ( start_time, end_time, rate )")
      .eq("semester", term)
  );
  const termEntries = (termEntRes.data || []).filter((e) => e.section);
  const claims = computeClaims(
    termEntries.map((e) => ({ uid: e.user_id, sid: e.section_id, month: e.work_date.slice(0, 7), cost: entryCost(e.section, e) })),
    await loadFrozenMap(supabase, term),
    RATE
  );
  const converted = {};
  rows.forEach((r) => {
    if (r.user?.employment_type !== "SCHOLARSHIP") return;
    const key = `${r.user.id}|${r.section?.id}`;
    const c = claims[`${key}|${month}`];
    if (c) converted[key] = { hours: c.hours, money: c.money };
  });
  const claimBySection = {}; // sid -> money claimed over the whole term
  Object.entries(claims).forEach(([key, c]) => {
    const sid = key.split("|")[1];
    claimBySection[sid] = round2((claimBySection[sid] || 0) + c.money);
  });

  // ---- budget (whole term) for EVERY section assigned to TAs of the selected type/curriculum ----
  // Not limited to the sections confirmed this month, so งบเต็ม / ใช้ไปทั้งเทอม / คงเหลือ
  // in the per-type table describe the whole term (and match the whole-term files).
  const budgets = {};          // sid -> { budget, used, remaining }  (used in the detail rows)
  const termBudgetByType = {}; // emp -> { budget, used, remaining } (used in the per-type table)
  {
    const assignsRes = await supabase
      .from("assignments")
      .select(`section_id, user:users ( id, employment_type, active, role ), section:sections ( id, expected_cost, curriculum_id )`)
      .eq("semester", term);
    let assigns = (assignsRes.data || []).filter((a) => a.user && a.section && a.user.active !== false && a.user.role === "user");
    if (curriculum) assigns = assigns.filter((a) => String(a.section.curriculum_id) === String(curriculum));
    if (type) assigns = assigns.filter((a) => a.user.employment_type === type);
    const secType = {}; // sid -> employment_type of the assigned TA
    assigns.forEach((a) => { if (!secType[a.section.id]) secType[a.section.id] = a.user.employment_type; });
    const sectionIds = Object.keys(secType).map(Number);
    if (sectionIds.length) {
      const used = {};
      termEntries.forEach((e) => {
        if (!secType[e.section_id]) return;
        used[e.section_id] = round2((used[e.section_id] || 0) + entryCost(e.section, e));
      });
      assigns.forEach((a) => {
        const sec = a.section;
        if (budgets[sec.id]) return;
        const emp = secType[sec.id];
        const budget = sec.expected_cost == null ? null : Number(sec.expected_cost);
        // ทุน ป.ตรี -> "ใช้ไป" is the claimable amount (converted), other types = real cost
        const u = emp === "SCHOLARSHIP" ? (claimBySection[sec.id] || 0) : (used[sec.id] || 0);
        budgets[sec.id] = { budget, used: u, remaining: budget == null ? null : round2(budget - u) };
        const t = termBudgetByType[emp] || (termBudgetByType[emp] = { budget: 0, used: 0, remaining: 0 });
        t.used = round2(t.used + u);
        if (budget != null) { t.budget = round2(t.budget + budget); t.remaining = round2(t.remaining + (budget - u)); }
      });
    }
  }

  const curLabel = curriculum
    ? (curRes.data || []).find((c) => String(c.id) === String(curriculum))?.code || curriculum
    : "";

  const { f07 } = await readSignatories(supabase);

  const buffer = await buildCostSummaryWorkbook({
    rows, converted, confirmed, budgets, termBudgetByType, term, month, scholarshipRate: RATE, f07,
    filters: { curriculumLabel: curLabel, typeLabel: type ? EMP_LABELS[type] || type : "" },
  });

  const [ynum, mnum] = month.split("-");
  const parts = ["สรุปค่าใช้จ่าย_แยกประเภท", term.replace("/", "-"), `${mnum}_${ynum}`];
  if (curLabel) parts.push(curLabel);
  if (type) parts.push(type);
  const filename = parts.join("_").replace(/[\\/:*?"<>|]+/g, "_") + ".xlsx";

  return new NextResponse(buffer, {
    status: 200,
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "Content-Length": String(buffer.length),
    },
  });
}
