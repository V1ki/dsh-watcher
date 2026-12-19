import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

export interface ToolExecutionLike {
  name: string;
  arguments?: Record<string, unknown>;
}

interface ShellToken {
  word?: string;
  op?: string;
}

export const SAFE_COMMANDS = new Set([
  'cd',
  'pwd',
  'ls',
  'head',
  'tail',
  'cat',
  'wc',
  'file',
  'du',
  'stat',
  'test',
  'echo',
  'printf',
  'true',
  'false',
  'command',
  'pgrep',
  'which',
  'uname',
  'sw_vers',
  'date',
  'sleep',
  'grep',
  'rg',
  'find',
  'plutil',
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'branch',
  'rev-parse',
  'ls-files',
  'describe',
  'tag',
]);

const GIT_GLOBAL_VALUE_FLAGS = new Set(['-C', '--git-dir', '--work-tree']);
const GIT_GLOBAL_BOOL_FLAGS = new Set(['--no-pager', '--paginate', '--bare', '--no-optional-locks']);
const GIT_BRANCH_VALUE_FLAGS = new Set([
  '--list',
  '-l',
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
  '--sort',
  '--format',
  '--color',
  '--abbrev',
]);
const GIT_TAG_VALUE_FLAGS = new Set([
  '--list',
  '-l',
  '-n',
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
  '--sort',
  '--format',
  '--color',
]);

function isReadOnlyGitCommand(args: string[]): boolean {
  let idx = 0;
  while (idx < args.length) {
    const token = args[idx] ?? '';
    if (!token.startsWith('-')) break;
    if (GIT_GLOBAL_BOOL_FLAGS.has(token)) {
      idx += 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(token)) {
      if (idx + 1 >= args.length) return false;
      idx += 2;
      continue;
    }
    if (/^--(?:git-dir|work-tree)=/.test(token)) {
      idx += 1;
      continue;
    }
    return false;
  }

  const subcommand = args[idx] ?? '';
  if (!READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) {
    return false;
  }
  const subArgs = args.slice(idx + 1);

  if (subcommand === 'diff' || subcommand === 'log' || subcommand === 'show') {
    if (subArgs.some((x) => x === '--ext-diff' || x === '--output' || x.startsWith('--output='))) {
      return false;
    }
    return true;
  }

  if (subcommand === 'branch') {
    let allowPositional = false;
    for (let i = 0; i < subArgs.length; i += 1) {
      const arg = subArgs[i] ?? '';
      if (arg === '--') {
        if (!allowPositional && i < subArgs.length - 1) return false;
        continue;
      }
      if (arg.startsWith('--')) {
        const flagName = arg.split('=')[0] ?? arg;
        if (
          [
            '--delete',
            '--move',
            '--copy',
            '--force',
            '--set-upstream-to',
            '--unset-upstream',
            '--edit-description',
            '--create-reflog',
            '--track',
            '--no-track',
          ].includes(flagName)
        ) {
          return false;
        }
        if (flagName === '--list') {
          allowPositional = true;
        } else if (GIT_BRANCH_VALUE_FLAGS.has(flagName) && !arg.includes('=')) {
          i += 1;
        }
        continue;
      }
      if (arg.startsWith('-') && arg.length > 1) {
        if (/[dDmMcCfFu]/.test(arg.slice(1))) {
          return false;
        }
        if (arg.includes('l')) {
          allowPositional = true;
        }
        continue;
      }
      if (!allowPositional) {
        return false;
      }
    }
    return true;
  }

  if (subcommand === 'tag') {
    let allowPositional = false;
    for (let i = 0; i < subArgs.length; i += 1) {
      const arg = subArgs[i] ?? '';
      if (arg === '--') {
        if (!allowPositional && i < subArgs.length - 1) return false;
        continue;
      }
      if (arg.startsWith('--')) {
        const flagName = arg.split('=')[0] ?? arg;
        if (
          [
            '--delete',
            '--annotate',
            '--sign',
            '--local-user',
            '--force',
            '--message',
            '--file',
            '--cleanup',
            '--create-reflog',
          ].includes(flagName)
        ) {
          return false;
        }
        if (flagName === '--list') {
          allowPositional = true;
        } else if (GIT_TAG_VALUE_FLAGS.has(flagName) && !arg.includes('=')) {
          i += 1;
        }
        continue;
      }
      if (arg.startsWith('-') && arg.length > 1) {
        if (/[dDmMsufFa]/.test(arg.slice(1))) {
          return false;
        }
        if (arg.includes('l')) {
          allowPositional = true;
        }
        continue;
      }
      if (!allowPositional) {
        return false;
      }
    }
    return true;
  }

  return true;
}

