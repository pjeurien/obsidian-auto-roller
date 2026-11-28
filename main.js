const { Plugin, Modal, Notice, MarkdownView, PluginSettingTab, Setting, TFile, setIcon, getAllTags, parseLinktext, debounce } = require('obsidian');

const DEFAULT_SETTINGS = {
  tag: 'autoroll',
  showFloatingButton: true,
  showHeaderButton: true,
  rollUndicedTables: true,
  rollInlineDice: true,
  rollSubTables: true,
  followEmbeds: true,
  copyIncludeNames: true,
  copyIncludeRolls: false
};

const MAX_EMBED_DEPTH = 5;

// ─── Randomness ──────────────────────────────────────────────────────────────

function randInt(min, max) {
  const span = max - min + 1;
  if (span <= 1) return min;
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    // Rejection sampling keeps the distribution uniform.
    const limit = Math.floor(0x100000000 / span) * span;
    const buf = new Uint32Array(1);
    do { crypto.getRandomValues(buf); } while (buf[0] >= limit);
    return min + (buf[0] % span);
  }
  return min + Math.floor(Math.random() * span);
}

// ─── Text helpers ────────────────────────────────────────────────────────────

// Strips a callout / blockquote prefix so tables inside callouts are found.
function stripQuote(line) {
  return line.replace(/^(\s*>\s?)+/, '');
}

