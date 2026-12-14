import * as vscode from 'vscode';
import * as fsp from 'node:fs/promises';
import * as nodePath from 'node:path';

const P = require('./vendor/protocol');
const { resolveInside, toWorkspacePath, PathError } = require('./vendor/paths');

export type ToolDeps = {
  root: vscode.Uri;
  rootPath: string;
  confirm: (tool: string, summary: string) => Promise<boolean>;
  log: vscode.OutputChannel;
};

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'out',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  '.cache',
  '.turbo',
  'coverage',
]);

const TEXT_EXT = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.md', '.mdx', '.txt', '.html', '.htm',
  '.css', '.scss', '.sass', '.less', '.yml', '.yaml', '.toml', '.ini', '.env', '.sh', '.bash',
  '.ps1', '.py', '.rb', '.go', '.rs', '.java', '.kt', '.c', '.h', '.cpp', '.hpp', '.cs', '.php',
  '.sql', '.graphql', '.gql', '.xml', '.svg', '.vue', '.svelte', '.astro', '.lock', '.gitignore',
]);

class ToolError extends Error {
  constructor(message: string, public code = 'invalid_args') {
    super(message);
    this.name = 'ToolError';
  }
}

export class ToolRunner {
  constructor(private readonly deps: ToolDeps) {}

  async run(tool: string, args: Record<string, unknown>) {
    const started = Date.now();
    try {
      if (!P.isToolName(tool)) throw new ToolError(`unknown tool "${tool}"`, 'unknown_tool');

      const valid = P.validateArgs(tool, args);
      if (valid.error) throw new ToolError(valid.error, 'invalid_args');
      const safeArgs = valid.args as any;

      if (P.isMutating(tool)) {
        const allowed = await this.deps.confirm(tool, P.describeCall(tool, safeArgs));
        if (!allowed) {
          return this.finish(tool, P.fail('denied', 'the user denied this operation'), started);
        }
      }

      let data: unknown;
      switch (tool) {
        case 'read_file':
          data = await this.readFile(safeArgs);
          break;
        case 'list_directory':
          data = await this.listDirectory(safeArgs);
          break;
        case 'search_files':
          data = await this.searchFiles(safeArgs);
          break;
        case 'get_file_info':
          data = await this.fileInfo(safeArgs);
          break;
        case 'write_file':
          data = await this.writeFile(safeArgs);
          break;
        case 'edit_file':
          data = await this.editFile(safeArgs);
          break;
        case 'delete_file':
          data = await this.deleteFile(safeArgs);
          break;
        default:
          throw new ToolError(`tool "${tool}" is not implemented`, 'unknown_tool');
      }
      return this.finish(tool, P.ok(data), started);
    } catch (err) {
      const e = err as Error;
      const code =
        err instanceof ToolError
          ? err.code
          : err instanceof PathError
            ? (err as InstanceType<typeof PathError>).code
            : 'bad_request';
      this.deps.log.appendLine(`[tool] ${tool} failed (${code}): ${e.message}`);
      return this.finish(tool, P.fail(code, e.message), started);
    }
  }

  private finish(tool: string, envelope: unknown, started: number) {
    return { ...(envelope as object), meta: { ...((envelope as any).meta || {}), durationMs: Date.now() - started } };
  }

  private abs(input: string, allowMissing = false): { abs: string; rel: string } {
    const abs = resolveInside(this.deps.rootPath, input, { allowMissing }) as string;
    return { abs, rel: toWorkspacePath(this.deps.rootPath, abs) };
  }

  /* ── read_file ─────────────────────────────────────────────── */