export function isEscalatedSandboxRequest(args?: Record<string, unknown>): boolean {
  const raw = args?.sandbox_permissions;
  return typeof raw === 'string' && raw.trim().length > 0;
}

const READ_ONLY_CUA_SUBCOMMANDS = new Set([
  '--help',
  'ping',
  'permissions',
  'apps',
  'windows',
  'state',
]);

const SHELL_RUNNERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash']);
const SHELL_RESERVED_WORDS = new Set(['!', '{', '}', 'then', 'do', 'else', 'elif', 'if', 'while', 'until']);
const ENV_VALUE_FLAGS = new Set(['-u', '--unset', '-C', '--chdir', '-a', '--argv0']);
const SUDO_VALUE_FLAGS = new Set(['-u', '-g', '-C', '-D', '-R', '-T', '-h', '-p', '-r', '-t', '-U']);
const XARGS_VALUE_FLAGS = new Set(['-a', '-d', '-E', '-I', '-J', '-L', '-l', '-n', '-P', '-R', '-s']);
const TIMEOUT_VALUE_FLAGS = new Set(['-k', '-s', '--kill-after', '--signal']);
const STDBUF_VALUE_FLAGS = new Set(['-i', '-o', '-e']);

function readBalancedSubshell(input: string, openParenIdx: number): { body: string; nextIndex: number } {
  let depth = 1;
  let quote = '';
  let body = '';
  for (let i = openParenIdx + 1; i < input.length; i += 1) {
    const c = input[i];
    if (quote === "'") {
      body += c;
      if (c === "'") quote = '';
      continue;
    }
    if (quote === '"') {
      body += c;
      if (c === '\\' && i + 1 < input.length) {
        body += input[++i];
      } else if (c === '"') {
        quote = '';
      }
      continue;
    }
    if (c === '\\' && i + 1 < input.length) {
      body += c + input[++i];
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      body += c;
      continue;
    }
    if (c === '(') {
      depth += 1;
      body += c;
      continue;
    }
    if (c === ')') {
      depth -= 1;
      if (depth === 0) {
        return { body, nextIndex: i };
      }
      body += c;
      continue;
    }
    body += c;
  }
  return { body, nextIndex: input.length - 1 };
}

function readBacktickSubshell(input: string, openIdx: number): { body: string; nextIndex: number } {
  let body = '';
  for (let i = openIdx + 1; i < input.length; i += 1) {
    const c = input[i];
    if (c === '\\' && i + 1 < input.length) {
      const next = input[i + 1];
      if (next === '`' || next === '\\' || next === '$') {
        body += next;
      } else {
        body += c + next;
      }
      i += 1;
      continue;
    }
    if (c === '`') {
      return { body, nextIndex: i };
    }
    body += c;
  }
  return { body, nextIndex: input.length - 1 };
}

