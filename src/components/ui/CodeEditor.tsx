import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import {
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Search,
  Sparkles,
  TriangleAlert,
  WrapText,
  X,
} from '@/components/icons';
import { cn } from '@/lib/format';
import {
  computeYamlFoldRanges,
  formatCodeText,
  type LintDiagnostic,
} from '@/lib/composeLint';

export type CodeLanguage = 'yaml' | 'env' | 'dockerfile' | 'json' | 'shell' | 'text';

interface CodeEditorProps {
  value: string;
  onChange?: (next: string) => void;
  readOnly?: boolean;
  language?: CodeLanguage;
  ariaLabel?: string;
  placeholder?: string;
  diagnostics?: LintDiagnostic[];
  schemaLabel?: string;
  headerLeft?: ReactNode;
  onSave?: () => void;
  minHeightClass?: string;
  masked?: boolean;
}

const DOCKERFILE_KEYWORDS =
  /^(FROM|RUN|CMD|LABEL|MAINTAINER|EXPOSE|ENV|ADD|COPY|ENTRYPOINT|VOLUME|USER|WORKDIR|ARG|ONBUILD|STOPSIGNAL|HEALTHCHECK|SHELL|AS)\b/i;

function renderVarSpans(text: string, baseClass: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) {
      out.push(
        <span key={`${keyPrefix}-t-${idx++}`} className={baseClass}>
          {text.slice(last, m.index)}
        </span>,
      );
    }
    out.push(
      <span key={`${keyPrefix}-v-${idx++}`} className="tok-var">
        {m[0]}
      </span>,
    );
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    out.push(
      <span key={`${keyPrefix}-e-${idx}`} className={baseClass}>
        {text.slice(last)}
      </span>,
    );
  }
  return out;
}

function highlightYamlValue(val: string, lineKey: string): ReactNode {
  if (!val) return null;
  // Trailing inline comment outside quotes
  let commentIdx = -1;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < val.length; i++) {
    const ch = val[i];
    if (quote === null) {
      if ((ch === '"' || ch === "'") && (i === 0 || /\s/.test(val[i - 1]))) {
        quote = ch;
      } else if (ch === '#' && (i === 0 || /\s/.test(val[i - 1]))) {
        commentIdx = i;
        break;
      }
    } else if (quote === '"' && ch === '\\') {
      i++;
    } else if (ch === quote) {
      quote = null;
    }
  }

  const main = commentIdx >= 0 ? val.slice(0, commentIdx) : val;
  const comment = commentIdx >= 0 ? val.slice(commentIdx) : '';
  const trimmed = main.trim();

  let mainNode: ReactNode;
  if (!trimmed) {
    mainNode = main;
  } else if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    mainNode = renderVarSpans(main, 'tok-str', `${lineKey}-s`);
  } else if (/^(true|false|yes|no|null|~)$/i.test(trimmed)) {
    mainNode = <span className="tok-kw">{main}</span>;
  } else if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    mainNode = <span className="tok-num">{main}</span>;
  } else if (main.includes('${') || /\$[A-Za-z_]/.test(main)) {
    mainNode = renderVarSpans(main, 'text-ink', `${lineKey}-m`);
  } else {
    mainNode = <span className="text-ink">{main}</span>;
  }

  return (
    <>
      {mainNode}
      {comment && <span className="tok-comment">{comment}</span>}
    </>
  );
}

