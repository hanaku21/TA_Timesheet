import { NextResponse } from "next/server";
import { getSupabase } from "@/lib/supabase";
import { getSession } from "@/lib/auth";
import { costPerDay, isModule, entryCost, entryHours, toRate } from "@/lib/calc";
import { loadUserClaims } from "@/lib/scholarshipClaims";
import { getActiveTerm } from "@/lib/term";

// GET /api/timesheet  (returns ALL of the user's entries; client filters by month)
export async function GET(req) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const supabase = getSupabase();
  const uid = session.uid;
  const term = await getActiveTerm(supabase);

  // Run the independent reads in parallel instead of sequentially.
  const [assignsRes, entriesRes, blackoutsRes, subsRes, torRes, cfgRes] = await Promise.all([
    supabase
      .from("assignments")
      .select(
        `id, start_date, end_date,
         section:sections (
           id, section, teaching_type, teaching_days, start_time, end_time, instructor,
           curriculum_id, rate, expected_cost, tor_number,
           course:courses ( id, code, name ),
           curriculum:curricula ( id, code, name )
         )`
      )
      .eq("user_id", uid)
      .eq("semester", term.code),
    supabase
      .from("timesheet_entries")
      .select("id, section_id, work_date, remark, hours")
      .eq("user_id", uid)
      .eq("semester", term.code)
      .order("work_date"),
    supabase
      .from("blackout_periods")
      .select("id, start_date, end_date, reason, blackout_curricula ( curriculum_id )")
      .eq("term", term.code),
    supabase
      .from("submissions")
      .select("month, section_id")
      .eq("user_id", uid)
      .eq("term", term.code),
    supabase
      .from("tor_periods")
      .select("tor_number, start_date, end_date")
      .eq("term", term.code),
    supabase.from("settings").select("key, value").eq("key", "scholarship_rate"),
  ]);
  const scholarshipRate = Number(cfgRes.data?.[0]?.value) || 50;

  // TOR contract window per tor_number → limits a section's loggable dates.
  const torByNumber = {};
  (torRes.data || []).forEach((t) => {
    torByNumber[t.tor_number] = { start: t.start_date, end: t.end_date };
  });

  const sections = (assignsRes.data || [])
    .filter((a) => a.section)
    .map((a) => {
      const sec = { assignment_id: a.id, start_date: a.start_date, end_date: a.end_date, ...a.section };
      const tp = sec.tor_number ? torByNumber[sec.tor_number] : null;
      sec.tor_start = tp?.start || null;
      sec.tor_end = tp?.end || null;
      return sec;
    });

  const entries = entriesRes.data;
  const blackouts = blackoutsRes.data;

  const blk = (blackouts || []).map((b) => ({
    id: b.id,
    start_date: b.start_date,
    end_date: b.end_date,
    reason: b.reason,
    curriculum_ids: (b.blackout_curricula || []).map((c) => c.curriculum_id),
  }));

  // ทุน ป.ตรี: what each section-month can claim (shared rule; latest month settles the term)
  let claims = null;
  if (session.emp === "SCHOLARSHIP") {
    try { claims = await loadUserClaims(supabase, uid, term.code, scholarshipRate); } catch { claims = null; }
  }

  return NextResponse.json({
    sections,
    entries: entries || [],
    blackouts: blk,
    submissions: (subsRes.data || []).map((s) => ({ month: s.month, section_id: s.section_id })), // confirmed (frozen) section-months
    semester: { start: term.start_date, end: term.end_date, label: term.code },
    scholarshipRate, // ทุน ป.ตรี: claimable amount = pooled hours at this rate (rounded 0.5 h)
    claims, // ทุน ป.ตรี: { "sectionId|YYYY-MM": { hours, money, real, settled } } — ยอดเบิก per month
  });
}