function decodeAnsiCEscape(input: string, slashIdx: number): { value: string; nextIndex: number } {
  const next = input[slashIdx + 1];
  if (next === undefined) return { value: '\\', nextIndex: slashIdx };
  if (next === 'n') return { value: '\n', nextIndex: slashIdx + 1 };
  if (next === 'r') return { value: '\r', nextIndex: slashIdx + 1 };
  if (next === 't') return { value: '\t', nextIndex: slashIdx + 1 };
  if (next === 'b') return { value: '\b', nextIndex: slashIdx + 1 };
  if (next === 'f') return { value: '\f', nextIndex: slashIdx + 1 };
  if (next === 'v') return { value: '\v', nextIndex: slashIdx + 1 };
  if (next === 'a') return { value: '\x07', nextIndex: slashIdx + 1 };
  if (next === 'e' || next === 'E') return { value: '\x1b', nextIndex: slashIdx + 1 };
  if (next === '\\' || next === "'" || next === '"' || next === '?') {
    return { value: next, nextIndex: slashIdx + 1 };
  }
  if (next === 'x') {
    const hex = input.slice(slashIdx + 2, slashIdx + 4).match(/^[0-9a-fA-F]{1,2}/)?.[0];
    if (hex) {
      return { value: String.fromCharCode(parseInt(hex, 16)), nextIndex: slashIdx + 1 + hex.length };
    }
  }
  if (next === 'u' || next === 'U') {
    const maxLen = next === 'u' ? 4 : 8;
    const hex = input.slice(slashIdx + 2, slashIdx + 2 + maxLen).match(/^[0-9a-fA-F]+/)?.[0];
    if (hex) {
      const codePoint = parseInt(hex, 16);
      if (Number.isFinite(codePoint) && codePoint <= 0x10ffff) {
        return { value: String.fromCodePoint(codePoint), nextIndex: slashIdx + 1 + hex.length };
      }
    }
  }
  if (/[0-7]/.test(next)) {
    const oct = input.slice(slashIdx + 1, slashIdx + 4).match(/^[0-7]{1,3}/)?.[0];
    if (oct) {
      return { value: String.fromCharCode(parseInt(oct, 8) & 0xff), nextIndex: slashIdx + oct.length };
    }
  }
  return { value: '\\' + next, nextIndex: slashIdx + 1 };
}

function readHeredocDelimiter(
  input: string,
  startIdx: number,
): { delimiter: string; isQuoted: boolean; nextIndex: number } {
  let idx = startIdx;
  while (idx < input.length && (input[idx] === ' ' || input[idx] === '\t')) {
    idx += 1;
  }
  let delimiter = '';
  let isQuoted = false;
  let quote = '';
  for (; idx < input.length; idx += 1) {
    const c = input[idx]!;
    if (quote) {
      if (c === quote) {
        quote = '';
      } else if (quote === '"' && c === '\\' && idx + 1 < input.length) {
        delimiter += input[++idx]!;
      } else {
        delimiter += c;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      isQuoted = true;
      quote = c;
      continue;
    }
    if (c === '\\' && idx + 1 < input.length) {
      isQuoted = true;
      delimiter += input[++idx]!;
      continue;
    }
    if (/[\s;&|<>()]/.test(c)) {
      break;
    }
    delimiter += c;
  }
  return { delimiter, isQuoted, nextIndex: idx - 1 };
}

function extractCommandSubstitutions(input: string): string[] {
  const nested: string[] = [];
  for (let i = 0; i < input.length; i += 1) {
    const c = input[i]!;
    if (c === '\\' && i + 1 < input.length) {
      i += 1;
      continue;
    }
    if (c === '$' && input[i + 1] === '(') {
      const sub = readBalancedSubshell(input, i + 1);
      nested.push(sub.body);
      i = sub.nextIndex;
      continue;
    }
    if (c === '`') {
      const sub = readBacktickSubshell(input, i);
      nested.push(sub.body);
      i = sub.nextIndex;
    }
  }
  return nested;
}

interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
  isQuoted: boolean;
  segmentRef: string[];
  body?: string;
}

interface PendingHereString {
  segmentRef: string[];
  text: string;
}

