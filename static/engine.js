"use strict";
/* myTDS grouper in JavaScript, for the offline phone app: a line-by-line port of mytds/grouper.py (with
 * expr.py and adjrw.py) that must give exactly what the Python engine gives -- same keys, values, types and
 * strings, including detail / inferred / input_notes and the error messages of odd input.
 *
 *     MyTDSEngine.load(data)      data = the parsed mytds/static/engine_data.json (tools/build_engine_data.py)
 *     MyTDSEngine.group(input)    input = {pdx, sdx: [], proc: [], age, age_days, sex, discht, admwt,
 *                                          los_days, los_hours, los, leave_days} (strings or null)
 *     MyTDSEngine.health()        app, version, MDCs ready, data date (like GET /api/health)
 *
 * Proof that the two engines agree: tools/diff_engines.py (tens of thousands of cases, 0 mismatches required).
 * Python semantics that matter here and are reproduced on purpose: int/float parsing of text (Unicode digits
 * and spaces, "1_0", "inf", "nan"), banker's rounding in _minutes, exact integers (BigInt) for LOS minutes,
 * Decimal arithmetic (28 digits, ROUND_HALF_EVEN in operations, ROUND_HALF_UP where adjrw.py asks for it),
 * dict insertion order, stable sorts, Python's repr() of floats, strings and lists in messages.
 * No dependencies, no build step; runs in browsers (Chrome Android, Safari iOS 16.4+) and in Node.
 */
