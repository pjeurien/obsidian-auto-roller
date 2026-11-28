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
// Embeds followed per roll, across the whole page. Stops a page whose notes
// each embed the next one many times from growing exponentially.
const MAX_EMBEDS_PER_ROLL = 100;
const MAX_DICE_COUNT = 100;
const MAX_DIE_SIDES = 10000;

// ─── Randomness ──────────────────────────────────────────────────────────────

// Central check for every die that gets rolled.
function isValidDie(count, sides) {
  return Number.isSafeInteger(count) && Number.isSafeInteger(sides)
    && count >= 1 && count <= MAX_DICE_COUNT
    && sides >= 1 && sides <= MAX_DIE_SIDES;
}

function randInt(min, max) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return min;
  const span = max - min + 1;
  if (span <= 1) return min;
  // 32-bit rejection sampling only works for spans up to 2^32.
  if (span <= 0x100000000 && typeof crypto !== 'undefined' && crypto.getRandomValues) {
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

// One die term: "d20", "2d6", "4d6kh3", "4d6dl1". Keep/drop: kh, kl, dh, dl,
// and k (= kh).
const DIE_TERM = /^\s*(\d*)\s*d\s*(\d+)(?:(kh|kl|dh|dl|k)(\d+))?(?![\w]|\.\d)/i;
const CONSTANT_TERM = /^\s*(\d+)(?![\w]|\.\d)/;

function makeDieTerm(sign, m) {
  const count = parseInt(m[1] || '1', 10);
  const sides = parseInt(m[2], 10);
  const term = { sign, count, sides };
  if (m[3]) {
    const n = parseInt(m[4], 10);
    const mode = m[3].toLowerCase();
    // Normalise everything to "keep n highest" or "keep n lowest".
    if (mode === 'k' || mode === 'kh') term.keep = { n, highest: true };
    else if (mode === 'kl') term.keep = { n, highest: false };
    else if (mode === 'dl') term.keep = { n: count - n, highest: true };
    else term.keep = { n: count - n, highest: false };
    term.keepLabel = `${mode}${n}`;
  }
  return term;
}

function isValidTerm(tm) {
  if (tm.constant !== undefined) return Number.isSafeInteger(tm.constant);
  if (!isValidDie(tm.count, tm.sides)) return false;
  return !tm.keep || (Number.isSafeInteger(tm.keep.n) && tm.keep.n >= 1 && tm.keep.n <= tm.count);
}

// Lowest and highest total an expression can produce.
function expressionBounds(terms) {
  let min = 0;
  let max = 0;
  for (const tm of terms) {
    let lo;
    let hi;
    if (tm.constant !== undefined) {
      lo = hi = tm.constant;
    } else {
      const n = tm.keep ? tm.keep.n : tm.count;
      lo = n;
      hi = n * tm.sides;
    }
    if (tm.sign < 0) { min -= hi; max -= lo; } else { min += lo; max += hi; }
  }
  return { min, max };
}

// The one dice engine, shared by table headers and dice inside results.
// Parses an expression at the start of `text`: "d20", "2d6 + 3", "d12 + d8",
// "4d6kh3 - 1". Returns null when the text does not start with a die,
// otherwise { terms, consumed, rest, error } where `consumed` is the length of
// the expression and `error` explains why it can't be rolled safely.
function parseDiceExpression(text) {
  const t = text.replace(/−/g, '-');
  if (!/^\s*\d*\s*d\s*\d/i.test(t)) return null;
  const first = t.match(DIE_TERM);
  if (!first) return { terms: [], consumed: 0, rest: t, error: `"${t.trim()}" is not a supported die` };
  const terms = [makeDieTerm(1, first)];
  let pos = first[0].length;
  for (;;) {
    const rest = t.slice(pos);
    // An en dash counts as minus only before a number ("d20 – 1"), so a
    // description like "d6 – Result" is left alone.
    const op = rest.match(/^\s*([+-]|–(?=\s*\d))/);
    if (!op) break;
    const after = rest.slice(op[0].length);
    const sign = op[1] === '+' ? 1 : -1;
    const die = after.match(DIE_TERM);
    if (die) { terms.push(makeDieTerm(sign, die)); pos += op[0].length + die[0].length; continue; }
    const c = after.match(CONSTANT_TERM);
    if (c) { terms.push({ sign, constant: parseInt(c[1], 10) }); pos += op[0].length + c[0].length; continue; }
    break;
  }
  const result = { terms, consumed: pos, rest: t.slice(pos), error: '' };
  const bad = terms.find(tm => !isValidTerm(tm));
  if (bad) {
    result.error = `${termsLabel([bad])} can't be rolled (up to ${MAX_DICE_COUNT} dice with up to ${MAX_DIE_SIDES} sides)`;
    return result;
  }
  const { min, max } = expressionBounds(terms);
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max)) {
    result.error = `${termsLabel(terms)} can produce numbers too large to roll`;
  }
  return result;
}

