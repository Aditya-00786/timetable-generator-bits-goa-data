// Converts an official BITS Goa exam-schedule PDF (mid-semester or comprehensive) into
// data/midsem.csv / data/compre.csv, matching the override schemas in data/README.md.
//
// These PDFs are laid out as one ruled table repeated over every page, with a header row on
// each. Compared with the main timetable PDF the table is simple — one text item per cell — so
// the work here is mostly *normalisation*, because the source is inconsistent between semesters
// and even between rows:
//
//   - Header wording varies: "MIDSEM DATE" vs "MIDSEM DATE,DAY" vs "MID SEM DATE & DAY".
//   - Extra columns appear that we don't store (e.g. "INSTRUCTOR IN CHARGE (Prof.)"), so any
//     column we don't recognise is dropped rather than treated as an error.
//   - The date cell mixes separators and day spellings ("10/10/2026,Saturday" vs
//     "03/10/2026, Saturday"), and sometimes carries a parenthetical note.
//   - Courses with no exam say "NO MID SEM"; undecided ones say "TBA".
//   - A course number can wrap across two lines ("BITS F463/ BITS" + "U463"), as can titles.
//   - A header can be stacked over several lines with a legend in it — the compre PDF's date
//     column reads "COMPRE DATE" / "FN: 10 AM to 1 PM ," / "AN: 2 PM to 5 PM", and only the last
//     of those sits on the COURSE NO line.
//   - Cells may be top- or bottom-aligned, so a wrapped title's extra line can sit *above* the
//     course number. Where the PDF draws row rules, rows are grouped by them, which is right
//     either way; without rules it falls back to "a line with no course number continues the
//     record above".
//   - No weekday at all ("14/12/26 (FN)") — it is derived from the date.
//   - A one-off time written into the date cell ("30/11/26 (FN)-9.30 AM to 12.30 PM").
//   - A variant row for a subset of students ("BITS F240(RMIT)").
//
// Everything above is reconciled to the conventions already present in data/timetable.csv:
// dates as "DD/MM/YYYY, Ddd", times as "HH:MM AM - HH:MM PM", "TBA" preserved, "no exam" as an
// empty cell.
//
// Usage:  node scripts/exam-pdf-to-csv.mjs <input.pdf> [output.csv] [--kind=midsem|compre]
//         (kind is auto-detected from the table header, the PDF title, then the filename;
//          output defaults to data/<kind>.csv)
// Requires the dev dependency pdfjs-dist:  npm install
//
// Best-effort for a digital-text PDF. It prints a report of everything it normalised or could
// not parse — read that, and eyeball the diff, before committing.

import fs from 'fs';
import path from 'path';
import Papa from 'papaparse';
import { getDocument, OPS, Util } from 'pdfjs-dist/legacy/build/pdf.mjs';

const args = process.argv.slice(2);
const flags = args.filter((a) => a.startsWith('--'));
const positional = args.filter((a) => !a.startsWith('--'));
const inputPath = positional[0];
const kindFlag = (flags.find((f) => f.startsWith('--kind=')) || '').split('=')[1]?.toLowerCase() || null;

if (!inputPath) {
  console.error('Usage: node scripts/exam-pdf-to-csv.mjs <input.pdf> [output.csv] [--kind=midsem|compre]');
  process.exit(1);
}
if (kindFlag && kindFlag !== 'midsem' && kindFlag !== 'compre') {
  console.error(`Invalid --kind="${kindFlag}" — expected "midsem" or "compre".`);
  process.exit(1);
}

const norm = (s) => String(s).replace(/\s+/g, ' ').trim();
// Collapse a label to letters+digits only, so header matching survives spacing and punctuation
// differences ("MIDSEM DATE,DAY" / "MID SEM DATE & DAY" both become MIDSEMDATEDAY).
const key = (s) => String(s).toUpperCase().replace(/[^A-Z0-9]/g, '');
const pad2 = (n) => String(n).padStart(2, '0');

const DAY_ABBR = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// Internal field names. DATE/TIME are kind-agnostic here and are renamed on output, so the same
// parser serves both the midsem and compre PDFs.
const FIELDS = ['COURSE NO', 'COURSE TITLE', 'DATE', 'TIME'];

