// Which lines of a source file a CodePanel shows. Pure (no React), so scripts/check.ts resolves anchors
// exactly as the panel does.
//
//   lines={[12, 24]}                               // line numbers, inclusive
//   lines={{symbol: 'claim_steering'}}             // a definition and its body (def, class, function, ...)
//   lines={{match: 'MidTurn.ACCEPT', after: 4}}    // the first line containing the text, and 4 more
//   lines={[{symbol: 'chat'}, {match: /steer\(/, before: 1, after: 2}]}   // several pieces, ⋯ between
//
// Anchors follow the code when the file changes; prefer them to line numbers.

export type LineRange = number | [number, number];

export type LineAnchor =
  | {
      /** A definition's name: the def/class/function/method line, its decorators, and its body. */
      symbol: string;
      /** Show at most this many lines of it (from its first line). */
      count?: number;
      /** Which definition of that name, if there are several (0-based). Default 0. */
      nth?: number;
    }
  | {
      /** Text (or a RegExp) on the line to anchor to. */
      match: string | RegExp;
      /** Lines before / after the matched line to include. Default 0. */
      before?: number;
      after?: number;
      /** Instead of `after`: this many lines starting at the match. */
      count?: number;
      /** Which match, if the text occurs several times (0-based). Default 0. */
      nth?: number;
    };

export type LineSpec = LineRange | LineAnchor;

const isRange = (x: unknown): x is [number, number] => Array.isArray(x) && x.length === 2 && typeof x[0] === 'number' && typeof x[1] === 'number';

/** The pieces of a `lines` prop: one range, one anchor, or a list of them. */
export function specPieces(lines: LineSpec | LineSpec[] | undefined): LineSpec[] {
  if (lines === undefined) return [];
  if (typeof lines === 'number' || isRange(lines) || (!Array.isArray(lines) && typeof lines === 'object')) return [lines as LineSpec];
  return lines as LineSpec[];
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const indentOf = (line: string) => line.match(/^\s*/)![0].replace(/\t/g, '    ').length;

/** The line index (0-based) where `name` is defined, or -1. */
function findDefinition(all: string[], name: string, nth = 0): number {
  const n = escape(name);
  const patterns = [
    // def / class / function / func / fn / interface / type / struct / enum / trait, any language.
    new RegExp(`\\b(?:async\\s+def|def|class|function\\*?|func|fn|interface|type|struct|enum|trait|impl|module|object)\\s+(?:\\([^)]*\\)\\s*)?${n}\\b`),
    // const name = (...) => / function, and object or class methods: name(...) {  /  async name(...)
    new RegExp(`\\b(?:const|let|var)\\s+${n}\\s*(?::[^=]+)?=`),
    new RegExp(`^\\s*(?:(?:public|private|protected|static|async|override|readonly|export|default)\\s+)*${n}\\s*(?:<[^>]*>)?\\(`),
  ];
  let seen = 0;
  for (let i = 0; i < all.length; i++) {
    if (patterns.some((p) => p.test(all[i]))) {
      if (seen === nth) return i;
      seen++;
    }
  }
  return -1;
}

/** The last line (0-based) of the block that starts at `start`: braces when it opens one, else indentation. */
function blockEnd(all: string[], start: number): number {
  // Braces: from the first `{` at or after the definition line until they balance.
  let depth = 0;
  let opened = false;
  const pythonic = /^\s*(async\s+)?def\s/.test(all[start]) || (/^\s*class\s/.test(all[start]) && !all[start].includes('{'));
  for (let i = start; !pythonic && i < all.length && i < start + 2000; i++) {
    const code = all[i].replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""').replace(/\/\/.*$|#.*$/, '');
    if (!opened && i > start + 3) break;
    for (const ch of code) {
      if (ch === '{') {
        depth++;
        opened = true;
      } else if (ch === '}') depth--;
    }
    if (opened && depth <= 0) return i;
    // A Python-style header (ends with ':') never opens braces on its own line.
    if (!opened && /:\s*(#.*)?$/.test(all[i])) break;
  }
  // Indentation: every following line indented deeper than the definition (or blank).
  const base = indentOf(all[start]);
  // A multi-line signature: skip to the line ending in ':'.
  let i = start;
  while (i < all.length - 1 && !/:\s*(#.*)?$/.test(all[i]) && i < start + 12) i++;
  let end = i;
  for (let j = i + 1; j < all.length; j++) {
    if (!all[j].trim()) continue;
    if (indentOf(all[j]) <= base) break;
    end = j;
  }
  return end;
}

/** Resolves a `lines` prop against the source into 1-based inclusive ranges. Throws with a readable message. */
export function resolveLines(source: string, lines: LineSpec | LineSpec[] | undefined): [number, number][] {
  const all = source.split('\n');
  const pieces = specPieces(lines);
  if (!pieces.length) return [[1, all.length]];
  return pieces.map((piece): [number, number] => {
    if (typeof piece === 'number') return [piece, piece];
    if (isRange(piece)) return piece;
    if ('symbol' in piece) {
      const at = findDefinition(all, piece.symbol, piece.nth);
      if (at < 0) throw new Error(`no definition of "${piece.symbol}" in the file`);
      let first = at;
      while (first > 0 && /^\s*@/.test(all[first - 1])) first--;
      const last = blockEnd(all, at);
      return [first + 1, piece.count ? Math.min(last, first + piece.count - 1) + 1 : last + 1];
    }
    const test = typeof piece.match === 'string' ? (l: string) => l.includes(piece.match as string) : (l: string) => (piece.match as RegExp).test(l);
    let seen = 0;
    const at = all.findIndex((l) => test(l) && seen++ === (piece.nth ?? 0));
    if (at < 0) throw new Error(`no line matches ${typeof piece.match === 'string' ? JSON.stringify(piece.match) : String(piece.match)}${piece.nth ? ` (#${piece.nth})` : ''}`);
    const from = Math.max(0, at - (piece.before ?? 0));
    const to = piece.count ? at + piece.count - 1 : at + (piece.after ?? 0);
    return [from + 1, Math.min(all.length - 1, to) + 1];
  });
}