// Turns a markdown cell into readable plain text.
function cleanText(s) {
  if (!s) return '';
  return s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/!?\[\[([^\]|#]*)(?:#([^\]|]*))?(?:\|([^\]]*))?\]\]/g, (m, path, sub, alias) => {
      if (alias) return alias;
      if (path) return path.split('/').pop();
      return (sub || '').replace(/^\^/, '');
    })
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/\*(\S(?:.*?\S)?)\*/g, '$1')
    .replace(/(^|[^\w])_(\S(?:.*?\S)?)_(?!\w)/g, '$1$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/==(.+?)==/g, '$1')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .split('\n')
    .map(l => l.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

// Splits a table row on unescaped pipes, keeping wikilinks intact.
function splitRow(line) {
  let s = stripQuote(line).trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  let linkDepth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
    if (c === '[' && s[i + 1] === '[') { linkDepth++; cur += '[['; i++; continue; }
    if (c === ']' && s[i + 1] === ']' && linkDepth > 0) { linkDepth--; cur += ']]'; i++; continue; }
    if (c === '|' && linkDepth === 0) { cells.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

function isSeparatorRow(line) {
  const s = stripQuote(line).trim();
  if (!s.includes('-')) return false;
  return /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/.test(s);
}

function isTableLine(line) {
  const s = stripQuote(line).trim();
  return s.length > 0 && s.includes('|');
}

// ─── Dice ────────────────────────────────────────────────────────────────────

// Parses a dice header such as "d20 Roll", "D100", "2d6", "d12 + d8" or
// "d100 + [Lifestyle Modifier]". Returns a list of terms, or null when the
// header does not start with a die.
function parseDiceHeader(text) {
  const t = cleanText(text).replace(/[−–]/g, '-');
  const first = t.match(/^\s*(\d*)\s*d\s*(\d+)\b/i);
  if (!first) return null;
  const terms = [{ sign: 1, count: parseInt(first[1] || '1', 10), sides: parseInt(first[2], 10) }];
  let rest = t.slice(first[0].length);
  const termRe = /^\s*([+-])\s*(?:(\d*)\s*d\s*(\d+)\b|(\d+)\b)/i;
  let m;
  while ((m = rest.match(termRe))) {
    const sign = m[1] === '-' ? -1 : 1;
    if (m[3]) terms.push({ sign, count: parseInt(m[2] || '1', 10), sides: parseInt(m[3], 10) });
    else terms.push({ sign, constant: parseInt(m[4], 10) });
    rest = rest.slice(m[0].length);
  }
  if (terms.some(tm => tm.sides !== undefined && (tm.sides < 1 || tm.count < 1 || tm.count > 100))) return null;
  return terms;
}

function termsLabel(terms) {
  return terms.map((tm, i) => {
    const body = tm.constant !== undefined ? String(tm.constant) : `${tm.count > 1 ? tm.count : ''}d${tm.sides}`;
    if (i === 0) return tm.sign < 0 ? `-${body}` : body;
    return `${tm.sign < 0 ? '-' : '+'} ${body}`;
  }).join(' ');
}

function rollTerms(terms) {
  let total = 0;
  const parts = [];
  for (const tm of terms) {
    if (tm.constant !== undefined) {
      total += tm.sign * tm.constant;
      parts.push(String(tm.constant));
      continue;
    }
    const rolls = [];
    for (let i = 0; i < tm.count; i++) rolls.push(randInt(1, tm.sides));
    const sum = rolls.reduce((a, b) => a + b, 0);
    total += tm.sign * sum;
    parts.push(rolls.length > 1 ? `[${rolls.join(', ')}]` : String(sum));
  }
  const breakdown = parts.length > 1 || terms[0].count > 1 ? parts.join(' + ') : '';
  return { total, breakdown };
}

// Rolls dice written inside a result, e.g. "1d10 minutes" -> "1d10 (7) minutes".
function rollInlineDice(text) {
  return text.replace(/\b(\d*)d(\d+)(?:\s*([+\-−])\s*(\d+)(?![\dd]))?(?![\w])/gi, (m, n, sides, op, k) => {
    const count = parseInt(n || '1', 10);
    const s = parseInt(sides, 10);
    if (count < 1 || count > 100 || s < 2 || s > 1000) return m;
    let total = 0;
    for (let i = 0; i < count; i++) total += randInt(1, s);
    if (op) total += (op === '+' ? 1 : -1) * parseInt(k, 10);
    return `${m} (${total})`;
  });
}

// ─── Inline sub-tables ───────────────────────────────────────────────────────

// "(d6): " or "(roll 1d6) " directly followed by a numbered option list.
const SUBTABLE_MARKER = /\s*\((?:roll\s+)?(\d*)\s*d(\d+)\)\s*:?\s*(?=\d+(?:\s*[-–]\s*\d+)?\.\s)/i;
const LIST_ITEM = /^\s*(\d+)(?:\s*[-–]\s*(\d+))?\.\s+/;
const NEXT_ITEM = /;\s*\d+(?:\s*[-–]\s*\d+)?\.\s/;

// Parses "1. brass; 2-3. bronze; 4. gold; 5-6. iron." from the start of s.
function parseInlineList(s) {
  const items = [];
  let pos = 0;
  let endedWithPeriod = false;
  for (;;) {
    const m = s.slice(pos).match(LIST_ITEM);
    if (!m) break;
    pos += m[0].length;
    const rest = s.slice(pos);
    const next = rest.search(NEXT_ITEM);
    const stop = rest.search(/\.(\s|$)/);
    let textEnd;
    let advance;
    let last = false;
    if (next >= 0 && (stop < 0 || next < stop)) {
      textEnd = next;
      advance = next + 1;
    } else {
      last = true;
      textEnd = stop >= 0 ? stop : rest.length;
      advance = stop >= 0 ? stop + 1 : rest.length;
      endedWithPeriod = stop >= 0;
    }
    const lo = parseInt(m[1], 10);
    const hi = m[2] ? parseInt(m[2], 10) : lo;
    items.push({ lo: Math.min(lo, hi), hi: Math.max(lo, hi), cells: [rest.slice(0, textEnd).trim()] });
    pos += advance;
    if (last) break;
  }
  if (items.length < 2) return null;
  return { items, consumed: pos, endedWithPeriod };
}

// Rolls every inline sub-table in a result:
// "Behind a huge pair of metal doors (d6): 1. brass; 2-3. bronze; ..."
// becomes "Behind a huge pair of metal doors: bronze." plus the roll "d6: 3".
function rollSubTables(text) {
  const rolls = [];
  let out = '';
  let rest = text;
  let m;
  while ((m = rest.match(SUBTABLE_MARKER))) {
    const head = rest.slice(0, m.index);
    const after = rest.slice(m.index + m[0].length);
    const list = parseInlineList(after);
    if (!list) {
      out += rest.slice(0, m.index + m[0].length);
      rest = after;
      continue;
    }
    const count = Math.min(parseInt(m[1] || '1', 10), 100);
    let sides = parseInt(m[2], 10);
    // A list longer than its die ("roll d6" with 8 options) uses the list size.
    const listMax = Math.max(...list.items.map(i => i.hi));
    if (count === 1 && listMax > sides) sides = listMax;
    const terms = [{ sign: 1, count, sides }];
    const r = rollTerms(terms);
    const pick = lookup(list.items, r.total);
    rolls.push({ label: termsLabel(terms), total: r.total, nearest: pick.nearest });
    out += `${head}: ${pick.entry.cells[0]}${list.endedWithPeriod ? '.' : ''}`;
    rest = after.slice(list.consumed);
  }
  return { text: out + rest, rolls };
}

// ─── Ranges ──────────────────────────────────────────────────────────────────

function parseNumber(s) {
  if (/^0{2,}$/.test(s)) return Math.pow(10, s.length); // "00" on a d100 means 100
  return parseInt(s, 10);
}

// Parses a roll cell: "7", "01–20", "96-00", "19+", "3 or lower".
function parseRange(text) {
  const t = cleanText(text).replace(/[–—−]/g, '-').replace(/\s+/g, ' ').trim();
  let m;
  if ((m = t.match(/^(\d+)$/))) { const n = parseNumber(m[1]); return { lo: n, hi: n }; }
  if ((m = t.match(/^(\d+) ?- ?(\d+)$/))) {
    const lo = parseNumber(m[1]);
    let hi = parseNumber(m[2]);
    if (hi < lo && /^0+$/.test(m[2])) hi = Math.pow(10, Math.max(2, m[2].length));
    return lo <= hi ? { lo, hi } : { lo: hi, hi: lo };
  }
  if ((m = t.match(/^(\d+) ?(?:\+|or (?:more|higher|above|greater))$/i))) return { lo: parseNumber(m[1]), hi: Infinity };
  if ((m = t.match(/^(\d+) ?(?:-|or (?:less|lower|below|fewer))$/i))) return { lo: -Infinity, hi: parseNumber(m[1]) };
  if ((m = t.match(/^(?:≤|<=) ?(\d+)$/))) return { lo: -Infinity, hi: parseNumber(m[1]) };
  if ((m = t.match(/^(?:≥|>=) ?(\d+)$/))) return { lo: parseNumber(m[1]), hi: Infinity };
  return null;
}

const GENERIC_ROLL_HEADERS = /^(roll|rolls|die|dice|result roll|#|no\.?|number|nr\.?)$/i;

// ─── Table model ─────────────────────────────────────────────────────────────

// Builds one or more rollable tables from parsed rows.
function buildTables(header, rows, caption, settings) {
  const cleanHeader = header.map(cleanText);
  const diceCols = [];
  header.forEach((h, i) => {
    const terms = parseDiceHeader(h);
    if (terms) diceCols.push({ index: i, terms, label: termsLabel(terms) });
  });

  // Nested tables: "d20 | Subject | d6 | Detail", where the d20 cell is left
  // empty on the rows that continue the same subject group.
  if (diceCols.length === 2 && diceCols[0].label !== diceCols[1].label) {
    const [outer, inner] = diceCols;
    const continues = rows.some(r => !cleanText(r[outer.index] || '') && cleanText(r[inner.index] || ''));
    if (continues) {
      const nested = makeNestedTable(caption, cleanHeader, rows, outer, inner);
      if (nested) return [nested];
    }
  }

  // Side-by-side split tables ("d20 | Item | d20 | Item") share one die.
  if (diceCols.length > 1) {
    const sameDie = diceCols.every(d => d.label === diceCols[0].label);
    const segments = diceCols.map((d, k) => ({
      dice: d,
      from: d.index,
      to: k + 1 < diceCols.length ? diceCols[k + 1].index : header.length
    }));
    if (sameDie) {
      const perSegment = segments.map(seg => segmentEntries(rows, seg.from, seg.to));
      // Overlapping numbers ("1–20 | First Word | 1–20 | Second Word") mean
      // separate columns rolled one after the other; continuing numbers
      // ("1–10 | Item | 11–20 | Item") mean one table split in two.
      const overlaps = perSegment.some((a, k) => perSegment.slice(k + 1).some(b =>
        a.some(x => b.some(y => x.lo <= y.hi && y.lo <= x.hi))));
      if (overlaps) {
        const parts = segments
          .map((seg, k) => ({ terms: seg.dice.terms, label: seg.dice.label, entries: perSegment[k], header: cleanHeader.slice(seg.from + 1, seg.to).join(' / ') }))
          .filter(p => p.entries.length);
        if (parts.length) {
          return [{
            name: caption || parts.map(p => p.header).filter(Boolean).join(' + ') || 'Table',
            mode: 'multi',
            parts,
            dieLabel: parts.map(p => p.label).join(', '),
            resultHeaders: parts.map(p => p.header),
            entries: parts.flatMap(p => p.entries)
          }];
        }
      }
      const entries = perSegment.flat();
      const resultHeaders = cleanHeader.slice(segments[0].from + 1, segments[0].to);
      const t = makeDiceTable(caption, resultHeaders, diceCols[0], entries);
      return t ? [t] : [];
    }
    return segments.map(seg => {
      const resultHeaders = cleanHeader.slice(seg.from + 1, seg.to);
      const name = [caption, resultHeaders.join(' / ')].filter(Boolean).join(' — ');
      return makeDiceTable(name, resultHeaders, seg.dice, segmentEntries(rows, seg.from, seg.to));
    }).filter(Boolean);
  }

  if (diceCols.length === 1) {
    const col = diceCols[0].index;
    const entries = [];
    for (const row of mergeContinuationRows(rows, col)) {
      const range = parseRange(row[col] || '');
      const cells = row.filter((_, i) => i !== col).map(cleanText);
      if (range && cells.some(Boolean)) entries.push({ lo: range.lo, hi: range.hi, cells });
    }
    const resultHeaders = cleanHeader.filter((_, i) => i !== col);
    const t = makeDiceTable(caption, resultHeaders, diceCols[0], entries);
    if (t) return [t];
    // Dice header but unreadable roll column: fall back to a random row.
    return [makeRowTable(caption, cleanHeader, rows)].filter(Boolean);
  }

  // No die in the header. A numbered first column still gives the range.
  const genericHeader = GENERIC_ROLL_HEADERS.test(cleanHeader[0] || '');
  if (!genericHeader && !settings.rollUndicedTables) return [];
  if (rows.some(r => parseRange(r[0] || ''))) rows = mergeContinuationRows(rows, 0);
  const numbered = rows.length > 0 && rows.every(r => parseRange(r[0] || '') && r.slice(1).some(c => cleanText(c)));
  if (numbered) {
    const entries = rows.map(r => {
      const range = parseRange(r[0]);
      return { lo: range.lo, hi: range.hi, cells: r.slice(1).map(cleanText) };
    });
    const finite = entries.flatMap(e => [e.lo, e.hi]).filter(Number.isFinite);
    const min = Math.min(...finite);
    const max = Math.max(...finite);
    const resultHeaders = cleanHeader.slice(1);
    // Only treat the numbers as a die when they cover min..max without gaps;
    // otherwise (levels, challenge ratings, ...) pick a random row instead.
    const sorted = entries.slice().sort((a, b) => a.lo - b.lo);
    const contiguous = sorted.every((e, k) => Number.isFinite(e.lo) && Number.isFinite(e.hi) && (k === 0 || e.lo === sorted[k - 1].hi + 1));
    if (!contiguous) {
      if (!settings.rollUndicedTables) return [];
      return [makeRowTable(caption, cleanHeader, rows)].filter(Boolean);
    }
    return [{
      name: caption || resultHeaders.join(' / ') || 'Table',
      mode: 'range',
      min,
      max,
      dieLabel: min === 1 ? `d${max}` : `${min}–${max}`,
      resultHeaders,
      entries
    }];
  }
  if (!settings.rollUndicedTables) return [];
  return [makeRowTable(caption, cleanHeader, rows)].filter(Boolean);
}

// Rows with an empty roll cell continue the row above (wrapped text):
//   | 2 | Behind a huge pair of metal doors (d6): |
//   |   | 1. brass; 2-3. bronze; 4. gold; 5-6. iron. |
function mergeContinuationRows(rows, col, to) {
  const out = [];
  for (const row of rows) {
    const end = to === undefined ? row.length : to;
    const rollCell = cleanText(row[col] || '');
    const hasText = row.slice(col + 1, end).some(c => cleanText(c));
    if (!rollCell && hasText && out.length) {
      const prev = out[out.length - 1];
      for (let i = col + 1; i < end; i++) {
        const add = (row[i] || '').trim();
        if (add) prev[i] = prev[i] ? `${prev[i]} ${add}` : add;
      }
      continue;
    }
    out.push(row.slice());
  }
  return out;
}

function segmentEntries(rows, from, to) {
  const entries = [];
  for (const row of mergeContinuationRows(rows, from, to)) {
    const range = parseRange(row[from] || '');
    const cells = row.slice(from + 1, to).map(cleanText);
    if (range && cells.some(Boolean)) entries.push({ lo: range.lo, hi: range.hi, cells });
  }
  return entries;
}

function makeDiceTable(caption, resultHeaders, dice, entries) {
  if (!entries.length) return null;
  return {
    name: caption || resultHeaders.join(' / ') || 'Table',
    mode: 'dice',
    terms: dice.terms,
    dieLabel: dice.label,
    resultHeaders,
    entries
  };
}

function makeNestedTable(caption, cleanHeader, rows, outer, inner) {
  const groups = [];
  let group = null;
  for (const row of rows) {
    const outerRange = parseRange(row[outer.index] || '');
    if (outerRange) {
      group = { lo: outerRange.lo, hi: outerRange.hi, cells: row.slice(outer.index + 1, inner.index).map(cleanText), sub: [] };
      groups.push(group);
    }
    if (!group) continue;
    const innerRange = parseRange(row[inner.index] || '');
    const cells = row.slice(inner.index + 1).map(cleanText);
    if (innerRange && cells.some(Boolean)) group.sub.push({ lo: innerRange.lo, hi: innerRange.hi, cells });
  }
  if (!groups.length) return null;
  const resultHeaders = cleanHeader.filter((_, i) => i !== outer.index && i !== inner.index);
  return {
    name: caption || resultHeaders.join(' / ') || 'Table',
    mode: 'nested',
    terms: outer.terms,
    innerTerms: inner.terms,
    dieLabel: `${outer.label}, ${inner.label}`,
    resultHeaders,
    entries: groups
  };
}

function makeRowTable(caption, cleanHeader, rows) {
  const entries = rows
    .map(r => ({ cells: r.map(cleanText) }))
    .filter(e => e.cells.some(Boolean));
  if (!entries.length) return null;
  return {
    name: caption || cleanHeader.filter(Boolean).join(' / ') || 'Table',
    mode: 'row',
    dieLabel: `d${entries.length}`,
    resultHeaders: cleanHeader,
    entries
  };
}

// Finds a caption for the table directly above it: a heading or a bold line.
function findCaption(lines, tableStart) {
  let seen = 0;
  for (let j = tableStart - 1; j >= 0 && seen < 3; j--) {
    const l = stripQuote(lines[j]).trim();
    if (!l) continue;
    if (/^\^[\w-]+$/.test(l)) continue;
    if (/^(`{3,}|~{3,})/.test(l)) break;
    if (l.includes('|')) break;
    const h = l.match(/^#{1,6}\s+(.*?)\s*#*$/);
    if (h) return cleanText(h[1]);
    const b = l.match(/^(\*\*\*?|__)(.+?)\1:?$/);
    if (b) return cleanText(b[2]);
    const c = l.match(/^\[!\w+\][+-]?\s*(.+)$/);
    if (c) return cleanText(c[1]);
    seen++;
  }
  return null;
}

// Scans lines [start, end] for tables in document order. Embeds are expanded
// in place through resolveEmbed(linktext) => Promise<table[]>.
async function scanLines(lines, start, end, settings, resolveEmbed) {
  const out = [];
  let fence = null;
  let inComment = false;
  let lastHeading = null;

  for (let i = start; i <= end && i < lines.length; i++) {
    const line = stripQuote(lines[i]);

    const f = line.match(/^\s*(`{3,}|~{3,})\s*([^\s`]*)/);
    if (f) {
      if (!fence) {
        // Admonition code blocks (```ad-note) hold ordinary markdown.
        fence = { ch: f[1][0], len: f[1].length, scan: /^ad-/i.test(f[2]) };
        continue;
      }
      if (f[1][0] === fence.ch && f[1].length >= fence.len && !f[2]) { fence = null; continue; }
    }
    if (fence && !fence.scan) continue;

    const commentMarks = (line.match(/%%/g) || []).length;
    if (inComment) {
      if (commentMarks % 2 === 1) inComment = false;
      continue;
    }
    if (commentMarks % 2 === 1) { inComment = true; continue; }

    const h = line.match(/^#{1,6}\s+(.*?)\s*#*\s*$/);
    if (h) { lastHeading = cleanText(h[1]); continue; }

    if (isTableLine(line) && i + 1 <= end && i + 1 < lines.length && isSeparatorRow(lines[i + 1]) && !isSeparatorRow(line)) {
      const header = splitRow(line);
      const rows = [];
      let j = i + 2;
      while (j <= end && j < lines.length && isTableLine(lines[j])) {
        rows.push(splitRow(lines[j]));
        j++;
      }
      let caption = findCaption(lines, i);
      for (const t of buildTables(header, rows, caption, settings)) {
        if (!caption && lastHeading) t.name = `${lastHeading} — ${t.name}`;
        out.push(t);
      }
      i = j - 1;
      continue;
    }

    if (settings.followEmbeds && resolveEmbed && line.includes('![[')) {
      for (const m of line.matchAll(/!\[\[([^\]]+)\]\]/g)) {
        const embedded = await resolveEmbed(m[1]);
        if (embedded && embedded.length) out.push(...embedded);
      }
    }
  }
  return out;
}

// Finds the row whose range holds the roll, or the closest row when the roll
// falls outside every range (gaps in the table, or modifiers).
function lookup(entries, total) {
  const hit = entries.find(e => total >= e.lo && total <= e.hi);
  if (hit) return { entry: hit, nearest: false };
  let entry = null;
  let best = Infinity;
  for (const e of entries) {
    const d = total < e.lo ? e.lo - total : total - e.hi;
    if (d < best) { best = d; entry = e; }
  }
  return { entry, nearest: true };
}

function rollTable(table, settings) {
  let total;
  let breakdown = '';
  let entry = null;
  let nearest = false;
  let cells;

  if (table.mode === 'row') {
    total = randInt(1, table.entries.length);
    entry = table.entries[total - 1];
    cells = entry.cells;
  } else if (table.mode === 'multi') {
    const totals = [];
    const breakdowns = [];
    const texts = [];
    for (const part of table.parts) {
      const r = rollTerms(part.terms);
      const found = lookup(part.entries, r.total);
      nearest = nearest || found.nearest;
      totals.push(r.total);
      if (r.breakdown) breakdowns.push(r.breakdown);
      texts.push(found.entry.cells.filter(Boolean).join(' — '));
    }
    total = totals.join(', ');
    breakdown = breakdowns.join('; ');
    // Single words combine into a name ("Red" + "Peach" -> "Red Peach").
    const words = texts.every(t => t && !/\s/.test(t));
    cells = [texts.join(words ? ' ' : ' — ')];
  } else if (table.mode === 'nested') {
    const outer = rollTerms(table.terms);
    const found = lookup(table.entries, outer.total);
    entry = found.entry;
    nearest = found.nearest;
    cells = entry.cells.slice();
    total = String(outer.total);
    if (entry.sub.length) {
      const inner = rollTerms(table.innerTerms);
      const sub = lookup(entry.sub, inner.total);
      nearest = nearest || sub.nearest;
      cells.push(...sub.entry.cells);
      total += `, ${inner.total}`;
      breakdown = [outer.breakdown, inner.breakdown].filter(Boolean).join('; ');
    }
  } else {
    if (table.mode === 'dice') {
      const r = rollTerms(table.terms);
      total = r.total;
      breakdown = r.breakdown;
    } else {
      total = randInt(table.min, table.max);
    }
    const found = lookup(table.entries, total);
    entry = found.entry;
    nearest = found.nearest;
    cells = entry.cells;
  }

  let text = cells.filter(Boolean).join(' — ');
  let subRolls = [];
  if (settings.rollSubTables) {
    const sub = rollSubTables(text);
    text = sub.text;
    subRolls = sub.rolls;
  }
  if (settings.rollInlineDice) text = rollInlineDice(text);
  return { total, breakdown, text, nearest, subRolls };
}

// ─── Results modal ───────────────────────────────────────────────────────────

class RollResultsModal extends Modal {
  constructor(app, plugin, file, tables) {
    super(app);
    this.plugin = plugin;
    this.file = file;
    this.tables = tables;
    this.results = [];
    this.itemEls = [];
  }

  onOpen() {
    this.modalEl.addClass('auto-roller-modal');
    this.titleEl.setText(`Rolls: ${this.file.basename}`);
    this.results = this.tables.map(t => rollTable(t, this.plugin.settings));
    this.render();
  }

  onClose() {
    this.contentEl.empty();
  }

  render() {
    const { contentEl } = this;
    contentEl.empty();
    const list = contentEl.createDiv({ cls: 'auto-roller-list' });
    this.itemEls = this.tables.map((t, i) => {
      const item = list.createDiv({ cls: 'auto-roller-item' });
      this.renderItem(item, i);
      return item;
    });

    const footer = contentEl.createDiv({ cls: 'auto-roller-footer' });
    const rerollAll = footer.createEl('button', { text: 'Reroll all' });
    rerollAll.addEventListener('click', () => {
      this.results = this.tables.map(t => rollTable(t, this.plugin.settings));
      this.itemEls.forEach((el, i) => this.renderItem(el, i));
    });
    const copyAll = footer.createEl('button', { text: 'Copy all', cls: 'mod-cta' });
    copyAll.addEventListener('click', () => {
      const text = this.tables.map((t, i) => this.formatCopy(t, this.results[i], this.plugin.settings.copyIncludeNames)).join('\n');
      this.copy(text, 'All results copied');
    });
  }

  renderItem(item, i) {
    const t = this.tables[i];
    const r = this.results[i];
    item.empty();

    const head = item.createDiv({ cls: 'auto-roller-item-head' });
    const title = head.createDiv({ cls: 'auto-roller-item-title' });
    title.createSpan({ cls: 'auto-roller-item-name', text: t.name });
    if (t.sourcePath && t.sourcePath !== this.file.path) {
      title.createSpan({ cls: 'auto-roller-item-source', text: t.sourceName });
    }

    const roll = head.createSpan({ cls: 'auto-roller-roll', text: `${t.dieLabel}: ${r.total}` });
    const tip = [];
    if (r.breakdown) tip.push(r.breakdown);
    if (t.mode === 'row') tip.push('Random row');
    if (r.nearest) tip.push('Out of range: closest row used');
    if (tip.length) roll.setAttr('aria-label', tip.join(' · '));
    if (r.nearest) roll.addClass('is-nearest');
    for (const sub of r.subRolls) {
      const chip = head.createSpan({ cls: 'auto-roller-roll is-sub', text: `${sub.label}: ${sub.total}`, attr: { 'aria-label': 'Sub-table roll' } });
      if (sub.nearest) chip.addClass('is-nearest');
    }

    const actions = head.createDiv({ cls: 'auto-roller-item-actions' });
    const reroll = actions.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': 'Reroll' } });
    setIcon(reroll, 'refresh-cw');
    reroll.addEventListener('click', () => {
      this.results[i] = rollTable(t, this.plugin.settings);
      this.renderItem(item, i);
    });
    const copy = actions.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': 'Copy result' } });
    setIcon(copy, 'copy');
    copy.addEventListener('click', () => this.copy(this.formatCopy(t, r, false), 'Result copied'));

    item.createDiv({ cls: 'auto-roller-result', text: r.text });
  }

  formatCopy(t, r, includeName) {
    const rolls = [`${t.dieLabel}: ${r.total}`, ...r.subRolls.map(s => `${s.label}: ${s.total}`)];
    const roll = this.plugin.settings.copyIncludeRolls ? `(${rolls.join(', ')}) ` : '';
    return includeName ? `${t.name}: ${roll}${r.text}` : `${roll}${r.text}`;
  }

  async copy(text, message) {
    try {
      await navigator.clipboard.writeText(text);
      new Notice(message);
    } catch (e) {
      new Notice('Could not copy to the clipboard');
    }
  }
}

// ─── Plugin ──────────────────────────────────────────────────────────────────

class AutoRollerPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.headerActions = new Map();
    this.addSettingTab(new AutoRollerSettingTab(this.app, this));

    this.addCommand({
      id: 'roll-all-tables',
      name: 'Roll all tables in current note',
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view || !view.file) return false;
        if (!checking) this.rollFile(view.file);
        return true;
      }
    });

    this.requestRefresh = debounce(() => this.refreshViews(), 150, true);
    this.registerEvent(this.app.workspace.on('layout-change', this.requestRefresh));
    this.registerEvent(this.app.workspace.on('active-leaf-change', this.requestRefresh));
    this.registerEvent(this.app.workspace.on('file-open', this.requestRefresh));
    this.registerEvent(this.app.metadataCache.on('changed', this.requestRefresh));
    this.app.workspace.onLayoutReady(() => this.refreshViews());
  }

  onunload() {
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view;
      if (view && view.contentEl) {
        view.contentEl.querySelectorAll('.auto-roller-fab').forEach(el => el.remove());
        view.contentEl.removeClass('auto-roller-host');
      }
    }
    for (const el of this.headerActions.values()) el.remove();
    this.headerActions.clear();
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.refreshViews();
  }

  normalizedTag() {
    return (this.settings.tag || DEFAULT_SETTINGS.tag).trim().replace(/^#/, '').toLowerCase();
  }

  hasRollTag(file) {
    if (!(file instanceof TFile) || file.extension !== 'md') return false;
    const cache = this.app.metadataCache.getFileCache(file);
    if (!cache) return false;
    const wanted = this.normalizedTag();
    const tags = getAllTags(cache) || [];
    return tags.some(t => {
      const n = t.replace(/^#/, '').toLowerCase();
      return n === wanted || n.startsWith(wanted + '/');
    });
  }

  refreshViews() {
    const views = new Set();
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) continue;
      views.add(view);
      const tagged = this.hasRollTag(view.file);
      this.syncFloatingButton(view, tagged && this.settings.showFloatingButton);
      this.syncHeaderButton(view, tagged && this.settings.showHeaderButton);
    }
    for (const [view, el] of this.headerActions) {
      if (!views.has(view)) { el.remove(); this.headerActions.delete(view); }
    }
  }

  syncFloatingButton(view, show) {
    const host = view.contentEl;
    const existing = host.querySelector(':scope > .auto-roller-fab');
    if (!show) {
      if (existing) existing.remove();
      host.removeClass('auto-roller-host');
      return;
    }
    if (existing) return;
    host.addClass('auto-roller-host');
    const btn = host.createEl('button', { cls: 'auto-roller-fab', attr: { 'aria-label': 'Roll all tables on this page' } });
    const icon = btn.createSpan({ cls: 'auto-roller-fab-icon' });
    setIcon(icon, 'dices');
    btn.createSpan({ text: 'Roll tables' });
    btn.addEventListener('click', () => { if (view.file) this.rollFile(view.file); });
  }

  syncHeaderButton(view, show) {
    const existing = this.headerActions.get(view);
    if (!show) {
      if (existing) { existing.remove(); this.headerActions.delete(view); }
      return;
    }
    if (existing && existing.isConnected) return;
    const el = view.addAction('dices', 'Roll all tables on this page', () => { if (view.file) this.rollFile(view.file); });
    this.headerActions.set(view, el);
  }

  async rollFile(file) {
    let tables;
    try {
      tables = await this.collectTables(file);
    } catch (e) {
      console.error('Auto Roller: failed to read tables', e);
      new Notice('Auto Roller: could not read the tables on this page');
      return;
    }
    if (!tables.length) {
      new Notice('No rollable tables found on this page');
      return;
    }
    new RollResultsModal(this.app, this, file, tables).open();
  }

  // Collects every table on the page (and in embedded notes) in reading order.
  async collectTables(file, subpath = '', depth = 0, visited = new Set()) {
    const key = `${file.path}#${subpath}`;
    if (visited.has(key) || depth > MAX_EMBED_DEPTH) return [];
    visited.add(key);

    const text = await this.app.vault.cachedRead(file);
    const lines = text.split(/\r?\n/);
    const cache = this.app.metadataCache.getFileCache(file) || {};
    const [start, end] = this.sectionRange(lines, cache, subpath);
    if (start > end) return [];

    const resolveEmbed = async (linktext) => {
      const target = linktext.split('|')[0];
      const { path, subpath: sub } = parseLinktext(target);
      const dest = path ? this.app.metadataCache.getFirstLinkpathDest(path, file.path) : file;
      if (!dest || dest.extension !== 'md') return [];
      return this.collectTables(dest, sub || '', depth + 1, visited);
    };

    const tables = await scanLines(lines, start, end, this.settings, resolveEmbed);
    for (const t of tables) {
      if (!t.sourcePath) { t.sourcePath = file.path; t.sourceName = file.basename; }
    }
    return tables;
  }

  // Line range for a whole note, a #heading section or a #^block.
  sectionRange(lines, cache, subpath) {
    const fmEnd = cache.frontmatterPosition ? cache.frontmatterPosition.end.line + 1 : 0;
    const whole = [fmEnd, lines.length - 1];
    if (!subpath) return whole;

    if (subpath.startsWith('#^')) {
      const id = subpath.slice(2).toLowerCase();
      const block = cache.blocks && cache.blocks[id];
      if (!block) return whole;
      let start = block.position.start.line;
      const end = block.position.end.line;
      // A block id under a table may only cover its own line: include the table.
      while (start > 0 && isTableLine(lines[start - 1])) start--;
      return [start, end];
    }

    const name = subpath.replace(/^#/, '').split('#').pop().trim().toLowerCase();
    const headings = cache.headings || [];
    const idx = headings.findIndex(h => h.heading.trim().toLowerCase() === name);
    if (idx < 0) return whole;
    const h = headings[idx];
    let end = lines.length - 1;
    for (let k = idx + 1; k < headings.length; k++) {
      if (headings[k].level <= h.level) { end = headings[k].position.start.line - 1; break; }
    }
    return [h.position.start.line, end];
  }
}

// ─── Settings ────────────────────────────────────────────────────────────────

class AutoRollerSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();

    new Setting(containerEl)
      .setName('Tag')
      .setDesc('Notes with this tag get a roll button. Nested tags such as autoroll/encounters count too.')
      .addText(t => t
        .setPlaceholder(DEFAULT_SETTINGS.tag)
        .setValue(s.tag)
        .onChange(async v => { s.tag = v.trim() || DEFAULT_SETTINGS.tag; await this.plugin.saveSettings(); }));

    new Setting(containerEl).setName('Buttons').setHeading();

    new Setting(containerEl)
      .setName('Floating button')
      .setDesc('Show a "Roll tables" button in the corner of tagged notes.')
      .addToggle(t => t.setValue(s.showFloatingButton)
        .onChange(async v => { s.showFloatingButton = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('Header button')
      .setDesc('Show a dice icon in the note header of tagged notes.')
      .addToggle(t => t.setValue(s.showHeaderButton)
        .onChange(async v => { s.showHeaderButton = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl).setName('Rolling').setHeading();

    new Setting(containerEl)
      .setName('Roll tables without a die')
      .setDesc('Tables without a dice column (such as d20 or 2d6) get a random row. Turn off to roll only dice tables.')
      .addToggle(t => t.setValue(s.rollUndicedTables)
        .onChange(async v => { s.rollUndicedTables = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('Roll dice in results')
      .setDesc('Roll dice written in a result, for example "2d6 goblins" becomes "2d6 (8) goblins".')
      .addToggle(t => t.setValue(s.rollInlineDice)
        .onChange(async v => { s.rollInlineDice = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('Roll sub-tables in results')
      .setDesc('Roll option lists inside a result, for example "Metal doors (d6): 1. brass; 2-3. bronze; ..." becomes "Metal doors: bronze".')
      .addToggle(t => t.setValue(s.rollSubTables)
        .onChange(async v => { s.rollSubTables = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('Include embedded notes')
      .setDesc('Also roll tables in notes embedded with ![[...]], in the order they appear.')
      .addToggle(t => t.setValue(s.followEmbeds)
        .onChange(async v => { s.followEmbeds = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl).setName('Copying').setHeading();

    new Setting(containerEl)
      .setName('Table names in "Copy all"')
      .setDesc('Start each copied line with the table name.')
      .addToggle(t => t.setValue(s.copyIncludeNames)
        .onChange(async v => { s.copyIncludeNames = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('Roll values in copied text')
      .setDesc('Add the die and number rolled, for example "(d20: 14)".')
      .addToggle(t => t.setValue(s.copyIncludeRolls)
        .onChange(async v => { s.copyIncludeRolls = v; await this.plugin.saveSettings(); }));
  }
}

module.exports = AutoRollerPlugin;
module.exports.default = AutoRollerPlugin;
module.exports.__internals = { scanLines, buildTables, parseDiceHeader, parseRange, rollTable, rollInlineDice, cleanText, splitRow };