// Parses a dice header such as "d20 Roll", "D100", "2d6", "d12 + d8",
// "4d6kh3" or "d100 + [Lifestyle Modifier]".
// Returns null when the header does not start with a die, { invalid } when it
// does but cannot be rolled safely, otherwise { terms, ignored } where ignored
// is any unsupported part of the expression that was left out ("+ STR").
function parseDiceHeader(text) {
  const parsed = parseDiceExpression(cleanText(text));
  if (!parsed) return null;
  if (parsed.error) return { invalid: parsed.error };
  // Text after the dice is fine when it is a description ("d20 Roll"). Any
  // arithmetic left over is an expression this roller does not understand, so
  // it is reported rather than silently changing the odds.
  const tail = parsed.rest.trim();
  const footnote = /^\*+$/.test(tail) || /^\*+\s+[^\d\s([]/.test(tail);
  const unsupported = !footnote && (
    /^[+\-*×\/÷^%]/.test(tail) ||  // "+ STR", "+ strength", "* 2", "/ 2"
    /^x\s*\d/i.test(tail) ||        // "x 10"
    /^\.\d/.test(tail) ||           // "d20 + 1.5" leaves ".5"
    /^–\s*[\d(\[]/.test(tail)       // en dash before something that isn't a word
  );
  return { terms: parsed.terms, ignored: unsupported ? tail : '' };
}

function termsLabel(terms) {
  return terms.map((tm, i) => {
    const body = tm.constant !== undefined
      ? String(tm.constant)
      : `${tm.count > 1 ? tm.count : ''}d${tm.sides}${tm.keepLabel || ''}`;
    if (i === 0) return tm.sign < 0 ? `-${body}` : body;
    return `${tm.sign < 0 ? '-' : '+'} ${body}`;
  }).join(' ');
}

function rollTerms(terms) {
  let total = 0;
  const parts = [];
  for (const tm of terms) {
    let value;
    let shown;
    if (tm.constant !== undefined) {
      value = tm.constant;
      shown = String(tm.constant);
    } else {
      const rolls = [];
      for (let i = 0; i < tm.count; i++) rolls.push(randInt(1, tm.sides));
      let kept = rolls;
      let dropped = [];
      if (tm.keep) {
        const order = rolls.map((v, i) => ({ v, i })).sort((a, b) => tm.keep.highest ? b.v - a.v : a.v - b.v);
        const keepIdx = new Set(order.slice(0, tm.keep.n).map(o => o.i));
        kept = rolls.filter((_, i) => keepIdx.has(i));
        dropped = rolls.filter((_, i) => !keepIdx.has(i));
      }
      value = kept.reduce((a, b) => a + b, 0);
      if (dropped.length) shown = `[${kept.join(', ')}; dropped ${dropped.join(', ')}]`;
      else shown = rolls.length > 1 ? `[${rolls.join(', ')}]` : String(value);
    }
    total += tm.sign * value;
    parts.push({ sign: tm.sign, shown });
  }
  const showBreakdown = parts.length > 1 || terms.some(tm => tm.count > 1);
  const breakdown = showBreakdown
    ? parts.map((p, i) => (i === 0 ? (p.sign < 0 ? '-' : '') : (p.sign < 0 ? ' - ' : ' + ')) + p.shown).join('')
    : '';
  return { total, breakdown };
}

// Rolls dice written inside a result with the same engine as table headers and
// puts the total in their place, like a sub-table: "(2d4 days)" -> "(5 days)",
// "d12 + d8 days" -> "13 days". Each roll is returned so the popup can show it
// next to the main roll. Expressions that can't be rolled stay as written.
function rollInlineDice(text) {
  const start = /\b\d*d\d/gi;
  const rolls = [];
  let out = '';
  let pos = 0;
  let m;
  while ((m = start.exec(text))) {
    const parsed = parseDiceExpression(text.slice(m.index));
    if (!parsed || parsed.error || !parsed.consumed) continue;
    const raw = text.slice(m.index, m.index + parsed.consumed);
    const expr = raw.trimEnd();
    const { total, breakdown } = rollTerms(parsed.terms);
    out += text.slice(pos, m.index) + String(total) + raw.slice(expr.length);
    rolls.push({ label: expr.replace(/\s+/g, ' '), total, breakdown, inline: true });
    pos = m.index + parsed.consumed;
    start.lastIndex = pos;
  }
  return { text: out + text.slice(pos), rolls };
}

// ─── Inline sub-tables ───────────────────────────────────────────────────────

// "(d6): ", "(roll 1d6) " or "(roll 2d6 + 1): " directly followed by a
// numbered option list. The dice inside the brackets go through the shared
// dice engine.
const SUBTABLE_MARKER = /\s*\((?:roll\s+)?(\d*\s*d\s*\d[^()]*)\)\s*:?\s*(?=\d+(?:\s*[-–]\s*\d+)?\.\s)/i;
const LIST_ITEM = /^\s*(\d+)(?:\s*[-–]\s*(\d+))?\.\s+/;
const NEXT_ITEM = /([;,])\s*(\d+)(?:\s*[-–]\s*\d+)?\.\s/g;

// Where the next item starts in rest. Items are separated by ";", or by ","
// when the number continues the list ("7. ulcers, 8. vomiting blood"), so a
// comma inside an item ("costs 5, 10. Then") is not mistaken for a new item.
function findNextItem(rest, expected) {
  NEXT_ITEM.lastIndex = 0;
  let m;
  while ((m = NEXT_ITEM.exec(rest))) {
    if (m[1] === ';' || parseInt(m[2], 10) === expected) return m.index;
  }
  return -1;
}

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
    const next = findNextItem(rest, parseInt(m[2] || m[1], 10) + 1);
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
    if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi)) return null;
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
    const parsed = parseDiceExpression(m[1]);
    if (!parsed || parsed.error || parsed.rest.trim()) {
      // Not a dice expression the roller can use: leave the text as written.
      out += rest.slice(0, m.index + m[0].length);
      rest = after;
      continue;
    }
    let terms = parsed.terms;
    // A list longer than its single die ("roll d6" with 8 options) uses the
    // list size instead.
    const listMax = Math.max(...list.items.map(i => i.hi));
    const single = terms.length === 1 && terms[0].count === 1 && !terms[0].keep;
    if (single && listMax > terms[0].sides && isValidDie(1, listMax)) {
      terms = [{ sign: 1, count: 1, sides: listMax }];
    }
    const r = rollTerms(terms);
    const pick = lookup(list.items, r.total);
    rolls.push({ label: termsLabel(terms), total: r.total, nearest: pick.nearest });
    out += `${head}: ${(pick.entry || NO_ROW).cells[0]}${list.endedWithPeriod ? '.' : ''}`;
    rest = after.slice(list.consumed);
  }
  return { text: out + rest, rolls };
}