// POST /api/timesheet  { section_id, dates: ["YYYY-MM-DD"], remark }
export async function POST(req) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const supabase = getSupabase();
  const uid = session.uid;
  const term = await getActiveTerm(supabase);
  const body = await req.json();
  const section_id = body.section_id;

  // Accept per-date items [{date, remark, hours}] or legacy {dates, remark}
  let items = [];
  if (Array.isArray(body.items)) {
    items = body.items.filter((i) => i && i.date).map((i) => ({ date: i.date, remark: i.remark || null, hours: i.hours }));
  } else if (Array.isArray(body.dates)) {
    items = body.dates.map((d) => ({ date: d, remark: body.remark || null }));
  }
  // de-duplicate by date (last one wins)
  const byDate = {};
  items.forEach((i) => (byDate[i.date] = i));
  items = Object.values(byDate);
  const dates = items.map((i) => i.date);

  if (!section_id || dates.length === 0) {
    return NextResponse.json({ error: "กรุณาเลือก section และวันที่อย่างน้อย 1 วัน" }, { status: 400 });
  }

  // Freeze check: block saving into any month this section has been confirmed.
  const months = [...new Set(dates.map((d) => d.slice(0, 7)))];
  const { data: frozen } = await supabase
    .from("submissions")
    .select("month")
    .eq("user_id", uid)
    .eq("term", term.code)
    .eq("section_id", section_id)
    .in("month", months);
  if (frozen && frozen.length > 0) {
    return NextResponse.json(
      { error: "เดือนนี้ยืนยันนำส่งแล้ว ไม่สามารถแก้ไขข้อมูลได้ (กรุณาติดต่อผู้ดูแลระบบเพื่อขอแก้ไข)" },
      { status: 423 }
    );
  }

  // verify the section belongs to this user (active term) + load budget fields
  const { data: assign } = await supabase
    .from("assignments")
    .select(
      "id, section:sections ( id, curriculum_id, teaching_type, teaching_days, start_time, end_time, rate, expected_cost, tor_number, curriculum:curricula ( code ) )"
    )
    .eq("user_id", uid)
    .eq("section_id", section_id)
    .eq("semester", term.code)
    .maybeSingle();
  if (!assign || !assign.section) {
    return NextResponse.json({ error: "คุณไม่มีสิทธิ์ในรายวิชา/section นี้" }, { status: 403 });
  }
  const section = assign.section;
  const curriculumId = section.curriculum_id;
  const moduleSection = isModule(section);

  // TOR contract window: if this section's tor_number has a period, dates must
  // fall within [start_date, end_date].
  let torWindow = false;
  if (section.tor_number) {
    const { data: tp } = await supabase
      .from("tor_periods")
      .select("start_date, end_date")
      .eq("tor_number", section.tor_number)
      .eq("term", term.code)
      .maybeSingle();
    if (tp && (tp.start_date || tp.end_date)) {
      torWindow = true;
      const outside = dates.filter(
        (d) => (tp.start_date && d < tp.start_date) || (tp.end_date && d > tp.end_date)
      );
      if (outside.length > 0) {
        const fmt = (s) => (s ? s.split("-").reverse().join("/") : "—");
        return NextResponse.json(
          { error: `มีวันที่อยู่นอกช่วงสัญญา TOR (${fmt(tp.start_date)} – ${fmt(tp.end_date)}): ${outside.join(", ")}` },
          { status: 400 }
        );
      }
    }
  }

  // Term window (same rule the calendar applies): without a TOR contract window, dates must
  // fall inside the term — except DII, which runs on its own calendar.
  const isDii = String(section.curriculum?.code || "").toUpperCase() === "DII";
  if (!torWindow && !isDii && (term.start_date || term.end_date)) {
    const outside = dates.filter(
      (d) => (term.start_date && d < term.start_date) || (term.end_date && d > term.end_date)
    );
    if (outside.length > 0) {
      const fmt = (x) => (x ? x.split("-").reverse().join("/") : "—");
      return NextResponse.json(
        { error: `มีวันที่อยู่นอกช่วงภาคการศึกษา (${fmt(term.start_date)} – ${fmt(term.end_date)}): ${outside.join(", ")}` },
        { status: 400 }
      );
    }
  }

  // MODULE sections require a positive hours value per day
  if (moduleSection) {
    const bad = items.find((i) => !(Number(i.hours) > 0));
    if (bad) {
      return NextResponse.json({ error: "วิชาแบบ Module ต้องกรอกจำนวนชั่วโมง (มากกว่า 0) ทุกวัน" }, { status: 400 });
    }
  } else {
    // for LEC/LAB the hours field is optional, but if given it must be positive
    const bad = items.find((i) => i.hours != null && i.hours !== "" && !(Number(i.hours) > 0));
    if (bad) {
      return NextResponse.json({ error: "จำนวนชั่วโมงต้องมากกว่า 0" }, { status: 400 });
    }
  }
  const hasHours = (i) => i.hours != null && i.hours !== "" && Number(i.hours) > 0;

  // blackout periods + existing entries for this section — fetched in parallel
  const [blackoutsRes, existingRes] = await Promise.all([
    supabase
      .from("blackout_periods")
      .select("start_date, end_date, blackout_curricula ( curriculum_id )")
      .eq("term", term.code),
    supabase
      .from("timesheet_entries")
      .select("work_date, hours")
      .eq("user_id", uid)
      .eq("section_id", section_id),
  ]);
  const blackouts = blackoutsRes.data;

  const isBlocked = (d) =>
    (blackouts || []).some((b) => {
      if (d < b.start_date || d > b.end_date) return false;
      const curs = (b.blackout_curricula || []).map((c) => c.curriculum_id);
      return curs.length === 0 || curs.includes(curriculumId);
    });

  const blockedDates = dates.filter(isBlocked);
  if (blockedDates.length > 0) {
    return NextResponse.json(
      { error: "มีวันที่อยู่ในช่วงห้ามลงเวลา: " + blockedDates.join(", ") },
      { status: 400 }
    );
  }

  // --- budget check (expected_cost cap), entry-aware for module + normal ---
  const budget = section.expected_cost == null ? null : Number(section.expected_cost);

  // existing entries for this section (fetched above) -> used cost,
  // excluding dates being re-submitted (they'll be overwritten).
  const existing = existingRes.data;
  const submitDates = new Set(items.map((i) => i.date));
  const usedCost = (existing || [])
    .filter((e) => !submitDates.has(e.work_date))
    .reduce((a, e) => a + entryCost(section, e), 0);

  const newCost = items.reduce(
    (a, i) => a + entryCost(section, { hours: hasHours(i) ? i.hours : null }),
    0
  );

  // Over budget -> do NOT reject: fit the submission into what is left.
  // Days are taken in date order; the day that crosses the cap gets its hours cut
  // so the section lands exactly on expected_cost, and any later days are dropped.
  const adjusted = []; // [{ date, from, to }]  (hours trimmed)
  const dropped = [];  // dates removed entirely
  if (budget != null) {
    const projected = Math.round((usedCost + newCost) * 100) / 100;
    if (projected > budget + 1e-6) {
      const rate = toRate(section.rate);
      let remaining = Math.round((budget - usedCost) * 100) / 100;
      if (remaining <= 1e-6 || rate <= 0) {
        return NextResponse.json(
          { error: `งบประมาณของวิชานี้ถูกใช้ครบแล้ว (ค่าใช้จ่ายคาดการณ์ ${budget.toLocaleString("th-TH")} บาท ใช้ไปแล้ว ${usedCost.toLocaleString("th-TH")} บาท) ไม่สามารถลงเวลาเพิ่มได้` },
          { status: 400 }
        );
      }
      const fitted = [];
      items.sort((a, b) => a.date.localeCompare(b.date)).forEach((i) => {
        const h = entryHours(section, { hours: hasHours(i) ? i.hours : null });
        const c = Math.round(h * rate * 100) / 100;
        if (remaining <= 1e-6) { dropped.push(i.date); return; }
        if (c <= remaining + 1e-6) {
          fitted.push(i);
          remaining = Math.round((remaining - c) * 100) / 100;
        } else {
          // partial day: hours that exactly use up the remaining budget (2 decimals, rounded down)
          const hh = Math.floor((remaining / rate) * 100) / 100;
          if (hh > 0) {
            fitted.push({ ...i, hours: hh });
            adjusted.push({ date: i.date, from: h, to: hh });
          } else {
            dropped.push(i.date);
          }
          remaining = 0;
        }
      });
      items = fitted;
      if (items.length === 0) {
        return NextResponse.json(
          { error: `งบประมาณคงเหลือ ${Math.round((budget - usedCost) * 100) / 100} บาท ไม่พอสำหรับวันที่เลือก` },
          { status: 400 }
        );
      }
    }
  }

  const rows = items.map((i) => ({
    user_id: uid,
    section_id,
    work_date: i.date,
    remark: i.remark || null,
    hours: hasHours(i) ? Math.round(Number(i.hours) * 100) / 100 : null,
    semester: term.code,
  }));

  const { error } = await supabase
    .from("timesheet_entries")
    .upsert(rows, { onConflict: "user_id,section_id,work_date" });

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true, added: rows.length, adjusted, dropped, budget, used: Math.round((usedCost + newCostOf(rows)) * 100) / 100 });

  function newCostOf(list) {
    return list.reduce((a, r) => a + entryCost(section, r), 0);
  }
}

// DELETE /api/timesheet?id=123
export async function DELETE(req) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const supabase = getSupabase();
  const id = req.nextUrl.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "missing id" }, { status: 400 });

  // Freeze check: can't delete an entry in a confirmed month.
  const { data: ent } = await supabase
    .from("timesheet_entries")
    .select("work_date, semester, section_id")
    .eq("id", id)
    .eq("user_id", session.uid)
    .maybeSingle();
  if (ent) {
    const { data: frozen } = await supabase
      .from("submissions")
      .select("id")
      .eq("user_id", session.uid)
      .eq("term", ent.semester)
      .eq("month", ent.work_date.slice(0, 7))
      .eq("section_id", ent.section_id)
      .maybeSingle();
    if (frozen) {
      return NextResponse.json(
        { error: "เดือนนี้ยืนยันนำส่งแล้ว ไม่สามารถแก้ไขข้อมูลได้" },
        { status: 423 }
      );
    }
  }

  const { error } = await supabase
    .from("timesheet_entries")
    .delete()
    .eq("id", id)
    .eq("user_id", session.uid);

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
