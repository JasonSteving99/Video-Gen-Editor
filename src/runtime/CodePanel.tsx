// Real source code on screen, laid out by the studio instead of by hand.
//
//   import source from '../repo/src/cache/store.ts?raw';   // the file itself, as text, at render time
//   <CodePanel
//     source={source}
//     file="src/cache/store.ts"
//     lines={{symbol: 'get'}}                               // or [[12, 24], [40, 44]], or {match: 'TTL', after: 3}
//     highlights={[{lines: [15, 18], at: at('l4', 'cache')}, {lines: 41, at: at('l6')}]}
//   />
//
// Because the code is imported from repo/, it can't drift from the source: edit the line ranges, never
// the code. Line numbers are the file's own. Syntax colors come from Prism, the language from `file`.
// Anchors ({symbol}, {match}; see codeLines.ts) follow the code when the file changes. By default the
// font size fits the box: the largest size (between minFontSize and maxFontSize) at which every shown
// line fits without wrapping or clipping. If even minFontSize doesn't fit, the panel marks itself with
// data-layout-issue, which check_project's layout check reports.
import React, {useLayoutEffect, useRef, useState} from 'react';
import Prism from 'prismjs';
import 'prismjs/components/prism-clike';
import 'prismjs/components/prism-javascript';
import 'prismjs/components/prism-typescript';
import 'prismjs/components/prism-jsx';
import 'prismjs/components/prism-tsx';
import 'prismjs/components/prism-python';
import 'prismjs/components/prism-go';
import 'prismjs/components/prism-rust';
import 'prismjs/components/prism-java';
import 'prismjs/components/prism-kotlin';
import 'prismjs/components/prism-c';
import 'prismjs/components/prism-cpp';
import 'prismjs/components/prism-csharp';
import 'prismjs/components/prism-ruby';
import 'prismjs/components/prism-swift';
import 'prismjs/components/prism-bash';
import 'prismjs/components/prism-json';
import 'prismjs/components/prism-yaml';
import 'prismjs/components/prism-sql';
import {AbsoluteFill, interpolate, useCurrentFrame} from 'remotion';
import {ease, progress} from './motion';
import {resolveLines, type LineAnchor, type LineRange, type LineSpec} from './codeLines';

export type {LineAnchor, LineRange, LineSpec};

export type CodeHighlight = {
  /** Lines (the file's own numbers) to highlight: one line or an inclusive range. */
  lines: LineRange | LineRange[];
  /** Scene-relative frame it starts, usually at('l4', 'word'). */
  at: number;
  /** Frame it ends; by default it lasts until the next highlight starts. */
  until?: number;
};

export type CodePanelProps = {
  /** The whole file's text: import it with `?raw` from repo/. */
  source: string;
  /** Path shown in the header; its extension picks the syntax colors. */
  file?: string;
  /** Language override: typescript, tsx, python, go, rust, java, kotlin, c, cpp, csharp, ruby, swift, bash, json, yaml, sql. */
  language?: string;
  /**
   * Which lines to show: line numbers [a, b] (1-based, inclusive), an anchor that follows the code
   * ({symbol: 'name'} for a definition and its body, {match: 'text' | /re/, before, after, count}), or a
   * list of these, separated by a ⋯ row. Default: the whole file.
   */
  lines?: LineSpec | LineSpec[];
  /** Lines to light up as the narration reaches them; the rest dim while one is active. */
  highlights?: CodeHighlight[];
  /** Lines appear one by one from this frame (scene-relative). */
  revealAt?: number;
  /** Fixed font size in px. Leave it out: the panel fits the font to its box (see fit). */
  fontSize?: number;
  /** Fit the font to the box: the largest size that shows every line without clipping. Default true (unless fontSize is set). */
  fit?: boolean;
  /** Bounds for the fitted size, px. Defaults 16 and 34. */
  minFontSize?: number;
  maxFontSize?: number;
  theme?: 'dark' | 'light';
  /** Header with the file path and window dots. Default true. */
  header?: boolean;
  style?: React.CSSProperties;
};