function splitShellCommands(input: string): {
  segments: string[][];
  nestedScripts: string[];
  heredocs: PendingHeredoc[];
  hereStrings: PendingHereString[];
} {
  const segments: string[][] = [];
  const nestedScripts: string[] = [];
  const heredocs: PendingHeredoc[] = [];
  const hereStrings: PendingHereString[] = [];
  const pendingHeredocs: PendingHeredoc[] = [];
  let segment: string[] = [];
  let word = '';
  let started = false;
  let quote: '' | "'" | '"' | "$'" = '';
  let redirectTargetMode: 'none' | 'drop' | 'herestring' = 'none';

  const pushWord = (): void => {
    if (!started) return;
    if (redirectTargetMode === 'drop') {
      redirectTargetMode = 'none';
    } else if (redirectTargetMode === 'herestring') {
      redirectTargetMode = 'none';
      hereStrings.push({ segmentRef: segment, text: word });
    } else {
      segment.push(word);
    }
    word = '';
    started = false;
  };

  const pushSegment = (): void => {
    pushWord();
    redirectTargetMode = 'none';
    if (segment.length > 0) {
      segments.push(segment);
      segment = [];
    }
  };

  const consumePendingHeredocs = (afterNewlineIdx: number): number => {
    let cursor = afterNewlineIdx;
    while (pendingHeredocs.length > 0) {
      const hd = pendingHeredocs.shift()!;
      const bodyLines: string[] = [];
      while (cursor < input.length) {
        let lineEnd = cursor;
        while (lineEnd < input.length && input[lineEnd] !== '\n' && input[lineEnd] !== '\r') {
          lineEnd += 1;
        }
        const rawLine = input.slice(cursor, lineEnd);
        const cmpLine = hd.stripTabs ? rawLine.replace(/^\t+/, '') : rawLine;
        cursor = lineEnd;
        if (input[cursor] === '\r' && input[cursor + 1] === '\n') {
          cursor += 2;
        } else if (input[cursor] === '\n' || input[cursor] === '\r') {
          cursor += 1;
        }
        if (hd.delimiter && cmpLine === hd.delimiter) {
          break;
        }
        bodyLines.push(rawLine);
      }
      hd.body = bodyLines.join('\n');
      heredocs.push(hd);
      if (!hd.isQuoted) {
        nestedScripts.push(...extractCommandSubstitutions(hd.body));
      }
    }
    return cursor - 1;
  };

  for (let i = 0; i < input.length; i += 1) {
    const c = input[i]!;
    if (quote === "$'") {
      if (c === '\\' && i + 1 < input.length) {
        const decoded = decodeAnsiCEscape(input, i);
        word += decoded.value;
        i = decoded.nextIndex;
      } else if (c === "'") {
        quote = '';
      } else {
        word += c;
      }
      continue;
    }
    if (quote === "'") {
      if (c === "'") {
        quote = '';
      } else {
        word += c;
      }
      continue;
    }
    if (quote === '"') {
      if (c === '\\' && i + 1 < input.length) {
        const next = input[++i]!;
        if (next === '\n') continue;
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          word += next;
        } else {
          word += '\\' + next;
        }
        continue;
      }
      if (c === '$' && input[i + 1] === '(') {
        const sub = readBalancedSubshell(input, i + 1);
        nestedScripts.push(sub.body);
        i = sub.nextIndex;
        continue;
      }
      if (c === '`') {
        const sub = readBacktickSubshell(input, i);
        nestedScripts.push(sub.body);
        i = sub.nextIndex;
        continue;
      }
      if (c === '"') {
        quote = '';
      } else {
        word += c;
      }
      continue;
    }
    if (!started && c === '#') {
      while (i < input.length && input[i] !== '\n' && input[i] !== '\r') {
        i += 1;
      }
      i -= 1;
      continue;
    }
    if (c === '\\' && i + 1 < input.length) {
      const next = input[++i]!;
      if (next === '\n' || next === '\r') continue;
      word += next;
      started = true;
      continue;
    }
    if (c === '$' && input[i + 1] === "'") {
      quote = "$'";
      started = true;
      i += 1;
      continue;
    }
    if (c === '$' && input[i + 1] === '"') {
      quote = '"';
      started = true;
      i += 1;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      started = true;
      continue;
    }
    if (c === '$' && input[i + 1] === '(') {
      const sub = readBalancedSubshell(input, i + 1);
      nestedScripts.push(sub.body);
      i = sub.nextIndex;
      continue;
    }
    if (c === '`') {
      const sub = readBacktickSubshell(input, i);
      nestedScripts.push(sub.body);
      i = sub.nextIndex;
      continue;
    }
    if (c === '\n' || c === '\r') {
      if (c === '\r' && input[i + 1] === '\n') {
        i += 1;
      }
      pushSegment();
      if (pendingHeredocs.length > 0) {
        i = consumePendingHeredocs(i + 1);
      }
      continue;
    }
    if (c === ';' || c === '(' || c === ')' || c === '|') {
      if (c === '|' && input[i + 1] === '|') {
        i += 1;
      }
      pushSegment();
      continue;
    }
    if (c === '&') {
      if (input[i + 1] === '>') {
        pushWord();
        i += input[i + 2] === '>' ? 2 : 1;
        redirectTargetMode = 'drop';
        continue;
      }
      if (input[i + 1] === '&') {
        i += 1;
      }
      pushSegment();
      continue;
    }
    if (c === '<' && input[i + 1] === '<') {
      if (started && /^\d+$/.test(word)) {
        word = '';
        started = false;
      } else {
        pushWord();
      }
      if (input[i + 2] === '<') {
        i += 2;
        redirectTargetMode = 'herestring';
        continue;
      }
      const stripTabs = input[i + 2] === '-';
      i += stripTabs ? 2 : 1;
      const hd = readHeredocDelimiter(input, i + 1);
      pendingHeredocs.push({
        delimiter: hd.delimiter,
        stripTabs,
        isQuoted: hd.isQuoted,
        segmentRef: segment,
      });
      i = hd.nextIndex;
      continue;
    }
    if (c === '>' || c === '<') {
      if (started && /^\d+$/.test(word)) {
        word = '';
        started = false;
      } else {
        pushWord();
      }
      if (input[i + 1] === c || (c === '>' && input[i + 1] === '&') || (c === '<' && input[i + 1] === '&')) {
        i += 1;
      }
      redirectTargetMode = 'drop';
      continue;
    }
    if (/\s/.test(c)) {
      pushWord();
      continue;
    }
    word += c;
    started = true;
  }

  pushSegment();
  return { segments, nestedScripts, heredocs, hereStrings };
}