(function (g) {
  const STATUS = "ค่าจาก myTDS ยังไม่ได้ตรวจเทียบกับโปรแกรม TDS (unverified)";
  const LOSHR_NOTE = "LOSHr is not a readable time: send hh:mm (09:30) or 4 digits (0930); " +
    "1-2 digits are whole hours and a decimal is hours (13.5).";

  // ------------------------------------------------------------------ Python exceptions

  class PyError extends Error {
    constructor(type, msg) { super(msg); this.pyType = type; this.pyMsg = msg; }
  }
  class NeedValue extends PyError {
    constructor(field) { super("NeedValue", field); this.field = field; }
  }
  class Unresolved extends PyError {
    constructor(msg) { super("Unresolved", msg); }
  }

  let T = null;          // the loaded tables
  let U = null;          // Python's Unicode tables

  // ------------------------------------------------------------------ Python text semantics

  function inRanges(flat, cp) {           // flat = [a0, b0, a1, b1, ...] sorted
    let lo = 0, hi = flat.length / 2 - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cp < flat[2 * mid]) hi = mid - 1;
      else if (cp > flat[2 * mid + 1]) lo = mid + 1;
      else return true;
    }
    return false;
  }
  const isSpace = (cp) => U.space.has(cp);
  const decimalValue = (cp) => (cp >= 48 && cp <= 57 ? cp - 48 : (U.decimal.has(cp) ? U.decimal.get(cp) : -1));
  const isDigitChar = (cp) => decimalValue(cp) >= 0 || inRanges(U.digitOnly, cp);
  const isPrintable = (cp) => !inRanges(U.nonprint, cp);

  function pyStrip(s) {
    const a = Array.from(s);
    let i = 0, j = a.length;
    while (i < j && isSpace(a[i].codePointAt(0))) i++;
    while (j > i && isSpace(a[j - 1].codePointAt(0))) j--;
    return (i === 0 && j === a.length) ? s : a.slice(i, j).join("");
  }

  function pyUpper(s) {
    let out = "";
    for (const ch of s) {
      const cp = ch.codePointAt(0);
      if (cp < 128) out += (cp >= 97 && cp <= 122) ? String.fromCharCode(cp - 32) : ch;
      else { const u = U.upper.get(cp); out += u === undefined ? ch : u; }
    }
    return out;
  }

  function pyIsDigit(s) {                 // str.isdigit()
    if (!s) return false;
    for (const ch of s) if (!isDigitChar(ch.codePointAt(0))) return false;
    return true;
  }

  function hex(cp, n) { return cp.toString(16).padStart(n, "0"); }

  function pyRepr(s) {                    // repr(str)
    const q = (s.includes("'") && !s.includes('"')) ? '"' : "'";
    let out = q;
    for (const ch of s) {
      const cp = ch.codePointAt(0);
      if (ch === q || ch === "\\") out += "\\" + ch;
      else if (ch === "\t") out += "\\t";
      else if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (cp < 0x20 || cp === 0x7f) out += "\\x" + hex(cp, 2);
      else if (cp < 0x7f || isPrintable(cp)) out += ch;
      else if (cp <= 0xff) out += "\\x" + hex(cp, 2);
      else if (cp <= 0xffff) out += "\\u" + hex(cp, 4);
      else out += "\\U" + hex(cp, 8);
    }
    return out + q;
  }

  // int() of a text made only of str.isdigit() characters (the only kind grouper.py passes to int())
  function pyIntDigits(s) {
    const a = Array.from(s);
    let ascii = "";
    for (const ch of a) {
      const d = decimalValue(ch.codePointAt(0));
      if (d < 0) throw new PyError("ValueError", "invalid literal for int() with base 10: " + Array.from(pyRepr(s)).slice(0, 200).join(""));
      ascii += d;
    }
    if (a.length > 4300) {
      throw new PyError("ValueError", `Exceeds the limit (4300 digits) for integer string conversion: value has ${a.length} digits; use sys.set_int_max_str_digits() to increase the limit`);
    }
    return BigInt(ascii);
  }

  // int() of a table value such as "06" (the build checks they are "" or two ASCII digits)
  function pyIntStr(s) {
    if (/^[0-9]+$/.test(s)) return Number.parseInt(s, 10);
    throw new PyError("ValueError", "invalid literal for int() with base 10: " + pyRepr(s));
  }

  // float(text): Python's grammar (Unicode digits and spaces, underscores, inf/nan). null if it raises ValueError.
  const FLOAT_RE = /^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;
  const INFNAN_RE = /^([+-]?)(inf|infinity|nan)$/i;
  function pyFloatStr(s) {
    let t = "";
    for (const ch of s) {
      const cp = ch.codePointAt(0);
      if (cp < 128) t += ch;
      else if (isSpace(cp)) t += " ";
      else {
        const d = decimalValue(cp);
        if (d < 0) return null;
        t += d;
      }
    }
    if (t.includes("\0")) return null;
    if (t.includes("_")) {
      let prev = "", out = "";
      const dig = (c) => c >= "0" && c <= "9";
      for (const c of t) {
        if (c === "_") { if (!dig(prev)) return null; }
        else { if (prev === "_" && !dig(c)) return null; out += c; }
        prev = c;
      }
      if (prev === "_") return null;
      t = out;
    }
    t = t.replace(/^[\t\n\v\f\r ]+/, "").replace(/[\t\n\v\f\r ]+$/, "");
    if (!t) return null;
    const m = INFNAN_RE.exec(t);
    if (m) {
      if (m[2].toLowerCase() === "nan") return NaN;
      return m[1] === "-" ? -Infinity : Infinity;
    }
    if (!FLOAT_RE.test(t)) return null;
    return Number(t);
  }

  function pyFloatRepr(x) {               // repr(float)
    if (Number.isNaN(x)) return "nan";
    if (x === Infinity) return "inf";
    if (x === -Infinity) return "-inf";
    if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
    const sign = x < 0 ? "-" : "";
    let s = String(Math.abs(x)), exp = 0;
    const ei = s.indexOf("e");
    if (ei >= 0) { exp = Number.parseInt(s.slice(ei + 1), 10); s = s.slice(0, ei); }
    const dot = s.indexOf(".");
    const ip = dot >= 0 ? s.slice(0, dot) : s;
    let digits = ip + (dot >= 0 ? s.slice(dot + 1) : "");
    let decpt = ip.length + exp;
    let i = 0;
    while (i < digits.length - 1 && digits[i] === "0") { i++; decpt--; }
    digits = digits.slice(i).replace(/0+$/, "") || "0";
    if (decpt <= -4 || decpt > 16) {
      const e = decpt - 1;
      return sign + digits[0] + (digits.length > 1 ? "." + digits.slice(1) : "") + "e" + (e < 0 ? "-" : "+") +
        String(Math.abs(e)).padStart(2, "0");
    }
    if (decpt <= 0) return sign + "0." + "0".repeat(-decpt) + digits;
    if (decpt >= digits.length) return sign + digits + "0".repeat(decpt - digits.length) + ".0";
    return sign + digits.slice(0, decpt) + "." + digits.slice(decpt);
  }

  // Python's view of a JSON value. A JSON number with no fraction below 2**53 is taken as an int, any other as
  // a float (JSON text "2.0" and "2" cannot be told apart after JSON.parse; the web form sends text, so this
  // only matters to API callers that send numbers).
  const isPyInt = (v) => Number.isInteger(v) && Math.abs(v) < 9007199254740992;
  function pyType(v) {
    if (v === null || v === undefined) return "NoneType";
    if (typeof v === "boolean") return "bool";
    if (typeof v === "number") return isPyInt(v) ? "int" : "float";
    if (typeof v === "string") return "str";
    if (Array.isArray(v)) return "list";
    return "dict";
  }
  function pyTruthy(v) {
    if (v === null || v === undefined) return false;
    switch (typeof v) {
      case "boolean": return v;
      case "number": return v !== 0;          // NaN is true, as in Python
      case "bigint": return v !== 0n;
      case "string": return v.length > 0;
      default: return Array.isArray(v) ? v.length > 0 : Object.keys(v).length > 0;
    }
  }
  function pyReprValue(v) {
    if (v === null || v === undefined) return "None";
    if (v === true) return "True";
    if (v === false) return "False";
    if (typeof v === "number") return isPyInt(v) ? String(v) : pyFloatRepr(v);
    if (typeof v === "bigint") return v.toString();
    if (typeof v === "string") return pyRepr(v);
    if (Array.isArray(v)) return "[" + v.map(pyReprValue).join(", ") + "]";
    return "{" + Object.keys(v).map((k) => pyRepr(k) + ": " + pyReprValue(v[k])).join(", ") + "}";
  }
  const pyStr = (v) => (typeof v === "string" ? v : pyReprValue(v));
  const pyFmt = (v) => (v === null ? "None" : String(v));          // f"{x}" for None / int
  function fmt02(n) {                                                // f"{n:02d}"
    const neg = n < 0, s = String(neg ? -n : n);
    return neg ? "-" + s : s.padStart(2, "0");
  }
  const pyListRepr = (arr) => "[" + arr.map(pyRepr).join(", ") + "]";
  const sortedStr = (it) => [...it].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  // _desc_key: code points high to low (codes are ASCII, so UTF-16 order is code point order)
  const cmpDesc = (a, b) => (a > b ? -1 : a < b ? 1 : 0);

  function pyIter(v) {                    // for x in (v or [])
    if (!pyTruthy(v)) return [];
    if (typeof v === "string") return Array.from(v);
    if (Array.isArray(v)) return v;
    if (typeof v === "object") return Object.keys(v);
    throw new PyError("TypeError", `'${pyType(v)}' object is not iterable`);
  }

  function pyEq(a, b) {
    if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
    const na = typeof a === "number" || typeof a === "bigint" || typeof a === "boolean";
    const nb = typeof b === "number" || typeof b === "bigint" || typeof b === "boolean";
    if (na && nb) {
      const x = typeof a === "boolean" ? Number(a) : a, y = typeof b === "boolean" ? Number(b) : b;
      return typeof x === typeof y ? x === y : x == y;   // eslint-disable-line eqeqeq -- BigInt vs Number, exact
    }
    if (typeof a === "string" && typeof b === "string") return a === b;
    return false;
  }

  // ------------------------------------------------------------------ Decimal (Python decimal, prec 28)

  const PREC = 28;
  const ndig = (n) => n.toString().length;
  const pow10 = (n) => 10n ** BigInt(n);

  class Dec {
    constructor(sign, coeff, exp) { this.s = sign; this.c = coeff; this.e = exp; }
    static of(v) {
      if (typeof v === "bigint") return v < 0n ? new Dec(1, -v, 0) : new Dec(0, v, 0);
      if (typeof v === "number") return Dec.of(BigInt(v));
      const m = /^([+-]?)([0-9]*)(?:\.([0-9]*))?$/.exec(v);
      if (!m || (m[2] + (m[3] || "")) === "") throw new PyError("InvalidOperation", "[<class 'decimal.ConversionSyntax'>]");
      const frac = m[3] || "";
      return new Dec(m[1] === "-" ? 1 : 0, BigInt(m[2] + frac), -frac.length);
    }
    signed() { return this.s ? -this.c : this.c; }
    round(drop, mode) {                    // keep all but the last `drop` digits of the coefficient
      const p = pow10(drop);
      let q = this.c / p;
      const r = this.c % p, half = p / 2n;
      let up;
      if (mode === "half_even") up = r > half || (r === half && (q & 1n) === 1n);
      else if (mode === "half_up") up = r >= half;
      else up = this.s === 0 && r !== 0n;           // ceiling
      if (up) q += 1n;
      return q;
    }
    fix() {                                // _fix: round to PREC digits, ROUND_HALF_EVEN
      if (this.c === 0n) return this;
      const n = ndig(this.c);
      if (n <= PREC) return this;
      let q = this.round(n - PREC, "half_even"), e = this.e + n - PREC;
      if (ndig(q) > PREC) { q /= 10n; e += 1; }
      return new Dec(this.s, q, e);
    }
    rescale(exp, mode) {
      if (this.c === 0n) return new Dec(this.s, 0n, exp);
      if (this.e >= exp) return new Dec(this.s, this.c * pow10(this.e - exp), exp);
      return new Dec(this.s, this.round(exp - this.e, mode), exp);
    }
    add(o) {
      const e = Math.min(this.e, o.e);
      if (this.c === 0n && o.c === 0n) return new Dec(Math.min(this.s, o.s), 0n, e).fix();
      if (this.c === 0n) return o.rescale(Math.max(e, o.e - PREC - 1), "half_even").fix();
      if (o.c === 0n) return this.rescale(Math.max(e, this.e - PREC - 1), "half_even").fix();
      const sum = this.signed() * pow10(this.e - e) + o.signed() * pow10(o.e - e);
      if (sum === 0n) return new Dec(0, 0n, e).fix();
      return new Dec(sum < 0n ? 1 : 0, sum < 0n ? -sum : sum, e).fix();
    }
    neg() { return new Dec(this.s ? 0 : 1, this.c, this.e); }
    sub(o) { return this.add(o.neg()); }
    mul(o) {
      const s = this.s ^ o.s, e = this.e + o.e;
      if (this.c === 0n || o.c === 0n) return new Dec(s, 0n, e).fix();
      return new Dec(s, this.c * o.c, e).fix();
    }
    div(o) {
      const s = this.s ^ o.s;
      if (o.c === 0n) throw new PyError("DivisionByZero", "[<class 'decimal.DivisionByZero'>]");
      if (this.c === 0n) return new Dec(s, 0n, this.e - o.e).fix();
      const shift = ndig(o.c) - ndig(this.c) + PREC + 1;
      let exp = this.e - o.e - shift, coeff, rem;
      if (shift >= 0) { const n = this.c * pow10(shift); coeff = n / o.c; rem = n % o.c; }
      else { const dd = o.c * pow10(-shift); coeff = this.c / dd; rem = this.c % dd; }
      if (rem !== 0n) {
        if (coeff % 5n === 0n) coeff += 1n;
      } else {
        const ideal = this.e - o.e;
        while (exp < ideal && coeff % 10n === 0n) { coeff /= 10n; exp += 1; }
      }
      return new Dec(s, coeff, exp).fix();
    }
    cmp(o) {
      const e = Math.min(this.e, o.e);
      const a = this.signed() * pow10(this.e - e), b = o.signed() * pow10(o.e - e);
      return a < b ? -1 : a > b ? 1 : 0;
    }
    ceilInt() { return this.rescale(0, "ceiling").signed(); }
    quantize(exp, mode) {
      if (this.c === 0n) return new Dec(this.s, 0n, exp);
      if (this.e + ndig(this.c) - 1 - exp + 1 > PREC) throw new PyError("InvalidOperation", "[<class 'decimal.InvalidOperation'>]");
      const r = this.rescale(exp, mode);
      if (ndig(r.c) > PREC) throw new PyError("InvalidOperation", "[<class 'decimal.InvalidOperation'>]");
      return r.fix();
    }
    toString() {                           // str(Decimal)
      const sign = this.s ? "-" : "", digs = this.c.toString();
      const left = this.e + digs.length;
      const dot = (this.e <= 0 && left > -6) ? left : 1;
      let ip, fp;
      if (dot <= 0) { ip = "0"; fp = "." + "0".repeat(-dot) + digs; }
      else if (dot >= digs.length) { ip = digs + "0".repeat(dot - digs.length); fp = ""; }
      else { ip = digs.slice(0, dot); fp = "." + digs.slice(dot); }
      const x = left - dot;
      return sign + ip + fp + (x === 0 ? "" : "E" + (x < 0 ? "-" : "+") + Math.abs(x));
    }
  }
  const D = (v) => Dec.of(v);
  const q4 = (x) => x.quantize(-4, "half_up");

  // ------------------------------------------------------------------ adjrw.py

  const B = {M1: ["0.0770", "0.0480"], M2: ["0.1212", "0.0743"], P1: ["0.0904", "0.0584"], P2: ["0.1580", "0.1268"]};

  function coefSet(drg, rw) {
    if (pyIntStr(drg.slice(2, 4)) >= 50) return rw.cmp(D("0.7")) < 0 ? "M1" : "M2";
    return rw.cmp(D("2.0")) < 0 ? "P1" : "P2";
  }

  function adjrw(drg, v, los, minutes) {
    const rw = D(v.rw), rw0d = D(v.rw0d), wtlos = D(v.wtlos), of = D(v.of), ot = D(v.ot);
    const L = D(los);
    const under24 = minutes !== null && minutes < 1440n;
    if (rw.cmp(D(0)) === 0) return [q4(rw).toString(), "error DRG, RW 0"];
    if (under24 || L.cmp(wtlos.div(D(3))) < 0) {
      if (rw0d.cmp(D(0)) === 0) return [q4(rw).toString(), "1.1 low stay, RW0d = 0 -> RW"];
      if (under24) return [q4(rw0d).toString(), "1.2 stay under 24 hours -> RW0d"];
      if (wtlos.cmp(D(3)) > 0) {
        const val = rw0d.add(L.mul(rw.sub(rw0d)).div(D(wtlos.div(D(3)).ceilInt())));
        return [q4(val).toString(), "1.3 low stay: RW0d + LOS*(RW-RW0d)/CEILING(WtLOS/3)"];
      }
      return [q4(rw).toString(), "INFERRED: low stay but WtLOS <= 3, rule 1.3 does not apply -> RW"];
    }
    const set = coefSet(drg, rw);
    const b12 = D(B[set][0]), b23 = D(B[set][1]);
    if (L.cmp(D(3).mul(ot)) > 0) return [q4(rw.add(of.mul(ot).mul(b12.add(b23)))).toString(), `2.3 LOS > 3*OT (cap), ${set}`];
    if (L.cmp(D(2).mul(ot)) > 0) {
      const val = rw.add(of.mul(b12).mul(ot)).add(of.mul(b23).mul(L.sub(D(2).mul(ot))));
      return [q4(val).toString(), `2.2 2*OT < LOS <= 3*OT, ${set}`];
    }
    if (L.cmp(ot) > 0) return [q4(rw.add(of.mul(b12).mul(L.sub(ot)))).toString(), `2.1 OT < LOS <= 2*OT, ${set}`];
    return [q4(rw).toString(), "3 inlier -> RW"];
  }

  // ------------------------------------------------------------------ the condition language (expr.py)

  function evalExpr(n, c) {
    switch (n[0]) {
      case "and":
        for (let i = 1; i < n.length; i++) if (!pyTruthy(evalExpr(n[i], c))) return false;
        return true;
      case "or":
        for (let i = 1; i < n.length; i++) if (pyTruthy(evalExpr(n[i], c))) return true;
        return false;
      case "not":
        return !pyTruthy(evalExpr(n[1], c));
      case "cmp": {
        let value = n[1][0] === "raw" ? c.raw(n[1][1]) : evalExpr(n[1], c);
        for (const [op, rn] of n[2]) {
          const r = evalExpr(rn, c);
          let ok;
          if (op === "is") ok = value === null;              // the build allows `is` only with None
          else if (op === "is not") ok = value !== null;
          else if (op === "in") ok = r.some((e) => pyEq(value, e));
          else if (op === "not in") ok = !r.some((e) => pyEq(value, e));
          else if (value === null || r === null) throw new PyError("ExprError", "a missing value reached a comparison");
          else if (op === "==") ok = pyEq(value, r);
          else if (op === "!=") ok = !pyEq(value, r);
          else {
            const a = typeof value === "boolean" ? Number(value) : value, b = typeof r === "boolean" ? Number(r) : r;
            if (op === "<") ok = a < b;
            else if (op === "<=") ok = a <= b;
            else if (op === ">") ok = a > b;
            else ok = a >= b;
          }
          if (!ok) return false;
          value = r;
        }
        return true;
      }
      case "call":
        return c.call(n[1], n.slice(2));
      case "name":
        return c.need(n[1]);
      case "const":
        return n[1];
      case "tuple":
        return n.slice(1).map((x) => x[1]);
      default:
        throw new Error("unknown node " + n[0]);
    }
  }

  // ------------------------------------------------------------------ input handling (grouper.py)

  function get(inp, k) {
    const v = Object.prototype.hasOwnProperty.call(inp, k) ? inp[k] : null;
    return v === undefined ? null : v;
  }

  function normDx(code) {
    if (!pyTruthy(code)) code = "";
    if (typeof code !== "string") throw new PyError("AttributeError", `'${pyType(code)}' object has no attribute 'strip'`);
    return pyUpper(pyStrip(code)).split(".").join("").split(" ").join("");
  }

  function normProc(code) {
    if (!pyTruthy(code)) code = "";
    if (typeof code !== "string") throw new PyError("AttributeError", `'${pyType(code)}' object has no attribute 'strip'`);
    let s = pyUpper(pyStrip(code)).split(" ").join("");
    let ext = null;
    const i = s.indexOf("+");
    if (i >= 0) {
      const e = s.slice(i + 1);
      s = s.slice(0, i);
      const a = Array.from(e);
      if (a.length === 2 && pyIsDigit(e) && a[0] !== "0" && a[1] !== "0") {
        const m = Number(pyIntDigits(a[0]));
        ext = [m, Number(pyIntDigits(a[1]))];
      } else {
        ext = "bad";
      }
    }
    return [s.split(".").join(""), ext];
  }

  function toIntOrBad(f) {                 // int(f) if f == int(f) else "bad"
    if (Number.isNaN(f)) throw new PyError("ValueError", "cannot convert float NaN to integer");
    if (!Number.isFinite(f)) throw new PyError("OverflowError", "cannot convert float infinity to integer");
    return Number.isInteger(f) ? BigInt(f) : "bad";
  }

  function _int(v) {                       // null | "bad" | BigInt
    if (v === null) return null;
    if (typeof v === "string") {
      if (!pyStrip(v)) return null;
      const f = pyFloatStr(v);
      return f === null ? "bad" : toIntOrBad(f);
    }
    if (typeof v === "boolean") return v ? 1n : 0n;
    if (typeof v === "number") return toIntOrBad(v);
    return "bad";
  }

  function _float(v) {                     // null | "bad" | number
    if (v === null) return null;
    if (typeof v === "string") {
      if (!pyStrip(v)) return null;
      const f = pyFloatStr(v);
      return f === null ? "bad" : f;
    }
    if (typeof v === "boolean") return v ? 1 : 0;
    if (typeof v === "number") return v;
    return "bad";
  }

  function roundHalfEven(x) {              // int(round(x)) for a float
    if (Number.isNaN(x)) throw new PyError("ValueError", "cannot convert float NaN to integer");
    if (!Number.isFinite(x)) throw new PyError("OverflowError", "cannot convert float infinity to integer");
    const fl = Math.floor(x), diff = x - fl;
    let r = fl;
    if (diff > 0.5 || (diff === 0.5 && fl % 2 !== 0)) r = fl + 1;
    return BigInt(r);
  }

  // grouper._hhmm_digits: LOSHr typed as digits only, read as the web form reads it (PATT Q77, 2026-12-18):
  // 1-2 digits whole hours, 4 digits hhmm, 3 or 5+ digits "bad" (930 could be 9:30 or 93:0).
  function _hhmmDigits(s) {                // s: ASCII digits
    if (s.length <= 2) return BigInt(s) * 60n;
    if (s.length === 4 && BigInt(s.slice(2)) < 60n) return BigInt(s.slice(0, 2)) * 60n + BigInt(s.slice(2));
    return "bad";
  }

  function _minutes(hours) {               // BigInt | "bad"
    if (hours === null || (typeof hours === "string" && !pyStrip(hours))) return 0n;
    if (typeof hours === "boolean") return hours ? 60n : 0n;
    if (typeof hours === "number") {
      if (!Number.isFinite(hours) || hours < 0) return "bad";
      if (Number.isInteger(hours)) return _hhmmDigits(BigInt(hours).toString());
      return roundHalfEven(hours * 60);
    }
    if (typeof hours !== "string") return "bad";       // str() of a list or dict never parses
    const s = pyStrip(hours);
    const i = s.indexOf(":");
    if (i < 0) {
      if (/^[0-9]+$/.test(s)) return _hhmmDigits(s);
      if (/^(?:[0-9]*\.[0-9]+|[0-9]+\.)$/.test(s)) return roundHalfEven(Number.parseFloat(s) * 60);   // "13.5" = 13 h 30 min
      return "bad";
    }
    const h = s.slice(0, i), m = s.slice(i + 1);
    if (pyIsDigit(h) && pyIsDigit(m) && pyIntDigits(m) < 60n) return pyIntDigits(h) * 60n + pyIntDigits(m);
    return "bad";
  }

  // ------------------------------------------------------------------ the case

  class Case {
    constructor(out) {
      this.out = out; this.detail = out.detail; this.inferred = out.inferred; this.mdc = null;
      this.age = null; this.age_days = null; this.sex = null; this.discht = null; this.admwt = null;
      this.los = null; this.minutes = null;
    }

    need(name) {
      const v = this[name];
      if (v === null) throw new NeedValue(name);
      return v;
    }
    raw(name) { return this[name]; }

    call(name, args) {
      switch (name) {
        case "pdx_pdc": return this.pdx_pdc(args);
        case "sdx_pdc": return this.sdx_pdc(args);
        case "dx_pdc": return this.pdx_pdc(args) || this.sdx_pdc(args);
        case "pdx_ax": return this.pdx_ax(args);
        case "sdx_ax": return this.sdx_ax(args);
        case "dx_ax": return this.pdx_ax(args) || this.sdx_ax(args);
        case "proc_pdc": return this.proc_pdc(args);
        case "proc_ax": return this.proc_ax(args);
        case "cart": return this.sdx_ax(["99BX"]) && this.proc_ax(["99PEX"]);
        case "cacrx": return this.sdx_ax(["99CX"]) && this.proc_ax(["99PFX"]);
        case "itccrx": return this.proc_ax(["99PGX"]);
        case "or_group": return this.or_group();
        case "or_proc": return this.or_proc();
        case "mdc_proc": return this.mdc_proc();
        case "sdx_in_mdc": return this.sdx_in_mdc();
        default: throw new Error("unknown function " + name);
      }
    }

    rowsOf(code) { const e = T.i10.get(code); return e ? e.rows : null; }

    row(code) {
      const rows = this.rowsOf(code);
      if (!rows) return null;
      if (rows.length === 1) return rows[0];
      if (this.sex === null) throw new NeedValue("sex");
      const want = this.sex === 2 ? "13" : null;
      for (const r of rows) if ((r.mdc === "13") === (want === "13")) return r;
      return rows[0];
    }

    pick(code, fn) {
      const rows = this.rowsOf(code);
      if (!rows) return null;
      const answers = rows.map(fn);
      if (answers.every((a) => pyEq(a, answers[0]))) return answers[0];
      return fn(this.row(code));
    }

    pdx_pdc(pdc) { return pyTruthy(this.pick(this.pdx, (r) => pdc.includes(r.pdc))); }
    sdx_pdc(pdc) { return this.sdx.some((c) => pyTruthy(this.pick(c, (r) => pdc.includes(r.pdc)))); }
    pdx_ax(ax) { return ax.some((a) => { const s = T.axDx.get(a); return !!s && s.has(this.pdx); }); }
    sdx_ax(ax) { return ax.some((a) => { const s = T.axDx.get(a); return !!s && this.sdx.some((c) => s.has(c)); }); }
    sdx_in_mdc() {
      return this.sdx.some((c) => pyTruthy(this.pick(c, (r) => r.mdc !== "" && pyIntStr(r.mdc) === this.mdc)));
    }

    entryOk(ent) {
      const [base, kind, n] = ent;
      if (this.combosFormed.has(base)) return true;
      const p = this.procs.get(base);
      if (p === undefined) return false;
      if (kind === ">") return p.units > n;
      if (kind === "*") return p.settings > n;
      return true;
    }
    proc_pdc(pdc) { return pdc.some((p) => (T.pxEntries.get(p) || []).some((e) => this.entryOk(e))); }
    proc_ax(ax) { return ax.some((a) => (T.axPx.get(a) || []).some((e) => this.entryOk(e))); }
    or_group() { let m = 0; for (const p of this.procs.values()) if (p.procgr > m) m = p.procgr; return m; }
    or_proc() { return this.or_group() >= 1; }
    mdc_proc() {
      for (const pdc of T.pxEntries.keys()) if (T.pdcMdc.get(pdc) === this.mdc && this.proc_pdc([pdc])) return true;
      return false;
    }
  }

  // ------------------------------------------------------------------ validation

  function ageOk(r, age, ageDays) {
    if (r.ageduse) return age > 0 || (ageDays !== null && ageDays >= r.agedmin);
    return r.agemin <= age && age <= r.agemax;
  }

  function sexBad(codeSex, sex) {
    if (codeSex === "M" || codeSex === "F") {
      if (sex === null) return "missing";
      if ((codeSex === "M") !== (sex === 1)) return "wrong";
    }
    return null;
  }

  function validate(inp, out) {
    const c = new Case(out);
    const errors = [], warn = new Set(), d = out.detail;
    if (inp === null || inp === undefined || typeof inp !== "object" || Array.isArray(inp)) {
      throw new PyError("AttributeError", `'${pyType(inp)}' object has no attribute 'get'`);
    }

    // age
    let age = _int(get(inp, "age"));
    let ageDays = _int(get(inp, "age_days"));
    if (age === null || age === "bad" || !(0n <= age && age <= 124n)) { errors.push(6); age = null; }
    if (ageDays === "bad" || (ageDays !== null && !(0n <= ageDays && ageDays <= 365n))) { errors.push(6); ageDays = null; }
    if (age !== null) age = Number(age);
    if (ageDays !== null) ageDays = Number(ageDays);
    if (age === 0 && ageDays === null) {
      errors.push(6);
      out.inferred.push("Age 0 with no Age-Day is an age error (the book: 'If Age = 0, AgeDay is required').");
    }
    c.age = age; c.age_days = ageDays;
    d.push(`Age = ${pyFmt(age)} years, Age-Day = ${ageDays !== null ? ageDays : "-"} days`);

    // sex
    let sex = _int(get(inp, "sex"));
    if (sex !== 1n && sex !== 2n) {
      if (sex !== null) d.push(`Sex '${pyStr(get(inp, "sex"))}' is not 1 or 2`);
      sex = null;
      warn.add(32);
    } else {
      sex = Number(sex);
    }
    c.sex = sex;

    // discharge type
    let discht = _int(get(inp, "discht"));
    if (typeof discht === "bigint" && T.validDischt.has(discht.toString())) discht = Number(discht);
    else { discht = null; warn.add(64); }
    c.discht = discht;

    // admission weight
    let admwt = _float(get(inp, "admwt"));
    if (admwt === "bad" || (admwt !== null && admwt < 0.3)) admwt = null;
    c.admwt = admwt;
    if (admwt !== null && age === 0 && admwt > 10) {
      out.input_notes.push(`AdmWt ${pyFloatRepr(admwt)} kg for a baby under 1 year: AdmWt is in kilograms ` +
        "(e.g. 1.250), check it was not typed in grams. Not a TDS warning; the value is used as given.");
    }
    const newborn = age === 0 && ageDays !== null && ageDays < 28;
    if (newborn && admwt === null) errors.push(10);

    // length of stay
    const [los, minutes] = losOf(inp, out);
    if (los === null) errors.push(9);
    c.los = los; c.minutes = minutes;

    // PDx
    const pdx = normDx(get(inp, "pdx"));
    c.pdx = pdx;
    if (!pdx) {
      errors.push(1);
    } else {
      const ent = T.i10.get(pdx);
      if (!ent || ent.desc === null || "VWXY".includes(Array.from(pdx)[0])) {
        errors.push(2);
        d.push(`PDx ${pdx} -> invalid`);
      } else {
        const rows = ent.rows;
        if (!rows.some((r) => r.accpdx)) {
          errors.push(3);
          d.push(`PDx ${pdx} -> unacceptable as principal diagnosis (Appendix A2)`);
        }
        const r0 = rows[0];
        const ageEdit = r0.ageduse || !(r0.agemin === 0 && r0.agemax === 124);
        if (ageEdit) {
          if (age === null || (age === 0 && ageDays === null && r0.ageduse)) errors.push(6);
          else if (!ageOk(r0, age, ageDays)) errors.push(4);
        }
        const sb = sexBad(r0.sex, sex);
        if (sb === "wrong") errors.push(5);
        else if (sb === "missing" || (rows.length > 1 && sex === null)) errors.push(7);
        if (!errors.length) d.push(`PDx ${pdx} -> Good code (${ent.desc})`);
      }
    }

    // SDx
    const seen = new Set([pdx]);
    c.sdx = [];
    for (const raw of pyIter(get(inp, "sdx"))) {
      const code = normDx(raw);
      if (!code) continue;
      if ("VWXY".includes(Array.from(code)[0])) {
        d.push(`SDx ${code} -> external cause, not used for grouping`);
        continue;
      }
      const ent = T.i10.get(code);
      if (!ent || ent.desc === null || seen.has(code)) {
        warn.add(1);
        d.push(`SDx ${code} -> ${seen.has(code) ? "duplicate" : "invalid"}, not used`);
        continue;
      }
      seen.add(code);
      const r0 = ent.rows[0];
      if (age !== null && (r0.ageduse || !(r0.agemin === 0 && r0.agemax === 124)) && !ageOk(r0, age, ageDays)) {
        warn.add(2);
        d.push(`SDx ${code} -> not valid for age, not used`);
        continue;
      }
      if (sexBad(r0.sex, sex)) {
        warn.add(4);
        d.push(`SDx ${code} -> not valid for sex, not used`);
        continue;
      }
      c.sdx.push(code);
      d.push(`SDx ${code} -> Good code, may be used (${ent.desc})`);
    }
    if (c.sdx.length > 12) {
      d.push(`${c.sdx.length} SDx given; the book allows at most 12, the first 12 are used`);
      c.sdx = c.sdx.slice(0, 12);
    }

    // procedures
    let plist = pyIter(get(inp, "proc")).filter((p) => pyStrip(pyStr(pyTruthy(p) ? p : "")) !== "");
    if (plist.length > 20) {
      d.push(`${plist.length} procedures given; the book allows at most 20, the first 20 are used`);
      plist = plist.slice(0, 20);
    }
    c.procs = procsOf(plist, sex, warn, d, out);
    c.combosFormed = new Set();
    for (const [code, a, b] of T.combos) if (c.procs.has(a) && c.procs.has(b)) c.combosFormed.add(code);
    if (c.combosFormed.size) {
      d.push("Procedure combinations formed: " + sortedStr(c.combosFormed).join(", "));
      out.inferred.push("A procedure combination (App C) is formed when both of its codes are present, " +
        "in any setting, and the two codes still count on their own (gap G11).");
    }
    out.warning_codes = [...warn].sort((a, b) => a - b);
    out.warning = out.warning_codes.reduce((s, x) => s + x, 0);
    return [c, [...new Set(errors)].sort((a, b) => a - b)];
  }

  function losOf(inp, out) {
    let days = get(inp, "los_days");
    if (days === null || (typeof days === "string" && !pyStrip(days))) days = get(inp, "los");
    const hours = get(inp, "los_hours");
    let leave = _int(get(inp, "leave_days"));
    if (!pyTruthy(leave)) leave = 0n;                         // _int(...) or 0
    const d = _int(days);
    const m = _minutes(hours);
    if (d === null && (hours === null || m === 0n)) return [null, null];
    if (m === "bad") out.input_notes.push(LOSHR_NOTE);
    if (d === "bad" || m === "bad" || leave === "bad" || leave < 0n) return [null, null];
    const minutes = (d === null ? 0n : d) * 1440n + m - leave * 1440n;
    if (minutes < 0n) return [null, null];
    const los = minutes / 1440n + (minutes % 1440n > 360n ? 1n : 0n);
    if (m !== 0n) {
      out.inferred.push("LOS = full days + 1 if the remaining hours exceed 6 (S0091 p.21); how TDS turns " +
        "LOSD/LOSHr into LOS is not documented (gap G6).");
    }
    const hh = (minutes % 1440n / 60n).toString().padStart(2, "0"), mm = (minutes % 60n).toString().padStart(2, "0");
    out.detail.push(`LOS = ${los} day(s) (stay ${minutes / 1440n} d ${hh}:${mm} h` +
      `${leave !== 0n ? ", leave " + leave + " d subtracted" : ""})`);
    return [los, minutes];
  }

  function procsOf(rawList, sex, warn, d, out) {
    const byCode = new Map(), seenRaw = new Set();
    for (const raw of rawList) {
      const [code, ext] = normProc(raw);
      if (!code) continue;
      const k1 = ext === null ? [1, 1] : (ext === "bad" ? null : ext);
      const key = code + "\u0000" + (k1 === null ? "None" : k1.join(","));
      if (seenRaw.has(key)) {
        warn.add(8);
        d.push(`Proc ${raw} -> duplicate, used once`);
        continue;
      }
      seenRaw.add(key);
      const pr = T.proc.get(code);
      if (!pr) {
        warn.add(8);
        d.push(`Proc ${raw} -> invalid, not used`);
        continue;
      }
      if (pr.row && sexBad(pr.row.sex, sex)) {
        warn.add(16);
        d.push(`Proc ${raw} -> not valid for sex, not used`);
        continue;
      }
      let e = byCode.get(code);
      if (!e) { e = {exts: [], bad: false, pr}; byCode.set(code, e); }
      if (ext === "bad") e.bad = true;
      else e.exts.push(k1);
    }
    const res = new Map();
    for (const [code, e] of byCode) {
      const uniq = new Map();
      for (const x of e.exts) uniq.set(x[0] + "," + x[1], x);
      let exts = [...uniq.values()].sort((a, b) => (a[1] - b[1]) || (a[0] - b[0]));
      let settings = [...new Set(exts.map((x) => x[1]))].sort((a, b) => a - b);
      if (!e.bad && settings.length !== exts.length) {
        out.inferred.push(`Proc ${code}: two entries for the same setting (e.g. +11 with +21) are invalid ` +
          "by S0091 p.25 ('8622+11, 8622+21, 8622+12 -> wrong'), so the extensions are dropped; p.27 example 1 " +
          "('0139+11, 0139+21 = 2 units') reads it otherwise.");
      }
      const isRange = settings.every((s, i) => s === i + 1);
      if (e.bad || !exts.length || !isRange || settings.length !== exts.length) {
        exts = [[1, 1]];
        settings = [1];
        d.push(`Proc ${code} -> extension codes invalid, used as ${code}+11`);
      }
      const units = Math.min(exts.reduce((s, x) => s + x[0], 0), 99);
      const p = e.pr.row;
      if (!p) {
        out.inferred.push(`Proc ${code} is valid but has no grouping row in the library; it is treated as ` +
          "a non-OR procedure in no PDC (gap G22).");
      }
      const q = p || {procgr: 0, proclev: 0, mmdc: "--", omdcs: [], site: "-", mosproc: false, mosdc: "", moshierar: null};
      res.set(code, {units, settings: settings.length, procgr: q.procgr, proclev: q.proclev, mmdc: q.mmdc,
        omdcs: q.omdcs, site: q.site, mosproc: q.mosproc, mosdc: q.mosdc, moshierar: q.moshierar});
      d.push(`Proc ${code} -> Good code (${e.pr.desc}; units ${units}, settings ${settings.length}, ` +
        `OR group ${q.procgr})`);
    }
    return res;
  }

  // ------------------------------------------------------------------ grouping

  function newOut() {
    return {ok: false, resolved: false, verified: false, mdc: null, dc: null, drg: null, drg_name: null, pcl: null,
      rw: null, rw0d: null, wtlos: null, ot: null, of: null, adjrw: null, error: 0, error_text: "", warning: 0,
      warning_codes: [], message: "", detail: [], inferred: [], input_notes: [], status: STATUS};
  }

  function group(inp) {
    try {
      return group_(inp);
    } catch (exc) {
      const name = exc instanceof PyError ? exc.pyType : "JavaScript " + ((exc && exc.name) || "Error");
      const msg = exc instanceof PyError ? exc.pyMsg : String((exc && exc.message) || exc);
      const out = newOut();
      out.message = `myTDS internal error (${name}: ${msg}); no DRG was calculated`;
      return out;
    }
  }

  function group_(inp) {
    if (!T) throw new PyError("RuntimeError", "engine data not loaded: call MyTDSEngine.load(data) first");
    const out = newOut();
    const d = out.detail;
    d.push("1. PATIENT'S DATA AND DATA CHECKING");
    const [c, errors] = validate(inp, out);
    if (errors.length) return errorOut(out, errors[0], c);

    if (c.sdx.length && T.a1.has(c.pdx + ":" + c.sdx[0])) {
      d.push(`DAGGER-ASTERISK: PDx ${c.pdx} and SDx1 ${c.sdx[0]} are in Appendix A1 -> swap`);
      [c.pdx, c.sdx[0]] = [c.sdx[0], c.pdx];
      out.inferred.push("Only SDx1 is checked for a dagger-asterisk pair (gap G9).");
    } else {
      d.push("DAGGER-ASTERISK CHECKING: PDx and SDx1 is not in Dagger-asterisk List. (No swap)");
    }

    let dc;
    try {
      d.push("2. MDC DETERMINATION");
      dc = preMdc(c, out);
      if (dc === null) dc = mdc24(c, out);
      if (dc === null) {
        if (pyTruthy(c.pick(c.pdx, (r) => r.mdc === "25"))) {
          c.mdc = 25;
          d.push("PDx is HIV disease -> MDC 25");
        } else if (c.age === 0 && c.age_days !== null && c.age_days < 28) {
          c.mdc = 15;
          d.push("Age (day) < 28 -> MDC 15");
        } else {
          c.mdc = pyIntStr(c.row(c.pdx).mdc);
          d.push(`Assign MDC from PDx -> MDC ${fmt02(c.mdc)}`);
        }
        dc = walk(c, out, 0);
      }
    } catch (exc) {
      if (exc instanceof NeedValue) {
        const codes = {discht: 8, sex: 7, admwt: 10, age_days: 6};
        const code = Object.prototype.hasOwnProperty.call(codes, exc.field) ? codes[exc.field] : 9;
        d.push(`Grouping needs ${exc.field}, which is missing or invalid`);
        return errorOut(out, code, c);
      }
      if (exc instanceof Unresolved) {
        out.message = exc.pyMsg;
        d.push("NOT RESOLVED: " + exc.pyMsg);
        return out;
      }
      throw exc;
    }
    return finish(c, out, dc);
  }

  function drgValues(drg) {
    const v = T.drg.get(drg);
    if (!v) throw new PyError("KeyError", pyRepr(drg));
    return v;
  }

  function errorOut(out, code, c) {
    const drg = T.errorDrg[code], text = T.errorText[code];
    Object.assign(out, {error: code, error_text: text, resolved: true, ok: true, mdc: "26", dc: drg.slice(0, 4),
      drg, pcl: null});
    values(out, drg, c);
    out.detail.push(`ERROR ${code}: ${text} -> DRG ${drg}`);
    return out;
  }

  function values(out, drg, c) {
    const v = drgValues(drg);
    Object.assign(out, {drg_name: v.name, rw: v.rw, rw0d: v.rw0d, wtlos: v.wtlos, ot: v.ot, of: v.of});
    if (c !== null && c.los !== null) {
      const [val, rule] = adjrw(drg, v, c.los, c.minutes);
      out.adjrw = val;
      out.detail.push(`6. RW, ADJRW, WTLOS AND OT VALUES: RW ${v.rw}, WtLOS ${v.wtlos}, OT ${v.ot} -> ADJRW = ${val} (${rule})`);
      if (rule.startsWith("INFERRED")) out.inferred.push(rule);
    } else {
      out.adjrw = v.rw;
    }
  }

  function finish(c, out, dc) {
    const d = out.detail;
    const info = T.dcDrgs.get(dc);
    if (!info) throw new PyError("RuntimeError", `DC ${dc} has no DRG definition`);
    const drgs = info.drgs;
    d.push(`4. DC ASSIGNMENT -> DC ${dc} ${info.name}`);
    d.push("5. DRG ASSIGNMENT");
    let drg, pcl;
    if (drgs.length === 1 && drgs[0][1] === null) {
      drg = drgs[0][0];
      pcl = null;
      d.push(`DC ${dc} is not split by PCL -> DRG ${drg}`);
    } else {
      pcl = pclOf(c, dc, out);
      drg = undefined;
      for (const [gg, lo, hi] of drgs) {
        if (lo === null) throw new PyError("TypeError", "'<=' not supported between instances of 'NoneType' and 'int'");
        if (!(lo <= pcl)) continue;
        if (hi === null) throw new PyError("TypeError", "'<=' not supported between instances of 'int' and 'NoneType'");
        if (pcl <= hi) { drg = gg; break; }
      }
      if (drg === undefined) throw new PyError("StopIteration", "");
      d.push(`PCL ${pcl} -> DRG ${drg}`);
    }
    const v = drgValues(drg);
    Object.assign(out, {resolved: true, ok: true, mdc: v.mdc, dc, drg, pcl});
    values(out, drg, c);
    return out;
  }

  function ccexHas(main, code) {
    let s = T.ccexSets.get(main);
    if (s === undefined) {
      const enc = T.ccex.get(main);
      if (enc === undefined) return false;
      s = new Set();
      if (enc) {
        for (const run of enc.split(",")) {
          const [a, n] = run.split("+");
          const start = Number.parseInt(a, 16), len = n === undefined ? 0 : Number.parseInt(n, 16);
          for (let i = start; i <= start + len; i++) s.add(i);
        }
      }
      T.ccexSets.set(main, s);
    }
    const e = T.i10.get(code);
    return !!e && s.has(e.idx);
  }

  function pclOf(c, dc, out) {
    const d = out.detail;
    const codes = [c.pdx, ...c.sdx.filter((x) => x !== c.pdx)];
    const col = T.dclCol.get(dc);
    const table = [];
    for (const code of codes) {
      const e = T.i10.get(code);
      const key = e && e.same !== null ? e.same : code;
      const row = e ? e.dclRow : -1;
      const lvl = (row >= 0 && col !== undefined) ? T.dclRows[row].charCodeAt(col) - 48 : 0;
      table.push([code, lvl]);
      d.push(`   DCL ${code}${key !== code ? " (= " + key + ")" : ""} in DC ${dc}: ${lvl}`);
    }
    const live = table.filter((r) => r[1] > 0).sort((a, b) => (b[1] - a[1]) || cmpDesc(a[0], b[0]));
    for (let i = 0; i < live.length; i++) {
      const anchor = live[i];
      if (anchor[1] === 0) continue;
      for (const other of live.slice(i + 1)) {
        if (other[1] === 0) continue;
        const e = T.i10.get(other[0]);
        const main = e ? e.rows[0].maincc : "";
        if (ccexHas(main, anchor[0])) {
          d.push(`   Recursive exclusion: ${anchor[0]} excludes ${other[0]} -> DCL 0`);
          other[1] = 0;
        }
      }
    }
    const surv = live.filter((r) => r[1] > 0);
    let total = D(0);
    let f = D(1);
    const k = D("0.82");
    surv.forEach(([, lvl], i) => {
      if (i > 0) f = f.mul(k);
      total = total.add(D(lvl).mul(f));
    });
    let pcl = Number(total.quantize(0, "half_up").signed());
    pcl = Math.min(pcl, 9);
    d.push(`   PCL = ${total.quantize(-4, "half_even")} -> ${pcl}`);
    return pcl;
  }

  function pre(dc, why, d, where) {
    d.push(`${where || "Pre-MDC"}: ${why} -> DC ${dc}`);
    return dc;
  }

  function preMdc(c, out) {
    const d = out.detail;
    d.push("Step 1 Looking for PreMDC Proc");
    c.mdc = 0;
    if (c.pdx_ax(["0DX"]) && c.proc_pdc(["0PB"])) return pre("0002", "heart and/or lung transplant", d);
    if (c.pdx_ax(["0CX"]) && c.proc_pdc(["0PA"])) return pre("0001", "liver transplant", d);
    if (c.pdx_ax(["0EX"]) && c.proc_pdc(["0PD"])) return pre("0004", "bone marrow transplant", d);
    if (c.pdx_ax(["0GX"]) && c.proc_pdc(["0PG"])) return pre("0009", "laryngectomy", d);
    if (c.proc_pdc(["0PF"])) {
      if (c.los > 20n) {
        if (c.proc_ax(["0PBX"])) return pre("0012", "tracheostomy, LOS > 20, major OR procedure", d);
        if (c.proc_ax(["0PCX"])) return pre("0010", "tracheostomy, LOS > 20, ventilation 96+ h", d);
        return pre("0011", "tracheostomy, LOS > 20", d);
      }
      if (c.pdx_ax(["0FX"])) {
        if (c.proc_ax(["0PDX"])) return pre("0006", "tracheostomy for upper-airway condition, with 0PDX procedure", d);
        return pre("0007", "tracheostomy for upper-airway condition", d);
      }
    }
    d.push("Step 2 Checking for PDx/SDx in AX 0HX / Step 3 Checking for Proc in AX 0PEX");
    if (c.pdx_ax(["0HX"]) || c.sdx_ax(["0HX"]) || c.proc_ax(["0PEX"])) {
      if (c.los > 20n && c.proc_ax(["0PBX"])) return pre("0012", "tracheostomy status/revision, LOS > 20, major OR procedure", d);
      if (c.los > 20n && c.proc_ax(["0PCX"])) return pre("0013", "tracheostomy status/revision, LOS > 20, ventilation 96+ h", d);
    }
    return null;
  }

  function mdc24(c, out) {
    const d = out.detail;
    d.push("Step 4 Checking for PDx Trauma");
    if (c.pick(c.pdx, (r) => r.trauma) === "N") return null;
    const dxSites = new Set();
    for (const code of [c.pdx, ...c.sdx]) {
      const site = c.pick(code, (r) => r.trauma);
      if (!(site === null || site === "N" || site === "0" || site === "")) dxSites.add(site);
    }
    const pxSites = new Set();
    for (const p of c.procs.values()) if (p.site !== "-" && p.site !== "") pxSites.add(p.site);
    if (dxSites.size < 2 && pxSites.size < 2) {
      const show = (s) => (s.size ? pyListRepr(sortedStr(s)) : "-");
      d.push(`PDx is trauma, but significant trauma sites: Dx ${show(dxSites)}, Proc ${show(pxSites)} -> not MDC 24`);
      return null;
    }
    c.mdc = 24;
    if (c.pick(c.pdx, (r) => r.trauma) === "0") {
      out.inferred.push("MDC 24: a PDx whose trauma site is 0 counts as a trauma PDx (spec §3.2, gap G23).");
    }
    d.push(`Multiple significant trauma (Dx sites ${pyListRepr(sortedStr(dxSites))}, Proc sites ${pyListRepr(sortedStr(pxSites))}) -> MDC 24`);
    const s = pxSites;
    const any = (...xs) => xs.some((x) => s.has(x));
    if (s.has("E") && any("A", "D", "G", "H")) return pre("2405", "trauma procedures at site E and A/D/G/H", d, "MDC 24");
    if ((s.has("A") && any("D", "G", "H")) || (s.has("D") && s.has("G"))) {
      return pre("2401", "trauma procedures at sites A+D/G/H or D+G", d, "MDC 24");
    }
    if (c.proc_ax(["24PBX"])) return pre("2417", "multiple wound debridement", d, "MDC 24");
    for (const [site, dc] of [["E", "2412"], ["A", "2411"], ["D", "2418"], ["C", "2419"], ["B", "2420"], ["G", "2421"], ["F", "2422"]]) {
      if (s.has(site)) return pre(dc, `trauma procedure at site ${site}`, d, "MDC 24");
    }
    if (c.or_group() >= 3) return pre("2414", "OR procedure group 3 or more", d, "MDC 24");
    if (c.proc_ax(["0PCX"])) return pre("2423", "multiple significant trauma with ventilation 96+ h", d, "MDC 24");
    return pre("2450", "multiple significant trauma, medical", d, "MDC 24");
  }

  function walk(c, out, depth) {
    const d = out.detail;
    if (depth > T.maxMdcChanges) throw new Unresolved("MDC changed more than 3 times; the book sets no limit (gap G5)");
    const lg = T.logic.get(c.mdc);
    if (!lg) throw new Unresolved(`MDC ${fmt02(c.mdc)} ยังไม่ได้ถอดแผนผังจากคู่มือ (logic/mdc${fmt02(c.mdc)}.json is missing)`);
    d.push(`3. PDC/DC DETERMINATION in MDC ${fmt02(c.mdc)} (${lg.status})`);
    for (const st of lg.steps) {
      if (st.g !== undefined && !pyTruthy(evalExpr(st.g, c))) continue;
      const sp = st.special === undefined ? null : st.special;
      if (sp === "uorp") {
        if (c.or_proc() && !c.mdc_proc()) {
          const r = uorp(c, out);
          if (r === "MDC") return walk(c, out, depth + 1);
          if (pyTruthy(r)) return r;
        }
        continue;
      }
      if ((sp === "reassign_proc_sdx" || sp === "mosproc") && c.or_proc()) {
        out.inferred.push(`MDC ${fmt02(c.mdc)}: 'Reassign MDC by Proc & SDx' and 'Proc in MosProc List' use only ` +
          "the procedures of the highest OR group, as in Appendix D (the MDC diagram does " +
          "not say 'Top ORP Group').");
      }
      if (sp === "reassign_proc_sdx") {
        if (reassignProcSdx(c, out, topProcs(c))) return walk(c, out, depth + 1);
        continue;
      }
      if (sp === "mosproc") {
        const r = mosproc(c, out, topProcs(c));
        if (pyTruthy(r)) return r;
        continue;
      }
      if (sp === "reassign_14mx") {
        if (c.pdx_ax(["14MX"]) && reassign14mx(c, out)) return walk(c, out, depth + 1);
        continue;
      }
      if (st.dc === undefined) throw new PyError("KeyError", "'dc'");
      const dc = st.dc;
      const info = lg.dcs.get(dc);
      if (!info) throw new PyError("KeyError", pyRepr(dc));
      if (info.book === null) throw new PyError("KeyError", "'book'");
      const n = Math.min(info.book.length, info.when.length);
      for (let i = 0; i < n; i++) {
        if (pyTruthy(evalExpr(info.when[i], c))) {
          const where = st.guard !== undefined ? `   (this position in the diagram: ${st.guard})` : "";
          d.push(`   ${info.book[i]} >> Yes ===> DC ${dc}${where}`);
          return dc;
        }
      }
    }
    throw new Unresolved(`no step of MDC ${fmt02(c.mdc)} matched this case (logic/mdc${fmt02(c.mdc)}.json)`);
  }

  function topProcs(c) {
    const ors = [...c.procs].filter(([, p]) => p.procgr >= 1);
    if (!ors.length) return [];
    let g2 = 0;
    for (const [, p] of ors) if (p.procgr > g2) g2 = p.procgr;
    return ors.filter(([, p]) => p.procgr === g2).sort((a, b) => (b[1].proclev - a[1].proclev) || cmpDesc(a[0], b[0]));
  }

  function uorp(c, out) {
    const d = out.detail;
    const top = topProcs(c);
    out.inferred.push("UORP uses only OR procedures (ORP group >= 1) of the highest group; the vol.1 text " +
      "order is followed where the App D diagram differs (gaps G3, G4).");
    d.push("UORP (Appendix D): top OR procedures " + top.map(([k, p]) => `${k} (ORP ${p.procgr}/LEV ${p.proclev})`).join(", "));
    if (pyTruthy(c.pick(c.pdx, (r) => r.mosdx))) {
      const pre0 = top.filter(([, p]) => p.mmdc === "00").map(([k]) => k);
      if (pre0.length) {
        out.inferred.push("UORP step 1: a top procedure whose Main MDC is 00 (Pre-MDC) is treated as " +
          "having no Main MDC (the book does not cover it).");
        d.push(`UORP step 1: Proc ${pre0.join(", ")} has Main MDC 00 (Pre-MDC) -> treated as no Main MDC`);
      }
      const withm = top.filter(([, p]) => !(p.mmdc === "--" || p.mmdc === "" || p.mmdc === "00"));
      if (withm.length) {
        const [k, p] = withm[0];
        d.push(`UORP step 1: PDx ${c.pdx} is a MosDx; Proc ${k} main MDC ${p.mmdc} -> new MDC`);
        c.mdc = pyIntStr(p.mmdc);
        return "MDC";
      }
    }
    if (reassignProcSdx(c, out, top)) return "MDC";
    const r = mosproc(c, out, top);
    if (pyTruthy(r)) return r;
    const grp = top[0][1].procgr;
    if (grp === 3) return pre("2603", "step 4: OR group 3", d, "UORP");
    if (grp === 4) return pre("2604", "step 4: OR group 4", d, "UORP");
    if (grp >= 5) return pre("2605", "step 4: OR group 5-6", d, "UORP");
    if (grp === 2 && c.los < 5n) return pre("2602", "step 4: OR group 2 and LOS < 5", d, "UORP");
    if (grp === 1 && c.los < 4n) return pre("2601", "step 4: OR group 1 and LOS < 4", d, "UORP");
    d.push("UORP step 4: no DC -> back to the next step of MDC");
    return null;
  }

  function reassignProcSdx(c, out, top) {
    const d = out.detail;
    let pairs = [];
    for (const [k, p] of top) {
      const mdcs = (p.mmdc !== "--" && p.mmdc !== "" ? [p.mmdc] : []).concat(p.omdcs);
      for (const s of c.sdx) {
        const m = c.pick(s, (r) => (mdcs.includes(r.mdc) && r.mdc !== "30" && r.mdc !== "" ? r.mdc : null));
        if (pyTruthy(m)) pairs.push([k, p, s, m, m === p.mmdc]);
      }
    }
    if (!pairs.length) return false;
    let best = pairs[0][1].proclev;
    for (const x of pairs) if (x[1].proclev > best) best = x[1].proclev;
    pairs = pairs.filter((x) => x[1].proclev === best);
    if (pairs.some((x) => x[4])) pairs = pairs.filter((x) => x[4]);
    pairs.sort((a, b) => cmpDesc(a[0], b[0]) || cmpDesc(a[2], b[2]));
    const [k, , s, mdc] = pairs[0];
    d.push(`Reassign MDC by Proc & SDx: Proc ${k} and SDx ${s} share MDC ${mdc} -> new MDC ${mdc}, ` +
      `PDx ${s} (was ${c.pdx})`);
    const i = c.sdx.indexOf(s);
    c.sdx[i] = c.pdx;
    c.pdx = s;
    c.mdc = pyIntStr(mdc);
    return true;
  }

  function mosproc(c, out, top) {
    const mos = top.filter(([, p]) => pyTruthy(p.mosproc));
    if (!mos.length) return null;
    const key = (kp) => kp[1].moshierar || 9;
    let best = mos[0];
    for (const kp of mos) if (key(kp) < key(best)) best = kp;
    return pre(best[1].mosdc, `Proc ${best[0]} is in the MosProc list (Appendix D2)`, out.detail, "MosProc");
  }

  function reassign14mx(c, out) {
    const d = out.detail;
    const ranges = T.ranges14mx.get(c.pdx);
    if (!ranges) return false;
    out.inferred.push("MDC 14 PDx reassignment compares 3-character categories, both ends inclusive (gap G13).");
    const ok = [];
    for (const s of c.sdx) {
      if ((s.startsWith("F530") || s.startsWith("F531")) && (c.pdx === "O993" || c.pdx === "O998")) continue;
      const cat = s.slice(0, 3);
      if (!pyTruthy(c.pick(s, (r) => r.mdc !== "30" && r.mdc !== ""))) continue;
      if (ranges.some(([a, b]) => a <= cat && cat <= b)) ok.push(s);
    }
    if (!ok.length) {
      d.push(`Reassign PDx for ${c.pdx}: no SDx in range -> stay in MDC 14`);
      return false;
    }
    const s = [...ok].sort(cmpDesc)[0];
    d.push(`Reassign PDx for ${c.pdx}: SDx ${s} becomes PDx -> MDC ${c.row(s).mdc}`);
    const i = c.sdx.indexOf(s);
    c.sdx[i] = c.pdx;
    c.pdx = s;
    c.mdc = pyIntStr(c.row(s).mdc);
    return true;
  }

  // ------------------------------------------------------------------ loading the data

  function load(data) {
    if (typeof data === "string") data = JSON.parse(data);
    if (!data || data.format !== 1) throw new Error("engine_data.json: unknown format " + (data && data.format));
    const u = data.unicode;
    const decimal = new Map();
    for (const z of u.decimal_zeros) for (let i = 0; i < 10; i++) decimal.set(z + i, i);
    const nu = {space: new Set(u.space), decimal, digitOnly: u.digit_only, nonprint: u.nonprintable,
      upper: new Map(u.upper)};

    const t = {};
    const codes = data.i10.codes.split(" ");
    t.i10 = new Map();
    codes.forEach((code, idx) => {
      const rows = data.i10.rows[idx].split(";").map((s) => {
        const f = s.split("|");
        return {mdc: f[0], pdc: f[1], maincc: f[2], trauma: f[3], sex: f[4], accpdx: f[5] === "1",
          ageduse: f[6] === "1", agemin: Number(f[7]), agemax: Number(f[8]), agedmin: Number(f[9]), mosdx: f[10] === "1"};
      });
      const same = Object.prototype.hasOwnProperty.call(data.i10.same, code) ? data.i10.same[code] : null;
      t.i10.set(code, {idx, rows, desc: data.i10.desc[idx], same, dclRow: data.i10.dcl_row[idx]});
    });
    t.dclCol = new Map(data.dcl.dcs.split(" ").map((dc, i) => [dc, i]));
    t.dclRows = data.dcl.rows;
    t.ccex = new Map(Object.entries(data.ccex));
    t.ccexSets = new Map();
    t.proc = new Map();
    data.proc.codes.split(" ").forEach((code, i) => {
      const r = data.proc.rows[i];
      let row = null;
      if (r !== null) {
        const f = r.split("|");
        row = {sex: f[0], site: f[1], procgr: Number(f[2]), proclev: Number(f[3]), mmdc: f[4],
          omdcs: f[5] ? f[5].split(",") : [], mosproc: f[6] === "1", mosdc: f[7], moshierar: f[8] === "" ? null : Number(f[8])};
      }
      t.proc.set(code, {desc: data.proc.desc[i], row});
    });
    t.combos = data.combos;
    t.a1 = new Set(data.a1 ? data.a1.split(" ") : []);
    t.axDx = new Map(Object.entries(data.ax_dx).map(([k, v]) => [k, new Set(v ? v.split(" ") : [])]));
    const ent = (e) => [e[0], e[1] === "" ? null : e[1], e[2]];
    t.axPx = new Map(Object.entries(data.ax_px).map(([k, v]) => [k, v.map(ent)]));
    t.pxEntries = new Map();
    t.pdcMdc = new Map();
    for (const [pdc, mdc, ents] of data.px_pdc) { t.pxEntries.set(pdc, ents.map(ent)); t.pdcMdc.set(pdc, mdc); }
    t.drg = new Map(Object.entries(data.drg).map(([k, v]) => [k, {mdc: v[0], rw0d: v[1], rw: v[2], wtlos: v[3],
      ot: v[4], of: v[5], name: v[6]}]));
    t.dcDrgs = new Map(Object.entries(data.dc_drgs).map(([k, v]) => [k, {name: v[0], drgs: v[1]}]));
    t.logic = new Map(data.logic.map((lg) => [lg.mdc, {status: lg.status, steps: lg.steps,
      dcs: new Map(Object.entries(lg.dcs))}]));
    const cs = data.consts;
    t.errorDrg = cs.error_drg;
    t.errorText = cs.error_text;
    t.validDischt = new Set(cs.valid_discht.map(String));
    t.maxMdcChanges = cs.max_mdc_changes;
    t.ranges14mx = new Map(Object.entries(cs.ranges_14mx));
    t.meta = data.meta;
    U = nu;
    T = t;
    return health();
  }

  function health() {
    if (!T) return null;
    const ready = [...T.logic.keys()].sort((a, b) => a - b);
    const missing = [];
    for (let k = 1; k < 26; k++) if (!T.logic.has(k) && k !== 24) missing.push(fmt02(k));
    const m = T.meta;
    return {app: m.app, version: m.version, engine: "javascript", mdcs_ready: ready.map(fmt02), mdcs_missing: missing,
      data_built: m.data_built, tds_version_seen: m.tds_version_seen, tdrg_books: m.tdrg_books, tds_check: null,
      verified_against_tds: false, reload_error: null, python_engine_sha256: m.python_engine_sha256,
      note: "ผลจาก myTDS ยังไม่ได้ตรวจเทียบกับโปรแกรม TDS ทีละเคส (unverified)"};
  }

  g.MyTDSEngine = {load, group, health};
})(globalThis);
