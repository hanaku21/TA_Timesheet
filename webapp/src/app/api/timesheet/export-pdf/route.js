import { NextResponse } from "next/server";
import { getSupabase } from "@/lib/supabase";
import { getSession } from "@/lib/auth";
import { computeDisplayRows } from "@/lib/buildTimesheetXlsx";
import { formPdf, combinedPdf } from "@/lib/exportForms";
import { attachInstructors } from "@/lib/workTimeSheet";
import { loadUserClaims, poolHoursForMonth } from "@/lib/scholarshipClaims";
import { getActiveTerm } from "@/lib/term";
import { fetchFrozenRows, mergeFrozenRows } from "@/lib/frozenRows";
import { readSignatories } from "@/lib/signatories";

export const runtime = "nodejs";

// GET /api/timesheet/export-pdf?month=YYYY-MM&section_id=<optional>&user_id=<optional>
// Same data/logic as the .xlsx export, rendered as a PDF reimbursement form.
export async function GET(req) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const sp = req.nextUrl.searchParams;
  const month = sp.get("month") || new Date().toISOString().slice(0, 7);
  const reqUserId = sp.get("user_id");

  let targetUid = session.uid;
  if (reqUserId && String(reqUserId) !== String(session.uid)) {
    if (session.role !== "admin") {
      return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }
    targetUid = Number(reqUserId);
  }

  const supabase = getSupabase();

  const { data: user } = await supabase
    .from("users")
    .select("id, title, full_name, employment_type, tor_number, student_id")
    .eq("id", targetUid)
    .maybeSingle();
  if (!user) return NextResponse.json({ error: "ไม่พบผู้ใช้" }, { status: 404 });

  const active = await getActiveTerm(supabase);
  const term = sp.get("term") || active.code;

  const [yy, mm] = month.split("-").map(Number);
  const monthStart = `${month}-01`;
  const monthEnd = new Date(Date.UTC(yy, mm, 0)).toISOString().slice(0, 10);

  const sectionId = sp.get("section_id");

  const { data: rows } = await supabase
    .from("timesheet_entries")
    .select(
      `id, work_date, remark, hours,
       section:sections (
         id, section, teaching_type, start_time, end_time, rate, curriculum_id, instructor,
         course:courses ( code, name ),
         curriculum:curricula ( code, name )
       )`
    )
    .eq("user_id", targetUid)
    .eq("semester", term)
    .gte("work_date", monthStart)
    .lte("work_date", monthEnd)
    .order("work_date");

  const { data: blackouts } = await supabase
    .from("blackout_periods")
    .select("start_date, end_date, blackout_curricula ( curriculum_id )")
    .eq("term", term);
  const blk = (blackouts || []).map((b) => ({
    start_date: b.start_date,
    end_date: b.end_date,
    curriculum_ids: (b.blackout_curricula || []).map((c) => c.curriculum_id),
  }));

  const { data: cfg } = await supabase
    .from("settings")
    .select("key, value")
    .in("key", ["scholarship_rate", "scholarship_max_hours"]);
  const kv = Object.fromEntries((cfg || []).map((s) => [s.key, s.value]));
  const payConfig = {
    rate: Number(kv.scholarship_rate) || 50,
    maxHours: Number(kv.scholarship_max_hours) || 8,
  };

  if (user.employment_type === "SCHOLARSHIP") {
    // term-settled hours per section for this month (rounding carried to the latest month)
    payConfig.poolHours = poolHoursForMonth(await loadUserClaims(supabase, targetUid, term, payConfig.rate), month);
  }
  let displayRows = computeDisplayRows({ user, rows: rows || [], month, blackouts: blk, payConfig });
  const frozen = await fetchFrozenRows(supabase, targetUid, term, month);
  displayRows = mergeFrozenRows(displayRows, frozen);
  displayRows = attachInstructors(displayRows, rows); // instructor name for the signature line
  let chosenSec = null;
  if (sectionId) {
    displayRows = displayRows.filter((r) => String(r.section?.id) === String(sectionId));
    chosenSec = displayRows[0]?.section || null;
    if (displayRows.length === 0) {
      return NextResponse.json({ error: "ไม่มีข้อมูลของ section นี้ในเดือนที่เลือก" }, { status: 404 });
    }
  }

  const signatories = await readSignatories(supabase);

  // One section -> single form. All sections -> one form page per section (merged).
  const buffer = chosenSec
    ? await formPdf({ user, month, displayRows, payConfig, signatories })
    : await combinedPdf({ user, month, displayRows, payConfig, signatories });

  const [ynum, mnum] = month.split("-");
  let fnameRaw;
  if (chosenSec) {
    fnameRaw = `${user.full_name} TA_${chosenSec.course?.code || ""}_${chosenSec.section || ""}_${mnum}_${ynum}`;
  } else {
    fnameRaw = `${user.full_name} TA_ทุก section_${mnum}_${ynum}`;
  }
  const filename = fnameRaw.replace(/[\\/:*?"<>|]+/g, "_").trim() + ".pdf";

  return new NextResponse(buffer, {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "Content-Length": String(buffer.length),
    },
  });
}