function commandBaseName(rawCmd: string): string {
  const parts = rawCmd.split('/');
  return parts.at(-1) || '';
}

function isEnvAssignment(word: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
}

function expandSimpleVars(word: string, vars: ReadonlyMap<string, string>): string {
  if (!word.includes('$') || vars.size === 0) return word;
  return word.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, braced, bare) => {
    const key = String(braced ?? bare ?? '');
    return vars.has(key) ? vars.get(key)! : match;
  });
}

function isReadOnlyCuaArgs(args: string[]): boolean {
  const subcommand = args[0] ?? '';
  if (!READ_ONLY_CUA_SUBCOMMANDS.has(subcommand)) {
    return false;
  }
  return !args.slice(1).some((arg) => arg === '--activate' || arg.startsWith('--activate='));
}

function resolveSegmentCommandBase(words: string[], vars: ReadonlyMap<string, string>): string {
  let idx = 0;
  while (idx < words.length) {
    const raw = expandSimpleVars(words[idx] ?? '', vars);
    if (!raw || SHELL_RESERVED_WORDS.has(raw) || isEnvAssignment(raw)) {
      idx += 1;
      continue;
    }
    const base = commandBaseName(raw);
    const valueFlags =
      base === 'env'
        ? ENV_VALUE_FLAGS
        : base === 'sudo'
          ? SUDO_VALUE_FLAGS
          : base === 'timeout'
            ? TIMEOUT_VALUE_FLAGS
            : base === 'stdbuf'
              ? STDBUF_VALUE_FLAGS
              : base === 'exec'
                ? new Set(['-a'])
                : base === 'nice'
                  ? new Set(['-n', '--adjustment'])
                  : base === 'caffeinate'
                    ? new Set(['-t', '-w'])
                    : null;
    if (
      valueFlags ||
      base === 'command' ||
      base === 'nohup' ||
      base === 'builtin' ||
      base === 'setsid' ||
      base === 'time'
    ) {
      idx += 1;
      while (idx < words.length) {
        const arg = expandSimpleVars(words[idx] ?? '', vars);
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (valueFlags?.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-') || (base === 'env' || base === 'sudo' ? isEnvAssignment(arg) : false)) {
          idx += 1;
          continue;
        }
        break;
      }
      if (base === 'timeout' && idx < words.length) {
        idx += 1;
      }
      continue;
    }
    return base.toLowerCase();
  }
  return '';
}

