"use strict";
// myTDS page. Three copies share this file:
//   server  the desktop page served by the Python app (run_mytds.py); results come from /api/*
//   pwa     the phone app (installed from a web link); results come from engine.js, offline
//   file    the single-file copy (myTDS-offline.html); results come from engine.js, offline
// The build (tools/build_mobile.py) sets window.MYTDS_MODE for the two offline copies.
const MODE = window.MYTDS_MODE || "server";
const OFFLINE = MODE !== "server";
document.body.classList.add("mode-" + MODE);
if (OFFLINE) document.body.classList.add("mode-offline");
const nojs = document.getElementById("nojs");   // the page says "not working" until this script runs
if (nojs) nojs.remove();

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));

// ---------------------------------------------------------------- tabs
document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => {
  document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x === b));
  document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === "tab-" + b.dataset.tab));
}));

// ---------------------------------------------------------------- code boxes, in TDS's order: SDx1-12, Proc1-20
function boxes(id, prefix, n, inputmode) {
  const g = $(id);
  for (let i = 1; i <= n; i++) {
    const l = document.createElement("label");
    l.innerHTML = `${prefix}${i}<input name="${prefix.toLowerCase()}${i}" class="code" autocapitalize="characters"` +
                  ` spellcheck="false"${inputmode ? ` inputmode="${inputmode}"` : ""}>`;
    g.appendChild(l);
  }
}
boxes("#sdxgrid", "SDx", 12, "");
boxes("#procgrid", "Proc", 20, "tel");        // the phone keypad with + for extensions such as 8622+21
document.querySelectorAll(".more").forEach((b) => b.addEventListener("click", () => {
  $("#" + b.dataset.grid).classList.add("expanded");
  b.classList.add("hidden");
}));

// ---------------------------------------------------------------- the engine: Python server or engine.js
let engineReady = !OFFLINE;
let engineInfo = null;

async function loadEngine() {
  const go = $("#go");
  go.disabled = true;
  go.textContent = "กำลังโหลดข้อมูล…";
  try {
    let data;
    if (window.MYTDS_DATA_GZ_B64) {                       // single file: gzip + base64 inside the page
      const bin = Uint8Array.from(atob(window.MYTDS_DATA_GZ_B64), (ch) => ch.charCodeAt(0));
      const stream = new Blob([bin]).stream().pipeThrough(new DecompressionStream("gzip"));
      data = JSON.parse(await new Response(stream).text());
      window.MYTDS_DATA_GZ_B64 = null;                     // free the copy
    } else {
      data = await (await fetch("static/engine_data.json")).json();
    }
    showHealth(MyTDSEngine.load(data));
    engineReady = true;
    go.disabled = false;
    go.textContent = "หา DRG";
  } catch (e) {
    go.textContent = "โหลดข้อมูลไม่สำเร็จ";
    const h = $("#health");
    h.textContent = "โหลดตัวคำนวณไม่สำเร็จ: " + e + " — ลองเปิดด้วย Chrome หรือ Safari รุ่นใหม่";
    h.className = "banner bad";
  }
}

async function groupOne(c) {
  if (OFFLINE) return MyTDSEngine.group(c);
  return (await fetch("api/group", {method: "POST", headers: {"Content-Type": "application/json"},
                                    body: JSON.stringify(c)})).json();
}

function showAbout() {
  const info = engineInfo || {};
  const parts = [];
  if (info.version) parts.push("myTDS " + info.version);
  if (info.tdrg_version_books || info.tdrg_books) parts.push("TDRG " + (info.tdrg_version_books || info.tdrg_books));
  if (info.built) parts.push("ตารางข้อมูลสร้างเมื่อ " + info.built);
  if (window.MYTDS_BUILT) parts.push("แพ็กเกจสร้างเมื่อ " + window.MYTDS_BUILT);
  $("#about_build").textContent = parts.join(" · ");
}

async function health() {
  try {
    showHealth(await (await fetch("api/health")).json());
  } catch (e) { /* server not ready */ }
}