// Map a header label to an internal field. `undefined` means "column we don't store" — the
// instructor column, a COM CODE, a remarks column — and is dropped silently by design.
function fieldFor(label) {
  const n = key(label);
  if (!n) return undefined;
  if (n.includes('COURSENO') || n.includes('COURSECODE') || n === 'COURSE') return 'COURSE NO';
  if (n.includes('COURSETITLE') || n.includes('COURSENAME') || n === 'TITLE') return 'COURSE TITLE';
  if (n.includes('TIME')) return 'TIME';   // before DATE: a "DATE" test would not match TIME anyway,
  if (n.includes('DATE')) return 'DATE';   // but this keeps the intent explicit if wording changes.
  return undefined;
}

// The header is the line naming the course-number column plus at least one other recognised
// column. The exam column is *not* required on this line: it can be stacked over several lines
// with only its last line level with COURSE NO (see buildColumns). The literal "COURSE NO" /
// "COURSE TITLE" labels never occur in a data row, so this cannot mistake one for the header.
function isHeaderLine(tokens) {
  const fields = tokens.map((t) => fieldFor(t.str)).filter(Boolean);
  return fields.includes('COURSE NO') && fields.length >= 2;
}

// Lines further apart than this are not parts of one stacked header label.
const HEADER_STACK_GAP = 20;

// Columns from the header line. A label we don't recognise may be the bottom of a stacked label
// ("AN: 2 PM to 5 PM" under "COMPRE DATE" / "FN: 10 AM to 1 PM ,"), so for those columns the
// text directly above, in the same column, is prepended and the label re-read. Recognised labels
// are left alone — there's nothing to gain, and a page title above could only add noise.
function buildColumns(lines, headerIdx) {
  const cols = lines[headerIdx].tokens
    .map((t) => ({ x: t.x, label: norm(t.str) }))
    .sort((a, b) => a.x - b.x);

  const above = [];
  for (let j = headerIdx - 1; j >= 0; j--) {
    const below = j + 1 === headerIdx ? lines[headerIdx] : above[above.length - 1];
    if (lines[j].y - below.y > HEADER_STACK_GAP) break;
    above.push(lines[j]);
  }

  for (const col of cols) {
    if (fieldFor(col.label)) continue;
    const parts = [col.label];
    for (const line of above) {
      const text = line.tokens.filter((t) => columnOf(t.x, cols) === col).map((t) => t.str).join(' ');
      if (norm(text)) parts.unshift(norm(text));
    }
    col.label = norm(parts.join(' '));
  }
  for (const col of cols) col.field = fieldFor(col.label);
  return cols;
}

// Horizontal rules spanning the table, as y positions (top→bottom). Many exam PDFs are exported
// from a spreadsheet with every row ruled; when they are, the band between two rules is exactly
// one record, however its cells are vertically aligned. Paths are mapped through the current
// transform so they share the text items' coordinate space.
async function horizontalRules(page, cols) {
  const { fnArray, argsArray } = await page.getOperatorList();
  const left = cols[0].x + X_TOL;
  const right = cols[cols.length - 1].x;
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  const ys = [];
  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    if (fn === OPS.save) stack.push(ctm);
    else if (fn === OPS.restore) ctm = stack.pop() || ctm;
    else if (fn === OPS.transform) ctm = Util.transform(ctm, argsArray[i]);
    else if (fn === OPS.constructPath) {
      const mm = argsArray[i][argsArray[i].length - 1];
      if (!Array.isArray(mm) && !ArrayBuffer.isView(mm)) continue;
      if (mm.length !== 4 || ![...mm].every(Number.isFinite)) continue;
      const [ax, ay] = Util.applyTransform([mm[0], mm[1]], ctm);
      const [bx, by] = Util.applyTransform([mm[2], mm[3]], ctm);
      if (Math.abs(ay - by) > 2) continue;                          // not a horizontal line
      if (Math.min(ax, bx) > left || Math.max(ax, bx) < right) continue; // doesn't span the table
      ys.push((ay + by) / 2);
    }
  }
  ys.sort((a, b) => b - a);
  const rules = [];
  for (const y of ys) if (!rules.length || rules[rules.length - 1] - y > 1.5) rules.push(y);
  return rules;
}

