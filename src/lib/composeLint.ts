export interface LintDiagnostic {
  line: number; // 1-based
  severity: 'error' | 'warning';
  message: string;
}

export interface FoldRange {
  startLine: number; // 1-based
  endLine: number; // 1-based inclusive
}

const KNOWN_TOP_LEVEL = new Set([
  'name',
  'version',
  'services',
  'networks',
  'volumes',
  'configs',
  'secrets',
  'include',
]);

const KNOWN_DOCKERFILE_INSTRUCTIONS = new Set([
  'FROM',
  'RUN',
  'CMD',
  'LABEL',
  'MAINTAINER',
  'EXPOSE',
  'ENV',
  'ADD',
  'COPY',
  'ENTRYPOINT',
  'VOLUME',
  'USER',
  'WORKDIR',
  'ARG',
  'ONBUILD',
  'STOPSIGNAL',
  'HEALTHCHECK',
  'SHELL',
]);

function hasUnclosedQuote(str: string): boolean {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote === null) {
      if (ch === '#') break; // rest of line is a comment
      if (ch === '"' || ch === "'") quote = ch;
    } else if (quote === '"' && ch === '\\') {
      i++;
    } else if (ch === quote) {
      if (quote === "'" && str[i + 1] === "'") {
        i++;
      } else {
        quote = null;
      }
    }
  }
  return quote !== null;
}

/**
 * Lightweight static validator for Docker Compose YAML files.
 * Catches common syntax & schema mistakes in real time without heavy parser bundles.
 */
