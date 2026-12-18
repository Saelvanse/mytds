"use strict";
// CSV in and out for the "many cases" tab, in the page itself so the offline copies need no server.
// rowsToCases / resultsToCsv mirror server.py's csv_rows_to_cases / results_to_csv (Python's csv module,
// excel dialect); tests/csvio.test.mjs compares them with the Python functions.
(function (g) {
  const CSV_OUT = ["id", "resolved", "mdc", "dc", "drg", "drg_name", "pcl", "rw", "adjrw", "wtlos", "ot", "rw0d", "of",
                   "error", "error_text", "warning", "message", "inferred", "input_notes", "status"];
  const MAX_CASES = 20000;

  // Python csv.reader, excel dialect: quotes only open a field at its start, "" inside quotes is a quote,
  // text after a closing quote is kept, \r\n, \n and \r end a row, a blank line is an empty row [].
  function parse(text) {
    const rows = [];
    let row = [], field = "", i = 0, inQuotes = false, started = false, quoted = false;
    const s = String(text ?? "");
    const endField = () => { row.push(field); field = ""; quoted = false; };
    const endRow = () => {
      if (started) endField();
      rows.push(row);
      row = []; started = false;
    };
    while (i < s.length) {
      const ch = s[i];
      if (inQuotes) {
        if (ch === '"') {
          if (s[i + 1] === '"') { field += '"'; i += 2; continue; }
          inQuotes = false; i++; continue;
        }
        field += ch; i++; continue;
      }
      if (ch === '"' && field === "" && !quoted) { inQuotes = true; quoted = true; started = true; i++; continue; }
      if (ch === ",") { started = true; endField(); i++; continue; }
      if (ch === "\r" || ch === "\n") {
        endRow();
        i += (ch === "\r" && s[i + 1] === "\n") ? 2 : 1;
        continue;
      }
      field += ch; started = true; i++;
    }
    if (started || inQuotes) endRow();
    return rows;
  }

  // server.py csv_rows_to_cases
  function rowsToCases(text) {
    const all = parse(String(text ?? "").replace(/^\ufeff+/, ""));
    if (!all.length) return [];
    const names = all[0];
    const cases = [];
    let i = 0;
    for (const values of all.slice(1)) {
      if (!values.length) continue;                       // DictReader skips blank lines
      i++;
      const row = {};
      names.forEach((k, j) => { row[(k || "").trim().toLowerCase()] = (values[j] ?? "").trim(); });
      const get = (k) => (Object.prototype.hasOwnProperty.call(row, k) ? row[k] : null);
      const sdx = [], proc = [];
      for (let j = 1; j <= 12; j++) if (get("sdx" + j)) sdx.push(row["sdx" + j]);
      for (let j = 1; j <= 20; j++) if (get("proc" + j)) proc.push(row["proc" + j]);
      const words = (v) => v.replace(/;/g, " ").replace(/\|/g, " ").split(/\s+/).filter(Boolean);
      if (get("sdx")) sdx.push(...words(row.sdx));
      if (get("proc")) proc.push(...words(row.proc));
      const c = {};
      for (const k of ["pdx", "age", "age_days", "sex", "discht", "admwt", "los", "los_days", "los_hours", "leave_days"]) c[k] = get(k);
      c.id = get("id") || String(i);
      c.sdx = sdx;
      c.proc = proc;
      cases.push(c);
    }
    return cases;
  }

  function cell(v) {
    if (v === null || v === undefined) return "";
    if (v === true) return "True";
    if (v === false) return "False";
    const s = String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  // server.py results_to_csv
  function resultsToCsv(results) {
    const lines = [CSV_OUT.join(",")];
    for (const r of results) {
      lines.push(CSV_OUT.map((k) => {
        if (k === "inferred" || k === "input_notes") return cell([...new Set(r[k] || [])].join(" | "));
        return cell(r[k]);
      }).join(","));
    }
    return lines.join("\r\n") + "\r\n";
  }

  g.MyTDSCsv = {parse, rowsToCases, resultsToCsv, CSV_OUT, MAX_CASES};
})(globalThis);