const EXT: Record<string, string> = {
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx',
  py: 'python', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', kts: 'kotlin', c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', hpp: 'cpp',
  cs: 'csharp', rb: 'ruby', swift: 'swift', sh: 'bash', bash: 'bash', zsh: 'bash', json: 'json', yml: 'yaml', yaml: 'yaml', sql: 'sql',
};

const THEMES = {
  dark: {
    bg: '#0d1421', header: '#141d2d', border: 'rgba(255,255,255,0.08)', text: '#d6deeb', muted: '#5f6f87', bar: 'rgba(130, 170, 255, 0.16)', barEdge: '#82aaff',
    tokens: {comment: '#637777', string: '#ecc48d', keyword: '#c792ea', function: '#82aaff', number: '#f78c6c', boolean: '#ff5874', 'class-name': '#ffcb8b', operator: '#7fdbca', punctuation: '#a3b3c9', builtin: '#addb67', property: '#80cbc4', 'attr-name': '#addb67', tag: '#7fdbca', regex: '#5ca7e4', constant: '#82aaff'},
  },
  light: {
    bg: '#fbfcfe', header: '#eef2f8', border: 'rgba(15,34,64,0.1)', text: '#24292f', muted: '#8c96a6', bar: 'rgba(31, 111, 209, 0.12)', barEdge: '#1f6fd1',
    tokens: {comment: '#6e7781', string: '#0a3069', keyword: '#cf222e', function: '#8250df', number: '#0550ae', boolean: '#0550ae', 'class-name': '#953800', operator: '#cf222e', punctuation: '#57606a', builtin: '#0550ae', property: '#0550ae', 'attr-name': '#116329', tag: '#116329', regex: '#0a3069', constant: '#0550ae'},
  },
};

type Piece = {text: string; type?: string};

/** Prism tokens split into lines of colored pieces. */
function tokenize(code: string, language: string | undefined): Piece[][] {
  const grammar = language ? Prism.languages[language] : undefined;
  const lines: Piece[][] = [[]];
  const push = (text: string, type?: string) => {
    text.split('\n').forEach((part, i) => {
      if (i > 0) lines.push([]);
      if (part) lines[lines.length - 1].push({text: part, type});
    });
  };
  const walk = (tokens: (string | Prism.Token)[], parent?: string) => {
    for (const t of tokens) {
      if (typeof t === 'string') push(t, parent);
      else if (typeof t.content === 'string') push(t.content, t.type);
      else walk(Array.isArray(t.content) ? t.content : [t.content], t.type);
    }
  };
  if (grammar) walk(Prism.tokenize(code, grammar));
  else push(code);
  return lines;
}

const ranges = (r: LineRange | LineRange[] | undefined): [number, number][] =>
  r === undefined ? [] : (Array.isArray(r) && (r.length === 0 || Array.isArray(r[0]) || r.length !== 2) ? (r as LineRange[]) : [r as LineRange]).map((x) => (typeof x === 'number' ? [x, x] : x));

const MONO = '"JetBrains Mono", "SF Mono", Menlo, Consolas, monospace';

/** Width of one monospace character per px of font size, measured in the page's actual font. */
function monoAdvance(): number {
  if (typeof document === 'undefined') return 0.6;
  const probe = document.createElement('span');
  probe.style.cssText = `position:absolute;visibility:hidden;white-space:pre;font-family:${MONO};font-size:100px`;
  probe.textContent = 'M'.repeat(50);
  document.body.appendChild(probe);
  const w = probe.getBoundingClientRect().width / 5000;
  probe.remove();
  return w || 0.6;
}

const Failure: React.FC<{message: string; file?: string}> = ({message, file}) => (
  <AbsoluteFill data-component="CodePanel" data-file={file} data-layout-issue={`CodePanel: ${message}`} style={{background: '#7a1020', color: '#fff', fontSize: 32, padding: 40, fontFamily: 'monospace'}}>
    CodePanel{file ? ` (${file})` : ''}: {message}
  </AbsoluteFill>
);

