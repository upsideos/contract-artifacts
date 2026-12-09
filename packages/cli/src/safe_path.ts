/**
 * Keep every output file inside the root that the caller chose.
 *
 * The config file comes from the repository, so a pull request can set the
 * paths and names that become output paths. These functions refuse a path
 * that can go out of the root: an absolute path, a parent segment, or a
 * symbolic link on the way to the file.
 */

import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

const SAFE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/

/** True when the name is one plain file-name segment. */
export function isSafeName(name: string): boolean {
  return SAFE_NAME.test(name)
}

/** True when the path is relative and has no parent segment. */
export function isSafeRelativePath(relPath: string): boolean {
  try {
    outputSegments(relPath)
    return true
  } catch {
    return false
  }
}

/**
 * Split a relative output path into its segments. Throws for an absolute
 * path, a parent segment, a backslash, or a NUL character.
 */
export function outputSegments(relPath: string): string[] {
  if (relPath.includes('\0') || relPath.includes('\\') || isAbsolute(relPath)) {
    throw new Error(`Output path ${relPath} must be a relative path`)
  }
  const segments = relPath.split('/').filter(s => s !== '' && s !== '.')
  if (segments.length === 0 || segments.includes('..')) {
    throw new Error(`Output path ${relPath} must stay inside its root`)
  }
  return segments
}

/** The path of relPath under root. The path does not go out of root. */
export function confinedPath(root: string, relPath: string): string {
  return join(resolve(root), ...outputSegments(relPath))
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

/**
 * Write contents to relPath under root and return the path written.
 *
 * Each directory on the way must be a real directory, not a symbolic link.
 * The file is opened with O_NOFOLLOW, so a link at the file name fails.
 */
export function writeFileInside(
  root: string,
  relPath: string,
  contents: string,
): string {
  const segments = outputSegments(relPath)
  mkdirSync(root, { recursive: true })
  let dir = realpathSync(root)
  for (const segment of segments.slice(0, -1)) {
    dir = join(dir, segment)
    let isDirectory: boolean
    try {
      isDirectory = lstatSync(dir).isDirectory()
    } catch (error) {
      if (!isMissing(error)) {
        throw error
      }
      mkdirSync(dir)
      continue
    }
    if (!isDirectory) {
      throw new Error(`Output path ${relPath} goes through a non-directory`)
    }
  }
  const dest = join(dir, segments[segments.length - 1])
  const fd = openSync(
    dest,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_TRUNC |
      (constants.O_NOFOLLOW ?? 0),
    0o666,
  )
  try {
    writeFileSync(fd, contents, 'utf8')
  } finally {
    closeSync(fd)
  }
  return dest
}
