"use strict";
// LOSHr typed as one run of digits, the way the TDS screen takes it: 1234 -> 12:34 (PATT 2026-12-18).
// Pure functions only, so tests/loshr.test.mjs can check them without a browser.
(function (g) {
  // While typing: keep the digits (at most 4) and put the colon after the first two.
  // caret = where the cursor was in the raw value; the returned caret sits after the same digits.
  function formatLosHr(raw, caret) {
    const s = String(raw ?? "");
    const c = caret == null ? s.length : caret;
    const before = s.slice(0, c).replace(/\D/g, "").length;
    const d = s.replace(/\D/g, "").slice(0, 4);
    const value = d.length <= 2 ? d : d.slice(0, 2) + ":" + d.slice(2);
    let pos = Math.min(before, d.length);
    if (pos > 2) pos += 1;                       // step over the colon
    return {value, caret: pos};
  }

  // When the box is left or the form is sent. 1-2 digits are whole hours, as the server already
  // reads them ("9" = 9 h), so they are shown as "09:00". A half-typed time is a problem, not a guess.
  function finishLosHr(raw) {
    const s = String(raw ?? "").trim();
    if (!s) return {value: "", problem: ""};
    const m = /^(\d{1,2})(?::(\d{0,2}))?$/.exec(s);
    if (!m) return {value: s, problem: "LOSHr พิมพ์เป็นตัวเลขต่อกัน เช่น 1234 = 12:34"};
    const hh = m[1].padStart(2, "0");
    if (m[2] === undefined || m[2] === "") return {value: hh + ":00", problem: ""};
    if (m[2].length === 1) return {value: s, problem: "LOSHr นาทีต้องมี 2 หลัก เช่น 12:30 ให้พิมพ์ 1230"};
    if (Number(m[2]) > 59) return {value: s, problem: "LOSHr นาทีต้องไม่เกิน 59"};
    return {value: hh + ":" + m[2], problem: ""};
  }

  g.formatLosHr = formatLosHr;
  g.finishLosHr = finishLosHr;
})(globalThis);