// ─── Ranges ──────────────────────────────────────────────────────────────────

// Numbers too large to handle exactly become NaN, so they can never be
// mistaken for an open end ("19+"), which is the only place Infinity is used.
function parseNumber(s) {
  if (/^0{2,4}$/.test(s)) return Math.pow(10, s.length); // "00" on a d100 means 100
  const n = parseInt(s, 10);
  return Number.isSafeInteger(n) ? n : NaN;
}

// Parses a roll cell (see parseRangeUnchecked); null when a number in it is
// too large to handle exactly.
function parseRange(text) {
  const r = parseRangeUnchecked(text);
  if (!r || Number.isNaN(r.lo) || Number.isNaN(r.hi)) return null;
  return r;
}

// "7", "01–20", "96-00", "19+", "3 or lower", and negative values for dice
// with a negative modifier: "-1", "-2–0", "-3 to -1".
function parseRangeUnchecked(text) {
  const t = cleanText(text).replace(/[–—−]/g, '-').replace(/\s+/g, ' ').trim();
  const N = '(-?\\d+)';
  let m;
  if ((m = t.match(new RegExp(`^${N}$`)))) { const n = parseNumber(m[1]); return { lo: n, hi: n }; }
  if ((m = t.match(new RegExp(`^${N} ?(?:-|to) ?${N}$`, 'i')))) {
    const lo = parseNumber(m[1]);
    let hi = parseNumber(m[2]);
    if (hi < lo && /^0+$/.test(m[2])) hi = Math.pow(10, Math.max(2, m[2].length));
    return lo <= hi ? { lo, hi } : { lo: hi, hi: lo };
  }
  if ((m = t.match(new RegExp(`^${N} ?(?:\\+|or (?:more|higher|above|greater))$`, 'i')))) return { lo: parseNumber(m[1]), hi: Infinity };
  if ((m = t.match(new RegExp(`^${N} ?(?:-|or (?:less|lower|below|fewer))$`, 'i')))) return { lo: -Infinity, hi: parseNumber(m[1]) };
  if ((m = t.match(new RegExp(`^(?:≤|<=) ?${N}$`)))) return { lo: -Infinity, hi: parseNumber(m[1]) };
  if ((m = t.match(new RegExp(`^(?:≥|>=) ?${N}$`)))) return { lo: parseNumber(m[1]), hi: Infinity };
  return null;
}

