'use strict';

/**
 * Workspace-scoped path validation.
 *
 * Every filesystem tool funnels through here. Rules:
 *  - input is resolved against the workspace root, never the process cwd
 *  - `..` segments and absolute paths outside the root are rejected
 *  - symlinks are resolved with fs.realpath and re-checked against the root
 */

const fs = require('node:fs');
const path = require('node:path');

class PathError extends Error {
  constructor(message, code = 'path_outside_workspace') {
    super(message);
    this.name = 'PathError';
    this.code = code;
  }
}

function isInside(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

/**
 * Resolve a user-supplied path inside `root`.
 * @param {string} root absolute workspace root
 * @param {string} input relative path from the AI
 * @param {{allowMissing?: boolean}} [opts]
 * @returns {string} absolute path guaranteed to be inside root
 */
function resolveInside(root, input, opts = {}) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) {
    throw new PathError('workspace root is not an absolute path', 'no_workspace');
  }
  if (typeof input !== 'string' || input.trim() === '') {
    throw new PathError('path must be a non-empty string', 'invalid_args');
  }
  if (input.includes('\0')) throw new PathError('path contains a null byte', 'bad_request');

  const normalised = input.replace(/\\/g, '/');
  if (normalised.split('/').includes('..')) {
    throw new PathError(`path traversal is not allowed: ${input}`);
  }

  const realRoot = safeRealpath(root) || path.resolve(root);

  // AIs often write "/src/app.ts" meaning workspace-relative. Absolute paths are
  // accepted when they are inside the root; otherwise the leading slash is
  // dropped and the path resolves from the workspace instead of the drive root.
  let abs = path.isAbsolute(normalised) ? path.resolve(normalised) : path.resolve(realRoot, normalised);
  if (path.isAbsolute(normalised) && !isInside(realRoot, abs)) {
    abs = path.resolve(realRoot, normalised.replace(/^\/+/, ''));
  }

  if (!isInside(realRoot, abs)) {
    throw new PathError(`path is outside the workspace: ${input}`);
  }

  // Follow symlinks on the deepest existing ancestor, then re-check.
  const realTarget = resolveExistingAncestor(abs);
  if (realTarget && !isInside(realRoot, realTarget)) {
    throw new PathError(`path resolves outside the workspace via a link: ${input}`);
  }

  if (!opts.allowMissing && !fs.existsSync(abs)) {
    throw new PathError(`path does not exist: ${input}`, 'not_found');
  }

  return abs;
}

function safeRealpath(p) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    return null;
  }
}

function resolveExistingAncestor(abs) {
  let cur = abs;
  for (let i = 0; i < 64; i += 1) {
    const real = safeRealpath(cur);
    if (real) return real;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return null;
}

/** POSIX-style path relative to the workspace, for tool output. */
function toWorkspacePath(root, abs) {
  const rel = path.relative(path.resolve(root), abs).split(path.sep).join('/');
  return rel === '' ? '.' : rel;
}

module.exports = { PathError, resolveInside, toWorkspacePath, isInside };