  private async readFile(args: { path: string; maxBytes?: number; range?: string }) {
    const { abs, rel } = this.abs(args.path);
    const stat = await fsp.stat(abs);
    if (stat.isDirectory()) throw new ToolError(`${rel} is a directory — use list_directory`, 'invalid_args');

    const buffer = await fsp.readFile(abs);
    const truncated = buffer.length > (args.maxBytes || P.LIMITS.maxReadBytes);
    const slice = truncated ? buffer.subarray(0, args.maxBytes || P.LIMITS.maxReadBytes) : buffer;
    const binary = slice.includes(0);

    if (binary) {
      return { path: rel, binary: true, bytes: stat.size, content: null, note: 'binary file, content not returned' };
    }

    let content = slice.toString('utf8');
    let lineRange: { start: number; end: number } | null = null;
    if (args.range) {
      const [start, end] = args.range.split('-').map((n) => Number(n));
      const lines = content.split(/\r?\n/);
      content = lines.slice(Math.max(0, start - 1), Math.min(lines.length, end)).join('\n');
      lineRange = { start, end: Math.min(end, lines.length) };
    }

    return {
      path: rel,
      bytes: stat.size,
      truncated,
      binary: false,
      encoding: 'utf8',
      range: lineRange,
      content,
    };
  }

  /* ── list_directory ────────────────────────────────────────── */

  private async listDirectory(args: { path: string; depth: number; includeHidden: boolean }) {
    const { abs, rel } = this.abs(args.path);
    const stat = await fsp.stat(abs);
    if (!stat.isDirectory()) throw new ToolError(`${rel} is not a directory`, 'invalid_args');

    const entries: Array<Record<string, unknown>> = [];
    const walk = async (dir: string, depth: number) => {
      if (depth > args.depth || entries.length > 2000) return;
      let items: import('node:fs').Dirent[];
      try {
        items = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      items.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      for (const item of items) {
        if (!args.includeHidden && item.name.startsWith('.')) continue;
        const full = nodePath.join(dir, item.name);
        const isDir = item.isDirectory();
        const entry: Record<string, unknown> = {
          name: item.name,
          path: toWorkspacePath(this.deps.rootPath, full) + (isDir ? '/' : ''),
          type: isDir ? 'dir' : 'file',
        };
        if (!isDir) {
          try {
            entry.size = (await fsp.stat(full)).size;
          } catch {
            /* dangling link */
          }
        }
        entries.push(entry);
        if (isDir && depth < args.depth) await walk(full, depth + 1);
      }
    };

    await walk(abs, 1);
    return { path: rel, depth: args.depth, count: entries.length, entries };
  }

  /* ── search_files ──────────────────────────────────────────── */

  private async searchFiles(args: {
    query: string;
    path: string;
    mode: 'name' | 'content';
    caseSensitive: boolean;
    maxResults: number;
    glob?: string;
  }) {
    const { abs, rel } = this.abs(args.path);
    const matcher = buildMatcher(args.query, args.caseSensitive);
    const globRe = args.glob ? globToRegExp(args.glob) : null;
    const results: Array<Record<string, unknown>> = [];
    let scanned = 0;
    let truncated = false;

    const walk = async (dir: string) => {
      if (results.length >= args.maxResults || truncated) return;
      let items: import('node:fs').Dirent[];
      try {
        items = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const item of items) {
        if (results.length >= args.maxResults) return;
        if (IGNORED_DIRS.has(item.name) || item.name.startsWith('.')) continue;
        const full = nodePath.join(dir, item.name);

        if (item.isDirectory()) {
          await walk(full);
          continue;
        }
        if (!item.isFile()) continue;
        if (globRe && !globRe.test(item.name)) continue;

        scanned += 1;
        if (scanned > 20000) {
          truncated = true;
          return;
        }

        const relPath = toWorkspacePath(this.deps.rootPath, full);

        if (args.mode === 'name') {
          if (matcher(item.name) || matcher(relPath)) {
            results.push({ path: relPath, type: 'file' });
          }
          continue;
        }

        if (!isProbablyText(full)) continue;
        let text: string;
        try {
          const stat = await fsp.stat(full);
          if (stat.size > 2 * 1024 * 1024) continue;
          text = await fsp.readFile(full, 'utf8');
        } catch {
          continue;
        }
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length && results.length < args.maxResults; i += 1) {
          if (matcher(lines[i])) {
            results.push({ path: relPath, line: i + 1, text: lines[i].slice(0, 400) });
          }
        }
      }
    };

    await walk(abs);
    return { path: rel, mode: args.mode, query: args.query, count: results.length, truncated, results };
  }

  /* ── get_file_info ─────────────────────────────────────────── */