function showHealth(h) {
    const parts = [];
    if (h.mdcs_missing.length) parts.push(`MDC ที่ยังคำนวณไม่ได้: ${h.mdcs_missing.join(", ")}`);
    else parts.push("ถอดแผนผังครบทุก MDC แล้ว");
    if (h.tds_check) parts.push(h.tds_check.text);
    if (OFFLINE) parts.push("คำนวณในเครื่องนี้ ไม่ต้องต่อเน็ต");
    parts.push(`ตารางข้อมูลสร้างเมื่อ ${h.data_built}`);
    if (h.reload_error) parts.unshift("ไฟล์ logic/data ที่แก้ล่าสุดโหลดไม่ได้ ยังใช้ชุดเดิมอยู่: " + h.reload_error);
    const el = $("#health");
    el.textContent = parts.join(" · ");
    el.classList.remove("hidden");
    if ((h.tds_check && h.tds_check.state === "changed") || h.reload_error) el.className = "banner bad";
    engineInfo = {version: h.version, tdrg_books: h.tdrg_books, built: h.data_built};
    showAbout();
}

// "หา DRG" starts disabled in the HTML, so a page whose scripts are blocked cannot send the form anywhere
if (OFFLINE) loadEngine(); else { $("#go").disabled = false; health(); }

// ---------------------------------------------------------------- one case
function caseFromForm() {
  const f = new FormData($("#caseform"));
  const v = (k) => (f.get(k) || "").trim();
  const sdx = [], proc = [];
  for (let i = 1; i <= 12; i++) if (v("sdx" + i)) sdx.push(v("sdx" + i));
  for (let i = 1; i <= 20; i++) if (v("proc" + i)) proc.push(v("proc" + i));
  const c = {pdx: v("pdx"), sdx, proc};
  for (const k of ["age", "age_days", "sex", "discht", "admwt", "los_days", "los_hours"]) c[k] = v(k) || null;
  return c;
}

// LOSHr: digits typed in one run become hh:mm, 1234 -> 12:34 (PATT 2026-12-18; helpers in loshr.js)
const losHr = $('#caseform [name="los_hours"]');
losHr.addEventListener("focus", () => setTimeout(() => losHr.select(), 0));   // typing replaces the old time
losHr.addEventListener("input", () => {
  const f = formatLosHr(losHr.value, losHr.selectionStart);
  if (f.value !== losHr.value) {
    losHr.value = f.value;
    losHr.setSelectionRange(f.caret, f.caret);
  }
  markLosHr("");
});
losHr.addEventListener("blur", () => {
  const f = finishLosHr(losHr.value);
  losHr.value = f.value;
  markLosHr(f.problem);
});
function markLosHr(problem) {
  losHr.classList.toggle("bad", !!problem);
  losHr.title = problem;
}

// A result is shown only while the form still holds the data it was calculated from (PATT Q75 ก).
let shown = false;   // a result is on screen
let edits = 0;       // counts changes, so a reply that arrives after a change is not shown
const STALE = "ข้อมูลเปลี่ยนแล้ว กดคำนวณใหม่";
function clearResult(note) {
  show({detail: [], inferred: [], resolved: true, status: ""});
  shown = false;
  if (note) {
    $("#o_msg").textContent = note;
    $("#o_msg").className = "msg bad";
  }
}
$("#caseform").addEventListener("input", () => {
  edits++;
  if (shown) clearResult(STALE);
});

$("#caseform").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if (!engineReady) return;
  const f = finishLosHr(losHr.value);       // Enter can send the form before the box is left
  losHr.value = f.value;
  markLosHr(f.problem);
  if (f.problem) {
    clearResult("ยังไม่ได้คำนวณ: " + f.problem);
    return;
  }
  const sent = edits;
  let r;
  try {
    r = await groupOne(caseFromForm());
  } catch (e) {
    clearResult("คำนวณไม่สำเร็จ: " + e);
    return;
  }
  if (sent !== edits) {                     // the form changed while waiting
    clearResult(STALE);
    return;
  }
  show(r);
  shown = true;
  if (matchMedia("(max-width: 1020px)").matches) $("#result").scrollIntoView({behavior: "smooth", block: "start"});
});