const GENERIC_ROLL_HEADERS = /^(roll|rolls|die|dice|result roll|#|no\.?|number|nr\.?)$/i;

// ─── Table model ─────────────────────────────────────────────────────────────

// Builds one or more rollable tables from parsed rows.
function buildTables(header, rows, caption, settings) {
  const cleanHeader = header.map(cleanText);
  const diceCols = [];
  const invalid = [];
  header.forEach((h, i) => {
    const parsed = parseDiceHeader(h);
    if (!parsed) return;
    if (parsed.invalid) { invalid.push(parsed.invalid); return; }
    diceCols.push({ index: i, terms: parsed.terms, label: termsLabel(parsed.terms), ignored: parsed.ignored });
  });

  // A die that can't be rolled safely skips the table, with the reason shown.
  if (invalid.length) {
    return [{
      name: caption || cleanHeader.filter(Boolean).join(' / ') || 'Table',
      mode: 'skipped',
      dieLabel: '',
      reason: `Skipped: ${invalid.join('; ')}.`,
      entries: []
    }];
  }

  const tables = buildDiceTables(header, cleanHeader, rows, caption, settings, diceCols);
  const ignored = diceCols.filter(d => d.ignored);
  if (ignored.length) {
    const warning = ignored.map(d => `"${d.ignored}" in the ${d.label} header is not supported and was left out of the roll.`).join(' ');
    for (const t of tables) t.warning = [warning, t.warning].filter(Boolean).join(' ');
  }
  return tables;
}

// True when every group's inner numbers restart, as in a nested table.
function innerRangesRepeat(groups) {
  for (let a = 0; a < groups.length; a++) {
    for (let b = a + 1; b < groups.length; b++) {
      if (groups[a].sub.some(x => groups[b].sub.some(y => x.lo <= y.hi && y.lo <= x.hi))) return true;
    }
  }
  return false;
}

function buildDiceTables(header, cleanHeader, rows, caption, settings, diceCols) {
  // Nested tables: "d20 | Subject | d6 | Detail", where the outer roll cell is
  // empty on the rows that continue the same subject, and the inner numbers
  // restart for every subject. Recognised by that structure, so it works
  // whether the two dice are the same (d6 / d6) or not.
  if (diceCols.length === 2) {
    const [outer, inner] = diceCols;
    const continues = rows.some(r => !cleanText(r[outer.index] || '') && cleanText(r[inner.index] || ''));
    if (continues) {
      const nested = makeNestedTable(caption, cleanHeader, rows, outer, inner);
      if (nested && innerRangesRepeat(nested.entries)) return [nested];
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
      return t ? [t] : unreadableRolls(caption, cleanHeader, rows, diceCols[0].label);
    }
    return segments.map(seg => {
      const resultHeaders = cleanHeader.slice(seg.from + 1, seg.to);
      const name = [caption, resultHeaders.join(' / ')].filter(Boolean).join(' — ');
      return makeDiceTable(name, resultHeaders, seg.dice, segmentEntries(rows, seg.from, seg.to))
        || { name, mode: 'skipped', dieLabel: '', entries: [], reason: `Skipped: the ${seg.dice.label} column has no roll numbers the roller can read.` };
    });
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
    return t ? [t] : unreadableRolls(caption, cleanHeader, rows, diceCols[0].label);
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
// Every column in [from, to) except the roll column is merged, including
// columns before the roll column ("| Encounter | d6 |").
function mergeContinuationRows(rows, col, from = 0, to) {
  const out = [];
  for (const row of rows) {
    const end = to === undefined ? row.length : to;
    const textCols = [];
    for (let i = from; i < end; i++) if (i !== col) textCols.push(i);
    const rollCell = cleanText(row[col] || '');
    const hasText = textCols.some(i => cleanText(row[i] || ''));
    if (!rollCell && hasText && out.length) {
      const prev = out[out.length - 1];
      for (const i of textCols) {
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
  for (const row of mergeContinuationRows(rows, from, from, to)) {
    const range = parseRange(row[from] || '');
    const cells = row.slice(from + 1, to).map(cleanText);
    if (range && cells.some(Boolean)) entries.push({ lo: range.lo, hi: range.hi, cells });
  }
  return entries;
}

// Dice header but no readable roll numbers: pick a random row instead, and say
// so, because that changes the odds the table was written for.
function unreadableRolls(caption, cleanHeader, rows, dieLabel) {
  const fallback = makeRowTable(caption, cleanHeader, rows);
  if (!fallback) return [];
  fallback.warning = `The ${dieLabel} column has no roll numbers the roller can read, so a random row was picked instead.`;
  return [fallback];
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
const FENCE = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/;
const HEADING = /^#{1,6}\s+(.*?)\s*#*\s*$/;

function quoteDepth(line) {
  const m = line.match(/^(\s*>\s?)+/);
  return m ? (m[0].match(/>/g) || []).length : 0;
}

// Removes %% comments %%, both inline and across lines. Code blocks are left
// alone (%% has no meaning there), except admonition blocks, which hold
// ordinary markdown.
function stripComments(lines) {
  const out = [];
  let inComment = false;
  let fence = null;
  for (const raw of lines) {
    if (!inComment) {
      const f = stripQuote(raw).match(FENCE);
      if (fence) {
        if (f && f[1][0] === fence.ch && f[1].length >= fence.len && !f[2]) fence = null;
        if (!fence || !fence.scan) { out.push(raw); continue; }
      } else if (f) {
        fence = { ch: f[1][0], len: f[1].length, scan: /^ad-/i.test(f[2]) };
        out.push(raw);
        continue;
      }
    }
    let visible = '';
    let pos = 0;
    for (;;) {
      const idx = raw.indexOf('%%', pos);
      if (idx < 0) { if (!inComment) visible += raw.slice(pos); break; }
      if (!inComment) visible += raw.slice(pos, idx);
      inComment = !inComment;
      pos = idx + 2;
    }
    out.push(visible);
  }
  return out;
}

// A table row continues the table: same callout depth, and not the start of
// another block (heading, code fence). Like Obsidian, a text line with a pipe
// directly under a table counts as a row.
function continuesTable(line, depth) {
  if (!isTableLine(line) || quoteDepth(line) !== depth) return false;
  const s = stripQuote(line).trim();
  return !HEADING.test(s) && !FENCE.test(s);
}

async function scanLines(rawLines, start, end, settings, resolveEmbed) {
  const lines = stripComments(rawLines);
  const out = [];
  let fence = null;
  let lastHeading = null;

  for (let i = start; i <= end && i < lines.length; i++) {
    const line = stripQuote(lines[i]);

    const f = line.match(FENCE);
    if (f) {
      if (!fence) {
        // Admonition code blocks (```ad-note) hold ordinary markdown.
        fence = { ch: f[1][0], len: f[1].length, scan: /^ad-/i.test(f[2]) };
        continue;
      }
      if (f[1][0] === fence.ch && f[1].length >= fence.len && !f[2]) { fence = null; continue; }
    }
    if (fence && !fence.scan) continue;

    const h = line.match(HEADING);
    if (h) { lastHeading = cleanText(h[1]); continue; }

    if (isTableLine(line) && i + 1 <= end && i + 1 < lines.length && isSeparatorRow(lines[i + 1]) && !isSeparatorRow(line)) {
      const depth = quoteDepth(lines[i]);
      const header = splitRow(line);
      const rows = [];
      let j = i + 2;
      while (j <= end && j < lines.length && continuesTable(lines[j], depth)) {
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
      // `![[Note]]` inside inline code is text, not an embed.
      const visible = line.replace(/(`+)[^`]*?\1/g, '');
      for (const m of visible.matchAll(/!\[\[([^\]]+)\]\]/g)) {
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
  if (!entries || !entries.length) return { entry: null, nearest: true };
  const hit = entries.find(e => total >= e.lo && total <= e.hi);
  if (hit) return { entry: hit, nearest: false };
  let entry = entries[0];
  let best = Infinity;
  for (const e of entries) {
    const d = total < e.lo ? e.lo - total : total - e.hi;
    if (Number.isFinite(d) && d < best) { best = d; entry = e; }
  }
  return { entry, nearest: true };
}

const NO_ROW = { cells: ['(no row could be picked)'], sub: [] };

function rollTable(table, settings) {
  let total;
  let breakdown = '';
  let entry = null;
  let nearest = false;
  let cells;

  if (table.mode === 'skipped') {
    return { total: '', breakdown: '', text: '', nearest: false, subRolls: [], skipped: true };
  }

  if (table.mode === 'row') {
    total = randInt(1, table.entries.length);
    entry = table.entries[total - 1] || NO_ROW;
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
      texts.push((found.entry || NO_ROW).cells.filter(Boolean).join(' — '));
    }
    total = totals.join(', ');
    breakdown = breakdowns.join('; ');
    // Single words combine into a name ("Red" + "Peach" -> "Red Peach").
    const words = texts.every(t => t && !/\s/.test(t));
    cells = [texts.join(words ? ' ' : ' — ')];
  } else if (table.mode === 'nested') {
    const outer = rollTerms(table.terms);
    const found = lookup(table.entries, outer.total);
    entry = found.entry || NO_ROW;
    nearest = found.nearest;
    cells = entry.cells.slice();
    total = String(outer.total);
    if (entry.sub.length) {
      const inner = rollTerms(table.innerTerms);
      const sub = lookup(entry.sub, inner.total);
      nearest = nearest || sub.nearest;
      cells.push(...(sub.entry || NO_ROW).cells);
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
    entry = found.entry || NO_ROW;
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
  if (settings.rollInlineDice) {
    const inline = rollInlineDice(text);
    text = inline.text;
    subRolls = subRolls.concat(inline.rolls);
  }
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
      const text = this.tables
        .map((t, i) => (this.results[i].skipped ? null : this.formatCopy(t, this.results[i], this.plugin.settings.copyIncludeNames)))
        .filter(line => line !== null)
        .join('\n');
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

    if (r.skipped) {
      item.createDiv({ cls: 'auto-roller-warning', text: t.reason });
      return;
    }

    const roll = head.createSpan({ cls: 'auto-roller-roll', text: `${t.dieLabel}: ${r.total}` });
    const tip = [];
    if (r.breakdown) tip.push(r.breakdown);
    if (t.mode === 'row') tip.push('Random row');
    if (r.nearest) tip.push('Out of range: closest row used');
    if (tip.length) roll.setAttr('aria-label', tip.join(' · '));
    if (r.nearest) roll.addClass('is-nearest');
    for (const sub of r.subRolls) {
      const label = sub.inline ? ['Dice in result', sub.breakdown].filter(Boolean).join(' · ') : 'Sub-table roll';
      const chip = head.createSpan({ cls: 'auto-roller-roll is-sub', text: `${sub.label}: ${sub.total}`, attr: { 'aria-label': label } });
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
    if (t.warning) item.createDiv({ cls: 'auto-roller-warning', text: t.warning });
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
    const budget = { embeds: 0, limited: false };
    try {
      tables = await this.collectTables(file, '', 0, new Set(), budget);
      if (budget.limited) {
        tables.push({
          name: 'Embedded notes',
          mode: 'skipped',
          dieLabel: '',
          entries: [],
          reason: `Stopped after following ${MAX_EMBEDS_PER_ROLL} embeds; tables in further embeds were not rolled.`
        });
      }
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
  // `ancestors` holds the embeds on the current path only, so a note embedded
  // twice is rolled twice, while an embed that includes itself is stopped.
  // `budget` is shared by the whole roll and caps the embeds followed in total.
  async collectTables(file, subpath = '', depth = 0, ancestors = new Set(), budget = { embeds: 0, limited: false }) {
    const key = `${file.path}#${subpath}`;
    if (ancestors.has(key) || depth > MAX_EMBED_DEPTH) return [];
    const path = new Set(ancestors).add(key);

    const text = await this.app.vault.cachedRead(file);
    const lines = text.split(/\r?\n/);
    const cache = this.app.metadataCache.getFileCache(file) || {};
    const range = sectionRange(lines, cache, subpath);
    // An embed of a heading or block that doesn't exist shows nothing in
    // Obsidian, so it rolls nothing here either.
    if (!range || range[0] > range[1]) return [];

    const resolveEmbed = async (linktext) => {
      const target = linktext.split('|')[0];
      const { path: linkPath, subpath: sub } = parseLinktext(target);
      const dest = linkPath ? this.app.metadataCache.getFirstLinkpathDest(linkPath, file.path) : file;
      if (!dest || dest.extension !== 'md') return [];
      if (budget.embeds >= MAX_EMBEDS_PER_ROLL) { budget.limited = true; return []; }
      budget.embeds++;
      return this.collectTables(dest, sub || '', depth + 1, path, budget);
    };

    const tables = await scanLines(lines, range[0], range[1], this.settings, resolveEmbed);
    for (const t of tables) {
      if (!t.sourcePath) { t.sourcePath = file.path; t.sourceName = file.basename; }
    }
    return tables;
  }
}

// Loose heading match, close to how Obsidian resolves [[Note#Heading]].
function normalizeHeading(s) {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// Line range for a whole note, a #heading section (also #Parent#Child) or a
// #^block. Returns null when the heading or block does not exist.
function sectionRange(lines, cache, subpath) {
  const fmEnd = cache.frontmatterPosition ? cache.frontmatterPosition.end.line + 1 : 0;
  if (!subpath || subpath === '#') return [fmEnd, lines.length - 1];

  if (subpath.startsWith('#^')) {
    const id = subpath.slice(2).toLowerCase();
    const block = cache.blocks && cache.blocks[id];
    if (!block) return null;
    let start = block.position.start.line;
    const end = block.position.end.line;
    // A block id under a table may only cover its own line: include the table.
    while (start > 0 && isTableLine(lines[start - 1])) start--;
    return [start, end];
  }

  const headings = cache.headings || [];
  const sectionEnd = (k) => {
    for (let x = k + 1; x < headings.length; x++) {
      if (headings[x].level <= headings[k].level) return x;
    }
    return headings.length;
  };
  // Walk the path: each heading is searched inside the previous one's section.
  let lo = 0;
  let hi = headings.length;
  let found = -1;
  for (const part of subpath.split('#').filter(Boolean)) {
    const name = normalizeHeading(part);
    let k = -1;
    for (let x = lo; x < hi; x++) {
      if (normalizeHeading(headings[x].heading) === name) { k = x; break; }
    }
    if (k < 0) return null;
    found = k;
    lo = k + 1;
    hi = sectionEnd(k);
  }
  if (found < 0) return null;
  const next = sectionEnd(found);
  const end = next < headings.length ? headings[next].position.start.line - 1 : lines.length - 1;
  return [headings[found].position.start.line, end];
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
module.exports.__internals = { MAX_EMBEDS_PER_ROLL, parseDiceExpression, scanLines, buildTables, parseDiceHeader, parseRange, rollTable, rollTerms, rollInlineDice, rollSubTables, randInt, cleanText, splitRow, stripComments, sectionRange };