export const CodePanel: React.FC<CodePanelProps> = (props) => {
  const {source, file, lines} = props;
  const all = source.replace(/\t/g, '    ').split('\n');
  let shown: [number, number][];
  try {
    shown = resolveLines(source, lines);
  } catch (e) {
    return <Failure file={file} message={(e as Error).message} />;
  }
  const bad = shown.find(([a, b]) => a < 1 || b > all.length || a > b);
  if (bad) return <Failure file={file} message={`lines ${bad[0]}-${bad[1]} are outside the file (it has ${all.length} lines).`} />;
  return <Panel {...props} shown={shown} all={all} />;
};

const Panel: React.FC<CodePanelProps & {shown: [number, number][]; all: string[]}> = ({
  shown, all, file, language, highlights = [], revealAt, fontSize, fit, minFontSize = 16, maxFontSize = 34, theme = 'dark', header = true, style,
}) => {
  const frame = useCurrentFrame();
  const colors = THEMES[theme];
  const lang = language ?? EXT[file?.split('.').pop()?.toLowerCase() ?? ''];
  const tokens = tokenize(all.join('\n'), lang);
  const box = useRef<HTMLDivElement>(null);
  const [box_, setBox] = useState<{w: number; h: number; adv: number} | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    // Layout size (clientWidth/Height), which entrance transforms like scale() don't change.
    const next = {w: el.clientWidth, h: el.clientHeight, adv: box_?.adv ?? monoAdvance()};
    if (!box_ || next.w !== box_.w || next.h !== box_.h) setBox(next);
  });
  // Rows to draw: each range's lines, with a gap row between ranges.
  type Row = {n: number} | {gap: true};
  const rows: Row[] = [];
  shown.forEach(([a, b], i) => {
    if (i > 0) rows.push({gap: true});
    for (let n = a; n <= b; n++) rows.push({n});
  });
  // Dedent by the shown lines' common indentation, so a nested excerpt sits at the left edge.
  const indent = Math.min(...rows.flatMap((r) => ('n' in r && all[r.n - 1].trim() ? [all[r.n - 1].match(/^ */)![0].length] : [])), 80);
  const digits = String(Math.max(...rows.map((r) => ('n' in r ? r.n : 0)))).length;
  // Everything in the panel scales with the font size, so the size that fits is a ratio:
  //   width  = size × (gutter + text columns × advance + right margin)
  //   height = size × (header + padding + rows × line height)
  const columns = Math.max(1, ...rows.map((r) => ('n' in r ? Math.max(0, all[r.n - 1].replace(/\s+$/, '').length - indent) : 1)));
  const perWidth = digits * 0.62 + 1.4 + 0.8 + columns * (box_?.adv ?? 0.6) + 0.8;
  const perHeight = (header ? 2.1 : 0) + 1.6 + rows.length * 1.6;
  const fitting = fit ?? fontSize === undefined;
  const fitted = box_ ? Math.floor(Math.min(box_.w / perWidth, box_.h / perHeight) * 4) / 4 : Math.min(34, Math.max(15, 820 / (rows.length * 1.6)));
  const size = fitting ? Math.max(minFontSize, Math.min(maxFontSize, fitted)) : (fontSize as number);
  // Reported when the lines really don't fit: past the margins, not just into them.
  const needW = size * (perWidth - 0.8);
  const needH = size * (perHeight - 1.6);
  const issue =
    box_ && (needW > box_.w + 1 || needH > box_.h + 1)
      ? `CodePanel ${file ?? ''}: ${columns} columns × ${rows.length} rows need ${Math.ceil(needW)}×${Math.ceil(needH)}px at ${size}px, but its box is ${box_.w}×${box_.h}. ` +
        (fitting ? `Even minFontSize ${minFontSize} doesn't fit: show fewer or shorter lines, or give it a bigger box` : `Remove fontSize so it fits itself, show fewer lines, or give it a bigger box`)
      : undefined;

  // The highlight in force now, and how far its entrance has come.
  const ordered = [...highlights].sort((x, y) => x.at - y.at);
  const activeIndex = ordered.reduce((found, h, i) => (frame >= h.at && frame < (h.until ?? ordered[i + 1]?.at ?? Infinity) ? i : found), -1);
  const active = ordered[activeIndex];
  const lit = new Set(active ? ranges(active.lines).flatMap(([a, b]) => Array.from({length: b - a + 1}, (_, k) => a + k)) : []);
  const into = active ? progress(frame, active.at, 10) : 0;

  return (
    <AbsoluteFill
      ref={box}
      data-component="CodePanel"
      data-file={file}
      data-layout-issue={issue}
      style={{background: colors.bg, color: colors.text, borderRadius: 18, overflow: 'hidden', border: `1px solid ${colors.border}`, ...style}}
    >
      {header && (
        <div style={{display: 'flex', alignItems: 'center', gap: 10, height: size * 2.1, padding: `0 ${size}px`, background: colors.header, borderBottom: `1px solid ${colors.border}`, flex: 'none'}}>
          {['#ff5f57', '#febc2e', '#28c840'].map((c) => (
            <span key={c} style={{width: size * 0.5, height: size * 0.5, borderRadius: '50%', background: c, opacity: 0.85}} />
          ))}
          {file && <span style={{marginLeft: size * 0.6, fontFamily: 'Inter, system-ui, sans-serif', fontSize: size * 0.72, color: colors.muted}}>{file}</span>}
        </div>
      )}
      <div style={{flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center', padding: `${size * 0.8}px 0`, fontFamily: MONO, fontSize: size, lineHeight: 1.6, overflow: 'hidden'}}>
        {rows.map((row, i) => {
          const shownAt = revealAt === undefined ? 1 : progress(frame, revealAt + i * 2, 8);
          if (!('n' in row)) {
            return (
              <div key={`gap-${i}`} style={{paddingLeft: size * (digits * 0.62 + 2.2), color: colors.muted, opacity: shownAt}}>
                ⋯
              </div>
            );
          }
          const on = lit.has(row.n);
          // Unlit lines dim, but stay readable at video size.
          const dim = active ? interpolate(into, [0, 1], [1, on ? 1 : 0.55]) : 1;
          let skip = indent;
          return (
            <div key={row.n} style={{position: 'relative', display: 'flex', whiteSpace: 'pre', opacity: shownAt * dim}}>
              {on && (
                <span style={{position: 'absolute', inset: 0, background: colors.bar, borderLeft: `${Math.max(3, size * 0.14)}px solid ${colors.barEdge}`, transformOrigin: 'left', transform: `scaleX(${ease(into)})`}} />
              )}
              <span style={{position: 'relative', width: size * (digits * 0.62 + 1.4), textAlign: 'right', paddingRight: size * 0.8, color: colors.muted, flex: 'none'}}>{row.n}</span>
              <span style={{position: 'relative'}}>
                {tokens[row.n - 1]?.map((piece, k) => {
                  let text = piece.text;
                  if (skip > 0) {
                    const cut = Math.min(skip, text.length - text.trimStart().length, text.length);
                    text = text.slice(cut);
                    skip = text.length ? 0 : skip - cut;
                  }
                  return (
                    <span key={k} style={{color: (piece.type && colors.tokens[piece.type as keyof typeof colors.tokens]) || colors.text}}>
                      {text}
                    </span>
                  );
                })}
              </span>
            </div>
          );
        })}
      </div>
    </AbsoluteFill>
  );
};

/** The source lines a CodePanel would show, as plain text (for checks and narration). */
export function excerpt(source: string, lines: LineSpec | LineSpec[]): string {
  const all = source.split('\n');
  return resolveLines(source, lines).map(([a, b]) => all.slice(a - 1, b).join('\n')).join('\n⋯\n');
}
