/**
 * Write files only inside a selected root directory.
 *
 * Names in the release catalog come from pull requests and from configs
 * that an operator passes in. A name must not select a file outside the
 * directory that the operator selects.
 */

import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  writeSync,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'

/**
 * A contract or call-surface name is also a file name and a JavaScript
 * export in the packed release, so it must be a plain identifier.
 */
export const RELEASE_NAME_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/

export function assertReleaseName(kind: string, name: string): void {
  if (!RELEASE_NAME_PATTERN.test(name)) {
    throw new Error(
      `${kind} name '${name}' is not valid. Use letters, digits, '_' or '$' only.`,
    )
  }
}

function lstatOrUndefined(
  path: string,
): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined
    }
    throw error
  }
}

/**
 * Write `contents` to `relPath` below `root`. Each segment must be a plain
 * name, and no directory or file below the root can be a symbolic link.
 * The file is opened without following a link, and the write goes to the
 * opened file only.
 */
export function writeFileInside(
  root: string,
  relPath: string,
  contents: string,
): string {
  if (relPath.includes('\0') || isAbsolute(relPath)) {
    throw new Error(`Refusing to write '${relPath}' outside ${root}`)
  }
  const segments = relPath.split(/[\\/]+/).filter(s => s !== '' && s !== '.')
  if (segments.length === 0 || segments.includes('..')) {
    throw new Error(`Refusing to write '${relPath}' outside ${root}`)
  }

  mkdirSync(root, { recursive: true })
  let dir = realpathSync(root)
  for (const segment of segments.slice(0, -1)) {
    dir = join(dir, segment)
    const stat = lstatOrUndefined(dir)
    if (stat === undefined) {
      mkdirSync(dir)
    } else if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Refusing to write through ${dir}: not a real directory`)
    }
  }

  const dest = join(dir, segments[segments.length - 1])
  const existing = lstatOrUndefined(dest)
  if (existing !== undefined && !existing.isFile()) {
    throw new Error(`Refusing to write ${dest}: not a regular file`)
  }
  const fd = openSync(
    dest,
    constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0),
    0o644,
  )
  try {
    const opened = fstatSync(fd)
    // A hard link shares its data with a file that can be anywhere.
    if (!opened.isFile() || opened.nlink > 1) {
      throw new Error(`Refusing to write ${dest}: linked or not a regular file`)
    }
    ftruncateSync(fd, 0)
    const data = Buffer.from(contents, 'utf8')
    let offset = 0
    while (offset < data.length) {
      offset += writeSync(fd, data, offset, data.length - offset, offset)
    }
  } finally {
    closeSync(fd)
  }
  return dest
}