function inspectSegmentForMutatingCua(
  words: string[],
  nestedScripts: string[],
  outerVars: Map<string, string>,
): boolean {
  const vars = new Map(outerVars);
  let idx = 0;
  let sawNonAssignment = false;
  while (idx < words.length) {
    const rawToken = words[idx] ?? '';
    if (!rawToken) {
      idx += 1;
      continue;
    }
    if (SHELL_RESERVED_WORDS.has(rawToken)) {
      idx += 1;
      continue;
    }
    if (isEnvAssignment(rawToken)) {
      const eqIdx = rawToken.indexOf('=');
      const varName = rawToken.slice(0, eqIdx);
      const varValue = expandSimpleVars(rawToken.slice(eqIdx + 1), vars);
      vars.set(varName, varValue);
      idx += 1;
      continue;
    }
    sawNonAssignment = true;
    const raw = expandSimpleVars(rawToken, vars);
    const base = commandBaseName(raw);
    const lowerBase = base.toLowerCase();
    if (base === 'env') {
      idx += 1;
      while (idx < words.length) {
        const arg = expandSimpleVars(words[idx] ?? '', vars);
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (arg === '-S' || arg === '--split-string') {
          if (words[idx + 1] !== undefined) {
            nestedScripts.push(expandSimpleVars(words[idx + 1]!, vars));
          }
          idx += 2;
          continue;
        }
        if (arg.startsWith('--split-string=')) {
          nestedScripts.push(expandSimpleVars(arg.slice('--split-string='.length), vars));
          idx += 1;
          continue;
        }
        if (/^-[^-]*S/.test(arg)) {
          const attached = arg.slice(arg.indexOf('S') + 1);
          if (attached) {
            nestedScripts.push(attached);
          } else if (words[idx + 1] !== undefined) {
            nestedScripts.push(expandSimpleVars(words[idx + 1]!, vars));
            idx += 1;
          }
          idx += 1;
          continue;
        }
        if (ENV_VALUE_FLAGS.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          idx += 1;
          continue;
        }
        if (isEnvAssignment(arg)) {
          const eqIdx = arg.indexOf('=');
          vars.set(arg.slice(0, eqIdx), arg.slice(eqIdx + 1));
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === 'command') {
      idx += 1;
      let lookupOnly = false;
      while (idx < words.length) {
        const arg = words[idx] ?? '';
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (arg === '-v' || arg === '-V') {
          lookupOnly = true;
          idx += 1;
          continue;
        }
        if (arg === '-p') {
          idx += 1;
          continue;
        }
        break;
      }
      if (lookupOnly) return false;
      continue;
    }
    if (base === 'exec') {
      idx += 1;
      while (idx < words.length) {
        const arg = words[idx] ?? '';
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (arg === '-a') {
          idx += 2;
          continue;
        }
        if (arg === '-c' || arg === '-l') {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === 'nohup' || base === 'builtin' || base === 'setsid') {
      idx += 1;
      if (words[idx] === '--') idx += 1;
      continue;
    }
    if (base === 'time') {
      idx += 1;
      while (idx < words.length && (words[idx] === '-p' || words[idx] === '-l' || words[idx] === '--')) {
        const arg = words[idx];
        idx += 1;
        if (arg === '--') break;
      }
      continue;
    }
    if (base === 'nice') {
      idx += 1;
      while (idx < words.length) {
        const arg = words[idx] ?? '';
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (arg === '-n' || arg === '--adjustment') {
          idx += 2;
          continue;
        }
        if (arg.startsWith('--adjustment=') || /^-\d+$/.test(arg)) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === 'timeout') {
      idx += 1;
      while (idx < words.length) {
        const arg = words[idx] ?? '';
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (TIMEOUT_VALUE_FLAGS.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          idx += 1;
          continue;
        }
        break;
      }
      if (idx < words.length) {
        idx += 1;
      }
      continue;
    }
    if (base === 'stdbuf') {
      idx += 1;
      while (idx < words.length) {
        const arg = words[idx] ?? '';
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (STDBUF_VALUE_FLAGS.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === 'caffeinate') {
      idx += 1;
      while (idx < words.length) {
        const arg = words[idx] ?? '';
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (arg === '-t' || arg === '-w') {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === 'sudo') {
      idx += 1;
      while (idx < words.length) {
        const arg = words[idx] ?? '';
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (SUDO_VALUE_FLAGS.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-') || isEnvAssignment(arg)) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === 'xargs') {
      idx += 1;
      while (idx < words.length) {
        const arg = words[idx] ?? '';
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (XARGS_VALUE_FLAGS.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === 'eval') {
      const rest = words.slice(idx + 1).join(' ');
      if (rest.trim()) {
        nestedScripts.push(rest);
      }
      return false;
    }
    if (SHELL_RUNNERS.has(lowerBase)) {
      for (let i = idx + 1; i < words.length; i += 1) {
        const arg = words[i] ?? '';
        if (arg === '--') break;
        if (arg === '-c' || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) {
          if (words[i + 1] !== undefined) {
            nestedScripts.push(words[i + 1]!);
          }
          break;
        }
        if (!arg.startsWith('-')) break;
      }
      return false;
    }
    if (lowerBase === 'find') {
      for (let i = idx + 1; i < words.length; i += 1) {
        const arg = words[i] ?? '';
        if (arg === '-exec' || arg === '-execdir' || arg === '-ok' || arg === '-okdir') {
          const execWords: string[] = [];
          let j = i + 1;
          while (j < words.length && words[j] !== ';' && words[j] !== '+') {
            execWords.push(words[j]!);
            j += 1;
          }
          if (execWords.length > 0 && inspectSegmentForMutatingCua(execWords, nestedScripts, vars)) {
            return true;
          }
          i = j;
        }
      }
      return false;
    }
    if (lowerBase === 'cua') {
      const expandedArgs = words.slice(idx + 1).map((arg) => expandSimpleVars(arg, vars));
      return !isReadOnlyCuaArgs(expandedArgs);
    }
    return false;
  }
  if (!sawNonAssignment) {
    for (const [key, value] of vars.entries()) {
      outerVars.set(key, value);
    }
  }
  return false;
}

export function hasMutatingCuaCommand(command: unknown, depth = 0, initialVars?: ReadonlyMap<string, string>): boolean {
  if (typeof command !== 'string' || !command.trim()) {
    return false;
  }
  if (depth >= 8) {
    return /\bcua\b/i.test(command);
  }
  const { segments, nestedScripts, heredocs, hereStrings } = splitShellCommands(command);
  const vars = new Map<string, string>(initialVars);
  for (const words of segments) {
    if (inspectSegmentForMutatingCua(words, nestedScripts, vars)) {
      return true;
    }
  }
  for (const hd of heredocs) {
    if (hd.body && SHELL_RUNNERS.has(resolveSegmentCommandBase(hd.segmentRef, vars))) {
      nestedScripts.push(hd.body);
    }
  }
  for (const hs of hereStrings) {
    if (SHELL_RUNNERS.has(resolveSegmentCommandBase(hs.segmentRef, vars))) {
      nestedScripts.push(hs.text);
    }
  }
  for (const script of nestedScripts) {
    if (hasMutatingCuaCommand(script, depth + 1, vars)) {
      return true;
    }
  }
  return false;
}

export function needsOperationConfirmation(exec: ToolExecutionLike): boolean {
  const command = typeof exec.arguments?.command === 'string' ? exec.arguments.command : '';
  return (
    exec.name === 'bash' &&
    (hasMutatingCuaCommand(command) ||
      /(?:^|[\s;|&/])(rm|rmdir|unlink|trash|sudo|osascript|kill|killall|pkill|launchctl|pmset|diskutil|networksetup|chmod|chown|installer|softwareupdate)(?:\s|$)|\b(?:install|uninstall|upgrade)\b|\bdefaults\s+(?:write|delete)\b|\bgit\s+(?:push|reset\s+--hard|clean)\b/i.test(
        command,
      ))
  );
}

export function isReadOnlyBash(
  command: unknown,
  args?: Record<string, unknown>,
): boolean {
  if (typeof command !== 'string' || !command.trim()) {
    return false;
  }
  if (
    /[\n\r`$\\]/.test(command) ||
    isEscalatedSandboxRequest(args) ||
    needsOperationConfirmation({ name: 'bash', arguments: { command } })
  ) {
    return false;
  }

  const tokens: ShellToken[] = [];
  let word = '';
  let quote = '';
  let started = false;
  const push = (): void => {
    if (started) {
      tokens.push({ word });
    }
    word = '';
    started = false;
  };

  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
    if (quote) {
      if (c === quote) {
        quote = '';
      } else {
        word += c;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      started = true;
      continue;
    }
    if (/\s/.test(c)) {
      push();
      continue;
    }
    if (';&|<>'.includes(c)) {
      push();
      let op = c;
      if (command[i + 1] === c || (c === '>' && command[i + 1] === '&')) {
        op += command[++i];
      }
      tokens.push({ op });
      continue;
    }
    word += c;
    started = true;
  }

  if (quote) {
    return false;
  }
  push();

  const parts: string[][] = [];
  let segment: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.op) {
      if ([';', '&&', '||', '|'].includes(t.op)) {
        if (segment.length === 0) {
          return false;
        }
        parts.push(segment);
        segment = [];
        continue;
      }
      if (
        (t.op === '>' && tokens[i + 1]?.word === '/dev/null') ||
        (t.op === '>&' && tokens[i + 1]?.word === '1')
      ) {
        if (/^\d+$/.test(segment.at(-1) || '')) {
          segment.pop();
        }
        i += 1;
        continue;
      }
      return false;
    }
    if (t.word !== undefined) {
      segment.push(t.word);
    }
  }

  if (segment.length > 0) {
    parts.push(segment);
  } else {
    return false;
  }

  return parts.every((words) => {
    const rawCmd = words[0] ?? '';
    const cmdName = rawCmd.split('/').at(-1) || '';
    const cmdArgs = words.slice(1);
    if (cmdName === 'cua') {
      return (
        /^(?:~|\/Users\/[^/]+)?\/Applications\/SwiftCUA\.app\/Contents\/MacOS\/cua$/.test(rawCmd) &&
        isReadOnlyCuaArgs(cmdArgs)
      );
    }
    if (rawCmd.includes('/') && !/^\/(?:usr\/)?bin\/[^/]+$/.test(rawCmd)) {
      return false;
    }
    if (cmdName === 'git') {
      return isReadOnlyGitCommand(cmdArgs);
    }
    if (!SAFE_COMMANDS.has(cmdName)) {
      return false;
    }
    if (
      cmdName === 'find' &&
      cmdArgs.some((x) => /^-(?:delete|exec|execdir|ok|okdir|fprint|fprintf|fls)/.test(x))
    ) {
      return false;
    }
    if (cmdName === 'rg' && cmdArgs.some((x) => /^--(?:pre|hostname-bin)/.test(x))) {
      return false;
    }
    if (
      cmdName === 'plutil' &&
      cmdArgs.some((x) => !['-p', '-lint', '--'].includes(x) && x.startsWith('-'))
    ) {
      return false;
    }
    if (cmdName === 'command') {
      return cmdArgs[0] === '-v' || cmdArgs[0] === '-V';
    }
    return true;
  });
}

export function taskReusable(exec: ToolExecutionLike): boolean {
  if (['job_output', 'web_search', 'web_fetch', 'wxarc_sticker_search'].includes(exec.name)) {
    return true;
  }
  if (exec.name === 'wxarc_sticker_library') {
    return (
      !exec.arguments?.action ||
      ['list', 'search', 'stats'].includes(String(exec.arguments.action))
    );
  }
  if (exec.name !== 'bash') {
    return false;
  }
  return isReadOnlyBash(exec.arguments?.command, exec.arguments);
}

export function withinWorkspace(root: string, value: unknown): boolean {
  if (typeof value !== 'string' || !value.trim()) {
    return false;
  }
  const target = resolve(root, value);
  const rel = relative(root, target);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    return false;
  }
  let ancestor = target;
  while (!existsSync(ancestor) && ancestor !== dirname(ancestor)) {
    ancestor = dirname(ancestor);
  }
  try {
    const actual = realpathSync(ancestor);
    const resolvedRoot = existsSync(root) ? realpathSync(root) : resolve(root);
    const r = relative(resolvedRoot, actual);
    return !r.startsWith('..') && !isAbsolute(r);
  } catch {
    return false;
  }
}
