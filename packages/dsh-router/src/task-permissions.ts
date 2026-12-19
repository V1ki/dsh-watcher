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

function splitShellCommands(input: string): { segments: string[][]; nestedScripts: string[] } {
  const segments: string[][] = [];
  const nestedScripts: string[] = [];
  let segment: string[] = [];
  let word = '';
  let started = false;
  let quote = '';
  let skipRedirectTarget = false;

  const pushWord = (): void => {
    if (!started) return;
    if (skipRedirectTarget) {
      skipRedirectTarget = false;
    } else {
      segment.push(word);
    }
    word = '';
    started = false;
  };

  const pushSegment = (): void => {
    pushWord();
    skipRedirectTarget = false;
    if (segment.length > 0) {
      segments.push(segment);
      segment = [];
    }
  };

  for (let i = 0; i < input.length; i += 1) {
    const c = input[i];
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
        const next = input[++i];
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
    if (c === '\\' && i + 1 < input.length) {
      const next = input[++i];
      if (next === '\n' || next === '\r') continue;
      word += next;
      started = true;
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
    if (c === '\n' || c === '\r' || c === ';' || c === '(' || c === ')' || c === '|') {
      if (c === '|' && input[i + 1] === '|') {
        i += 1;
      }
      pushSegment();
      continue;
    }
    if (c === '&') {
      if (input[i + 1] === '&') {
        i += 1;
      }
      pushSegment();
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
      skipRedirectTarget = true;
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
  return { segments, nestedScripts };
}

function commandBaseName(rawCmd: string): string {
  const parts = rawCmd.split('/');
  return parts.at(-1) || '';
}

function isEnvAssignment(word: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
}

function inspectSegmentForMutatingCua(words: string[], nestedScripts: string[]): boolean {
  let idx = 0;
  while (idx < words.length) {
    const raw = words[idx] ?? '';
    if (!raw) {
      idx += 1;
      continue;
    }
    if (SHELL_RESERVED_WORDS.has(raw)) {
      idx += 1;
      continue;
    }
    if (isEnvAssignment(raw)) {
      idx += 1;
      continue;
    }
    const base = commandBaseName(raw);
    const lowerBase = base.toLowerCase();
    if (base === 'env') {
      idx += 1;
      while (idx < words.length) {
        const arg = words[idx] ?? '';
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (arg === '-S' || arg === '--split-string') {
          if (words[idx + 1] !== undefined) {
            nestedScripts.push(words[idx + 1]!);
          }
          idx += 2;
          continue;
        }
        if (arg.startsWith('--split-string=')) {
          nestedScripts.push(arg.slice('--split-string='.length));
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
    if (lowerBase === 'cua') {
      const subcommand = words[idx + 1] ?? '';
      return !READ_ONLY_CUA_SUBCOMMANDS.has(subcommand);
    }
    return false;
  }
  return false;
}

export function hasMutatingCuaCommand(command: unknown, depth = 0): boolean {
  if (typeof command !== 'string' || !command.trim()) {
    return false;
  }
  if (depth >= 8) {
    return /\bcua\b/i.test(command);
  }
  const { segments, nestedScripts } = splitShellCommands(command);
  for (const words of segments) {
    if (inspectSegmentForMutatingCua(words, nestedScripts)) {
      return true;
    }
  }
  for (const script of nestedScripts) {
    if (hasMutatingCuaCommand(script, depth + 1)) {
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
        READ_ONLY_CUA_SUBCOMMANDS.has(cmdArgs[0] ?? '')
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
