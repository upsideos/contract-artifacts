/**
 * Bind the catalog to the tree that the artifacts package publishes.
 *
 * The verify and audit gates read each release from the directory that the
 * catalog names. npm publishes every directory under releases/ and the
 * export map serves fixed paths in that tree. Thus each published
 * directory must be the directory of exactly one catalog entry, and each
 * path that the package serves must be in such a directory. If not, a gate
 * can pass on one directory while installers get a different one.
 */

import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig } from './config'

const RELEASES = 'releases'
const ENTRY_FIELDS = ['main', 'module', 'browser', 'types', 'typings']
const ROOT_FILES = new Set([
  './package.json',
  './contract-artifacts.config.json',
])
const ALLOWED_FILES = new Set([RELEASES, 'contract-artifacts.config.json'])

function collectTargets(value: unknown, into: string[]): void {
  if (typeof value === 'string') {
    into.push(value)
  } else if (Array.isArray(value)) {
    for (const item of value) {
      collectTargets(item, into)
    }
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) {
      collectTargets(item, into)
    }
  }
}

function findSymlinks(dir: string, into: string[]): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) {
      into.push(path)
    } else if (stat.isDirectory()) {
      findSymlinks(path, into)
    }
  }
}

/**
 * Return the problems that break the binding. An empty list means the
 * binding holds, or that configRoot is not a package with packed releases.
 */
export function publishedTreeProblems(configRoot: string): string[] {
  const pkgPath = join(configRoot, 'package.json')
  const releasesRoot = join(configRoot, RELEASES)
  const config = loadConfig(configRoot)
  const entries = Object.entries(config.releases)
  const hasReleaseDirs = entries.some(([, e]) => e.releaseDir !== undefined)
  if (!existsSync(pkgPath) || (!existsSync(releasesRoot) && !hasReleaseDirs)) {
    return []
  }

  const problems: string[] = []
  if (
    !existsSync(releasesRoot) ||
    lstatSync(releasesRoot).isSymbolicLink() ||
    !lstatSync(releasesRoot).isDirectory()
  ) {
    return [`${RELEASES} is not a directory`]
  }

  const published = new Set<string>()
  for (const name of readdirSync(releasesRoot)) {
    const stat = lstatSync(join(releasesRoot, name))
    if (stat.isSymbolicLink()) {
      problems.push(`${RELEASES}/${name} is a symbolic link`)
    } else if (stat.isDirectory()) {
      published.add(name)
    } else {
      problems.push(`${RELEASES}/${name} is not a release directory`)
    }
  }

  const bound = new Map<string, string>()
  for (const [releaseId, entry] of entries) {
    const match =
      entry.releaseDir === undefined
        ? null
        : /^releases\/([^/\\]+)$/.exec(entry.releaseDir)
    const name = match?.[1]
    if (name === undefined || name === '.' || name === '..') {
      problems.push(
        `${releaseId} must set releaseDir to ${RELEASES}/<name>, ` +
          `not ${entry.releaseDir ?? 'nothing'}`,
      )
      continue
    }
    if (!published.has(name)) {
      problems.push(`${releaseId} names ${entry.releaseDir}, which is absent`)
      continue
    }
    const other = bound.get(name)
    if (other !== undefined) {
      problems.push(`${releaseId} and ${other} both name ${entry.releaseDir}`)
      continue
    }
    bound.set(name, releaseId)
  }
  for (const name of published) {
    if (!bound.has(name)) {
      problems.push(
        `${RELEASES}/${name} is published but no catalog entry names it`,
      )
    }
  }

  const symlinks: string[] = []
  for (const name of published) {
    findSymlinks(join(releasesRoot, name), symlinks)
  }
  for (const path of symlinks) {
    problems.push(`${path} is a symbolic link`)
  }

  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<
    string,
    unknown
  >
  const files = pkg.files
  if (
    !Array.isArray(files) ||
    files.some(f => typeof f !== 'string' || !ALLOWED_FILES.has(f))
  ) {
    problems.push(
      `package.json files must list only ${[...ALLOWED_FILES].join(', ')}`,
    )
  }
  const targets: string[] = []
  collectTargets(pkg.exports, targets)
  for (const field of ENTRY_FIELDS) {
    collectTargets(pkg[field], targets)
  }
  for (const target of targets) {
    if (ROOT_FILES.has(target) || target === `./${RELEASES}/*`) {
      continue
    }
    const match = /^\.\/releases\/([^/\\]+)\/(.+)$/.exec(target)
    const name = match?.[1]
    const rest = match?.[2] ?? ''
    if (
      name === undefined ||
      !bound.has(name) ||
      rest.split(/[/\\]/).some(part => part === '..' || part === '.')
    ) {
      problems.push(
        `package.json serves ${target}, which is not in a catalog release directory`,
      )
    }
  }
  return problems
}

export function assertPublishedTreeBound(configRoot: string): void {
  const problems = publishedTreeProblems(configRoot)
  if (problems.length > 0) {
    throw new Error(
      `The catalog does not match the published tree:\n  ${problems.join('\n  ')}`,
    )
  }
}