// Split the lines under the header into records' worth of lines. With usable rules, one group
// per ruled band; otherwise one group per line (the original line-by-line behaviour). Rules are
// only trusted if no band would hold two records — that catches a PDF that boxes the table but
// doesn't rule its rows, which would otherwise collapse everything into one record.
function groupRows(lines, cols, rules) {
  const perLine = { groups: lines.map((l) => [l]), byRules: false, outside: [] };
  if (rules.length < 3) return perLine;

  const bandOf = (y) => {
    for (let k = 0; k < rules.length - 1; k++) if (y < rules[k] && y > rules[k + 1]) return k;
    return -1;
  };
  const groups = [];
  const outside = [];
  let band = null;
  for (const line of lines) {
    const k = bandOf(line.y);
    if (k === -1) { outside.push(line); continue; }
    if (k !== band) { groups.push([]); band = k; }
    groups[groups.length - 1].push(line);
  }

  for (const group of groups) {
    let course = '';
    let starts = 0;
    for (const line of group) {
      const text = line.tokens.filter((t) => columnOf(t.x, cols)?.field === 'COURSE NO').map((t) => t.str).join(' ');
      if (!norm(text)) continue;
      if (!course || courseNoComplete(course)) { starts++; course = ''; }
      course += ' ' + text;
    }
    if (starts > 1) return { ...perLine, rejected: true };
  }
  return { groups, byRules: true, outside };
}

// Group a page's text items into visual lines (by y), each sorted left→right by x.
function toLines(items) {
  const rows = [];
  for (const it of items) {
    if (!it.str || !it.str.trim()) continue;
    const x = it.transform[4];
    const y = it.transform[5];
    let row = rows.find((r) => Math.abs(r.y - y) <= 3);
    if (!row) { row = { y, tokens: [] }; rows.push(row); }
    row.tokens.push({ x, str: it.str });
  }
  rows.sort((a, b) => b.y - a.y);
  for (const r of rows) r.tokens.sort((a, b) => a.x - b.x);
  return rows;
}

// Column left-edges come straight from the header tokens: in these PDFs every cell starts at its
// column's edge, so header x positions are the boundaries. A few points of tolerance absorbs
// cells whose text begins with a stray space (" PLANT PHYSIOLOGY" renders ~2px right, and the
// occasional cell sits a hair left of its label).
const X_TOL = 6;
function columnOf(x, cols) {
  let best = null;
  for (const c of cols) if (x >= c.x - X_TOL && (!best || c.x > best.x)) best = c;
  return best;
}

// A course-number cell is finished unless it trails a "/" or ends on a bare department prefix —
// both mean the code wrapped onto the next line ("BITS F463/ BITS" → "U463", "MATH U428/" →
// "MATH F428"). This is what tells a continuation line apart from the next record.
function courseNoComplete(text) {
  const t = norm(text);
  if (!t) return false;
  if (t.endsWith('/')) return false;
  return /\d/.test(t.split(/\s+/).pop());
}

// "Mid Semester Exam - Semester I 2026-27" → "2026-S1". Used only to warn when the PDF's semester
// disagrees with data/semester.txt; the timetable converter owns that file.
function detectSemesterFromText(text) {
  const t = text.toUpperCase().replace(/\s+/g, '');
  let m = t.match(/(FIRST|SECOND)SEMESTER(20\d\d)[-–—/](?:20)?\d\d/);
  if (m) return `${m[2]}-${m[1] === 'SECOND' ? 'S2' : 'S1'}`;
  m = t.match(/SEMESTER(I{1,2})(20\d\d)[-–—/](?:20)?\d\d/);
  if (m) return `${m[2]}-${m[1] === 'II' ? 'S2' : 'S1'}`;
  return null;
}