function show(r) {
  $("#o_mdc").textContent = r.mdc ?? "-";
  $("#o_drg").textContent = r.drg ?? "-";
  $("#o_name").textContent = r.drg_name ?? "";
  $("#o_rw").textContent = r.rw ?? "-";
  $("#o_wtlos").textContent = r.wtlos ?? "-";
  $("#o_ot").textContent = r.ot ?? "-";
  $("#o_adjrw").textContent = r.adjrw ?? "-";
  $("#o_err").textContent = r.error == null ? "-" : r.error ? `${r.error} ${r.error_text}` : "0";
  $("#o_warn").textContent = r.warning == null ? "-" : r.warning ? `${r.warning} (${(r.warning_codes || []).join("+")})` : "0";
  $("#o_err").parentElement.classList.toggle("on", !!r.error);
  $("#o_warn").parentElement.classList.toggle("on", !!r.warning);
  const msg = $("#o_msg");
  if (!r.resolved) {
    msg.className = "msg bad";
    msg.textContent = "ยังคำนวณเคสนี้ไม่ได้: " + (r.message || r.error || "");
  } else {
    msg.className = "msg";
    msg.textContent = r.status + (r.inferred && r.inferred.length ? ` · ใช้กฎที่หนังสือไม่ได้เขียนชัด ${r.inferred.length} ข้อ (ดูรายละเอียด)` : "");
  }
  if (r.input_notes && r.input_notes.length) {
    msg.textContent += " · ตรวจข้อมูลที่กรอก: " + r.input_notes.join(" ");
    msg.className = "msg bad";
  }
  $("#o_detail").textContent = (r.detail || []).join("\n");
  const inf = $("#o_inferred");
  inf.innerHTML = r.inferred && r.inferred.length
    ? "<h4>กฎที่หนังสือเขียนไม่ชัด ที่ใช้ในเคสนี้ (ต้องยืนยันกับ TDS)</h4><ul>" + [...new Set(r.inferred)].map((x) => `<li>${esc(x)}</li>`).join("") + "</ul>"
    : "";
}

$("#clear").addEventListener("click", () => {
  $("#caseform").reset();
  edits++;
  markLosHr("");
  clearResult("");
});

// ---------------------------------------------------------------- many cases (CSV)
const SAMPLE = "id,pdx,sdx,proc,age,age_days,sex,discht,admwt,los_days,los_hours\n" +
  "1,K581,E119 I10,,56,,2,2,,2,00:00\n" +
  "2,O996,K358,4709,19,,2,1,,3,00:00\n";
$("#sample").addEventListener("click", () => { $("#csvin").value = SAMPLE; });
$("#csvfile").addEventListener("change", async (ev) => {
  const f = ev.target.files[0];
  if (f) $("#csvin").value = await f.text();
});
let csvResult = "";
$("#runcsv").addEventListener("click", async () => {
  if (!engineReady) return;
  if (OFFLINE) {
    const cases = MyTDSCsv.rowsToCases($("#csvin").value).slice(0, MyTDSCsv.MAX_CASES);
    csvResult = MyTDSCsv.resultsToCsv(cases.map((c) => ({id: c.id, ...MyTDSEngine.group(c)})));
  } else {
    const res = await fetch("api/group_csv", {method: "POST", headers: {"Content-Type": "text/csv"}, body: $("#csvin").value});
    csvResult = await res.text();
  }
  const rows = MyTDSCsv.parse(csvResult);
  const head = rows.shift() || [];
  const keep = ["id", "resolved", "mdc", "drg", "drg_name", "rw", "adjrw", "error", "warning", "message"];
  const idx = keep.map((k) => head.indexOf(k));
  $("#csvout").innerHTML = `<p>${rows.length} เคส</p><table><tr>${keep.map((k) => `<th>${esc(k)}</th>`).join("")}</tr>` +
    rows.map((r) => `<tr class="${r[head.indexOf("resolved")] === "False" ? "bad" : ""}">` + idx.map((i) => `<td>${esc(r[i])}</td>`).join("") + "</tr>").join("") + "</table>";
  $("#dlcsv").disabled = false;
});
$("#dlcsv").addEventListener("click", () => {
  const blob = new Blob(["\ufeff" + csvResult], {type: "text/csv"});
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "mytds_results.csv";
  a.click();
});

// ---------------------------------------------------------------- phone app: keep working offline
if (MODE === "pwa" && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => { /* still works online */ });
}
