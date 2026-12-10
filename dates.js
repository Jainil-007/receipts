// Finds the purchase date in text read from a receipt, then picks the most believable one
// using the date the photo was taken (when the photo still has it).
(function (root) {
  const MONTHS = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
  const MON = '(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|[O0]CT|N[O0]V|DEC)[A-Z]{0,6}\\.?';
  const DAY = 86400000;

  const ms = d => new Date(d.y, d.m - 1, d.d).getTime();
  function real(y, m, d) {
    if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1990 || y > 2099) return false;
    const dt = new Date(y, m - 1, d);
    return dt.getMonth() === m - 1 && dt.getDate() === d;
  }
  const fullYear = s => { const n = parseInt(s, 10); return s.length <= 2 ? 2000 + n : n; };
  const monthNum = s => MONTHS[s.replace(/0/g, 'O').slice(0, 3)];

  // Repairs common reading mistakes so dates can be found.
  function tidy(raw) {
    let line = raw.toUpperCase();
    // a slash read as l, I, | or \ between digit groups: 12l03l2026
    line = line.replace(/(\d)\s?[LI|\\]\s?(\d{1,2})\s?[LI|\\]\s?(\d{2,4})/g, '$1/$2/$3');
    // letters read in place of digits inside date-like pieces: 1O/O3/2O26
    line = line.replace(/\S+/g, tok => {
      if (/\d/.test(tok) && /[\/\-.]/.test(tok) && /^[\dOQDILZ|SB\/\-.:,]+$/.test(tok)) {
        return tok.replace(/[OQD]/g, '0').replace(/[IL|]/g, '1').replace(/Z/g, '2').replace(/S/g, '5').replace(/B/g, '8');
      }
      return tok;
    });
    // date stuck to the time: 25/12/20188:13:39PM -> 25/12/2018 8:13:39PM
    line = line.replace(/(\d{1,2}\s?[\/\-.]\s?\d{1,2}\s?[\/\-.]\s?(?:19|20)\d{2})(?=\d{1,2}[:.]\d{2})/g, '$1 ');
    line = line.replace(/((?:19|20)\d{2}[\/\-.]\d{1,2}[\/\-.]\d{2})(?=\d{1,2}:\d{2})/g, '$1 ');
    line = line.replace(/(\d{1,2}\s?[\/\-.]\s?\d{1,2}\s?[\/\-.]\s?\d{2})(?=\d{1,2}:\d{2})/g, '$1 ');
    // date stuck to other digits: 17/01/201842153 -> 17/01/2018 42153
    line = line.replace(/(\d{1,2}\/\d{1,2}\/(?:19|20)\d{2})(?=\d{3,})/g, '$1 ');
    // month name, year and time stuck together: 25 MAY201709:41
    line = line.replace(/((?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|[O0]CT|N[O0]V|DEC)[A-Z]{0,6}\.?\s*\d{0,2}\s*,?\s*(?:19|20)\d{2})(?=\d)/g, '$1 ');
    line = line.replace(/(\d)((?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|[O0]CT|N[O0]V|DEC)[A-Z]{0,6})(?=(?:19|20)\d{2})/g, '$1$2 ');
    // DATE stuck to the date: DATE25/12/2018
    line = line.replace(/(DATE|DT)[:.]?(?=\d)/g, '$1: ');
    return line;
  }

  /* All dates that appear in the text, each with a score for how likely it is
     the purchase date. Day/month order is unknown for dates like 03/04/2026, so
     both readings are returned; `dayFirst` chooses which one is preferred. */
  function findCandidates(text, opts) {
    opts = opts || {};
    const out = [];
    const lines = String(text || '').split(/\r?\n/);
    lines.forEach((rawLine, lineNo) => {
      const line = tidy(rawLine);
      let lineScore = 0;
      if (/\bDATE\b|DATE:|\bDT\b/.test(line)) lineScore += 3;
      if (/\d{1,2}:\d{2}/.test(line) || /\b\d{1,2}[:.]\d{2}\s?[AP]\.?M\b/.test(line)) lineScore += 2;
      if (/\bTIME\b/.test(line)) lineScore += 1;
      if (/EXP|RETURN|REFUND|VALID|DUE\b|BIRTH|SINCE|EST\.|MEMBER SINCE|SURVEY|WITHIN|UNTIL|THRU|THROUGH|BEFORE|EXPIRE|BEST BY|USE BY|OFFER|ENDS|DEADLINE|POLICY/.test(line)) lineScore -= 5;
      const add = (y, m, d, bonus, alt) => {
        if (real(y, m, d)) out.push({ y, m, d, score: lineScore + bonus, line: lineNo, alt: !!alt });
      };
      let re, mt;

      // 2026-09-14, 2026/09/14
      re = /(?<![\d])((?:19|20)\d{2})\s?[\/\-.]\s?(\d{1,2})\s?[\/\-.]\s?(\d{1,2})(?!\d)/g;
      while ((mt = re.exec(line))) add(+mt[1], +mt[2], +mt[3], 1.5);

      // 09/14/2026, 9-14-26, 14.09.26
      re = /(?<!\d)(?<!\d[\/.])(\d{1,2})\s?([\/\-.])\s?(\d{1,2})\s?([\/\-.])\s?(\d{4}|\d{2})(?![\d\/])/g;
      while ((mt = re.exec(line))) {
        const a = +mt[1], b = +mt[3], ys = mt[5];
        if (ys.length === 4 && !/^(19|20)/.test(ys)) continue;
        const y = fullYear(ys);
        // a 2-digit year with dots is often a price or a version number
        let bonus = (ys.length === 4 ? 1 : 0) + (mt[2] === '/' && mt[4] === '/' ? 1 : 0) + (mt[2] === mt[4] ? 0.5 : -1);
        if (ys.length === 2 && mt[2] === '.' && lineScore <= 0) bonus -= 1.5;
        const monthFirst = real(y, a, b), dayFirst = real(y, b, a);
        if (monthFirst && dayFirst && a !== b) {
          const pref = opts.dayFirst ? 'd' : 'm';
          add(y, a, b, bonus + (pref === 'm' ? 0.5 : 0), pref !== 'm');
          add(y, b, a, bonus + (pref === 'd' ? 0.5 : 0), pref !== 'd');
        } else if (monthFirst) add(y, a, b, bonus);
        else if (dayFirst) add(y, b, a, bonus);
      }

      // SEP 14, 2026 / SEPTEMBER 14 2026 / SEP 14 '26
      re = new RegExp('(?<![A-Z])' + MON + '\\s*[\\-\\/]?\\s*(\\d{1,2})(?:ST|ND|RD|TH)?(?:\\s*[,\\-\\/]\\s*|\\s+)\'?((?:19|20)\\d{2}|\\d{2})(?![\\d:])', 'g');
      while ((mt = re.exec(line))) add(fullYear(mt[3]), monthNum(mt[1]), +mt[2], mt[3].length === 4 ? 2 : 0.5);

      // 14 SEP 2026 / 14-SEP-26 / 14SEP2026
      re = new RegExp('(?<!\\d)(\\d{1,2})(?:ST|ND|RD|TH)?[\\s\\-\\/.]*' + MON + '[\\s\\-\\/,.]*\'?((?:19|20)\\d{2}|\\d{2})(?![\\d:])', 'g');
      while ((mt = re.exec(line))) add(fullYear(mt[3]), monthNum(mt[2]), +mt[1], mt[3].length === 4 ? 2 : 0.5);

      // 20260914 or 09142026 written without separators: only trusted next to the word DATE
      if (lineScore >= 3) {
        re = /(?<!\d)(\d{8})(?!\d)/g;
        while ((mt = re.exec(line))) {
          const s = mt[1];
          if (/^(19|20)/.test(s)) add(+s.slice(0, 4), +s.slice(4, 6), +s.slice(6, 8), -1);
          const a = +s.slice(0, 2), b = +s.slice(2, 4), y = +s.slice(4, 8);
          if (/^(19|20)/.test(s.slice(4))) {
            if (opts.dayFirst) add(y, b, a, -1); else add(y, a, b, -1);
          }
        }
      }
    });
    // A date that appears on several lines (or is repeated) is more likely the right one.
    const count = {};
    for (const c of out) { const k = c.y + '-' + c.m + '-' + c.d; count[k] = (count[k] || 0) + 1; }
    for (const c of out) if (count[c.y + '-' + c.m + '-' + c.d] > 1) c.score += 0.5;
    return out;
  }

  /* Picks the purchase date.
     ctx.photoDate: when the photo was taken (stored inside the photo) - most trusted.
     ctx.sentDate:  date in the file name, e.g. "WhatsApp Image 2026-11-16 at 9.48.33 AM" -
                    the receipt is from that day or before, usually a few days before.
     ctx.fileDate:  when the file was last saved - the receipt cannot be newer than this.
     ctx.today:     for tests.
     Returns {y, m, d, source: 'receipt' | 'receipt-fixed'} or null when no date can be trusted.
     A receipt with no readable date is never given a guessed date. */
  function pickDate(cands, ctx) {
    ctx = ctx || {};
    const today = ctx.today || new Date();
    const photo = ctx.photoDate ? ctx.photoDate.getTime() : null;
    const sent = ctx.sentDate ? ctx.sentDate.getTime() : null;
    const file = ctx.fileDate ? ctx.fileDate.getTime() : null;
    const ref = photo || sent;                                  // a known moment just after the purchase
    const limit = Math.min(today.getTime(), photo || Infinity, sent || Infinity, file || Infinity) + 2 * DAY;
    const oldest = (ref || today.getTime()) - 6 * 366 * DAY;
    const options = [];
    for (const c of cands) {
      const tries = [{ y: c.y, m: c.m, d: c.d, s: c.score, fixed: false }];
      // the year is the part most often misread (2026 -> 2025, 2028, 2020 ...)
      const refY = new Date(Math.min(limit - 2 * DAY, ref || Infinity, today.getTime())).getFullYear();
      for (const y of [refY, refY - 1]) if (y !== c.y && real(y, c.m, c.d)) tries.push({ y, m: c.m, d: c.d, s: c.score - 1.5, fixed: true });
      for (const t of tries) {
        const at = ms(t);
        if (at > limit || at < oldest) continue;               // after the photo was taken/sent: impossible
        let s = t.s;
        if (c.alt) s -= 0.01;
        if (ref) {
          const gap = (ref - at) / DAY;                         // days between purchase and photo
          const w = photo ? 1 : 0.7;
          if (gap <= 45) s += w * (3 - gap / 30); else if (gap <= 400) s += w * (0.5 - gap / 400); else s -= 3;
          if (t.fixed && gap > 60) s -= 2;
        } else {
          const gap = (limit - at) / DAY;
          if (t.fixed && gap > 200) s -= 3;
        }
        options.push({ y: t.y, m: t.m, d: t.d, s, source: t.fixed ? 'receipt-fixed' : 'receipt' });
      }
    }
    if (!options.length) return null;
    options.sort((a, b) => b.s - a.s);
    const o = options[0];
    return o.s > -0.5 ? { y: o.y, m: o.m, d: o.d, source: o.source } : null;
  }

  /* Date in a photo's file name, as phones and WhatsApp name them:
     "WhatsApp Image 2026-11-16 at 9.48.33 AM.jpeg", "IMG_20261115_091944.jpg",
     "PXL_20261115_091944123.jpg", "20261115_091944.jpg", "2026-11-15 09.19.44.jpg". */
  function dateFromFileName(name, today) {
    today = today || new Date();
    const n = String(name || '');
    let m = n.match(/(20\d{2})-(\d{2})-(\d{2})[ _]+at[ _]+(\d{1,2})[.:](\d{2})[.:](\d{2})(?:[ _\u202f]*([AP]M))?/i);
    let y, mo, d, h = 12, mi = 0;
    if (m) {
      [y, mo, d, h, mi] = [+m[1], +m[2], +m[3], +m[4], +m[5]];
      if (m[7]) { h = h % 12 + (/p/i.test(m[7]) ? 12 : 0); }
    } else if ((m = n.match(/(?:^|[^\d])(20\d{2})(\d{2})(\d{2})[_-](\d{2})(\d{2})(\d{2})/))) {
      [y, mo, d, h, mi] = [+m[1], +m[2], +m[3], +m[4], +m[5]];
    } else if ((m = n.match(/(?:^|[^\d])(20\d{2})-(\d{2})-(\d{2})[ _T](\d{2})[.\-:](\d{2})[.\-:](\d{2})/))) {
      [y, mo, d, h, mi] = [+m[1], +m[2], +m[3], +m[4], +m[5]];
    } else return null;
    if (!real(y, mo, d) || h > 23 || mi > 59) return null;
    const dt = new Date(y, mo - 1, d, h, mi);
    if (dt.getTime() > today.getTime() + 2 * DAY || y < 2015) return null;
    return dt;
  }

  function findDate(text, opts) {
    opts = opts || {};
    return pickDate(findCandidates(text, opts), opts);
  }

  // A misread digit often puts a receipt in the wrong year (2025 instead of 2026).
  // Receipts in one batch are normally from the same few months, so a date that is
  // far from the rest of the batch gets its year corrected when that brings it in line.
  // Dates already checked against the photo's own date or file-name date are left alone.
  function fixYears(dates, today) {
    today = today || new Date();
    const NEAR = 150 * DAY;
    const have = dates.filter(Boolean);
    const loose = have.filter(d => !d.photoChecked);
    if (!loose.length) return 0;
    let ref;
    if (have.length >= 3) {
      const v = have.map(ms).sort((a, b) => a - b);
      ref = v[Math.floor(v.length / 2)];
    } else {
      ref = today.getTime() - 30 * DAY;
    }
    const limit = today.getTime() + DAY;
    let fixed = 0;
    for (const d of loose) {
      if (Math.abs(ms(d) - ref) <= NEAR) continue;
      const ry = new Date(ref).getFullYear();
      let bestY = null, bestGap = Infinity;
      for (const y of [ry - 1, ry, ry + 1]) {
        if (!real(y, d.m, d.d)) continue;
        const t = new Date(y, d.m - 1, d.d).getTime();
        if (t > limit) continue;
        const gap = Math.abs(t - ref);
        if (gap <= NEAR && gap < bestGap) { bestGap = gap; bestY = y; }
      }
      if (bestY !== null && bestY !== d.y) { d.y = bestY; d.source = 'receipt-fixed'; fixed++; }
    }
    return fixed;
  }

  root.findDateCandidates = findCandidates;
  root.pickReceiptDate = pickDate;
  root.findReceiptDate = findDate;
  root.fixReceiptYears = fixYears;
  root.dateFromFileName = dateFromFileName;
  if (typeof module !== 'undefined') module.exports = { findCandidates, pickDate, findDate, fixYears, tidy, dateFromFileName };
})(typeof window !== 'undefined' ? window : globalThis);