function detectKind(headerLabels, docText, filename) {
  const fromHeader = key(headerLabels.join(' '));
  if (fromHeader.includes('COMPRE')) return 'compre';
  if (fromHeader.includes('MIDSEM')) return 'midsem';
  const t = key(docText);
  if (t.includes('COMPREHENSIVE') || t.includes('COMPRE')) return 'compre';
  if (t.includes('MIDSEMESTER') || t.includes('MIDSEM')) return 'midsem';
  const f = key(filename);
  if (f.includes('COMPRE')) return 'compre';
  if (f.includes('MIDSEM')) return 'midsem';
  return null;
}

// --- Cell normalisation ------------------------------------------------------------------

function normalizeCourseNo(raw) {
  const t = norm(raw);
  if (!t) return '';
  // Cross-listed codes are kept in one cell, separated by "/ " — the form data/README.md
  // documents and the app splits on (e.g. "ECOM F342/ CS F342").
  return t.split('/').map((p) => norm(p)).filter(Boolean).join('/ ');
}

function normalizeTitle(raw, report, course) {
  const t = norm(raw);
  const cleaned = t.replace(/[`´'"]+$/, '').trim();
  if (cleaned !== t) report.titleFixes.push({ course, from: t, to: cleaned });
  return cleaned;
}

// Compre schedules often give the session rather than clock times — "14/12/2026 (FN)" — and
// data/timetable.csv stores compre dates in exactly that form. It is a value, not an aside, so it
// is pulled out before notes are stripped and handed to the time column (see normalizeExamCells).
function extractSession(text) {
  const m = text.match(/\((\s*(?:FN|AN|FORENOON|AFTERNOON)\s*)\)/i);
  if (!m) return { session: null, rest: text };
  const word = m[1].trim().toUpperCase();
  const session = word.startsWith('F') ? 'FN' : 'AN';
  return { session, rest: text.replace(m[0], ' ') };
}

function normalizeDate(raw, report, course) {
  const original = norm(raw);
  if (!original) return '';

  // Lift any parenthetical aside out of the cell ("… (No mid sem for RMIT students)"): the schema
  // has nowhere to put it, and leaving it in would break date parsing downstream.
  const asides = [];
  let s = norm(original.replace(/\(([^)]*)\)/g, (_, n) => { asides.push(norm(n)); return ' '; }));
  if (asides.length) report.droppedNotes.push({ course, note: asides.join('; '), raw: original });

  if (/^TBA\b/i.test(s)) return 'TBA';          // TBA is a real value in timetable.csv — keep it.
  // "NO MID SEM" / "NO COMPRE" / "NO EXAM": the course has no exam. Emitted as an empty cell,
  // which is how data/timetable.csv already represents it (the literal never appears there).
  if (/^NO(MIDSEM|MIDSEMESTER|COMPRE|COMPREHENSIVE|EXAM)/.test(key(s))) {
    report.noExam.push(course);
    return '';
  }

  const m = s.match(/(\d{1,2})\s*[/.-]\s*(\d{1,2})\s*[/.-]\s*(\d{2,4})/);
  if (!m) {
    report.unparsedDates.push({ course, raw: original });
    return s; // keep the raw text so the reviewer sees it in the diff rather than losing it
  }

  const dd = Number(m[1]);
  const mm = Number(m[2]);
  const yyyy = Number(m[3].length === 2 ? `20${m[3]}` : m[3]);
  const d = new Date(yyyy, mm - 1, dd);
  if (d.getFullYear() !== yyyy || d.getMonth() !== mm - 1 || d.getDate() !== dd) {
    report.unparsedDates.push({ course, raw: original, why: 'not a real calendar date' });
    return s;
  }

  const computed = DAY_ABBR[d.getDay()];
  const stated = s.match(/\b(SUN|MON|TUE|WED|THU|FRI|SAT)[A-Z]*\b/i);
  let day = computed;
  if (stated) {
    const abbr = stated[1][0].toUpperCase() + stated[1].slice(1, 3).toLowerCase();
    // A disagreement means the source has a typo in either the date or the weekday. Keep what the
    // PDF says and flag it — we can't tell which half is wrong, and guessing would hide the error.
    if (abbr !== computed) report.dayMismatch.push({ course, raw: original, stated: abbr, computed });
    day = abbr;
  }
  return `${pad2(dd)}/${pad2(mm)}/${yyyy}, ${day}`;
}

// Find a clock-time range anywhere in `s` and return it as "HH:MM AM - HH:MM PM" (the form already
// in timetable.csv), plus the exact text matched. Accepts ":" or "." between hours and minutes,
// bare hours ("10 AM to 1 PM"), and "-", "–", "—" or "TO" between the two ends.
const TIME_RANGE = /(\d{1,2})(?:[:.](\d{2}))?\s*([AP])\.?\s*M\.?\s*(?:-|–|—|TO)\s*(\d{1,2})(?:[:.](\d{2}))?\s*([AP])\.?\s*M\.?/i;
function findTimeRange(s) {
  const m = String(s).match(TIME_RANGE);
  if (!m) return null;
  const end = (h, mm, ap) => `${pad2(h)}:${mm || '00'} ${ap.toUpperCase()}M`;
  return { value: `${end(m[1], m[2], m[3])} - ${end(m[4], m[5], m[6])}`, matched: m[0] };
}

function normalizeTime(raw, report, course) {
  const original = norm(raw);
  if (!original) return '';
  // "BETWEEN 04:00 PM - 07:00 PM" → "04:00 PM - 07:00 PM".
  const s = original.replace(/^BETWEEN\s+/i, '');
  const range = findTimeRange(s);
  if (!range) {
    report.unparsedTimes.push({ course, raw: original });
    return s;
  }
  if (range.value !== original) report.timeFixes.push({ course, from: original, to: range.value });
  return range.value;
}

// The app's built-in reading of a session marker (src/utils/examParser.ts in the app repo). Used
// to decide whether "(FN)"/"(AN)" can be written as-is or must be spelled out — see below.
const APP_SESSION_TIMES = { FN: '10:00 AM - 01:00 PM', AN: '02:00 PM - 05:00 PM' };

// Normalise the date and time cells together, because the date cell can carry what belongs in
// the time column:
//  - an "(FN)"/"(AN)" session marker. If the row has no clock times it becomes the time value —
//    as "(FN)", the form timetable.csv uses, unless the PDF's legend gives that session different
//    hours than the app assumes, in which case the legend's hours are written out instead.
//  - a one-off clock time ("30/11/26 (FN)-9.30 AM to 12.30 PM"). That is more specific than the
//    session, so it wins, and is reported.
// Nothing is discarded silently: a marker that loses to clock times is reported for a human look.
function normalizeExamCells(rawDate, rawTime, report, course, sessionTimes) {
  const { session, rest } = extractSession(norm(rawDate));

  let dateText = rest;
  const inDate = findTimeRange(rest);
  if (inDate) {
    dateText = rest.replace(inDate.matched, ' ').replace(/[\s,;-]+$/, '');
    report.timesInDate.push({ course, raw: norm(rawDate), time: inDate.value, session });
  }

  const date = normalizeDate(dateText, report, course);
  const time = normalizeTime(rawTime, report, course) || inDate?.value || '';
  if (!session) return { date, time };
  if (!time) {
    report.sessions.push({ course, session });
    const legend = sessionTimes[session];
    return { date, time: legend && legend !== APP_SESSION_TIMES[session] ? legend : `(${session})` };
  }
  if (!inDate) report.sessionConflicts.push({ course, session, time });
  return { date, time };
}

// "FN: 10 AM to 1 PM , AN: 2 PM to 5 PM" — the session legend some PDFs print in the date header.
function parseSessionLegend(label) {
  const out = {};
  for (const [, word, body] of label.matchAll(/\b(FN|AN)\s*:\s*(.*?)(?=\b(?:FN|AN)\s*:|$)/gi)) {
    const range = findTimeRange(body);
    if (range) out[word.toUpperCase()] = range.value;
  }
  return out;
}

// "BITS F240(RMIT)" → { base: "BITS F240", qualifier: "RMIT" }. A row like that is the schedule for
// a subset of the course's students; the override table is keyed by course number alone, so it
// can't be stored alongside the main row (see run()).
function splitQualifier(course) {
  const m = course.match(/^(.*?\d[A-Z]?)\s*\(([^)]*)\)\s*$/i);
  return m ? { base: norm(m[1]), qualifier: norm(m[2]) } : null;
}

// --- Main --------------------------------------------------------------------------------

async function run() {
  const data = new Uint8Array(fs.readFileSync(inputPath));
  const doc = await getDocument({ data, verbosity: 0 }).promise;

  const report = {
    noExam: [], droppedNotes: [], dayMismatch: [], unparsedDates: [],
    unparsedTimes: [], timeFixes: [], titleFixes: [], sessions: [], sessionConflicts: [],
    timesInDate: [], variantsDropped: [], variantsKept: [], outsideRules: [],
    rulePages: 0, rejectedRulePages: [],
  };

  let cols = null;
  let headerLabels = [];
  let docText = '';
  let tablePages = 0;
  const records = [];
  let cur = null;

  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    docText += ' ' + content.items.map((it) => it.str).join(' ');
    const lines = toLines(content.items);

    const headerIdx = lines.findIndex((l) => isHeaderLine(l.tokens));
    if (headerIdx === -1) continue; // cover / instructions / notes page

    // Column positions are identical on every page, so the first header defines the layout.
    if (!cols) {
      cols = buildColumns(lines, headerIdx);
      headerLabels = cols.map((c) => c.label);
      if (!cols.some((c) => c.field === 'DATE' || c.field === 'TIME')) {
        console.error(`Found the table header on page ${p} but no exam date/time column in it.`);
        console.error(`Columns read: ${headerLabels.map((l) => `"${l}"`).join(', ')}`);
        process.exit(1);
      }
    }
    tablePages++;

    const rules = await horizontalRules(page, cols);
    const { groups, byRules, outside, rejected } = groupRows(lines.slice(headerIdx + 1), cols, rules);
    if (byRules) report.rulePages++;
    if (rejected) report.rejectedRulePages.push(p);
    for (const line of outside) {
      const text = line.tokens.filter((t) => columnOf(t.x, cols)?.field).map((t) => t.str).join(' ');
      if (norm(text)) report.outsideRules.push({ page: p, text: norm(text) });
    }

    // A record ends where the next one begins, so a page break does not close one: keep `cur`
    // across pages for the (rare) row whose cells straddle the boundary.
    for (const group of groups) {
      const cells = Object.fromEntries(FIELDS.map((f) => [f, []]));
      let any = false;
      for (const line of group) {
        for (const tok of line.tokens) {
          const col = columnOf(tok.x, cols);
          if (!col || !col.field) continue; // a column we don't store
          cells[col.field].push(tok.str);
          any = true;
        }
      }
      if (!any) continue;

      const startsNew = cells['COURSE NO'].length > 0
        && (!cur || courseNoComplete(cur['COURSE NO'].join(' ')));
      if (startsNew) {
        cur = Object.fromEntries(FIELDS.map((f) => [f, []]));
        records.push(cur);
      }
      if (!cur) continue; // text above the first record (a stray title line)
      for (const f of FIELDS) cur[f].push(...cells[f]);
    }
  }

  if (!cols) {
    console.error(`No exam table found in ${inputPath} — is this the right PDF?`);
    process.exit(1);
  }

  const kind = kindFlag || detectKind(headerLabels, docText, path.basename(inputPath));
  if (!kind) {
    console.error('Could not tell whether this is a midsem or compre schedule. Re-run with --kind=midsem or --kind=compre.');
    process.exit(1);
  }
  const DATE_COL = kind === 'compre' ? 'COMPRE DATE,DAY' : 'MIDSEM DATE,DAY';
  const TIME_COL = kind === 'compre' ? 'COMPRE TIME' : 'MIDSEM TIME';
  const OUTPUT_COLUMNS = ['COURSE NO', 'COURSE TITLE', DATE_COL, TIME_COL];
  const outputPath = positional[1] || `data/${kind}.csv`;

  const dateLabel = cols.find((c) => c.field === 'DATE')?.label || '';
  const sessionTimes = parseSessionLegend(dateLabel);

  let rows = [];
  for (const rec of records) {
    const course = normalizeCourseNo(rec['COURSE NO'].join(' '));
    if (!course) continue;
    const { date, time } = normalizeExamCells(rec.DATE.join(' '), rec.TIME.join(' '), report, course, sessionTimes);
    rows.push({
      'COURSE NO': course,
      'COURSE TITLE': normalizeTitle(rec['COURSE TITLE'].join(' '), report, course),
      [DATE_COL]: date,
      [TIME_COL]: time,
    });
  }

  // Variant rows ("BITS F240(RMIT)"). The app looks overrides up by course number, so the variant
  // can't sit beside the main row: keep the main row and drop the variant, or — if the PDF has
  // only the variant — store it under the plain course number. Either way it is reported.
  const plain = new Set(rows.filter((r) => !splitQualifier(r['COURSE NO'])).map((r) => r['COURSE NO']));
  rows = rows.flatMap((r) => {
    const q = splitQualifier(r['COURSE NO']);
    if (!q) return [r];
    const entry = { course: r['COURSE NO'], base: q.base, date: r[DATE_COL] || '(no exam)', time: r[TIME_COL] };
    if (plain.has(q.base)) { report.variantsDropped.push(entry); return []; }
    report.variantsKept.push(entry);
    plain.add(q.base);
    return [{ ...r, 'COURSE NO': q.base }];
  });

  const csv = Papa.unparse({ fields: OUTPUT_COLUMNS, data: rows }, { newline: '\n' });
  fs.writeFileSync(outputPath, csv + '\n');

  // --- Report ---------------------------------------------------------------------------
  const ignored = cols.filter((c) => !c.field).map((c) => `"${c.label}"`);
  console.log(`Detected: ${kind} schedule — ${tablePages} table page(s) → ${rows.length} rows.`);
  if (ignored.length) console.log(`Ignored column(s): ${ignored.join(', ')}`);
  console.log(`Columns: ${OUTPUT_COLUMNS.map((c) => `"${c}"`).join(', ')}`);

  const semester = detectSemesterFromText(docText);
  if (semester) {
    const current = fs.existsSync('data/semester.txt')
      ? fs.readFileSync('data/semester.txt', 'utf8').trim() : '';
    console.log(`Detected semester (from title): ${semester}`);
    if (current && current !== semester) {
      console.warn(`  ⚠ data/semester.txt says "${current}" — check you are converting the right PDF.`);
    }
  }

  const withDate = rows.filter((r) => r[DATE_COL] && r[DATE_COL] !== 'TBA').length;
  console.log(`  ${withDate} scheduled, ${rows.filter((r) => r[DATE_COL] === 'TBA').length} TBA, ${rows.filter((r) => !r[DATE_COL]).length} with no exam (empty date).`);

  const list = (items, n = 8) => items.slice(0, n).join('; ') + (items.length > n ? `; …(+${items.length - n})` : '');

  console.log(`Row grouping: ruled rows on ${report.rulePages}/${tablePages} table page(s)${report.rulePages < tablePages ? ', line-by-line on the rest' : ''}.`);
  if (report.rejectedRulePages.length) {
    console.warn(`  ⚠ Rules on page(s) ${report.rejectedRulePages.join(', ')} don't separate every row — fell back to line-by-line there. Check wrapped titles on those pages.`);
  }
  if (report.outsideRules.length) {
    console.warn('  ⚠ Text outside the ruled table, not attached to any course — check none of it is data:');
    for (const o of report.outsideRules) console.warn(`      page ${o.page}: "${o.text}"`);
  }

  if (Object.keys(sessionTimes).length) {
    const desc = Object.entries(sessionTimes).map(([s, t]) => `${s} ${t}`).join(', ');
    const differs = Object.entries(sessionTimes).filter(([s, t]) => APP_SESSION_TIMES[s] && APP_SESSION_TIMES[s] !== t);
    if (differs.length) {
      console.warn(`  ⚠ Session legend in the PDF (${desc}) differs from what the app assumes for ${differs.map(([s]) => s).join('/')} — wrote those sessions' hours out in full instead of "(${differs[0][0]})".`);
    } else {
      console.log(`  Session legend in the PDF: ${desc} — matches the app's reading of (FN)/(AN).`);
    }
  }

  if (report.noExam.length) console.log(`  No exam: ${list(report.noExam)}`);
  if (report.sessions.length) {
    const fn = report.sessions.filter((s) => s.session === 'FN').length;
    console.log(`  Session markers moved from the date to the time column: ${fn} (FN), ${report.sessions.length - fn} (AN).`);
  }
  if (report.sessionConflicts.length) {
    console.warn('  ⚠ Row has BOTH a session marker and clock times — kept the times, dropped the marker:');
    for (const s of report.sessionConflicts) console.warn(`      ${s.course}: (${s.session}) vs "${s.time}"`);
  }
  if (report.timesInDate.length) {
    console.warn('  ⚠ Clock time found inside the date cell — moved to the time column (it overrides any session marker):');
    for (const t of report.timesInDate) console.warn(`      ${t.course}: "${t.raw}" → ${t.time}${t.session ? ` (instead of (${t.session}))` : ''}`);
  }
  if (report.variantsDropped.length) {
    console.warn('  ⚠ Variant row(s) for a subset of students dropped — the main row for the course is kept:');
    for (const v of report.variantsDropped) console.warn(`      ${v.course}: ${v.date}${v.time ? ` ${v.time}` : ''}  (kept: ${v.base})`);
  }
  if (report.variantsKept.length) {
    console.warn('  ⚠ Variant row(s) with no main row — stored under the plain course number:');
    for (const v of report.variantsKept) console.warn(`      ${v.course} → ${v.base}: ${v.date}${v.time ? ` ${v.time}` : ''}`);
  }
  if (report.timeFixes.length) console.log(`  Times normalised: ${list(report.timeFixes.map((f) => `${f.course} "${f.from}"→"${f.to}"`))}`);
  if (report.titleFixes.length) console.log(`  Titles cleaned: ${list(report.titleFixes.map((f) => `${f.course} "${f.from}"→"${f.to}"`))}`);
  if (report.droppedNotes.length) {
    console.warn('  ⚠ Notes dropped from the date cell (no column for them) — check none matter:');
    for (const d of report.droppedNotes) console.warn(`      ${d.course}: "${d.note}"  (raw: "${d.raw}")`);
  }
  if (report.dayMismatch.length) {
    console.warn('  ⚠ Weekday disagrees with the date (source typo — kept the PDF\'s weekday):');
    for (const d of report.dayMismatch) console.warn(`      ${d.course}: "${d.raw}" says ${d.stated}, that date is a ${d.computed}`);
  }
  if (report.unparsedDates.length) {
    console.warn('  ⚠ Unrecognised date(s), passed through verbatim — fix by hand:');
    for (const d of report.unparsedDates) console.warn(`      ${d.course}: "${d.raw}"${d.why ? ` (${d.why})` : ''}`);
  }
  if (report.unparsedTimes.length) {
    console.warn('  ⚠ Unrecognised time(s), passed through verbatim — fix by hand:');
    for (const d of report.unparsedTimes) console.warn(`      ${d.course}: "${d.raw}"`);
  }

  const seen = new Map();
  for (const r of rows) seen.set(r['COURSE NO'], (seen.get(r['COURSE NO']) || 0) + 1);
  const dupes = [...seen].filter(([, n]) => n > 1).map(([c, n]) => `${c} ×${n}`);
  if (dupes.length) console.warn(`  ⚠ Duplicate course number(s): ${list(dupes)}`);

  const halfFilled = rows.filter((r) => (!!r[DATE_COL] && r[DATE_COL] !== 'TBA') !== !!r[TIME_COL]);
  if (halfFilled.length) {
    console.warn(`  ⚠ ${halfFilled.length} row(s) have a date without a time (or vice versa): ${list(halfFilled.map((r) => r['COURSE NO']))}`);
  }

  console.log(`Wrote ${outputPath}`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