function highlightLine(line: string, lang: CodeLanguage, lineIdx: number): ReactNode {
  const key = `l${lineIdx}`;
  if (!line) return '\u00A0';

  if (lang === 'yaml') {
    if (/^\s*#/.test(line)) return <span className="tok-comment">{line}</span>;
    if (/^\s*(?:---|\.\.\.)\s*$/.test(line)) return <span className="tok-punct">{line}</span>;

    // List item with key: value (`  - key: val`) or plain list item (`  - "8080:80"`)
    const listMatch = /^(\s*)(-)(\s+)(.*)$/.exec(line);
    if (listMatch) {
      const [, ind, dash, sp, rest] = listMatch;
      const kv = /^([A-Za-z0-9_.-]+)(\s*:)(.*)$/.exec(rest);
      if (kv) {
        return (
          <>
            {ind}
            <span className="tok-punct">{dash}</span>
            {sp}
            <span className="tok-key">{kv[1]}</span>
            <span className="tok-punct">{kv[2]}</span>
            {highlightYamlValue(kv[3], key)}
          </>
        );
      }
      return (
        <>
          {ind}
          <span className="tok-punct">{dash}</span>
          {sp}
          {highlightYamlValue(rest, key)}
        </>
      );
    }

    const kvMatch = /^(\s*)([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')(\s*:)(.*)$/.exec(line);
    if (kvMatch) {
      return (
        <>
          {kvMatch[1]}
          <span className="tok-key">{kvMatch[2]}</span>
          <span className="tok-punct">{kvMatch[3]}</span>
          {highlightYamlValue(kvMatch[4], key)}
        </>
      );
    }

    return highlightYamlValue(line, key);
  }

  if (lang === 'env') {
    if (/^\s*#/.test(line)) return <span className="tok-comment">{line}</span>;
    const eq = line.indexOf('=');
    if (eq > 0) {
      return (
        <>
          <span className="tok-key">{line.slice(0, eq)}</span>
          <span className="tok-punct">=</span>
          <span className="tok-str">{line.slice(eq + 1)}</span>
        </>
      );
    }
    return line;
  }

  if (lang === 'dockerfile') {
    if (/^\s*#/.test(line)) return <span className="tok-comment">{line}</span>;
    const m = /^(\s*)([A-Za-z]+)(\s+.*)?$/.exec(line);
    if (m && DOCKERFILE_KEYWORDS.test(m[2])) {
      const rest = m[3] ?? '';
      return (
        <>
          {m[1]}
          <span className="tok-kw">{m[2]}</span>
          {renderVarSpans(rest, 'text-ink', key)}
        </>
      );
    }
    return renderVarSpans(line, 'text-ink', key);
  }

  if (lang === 'json') {
    const parts: ReactNode[] = [];
    const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
    let last = 0;
    let m: RegExpExecArray | null;
    let i = 0;
    while ((m = re.exec(line))) {
      if (m.index > last) {
        parts.push(
          <span key={`${key}-p-${i++}`} className="tok-punct">
            {line.slice(last, m.index)}
          </span>,
        );
      }
      if (m[1]) {
        parts.push(
          <span key={`${key}-s-${i++}`} className={m[2] ? 'tok-key' : 'tok-str'}>
            {m[1]}
          </span>,
        );
        if (m[2]) {
          parts.push(
            <span key={`${key}-c-${i++}`} className="tok-punct">
              {m[2]}
            </span>,
          );
        }
      } else if (m[3]) {
        parts.push(
          <span key={`${key}-k-${i++}`} className="tok-kw">
            {m[0]}
          </span>,
        );
      } else {
        parts.push(
          <span key={`${key}-n-${i++}`} className="tok-num">
            {m[0]}
          </span>,
        );
      }
      last = m.index + m[0].length;
    }
    if (last < line.length) {
      parts.push(
        <span key={`${key}-e-${i}`} className="tok-punct">
          {line.slice(last)}
        </span>,
      );
    }
    return parts.length ? parts : line;
  }

  if (lang === 'shell') {
    if (/^\s*#/.test(line)) return <span className="tok-comment">{line}</span>;
    return renderVarSpans(line, 'text-ink', key);
  }

  return line;
}

function maskEnvText(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let openQuote: '"' | "'" | null = null;
  for (const line of lines) {
    if (openQuote) {
      out.push('••••••••');
      let escaped = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (openQuote === '"' && ch === '\\' && !escaped) {
          escaped = true;
          continue;
        }
        if (ch === openQuote && !escaped) {
          openQuote = null;
          break;
        }
        escaped = false;
      }
      continue;
    }
    const m = /^(\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=)(.*)$/.exec(line);
    if (!m) {
      out.push(line);
      continue;
    }
    const [, prefix, val] = m;
    const trimmed = val.trimStart();
    if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
      const q = trimmed[0] as '"' | "'";
      let closed = false;
      let escaped = false;
      for (let i = 1; i < trimmed.length; i++) {
        const ch = trimmed[i];
        if (q === '"' && ch === '\\' && !escaped) {
          escaped = true;
          continue;
        }
        if (ch === q && !escaped) {
          closed = true;
          break;
        }
        escaped = false;
      }
      if (!closed) openQuote = q;
    }
    out.push(`${prefix}••••••••`);
  }
  return out.join('\n');
}

export function CodeEditor({
  value,
  onChange,
  readOnly = false,
  language = 'yaml',
  ariaLabel = 'Code editor',
  placeholder,
  diagnostics = [],
  schemaLabel,
  headerLeft,
  onSave,
  minHeightClass = 'min-h-[480px]',
  masked = false,
}: CodeEditorProps) {
  const baseId = useId();
  const taRef = useRef<HTMLTextAreaElement>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const tabEscapedRef = useRef(false);

  const [cursor, setCursor] = useState({ line: 1, col: 1 });
  const [wrap, setWrap] = useState(false);
  const [showDiags, setShowDiags] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findIdx, setFindIdx] = useState(0);
  const [foldedStarts, setFoldedStarts] = useState<Set<number>>(new Set());

  const displayText = useMemo(
    () => (masked ? maskEnvText(value) : value),
    [value, masked],
  );
  const effectiveReadOnly = readOnly || masked;

  const lines = useMemo(() => displayText.split('\n'), [displayText]);
  const foldRanges = useMemo(
    () => (language === 'yaml' ? computeYamlFoldRanges(displayText) : []),
    [displayText, language],
  );
  const foldByStart = useMemo(() => new Map(foldRanges.map((r) => [r.startLine, r])), [foldRanges]);

  // Clear folds whenever the document text changes (keeps textarea and highlight 100% aligned)
  useEffect(() => {
    setFoldedStarts((prev) => (prev.size === 0 ? prev : new Set()));
  }, [displayText]);

  const hiddenLines = useMemo(() => {
    const hidden = new Set<number>();
    for (const start of foldedStarts) {
      const r = foldByStart.get(start);
      if (!r) continue;
      for (let ln = r.startLine + 1; ln <= r.endLine; ln++) hidden.add(ln);
    }
    return hidden;
  }, [foldedStarts, foldByStart]);

  const errorCount = useMemo(
    () => diagnostics.filter((d) => d.severity === 'error').length,
    [diagnostics],
  );
  const warningCount = useMemo(
    () => diagnostics.filter((d) => d.severity === 'warning').length,
    [diagnostics],
  );
  const diagByLine = useMemo(() => {
    const m = new Map<number, LintDiagnostic>();
    for (const d of diagnostics) {
      const existing = m.get(d.line);
      if (!existing || (existing.severity === 'warning' && d.severity === 'error')) {
        m.set(d.line, d);
      }
    }
    return m;
  }, [diagnostics]);

  const matches = useMemo(() => {
    const q = findQuery.trim().toLowerCase();
    if (!q) return [];
    const out: number[] = [];
    const hay = displayText.toLowerCase();
    let from = 0;
    while (from < hay.length && out.length < 500) {
      const idx = hay.indexOf(q, from);
      if (idx < 0) break;
      out.push(idx);
      from = idx + q.length;
    }
    return out;
  }, [displayText, findQuery]);

  useEffect(() => {
    setFindIdx(0);
  }, [findQuery]);

  const updateCursor = useCallback(() => {
    const ta = taRef.current;
    if (!ta) return;
    const pos = ta.selectionStart ?? 0;
    const before = ta.value.slice(0, pos);
    const parts = before.split('\n');
    setCursor({ line: parts.length, col: parts[parts.length - 1].length + 1 });
  }, []);

  const syncScroll = useCallback(() => {
    const ta = taRef.current;
    if (!ta) return;
    if (preRef.current) {
      preRef.current.scrollTop = ta.scrollTop;
      preRef.current.scrollLeft = ta.scrollLeft;
    }
    if (gutterRef.current) {
      gutterRef.current.scrollTop = ta.scrollTop;
    }
  }, []);

  const jumpToLine = useCallback(
    (lineNo: number) => {
      setFoldedStarts(new Set());
      const ta = taRef.current;
      if (!ta) return;
      const allLines = ta.value.split('\n');
      const clamped = Math.max(1, Math.min(allLines.length, lineNo));
      let offset = 0;
      for (let i = 0; i < clamped - 1; i++) offset += allLines[i].length + 1;
      ta.focus();
      ta.setSelectionRange(offset, offset + (allLines[clamped - 1]?.length ?? 0));
      ta.scrollTop = Math.max(0, (clamped - 4) * 22);
      syncScroll();
      setCursor({ line: clamped, col: 1 });
    },
    [syncScroll],
  );

  const jumpToMatch = useCallback(
    (index: number) => {
      if (!matches.length || !taRef.current) return;
      const clamped = ((index % matches.length) + matches.length) % matches.length;
      setFindIdx(clamped);
      const start = matches[clamped];
      const end = start + findQuery.trim().length;
      const ta = taRef.current;
      const lineNo = ta.value.slice(0, start).split('\n').length;
      ta.focus();
      ta.setSelectionRange(start, end);
      ta.scrollTop = Math.max(0, (lineNo - 5) * 22);
      syncScroll();
      updateCursor();
    },
    [matches, findQuery, syncScroll, updateCursor],
  );

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;

    if (e.key === 'Escape') {
      tabEscapedRef.current = true;
      e.stopPropagation();
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      tabEscapedRef.current = false;
      if (onSave) {
        e.preventDefault();
        onSave();
      }
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      tabEscapedRef.current = false;
      e.preventDefault();
      setFindOpen(true);
      requestAnimationFrame(() => searchInputRef.current?.focus());
      return;
    }

    if (effectiveReadOnly || !onChange) return;
    const ta = e.currentTarget;
    const start = ta.selectionStart;
    const end = ta.selectionEnd;

    if (e.key === 'Tab') {
      if (tabEscapedRef.current) {
        tabEscapedRef.current = false;
        return;
      }
      e.preventDefault();
      if (foldedStarts.size > 0) setFoldedStarts(new Set());
      if (start === end && !e.shiftKey) {
        const next = `${value.slice(0, start)}  ${value.slice(end)}`;
        onChange(next);
        requestAnimationFrame(() => {
          ta.setSelectionRange(start + 2, start + 2);
          updateCursor();
        });
        return;
      }
      const lineStart = value.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
      const block = value.slice(lineStart, end);
      const blockLines = block.split('\n');
      const transformed = e.shiftKey
        ? blockLines.map((l) => (l.startsWith('  ') ? l.slice(2) : l.startsWith('\t') ? l.slice(1) : l))
        : blockLines.map((l) => `  ${l}`);
      const joined = transformed.join('\n');
      const next = `${value.slice(0, lineStart)}${joined}${value.slice(end)}`;
      onChange(next);
      requestAnimationFrame(() => {
        ta.setSelectionRange(lineStart, lineStart + joined.length);
        updateCursor();
      });
      return;
    }

    tabEscapedRef.current = false;

    if (e.key === 'Enter') {
      const lineStart = value.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
      const curLine = value.slice(lineStart, start);
      const leading = curLine.match(/^( *)/)?.[1] ?? '';
      const extra = language === 'yaml' && /:\s*$/.test(curLine.trimEnd()) ? '  ' : '';
      const indent = `${leading}${extra}`;
      if (indent) {
        e.preventDefault();
        const next = `${value.slice(0, start)}\n${indent}${value.slice(end)}`;
        onChange(next);
        requestAnimationFrame(() => {
          const caret = start + 1 + indent.length;
          ta.setSelectionRange(caret, caret);
          updateCursor();
        });
      }
    }
  };

  const toggleFold = (startLine: number) => {
    setFoldedStarts((prev) => {
      const next = new Set(prev);
      if (next.has(startLine)) next.delete(startLine);
      else next.add(startLine);
      return next;
    });
  };

  const handleFormat = () => {
    if (effectiveReadOnly || !onChange) return;
    onChange(formatCodeText(value, language));
  };

  return (
    <div className="flex h-full flex-col overflow-hidden rounded-2xl border border-line bg-[var(--code-bg)]">
      {/* Top IDE tab bar + live diagnostics & editor status strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-surface-2/60 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">{headerLeft}</div>

        <div className="flex flex-none flex-wrap items-center gap-2.5 text-[11px] text-subtle">
          <button
            type="button"
            onClick={() => setShowDiags((v) => !v)}
            className={cn(
              'inline-flex min-h-6 items-center gap-1 rounded-md px-1.5 py-0.5 transition hover:bg-surface-2',
              errorCount > 0 ? 'text-danger' : 'text-subtle',
            )}
            aria-expanded={showDiags}
            title="Toggle diagnostics panel"
          >
            <span className="tabular">{errorCount} errors</span>
          </button>
          <button
            type="button"
            onClick={() => setShowDiags((v) => !v)}
            className={cn(
              'inline-flex min-h-6 items-center gap-1 rounded-md px-1.5 py-0.5 transition hover:bg-surface-2',
              warningCount > 0 ? 'text-warn' : 'text-subtle',
            )}
            aria-expanded={showDiags}
            title="Toggle diagnostics panel"
          >
            <span className="tabular">{warningCount} warnings</span>
          </button>
          {schemaLabel && (
            <span className="hidden sm:inline text-subtle">{schemaLabel}</span>
          )}
          <span className="hidden md:inline font-mono tabular text-subtle">
            Ln {cursor.line}, Col {cursor.col}
          </span>
          <button
            type="button"
            onClick={() => setShowDiags((v) => !v)}
            aria-expanded={showDiags}
            className="hidden lg:inline-flex min-h-6 items-center gap-1 rounded-md px-1.5 py-0.5 text-subtle transition hover:bg-surface-2 hover:text-ink"
          >
            Diagnostics: {diagnostics.length}
          </button>

          <span className="h-3.5 w-px bg-line" aria-hidden />

          <button
            type="button"
            onClick={() => setWrap((w) => !w)}
            aria-pressed={wrap}
            aria-label="Word wrap"
            title={wrap ? 'Disable word wrap' : 'Enable word wrap'}
            className={cn(
              'grid size-7 place-items-center rounded-lg transition hover:bg-surface-2',
              wrap ? 'bg-accent/15 text-accent' : 'text-subtle hover:text-ink',
            )}
          >
            <WrapText className="size-3.5" aria-hidden />
          </button>
          {!effectiveReadOnly && onChange && (
            <button
              type="button"
              onClick={handleFormat}
              aria-label="Format file"
              title="Clean indentation & trailing whitespace"
              className="grid size-7 place-items-center rounded-lg text-subtle transition hover:bg-surface-2 hover:text-ink"
            >
              <Sparkles className="size-3.5" aria-hidden />
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setFindOpen((v) => !v);
              requestAnimationFrame(() => searchInputRef.current?.focus());
            }}
            aria-pressed={findOpen}
            aria-label="Find in file"
            title="Find in file (Ctrl+F)"
            className={cn(
              'grid size-7 place-items-center rounded-lg transition hover:bg-surface-2',
              findOpen ? 'bg-accent/15 text-accent' : 'text-subtle hover:text-ink',
            )}
          >
            <Search className="size-3.5" aria-hidden />
          </button>
        </div>
      </div>

      {/* Inline Find bar */}
      {findOpen && (
        <div className="flex flex-wrap items-center gap-2 border-b border-line bg-raised/90 px-3 py-1.5 text-xs">
          <Search className="size-3.5 text-subtle" aria-hidden />
          <input
            ref={searchInputRef}
            id={`${baseId}-find`}
            name="find"
            type="search"
            aria-label="Find in file"
            className="input !min-h-7 !py-1 !text-xs w-56 max-w-full"
            placeholder="Find in file…"
            value={findQuery}
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={(e) => setFindQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                jumpToMatch(e.shiftKey ? findIdx - 1 : findIdx + 1);
              } else if (e.key === 'Escape') {
                setFindOpen(false);
                taRef.current?.focus();
              }
            }}
          />
          <span className="tabular text-subtle" role="status" aria-live="polite">
            {findQuery.trim()
              ? matches.length > 0
                ? `${Math.min(findIdx + 1, matches.length)} of ${matches.length}`
                : 'No matches'
              : 'Type to search'}
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-sm !min-h-7 !px-2 text-xs"
            disabled={matches.length === 0}
            onClick={() => jumpToMatch(findIdx - 1)}
          >
            Prev
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm !min-h-7 !px-2 text-xs"
            disabled={matches.length === 0}
            onClick={() => jumpToMatch(findIdx + 1)}
          >
            Next
          </button>
          <button
            type="button"
            className="ml-auto grid size-7 place-items-center rounded-lg text-subtle hover:bg-surface-2 hover:text-ink"
            aria-label="Close find bar"
            onClick={() => {
              setFindOpen(false);
              taRef.current?.focus();
            }}
          >
            <X className="size-3.5" aria-hidden />
          </button>
        </div>
      )}

      {/* Main editor canvas: synchronized gutter + syntax highlight + transparent textarea */}
      <div className={cn('code-editor-surface relative flex flex-1 overflow-hidden', minHeightClass)}>
        {/* Line number + YAML fold chevron gutter */}
        <div
          ref={gutterRef}
          aria-hidden="true"
          className="select-none overflow-hidden border-r border-line/60 bg-[var(--code-gutter)] py-3 text-right font-mono text-[12px] leading-[22px] text-subtle"
          style={{ width: '3.75rem', flexShrink: 0 }}
        >
          {lines.map((_, idx) => {
            const ln = idx + 1;
            if (hiddenLines.has(ln)) return null;
            const diag = diagByLine.get(ln);
            const fold = foldByStart.get(ln);
            const isFolded = foldedStarts.has(ln);
            return (
              <div
                key={ln}
                className={cn(
                  'flex h-[22px] items-center justify-end gap-0.5 pr-1.5',
                  cursor.line === ln && 'text-ink font-medium',
                  diag?.severity === 'error' && 'bg-danger/15 text-danger',
                  diag?.severity === 'warning' && 'bg-warn/10 text-warn',
                )}
              >
                <span className="tabular">{ln}</span>
                {fold ? (
                  <button
                    type="button"
                    tabIndex={-1}
                    onClick={() => toggleFold(ln)}
                    className="grid size-4 place-items-center rounded text-subtle hover:text-ink"
                    aria-label={isFolded ? `Expand lines ${fold.startLine} to ${fold.endLine}` : `Fold lines ${fold.startLine} to ${fold.endLine}`}
                    title={isFolded ? `Expand lines ${fold.startLine}–${fold.endLine}` : `Fold lines ${fold.startLine}–${fold.endLine}`}
                  >
                    {isFolded ? (
                      <ChevronRight className="size-3" />
                    ) : (
                      <ChevronDown className="size-3" />
                    )}
                  </button>
                ) : (
                  <span className="inline-block w-4" />
                )}
              </div>
            );
          })}
        </div>

        {/* Highlighted code + overlaid editable textarea */}
        <div className="relative min-w-0 flex-1 overflow-hidden">
          <pre
            ref={preRef}
            aria-hidden="true"
            className={cn(
              'pointer-events-none absolute inset-0 m-0 overflow-hidden px-4 py-3 font-mono text-[13px] leading-[22px]',
              wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre',
            )}
          >
            {lines.map((line, idx) => {
              const ln = idx + 1;
              if (hiddenLines.has(ln)) return null;
              const diag = diagByLine.get(ln);
              const fold = foldByStart.get(ln);
              const isFolded = foldedStarts.has(ln);
              return (
                <div
                  key={ln}
                  className={cn(
                    'min-h-[22px]',
                    cursor.line === ln && 'bg-[var(--code-active-line)]',
                    diag?.severity === 'error' && 'bg-danger/10 underline decoration-danger/70 decoration-wavy underline-offset-4',
                    diag?.severity === 'warning' && 'bg-warn/5',
                  )}
                >
                  {highlightLine(line, language, idx)}
                  {isFolded && fold && (
                    <span className="ml-2 rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-subtle">
                      … {fold.endLine - fold.startLine} lines
                    </span>
                  )}
                </div>
              );
            })}
          </pre>

          {!effectiveReadOnly && onChange && (
            <span id={`${baseId}-kb-hint`} className="sr-only">
              Press Escape then Tab to move focus out of the editor.
            </span>
          )}
          <textarea
            ref={taRef}
            id={`${baseId}-editor`}
            name="code"
            aria-label={ariaLabel}
            aria-describedby={!effectiveReadOnly && onChange ? `${baseId}-kb-hint` : undefined}
            className={cn(
              'code-editor-textarea absolute inset-0 h-full w-full border-0 px-4 py-3',
              wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre',
              foldedStarts.size > 0 && 'opacity-0',
            )}
            value={displayText}
            readOnly={effectiveReadOnly}
            placeholder={placeholder}
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="none"
            onScroll={syncScroll}
            onBlur={() => {
              tabEscapedRef.current = false;
            }}
            onClick={() => {
              tabEscapedRef.current = false;
              if (foldedStarts.size > 0) setFoldedStarts(new Set());
              updateCursor();
            }}
            onKeyUp={updateCursor}
            onSelect={updateCursor}
            onKeyDown={handleKeyDown}
            onChange={(e) => {
              if (!effectiveReadOnly && onChange) {
                onChange(e.target.value);
                requestAnimationFrame(updateCursor);
              }
            }}
          />
        </div>
      </div>

      {/* Collapsible Diagnostics drawer */}
      {showDiags && (
        <div className="max-h-44 overflow-auto border-t border-line bg-raised/95 px-3 py-2">
          <div className="mb-1.5 flex items-center justify-between text-xs font-medium text-muted">
            <span>
              Diagnostics ({errorCount} errors, {warningCount} warnings)
            </span>
            <button
              type="button"
              className="grid size-6 place-items-center rounded-md text-subtle hover:bg-surface-2 hover:text-ink"
              onClick={() => setShowDiags(false)}
              aria-label="Close diagnostics"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          </div>
          {diagnostics.length === 0 ? (
            <p className="py-1 text-xs text-ok">No syntax or schema issues found.</p>
          ) : (
            <ul className="space-y-1 text-xs">
              {diagnostics.map((d, idx) => (
                <li key={`${d.line}-${idx}`}>
                  <button
                    type="button"
                    onClick={() => jumpToLine(d.line)}
                    className="flex w-full items-start gap-2 rounded-lg px-2 py-1 text-left transition hover:bg-surface-2"
                  >
                    {d.severity === 'error' ? (
                      <CircleAlert className="mt-0.5 size-3.5 flex-none text-danger" aria-hidden />
                    ) : (
                      <TriangleAlert className="mt-0.5 size-3.5 flex-none text-warn" aria-hidden />
                    )}
                    <span className="font-mono text-subtle">Ln {d.line}</span>
                    <span className="text-ink">{d.message}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