export function lintComposeYaml(source: string): LintDiagnostic[] {
  const diags: LintDiagnostic[] = [];
  const text = source ?? '';
  if (!text.trim()) {
    diags.push({ line: 1, severity: 'error', message: 'Compose file is empty — add a top-level services: block.' });
    return diags;
  }

  const lines = text.split('\n');
  let hasServices = false;
  let section: string | null = null;
  let serviceIndent: number | null = null;
  let currentService: { name: string; line: number; hasImageOrBuild: boolean; subSection: string | null; subIndent: number } | null = null;

  const topKeys = new Map<string, number>();
  const serviceNames = new Map<string, number>();
  const declaredVolumes = new Set<string>();
  const declaredNetworks = new Set<string>();
  const usedVolumes: { name: string; line: number }[] = [];
  const usedNetworks: { name: string; line: number }[] = [];

  const finishService = () => {
    if (currentService && !currentService.hasImageOrBuild) {
      diags.push({
        line: currentService.line,
        severity: 'warning',
        message: `Service "${currentService.name}" should define an image: or build: source.`,
      });
    }
    currentService = null;
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const raw = lines[idx].replace(/\r$/, '');
    if (!raw.trim() || /^\s*#/.test(raw)) continue;

    if (/^\s*\t/.test(raw)) {
      diags.push({
        line: lineNo,
        severity: 'error',
        message: 'YAML does not allow tab characters for indentation — use spaces.',
      });
    }

    if (hasUnclosedQuote(raw)) {
      diags.push({
        line: lineNo,
        severity: 'error',
        message: 'Unclosed string quote on this line.',
      });
    }

    const indent = raw.match(/^( *)/)?.[1].length ?? 0;
    const trimmed = raw.trim();

    // Top-level keys (indent 0)
    if (indent === 0) {
      finishService();
      serviceIndent = null;
      const m = /^([A-Za-z0-9_.-]+)\s*:(.*)$/.exec(trimmed);
      if (!m) {
        if (!trimmed.startsWith('---') && !trimmed.startsWith('...')) {
          diags.push({
            line: lineNo,
            severity: 'error',
            message: 'Expected a top-level YAML key (e.g. services:).',
          });
        }
        continue;
      }
      const key = m[1];
      if (topKeys.has(key)) {
        diags.push({
          line: lineNo,
          severity: 'error',
          message: `Duplicate top-level key "${key}" (first defined on line ${topKeys.get(key)}).`,
        });
      } else {
        topKeys.set(key, lineNo);
      }
      section = key;
      if (key === 'services') hasServices = true;
      if (key === 'version') {
        diags.push({
          line: lineNo,
          severity: 'warning',
          message: 'Top-level "version" is obsolete in Docker Compose v2 and can be omitted.',
        });
      } else if (!key.startsWith('x-') && !KNOWN_TOP_LEVEL.has(key)) {
        diags.push({
          line: lineNo,
          severity: 'warning',
          message: `Unknown top-level key "${key}". Use an x- prefix for extension fields.`,
        });
      }
      continue;
    }

    if (section === 'volumes' || section === 'networks') {
      if (indent <= 4) {
        const m = /^([A-Za-z0-9_.-]+)\s*:/.exec(trimmed);
        if (m) {
          if (section === 'volumes') declaredVolumes.add(m[1]);
          else declaredNetworks.add(m[1]);
        }
      }
      continue;
    }

    if (section === 'services') {
      if (serviceIndent === null && !trimmed.startsWith('-')) {
        serviceIndent = indent;
      }
      if (serviceIndent !== null && indent === serviceIndent) {
        finishService();
        const m = /^([A-Za-z0-9_.-]+)\s*:/.exec(trimmed);
        if (m) {
          const svc = m[1];
          if (serviceNames.has(svc)) {
            diags.push({
              line: lineNo,
              severity: 'error',
              message: `Duplicate service "${svc}" (first defined on line ${serviceNames.get(svc)}).`,
            });
          } else {
            serviceNames.set(svc, lineNo);
          }
          currentService = { name: svc, line: lineNo, hasImageOrBuild: false, subSection: null, subIndent: indent };
        }
        continue;
      }

      if (currentService && indent > serviceIndent!) {
        const keyMatch = /^([A-Za-z0-9_.-]+)\s*:(.*)$/.exec(trimmed);
        if (keyMatch && (currentService.subSection === null || indent <= currentService.subIndent)) {
          const k = keyMatch[1];
          currentService.subSection = k;
          currentService.subIndent = indent;
          if (k === 'image' || k === 'build' || k === 'extends') {
            currentService.hasImageOrBuild = true;
          }
          continue;
        }

        if (currentService.subSection === 'volumes' && trimmed.startsWith('-')) {
          const val = trimmed.replace(/^-\s*/, '').replace(/^["']|["']$/g, '').trim();
          const colon = val.indexOf(':');
          if (colon > 0) {
            const src = val.slice(0, colon).trim();
            if (
              src &&
              !src.startsWith('/') &&
              !src.startsWith('.') &&
              !src.startsWith('~') &&
              !src.startsWith('$') &&
              /^[A-Za-z0-9_.-]+$/.test(src)
            ) {
              usedVolumes.push({ name: src, line: lineNo });
            }
          }
        } else if (currentService.subSection === 'networks') {
          if (trimmed.startsWith('-')) {
            const net = trimmed.replace(/^-\s*/, '').replace(/^["']|["']$/g, '').trim();
            if (net && !net.startsWith('$') && net !== 'default') {
              usedNetworks.push({ name: net, line: lineNo });
            }
          } else if (keyMatch && indent > currentService.subIndent) {
            const net = keyMatch[1];
            if (net && net !== 'default' && indent <= currentService.subIndent + 4) {
              usedNetworks.push({ name: net, line: lineNo });
            }
          }
        } else if (currentService.subSection === 'ports' && trimmed.startsWith('-')) {
          const val = trimmed.replace(/^-\s*/, '').replace(/^["']|["']$/g, '').trim();
          if (val && !val.includes('${') && !/^(?:[\d.:[\]a-fA-F]+:)?\d+(?:-\d+)?(?::\d+(?:-\d+)?)?(?:\/(?:tcp|udp|sctp))?$/.test(val)) {
            diags.push({
              line: lineNo,
              severity: 'warning',
              message: `Check port mapping "${val}" — expected host:container (e.g. "8080:80").`,
            });
          }
        }
      }
    }
  }

  finishService();

  if (!hasServices) {
    diags.push({
      line: 1,
      severity: 'error',
      message: 'Compose file needs a top-level "services:" block.',
    });
  }

  for (const v of usedVolumes) {
    if (!declaredVolumes.has(v.name)) {
      diags.push({
        line: v.line,
        severity: 'warning',
        message: `Named volume "${v.name}" is not declared in a top-level volumes: section.`,
      });
    }
  }
  for (const n of usedNetworks) {
    if (!declaredNetworks.has(n.name)) {
      diags.push({
        line: n.line,
        severity: 'warning',
        message: `Network "${n.name}" is not declared in a top-level networks: section.`,
      });
    }
  }

  return diags.sort((a, b) => a.line - b.line);
}

export function lintDockerfile(source: string): LintDiagnostic[] {
  const diags: LintDiagnostic[] = [];
  const text = source ?? '';
  if (!text.trim()) {
    diags.push({ line: 1, severity: 'error', message: 'Dockerfile is empty — start with a FROM instruction.' });
    return diags;
  }
  const lines = text.split('\n');
  let hasFrom = false;
  let inContinuation = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const raw = lines[idx].replace(/\r$/, '');
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    if (!inContinuation) {
      const m = /^([A-Za-z]+)\b/.exec(trimmed);
      if (m) {
        const inst = m[1].toUpperCase();
        if (inst === 'FROM') hasFrom = true;
        if (!KNOWN_DOCKERFILE_INSTRUCTIONS.has(inst)) {
          diags.push({
            line: lineNo,
            severity: 'warning',
            message: `Unrecognized Dockerfile instruction "${m[1]}".`,
          });
        }
        if (inst === 'MAINTAINER') {
          diags.push({
            line: lineNo,
            severity: 'warning',
            message: 'MAINTAINER is deprecated — prefer LABEL org.opencontainers.image.authors="..."',
          });
        }
      }
    }
    inContinuation = trimmed.endsWith('\\');
  }
  if (!hasFrom) {
    diags.push({ line: 1, severity: 'error', message: 'Dockerfile must contain at least one FROM instruction.' });
  }
  return diags;
}

/** Computes collapsible YAML block line ranges (1-based) for fold chevrons in the gutter. */
export function computeYamlFoldRanges(source: string): FoldRange[] {
  const lines = (source ?? '').split('\n');
  const ranges: FoldRange[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].replace(/\r$/, '');
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const indent = raw.match(/^( *)/)?.[1].length ?? 0;
    const trimmed = raw.trim();
    if (!/^[A-Za-z0-9_.-]+\s*:\s*(?:#.*)?$/.test(trimmed)) continue;

    let end = i;
    for (let j = i + 1; j < lines.length; j++) {
      const r2 = lines[j].replace(/\r$/, '');
      if (!r2.trim() || /^\s*#/.test(r2)) continue;
      const ind2 = r2.match(/^( *)/)?.[1].length ?? 0;
      if (ind2 > indent) {
        end = j;
      } else {
        break;
      }
    }
    if (end > i) {
      ranges.push({ startLine: i + 1, endLine: end + 1 });
    }
  }
  return ranges;
}

export function formatCodeText(source: string, language: string): string {
  const normalized = (source ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (language === 'json') {
    try {
      return `${JSON.stringify(JSON.parse(normalized), null, 2)}\n`;
    } catch {
      return normalized;
    }
  }
  const lines = normalized.split('\n').map((line) => {
    const noTrail = line.replace(/[ \t]+$/, '');
    if (language === 'yaml') {
      return noTrail.replace(/^(\t+)/, (m) => '  '.repeat(m.length));
    }
    return noTrail;
  });
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

export function detectLanguage(filename: string): 'yaml' | 'env' | 'dockerfile' | 'json' | 'shell' | 'text' {
  const base = (filename.split('/').pop() ?? filename).toLowerCase();
  if (base === 'dockerfile' || base.startsWith('dockerfile.') || base.endsWith('.dockerfile')) {
    return 'dockerfile';
  }
  if (base.endsWith('.yml') || base.endsWith('.yaml')) return 'yaml';
  if (base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) return 'env';
  if (base.endsWith('.json') || base.endsWith('.jsonc')) return 'json';
  if (base.endsWith('.sh') || base.endsWith('.bash') || base.endsWith('.zsh')) return 'shell';
  return 'text';
}