  private async fileInfo(args: { path: string }) {
    const { abs, rel } = this.abs(args.path);
    const stat = await fsp.stat(abs);
    return {
      path: rel,
      name: nodePath.basename(abs),
      type: stat.isDirectory() ? 'dir' : 'file',
      size: stat.size,
      modified: new Date(stat.mtimeMs).toISOString(),
      created: new Date(stat.birthtimeMs || stat.ctimeMs).toISOString(),
      mode: stat.mode.toString(8).slice(-3),
      ext: nodePath.extname(abs) || null,
    };
  }

  /* ── write_file ────────────────────────────────────────────── */

  private async writeFile(args: { path: string; content: string; createDirs: boolean; overwrite: boolean }) {
    const { abs, rel } = this.abs(args.path, true);
    const existed = await pathExists(abs);

    if (existed && !args.overwrite) throw new ToolError(`${rel} already exists and overwrite is false`, 'invalid_args');
    if (existed) {
      const stat = await fsp.stat(abs);
      if (stat.isDirectory()) throw new ToolError(`${rel} is a directory`, 'invalid_args');
    } else if (args.createDirs) {
      await fsp.mkdir(nodePath.dirname(abs), { recursive: true });
    }

    await fsp.writeFile(abs, args.content, 'utf8');
    return {
      path: rel,
      created: !existed,
      bytes: Buffer.byteLength(args.content, 'utf8'),
      lines: args.content.split(/\r?\n/).length,
    };
  }

  /* ── edit_file ─────────────────────────────────────────────── */

  private async editFile(args: { path: string; find: string; replace: string; replaceAll: boolean }) {
    const { abs, rel } = this.abs(args.path);
    const original = await fsp.readFile(abs, 'utf8');
    const occurrences = countOccurrences(original, args.find);

    if (occurrences === 0) {
      throw new ToolError(`"find" does not appear in ${rel}. Read the file again and supply the exact current text.`, 'not_found');
    }
    if (occurrences > 1 && !args.replaceAll) {
      throw new ToolError(
        `"find" appears ${occurrences} times in ${rel} — add more context or set replaceAll: true`,
        'invalid_args',
      );
    }

    const next = args.replaceAll
      ? original.split(args.find).join(args.replace)
      : original.replace(args.find, args.replace);

    if (next === original) throw new ToolError('edit produced no change', 'invalid_args');

    await fsp.writeFile(abs, next, 'utf8');
    return {
      path: rel,
      replaced: args.replaceAll ? occurrences : 1,
      bytesBefore: Buffer.byteLength(original, 'utf8'),
      bytesAfter: Buffer.byteLength(next, 'utf8'),
    };
  }

  /* ── delete_file ───────────────────────────────────────────── */

  private async deleteFile(args: { path: string; recursive: boolean }) {
    const { abs, rel } = this.abs(args.path);
    const stat = await fsp.stat(abs);
    if (stat.isDirectory() && !args.recursive) {
      throw new ToolError(`${rel} is a directory — set recursive: true to move it to the trash`, 'invalid_args');
    }
    if (abs === this.deps.rootPath) throw new ToolError('refusing to delete the workspace root', 'denied');

    await vscode.workspace.fs.delete(this.deps.root.with({ path: abs.replace(/\\/g, '/') }), {
      recursive: args.recursive,
      useTrash: true,
    });
    return { path: rel, type: stat.isDirectory() ? 'dir' : 'file', trashed: true };
  }
}

/* ── helpers ─────────────────────────────────────────────────── */

async function pathExists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function buildMatcher(query: string, caseSensitive: boolean): (value: string) => boolean {
  let re: RegExp | null = null;
  if (query.length > 2 && query.startsWith('/') && query.endsWith('/')) {
    try {
      re = new RegExp(query.slice(1, -1), caseSensitive ? '' : 'i');
    } catch {
      re = null;
    }
  }
  const needle = caseSensitive ? query : query.toLowerCase();
  return (value: string) => {
    if (re) return re.test(value);
    const hay = caseSensitive ? value : value.toLowerCase();
    return hay.includes(needle);
  };
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '.')
    .replace(/\u0000/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

function isProbablyText(file: string): boolean {
  const ext = nodePath.extname(file).toLowerCase();
  if (TEXT_EXT.has(ext)) return true;
  if (ext === '') return true;
  return false;
}
