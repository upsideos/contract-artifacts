/**
 * Drift gate for a packed release and for consumer copies
 * (docs static assets and vendor/abi).
 */

import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { join, posix, relative, sep } from 'node:path'
import { loadJson, resolveReleaseDir } from './artifacts'
import {
  findConfigRoot,
  getRelease,
  listReleases,
  type ReleaseCatalogEntry,
} from './config'
import { parseManifest, sha256Canonical } from './manifest'
import { diffGeneratedAbis, generateAbisForRelease } from './generate_abis'
import { releaseIndexFiles } from './pack'
import { generateTypedAbisForRelease, typedAbiModules } from './typed_abis'

export interface AuditFinding {
  path: string
  ok: boolean
  message: string
}

export interface AuditReport {
  releaseId: string
  ok: boolean
  findings: AuditFinding[]
}

function auditPackedRelease(entry: ReleaseCatalogEntry): AuditFinding[] {
  const releaseDir = resolveReleaseDir(entry)
  if (releaseDir === undefined) {
    return [
      {
        path: entry.releaseId,
        ok: false,
        message: 'release has no packed directory',
      },
    ]
  }
  const manifestPath = join(releaseDir, 'manifest.json')
  if (!existsSync(manifestPath)) {
    return [
      {
        path: manifestPath,
        ok: false,
        message: 'missing manifest.json',
      },
    ]
  }
  const manifest = parseManifest(loadJson(manifestPath))
  const findings: AuditFinding[] = []

  // The config is the one catalog of pins and audit claims. A release
  // packed before a claim changed keeps serving the old one, and the
  // hashes below all still match, so nothing else here would notice.
  const pinned = manifest.source.commit === entry.source.commit
  findings.push({
    path: manifestPath,
    ok: pinned,
    message: pinned
      ? 'manifest holds the pinned commit'
      : `manifest holds ${manifest.source.commit} but the config pins ` +
        `${entry.source.commit}, so this release needs packing again`,
  })

  const claimed =
    sha256Canonical(manifest.audit) === sha256Canonical(entry.audit) &&
    manifest.releasedAt === entry.releasedAt
  findings.push({
    path: manifestPath,
    ok: claimed,
    message: claimed
      ? 'manifest holds the audit claim of the config'
      : 'audit claim differs from the config',
  })

  const bundlePath = join(
    releaseDir,
    manifest.build.kind === 'solc-standard-json'
      ? manifest.build.standardJson.path
      : 'verification-source-codes.json',
  )
  if (manifest.build.kind === 'solc-standard-json') {
    if (!existsSync(bundlePath)) {
      findings.push({
        path: bundlePath,
        ok: false,
        message: 'missing verification bundle',
      })
    } else {
      const match =
        sha256Canonical(loadJson(bundlePath)) ===
        manifest.build.standardJson.sha256
      findings.push({
        path: bundlePath,
        ok: match,
        message: match
          ? 'verification bundle matches the manifest hash'
          : 'verification bundle hash differs from the manifest',
      })
    }
  }

  for (const artifact of manifest.artifacts) {
    const abiPath = join(releaseDir, artifact.abi.path)
    if (!existsSync(abiPath)) {
      findings.push({ path: abiPath, ok: false, message: 'missing ABI' })
      continue
    }
    const match = sha256Canonical(loadJson(abiPath)) === artifact.abi.sha256
    findings.push({
      path: abiPath,
      ok: match,
      message: match ? 'ABI hash matches' : 'ABI hash differs',
    })
  }

  for (const surface of manifest.callSurfaces) {
    const path = join(releaseDir, surface.abi.path)
    if (!existsSync(path)) {
      findings.push({ path, ok: false, message: 'missing merged ABI' })
      continue
    }
    const match = sha256Canonical(loadJson(path)) === surface.abi.sha256
    findings.push({
      path,
      ok: match,
      message: match ? 'merged ABI hash matches' : 'merged ABI hash differs',
    })
  }

  return findings
}

function auditConsumerCopies(entry: ReleaseCatalogEntry): AuditFinding[] {
  if (entry.vendorCopies.length === 0) {
    return []
  }
  return diffGeneratedAbis(generateAbisForRelease(entry), entry.configRoot).map(
    diff => ({
      path: diff.path,
      ok: diff.status === 'match',
      message:
        diff.status === 'match'
          ? 'generated ABI matches the working tree'
          : `generated ABI ${diff.status}`,
    }),
  )
}

// The typed modules carry the ABI a second time, as a literal type. A
// consumer reads the names off that type and the bytes off the JSON, so a
// declaration left behind by a repack would typecheck against an ABI the
// contract no longer has.
function auditTypedAbis(entry: ReleaseCatalogEntry): AuditFinding[] {
  // A release with nothing packed has no ABIs to compare against, and
  // auditPackedRelease already reports it. Returning here keeps one
  // unpacked release from ending the audit of every other one.
  const releaseDir = resolveReleaseDir(entry)
  if (
    releaseDir === undefined ||
    !existsSync(join(releaseDir, 'manifest.json'))
  ) {
    return []
  }

  return diffGeneratedAbis(
    generateTypedAbisForRelease(entry),
    entry.configRoot,
  ).map(diff => ({
    path: diff.path,
    ok: diff.status === 'match',
    message:
      diff.status === 'match'
        ? 'typed ABI matches the shipped JSON'
        : `typed ABI ${diff.status}`,
  }))
}

function failure(path: string, err: unknown): AuditFinding {
  return {
    path,
    ok: false,
    message: err instanceof Error ? err.message : String(err),
  }
}

function packedReleaseDir(entry: ReleaseCatalogEntry): string | undefined {
  const releaseDir = resolveReleaseDir(entry)
  if (
    releaseDir === undefined ||
    !existsSync(join(releaseDir, 'manifest.json'))
  ) {
    return undefined
  }
  return releaseDir
}

// The entry module is the file a consumer runs on import. Nothing in it
// comes from the manifest hashes, so the audit writes it again from the
// contract names and the file on disk must be that text and nothing else.
function auditEntryModule(entry: ReleaseCatalogEntry): AuditFinding[] {
  const releaseDir = packedReleaseDir(entry)
  if (releaseDir === undefined) {
    return []
  }
  const manifest = parseManifest(loadJson(join(releaseDir, 'manifest.json')))
  const findings: AuditFinding[] = []
  const shipped = manifest.artifacts.map(artifact => artifact.name)
  const listed =
    shipped.length === entry.artifacts.length &&
    shipped.every((name, i) => name === entry.artifacts[i])
  findings.push({
    path: join(releaseDir, 'manifest.json'),
    ok: listed,
    message: listed
      ? 'manifest holds the artifacts of the config'
      : 'manifest artifacts differ from the config',
  })

  let files
  try {
    files = releaseIndexFiles(entry.artifacts)
  } catch (err) {
    return [...findings, failure(join(releaseDir, 'index.js'), err)]
  }
  return [
    ...findings,
    ...diffGeneratedAbis(files, releaseDir).map(diff => ({
      path: join(releaseDir, diff.path),
      ok: diff.status === 'match',
      message:
        diff.status === 'match'
          ? 'entry module matches the artifact names'
          : `entry module ${diff.status}`,
    })),
  ]
}

const CODE_FILE = /\.(?:[cm]?js|node|wasm)$/

/** The modules a release may ship, relative to the config root. */
function generatedModules(entry: ReleaseCatalogEntry): string[] {
  const releaseDir = packedReleaseDir(entry)
  if (releaseDir === undefined) {
    return []
  }
  const prefix = relative(entry.configRoot, releaseDir).split(sep).join('/')
  const modules = ['index.js']
  try {
    for (const file of typedAbiModules(releaseDir)) {
      modules.push(file.path.split(sep).join('/'))
    }
  } catch {
    // auditTypedAbis reports why the typed modules cannot be built.
  }
  return modules
    .filter(path => CODE_FILE.test(path))
    .map(path => posix.join(prefix, path))
}

function walkFiles(root: string, dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    const stat = lstatSync(path)
    if (stat.isDirectory()) {
      walkFiles(root, path, out)
    } else {
      out.push(relative(root, path).split(sep).join('/'))
    }
  }
}

function auditTreeFiles(
  configRoot: string,
  dir: string,
  allowed: Set<string>,
): AuditFinding[] {
  if (!existsSync(dir)) {
    return []
  }
  const files: string[] = []
  walkFiles(configRoot, dir, files)
  const findings: AuditFinding[] = []
  for (const file of files) {
    const path = join(configRoot, file)
    if (lstatSync(path).isSymbolicLink()) {
      findings.push({ path, ok: false, message: 'symbolic link in a release' })
    } else if (CODE_FILE.test(file) && !allowed.has(file)) {
      findings.push({
        path,
        ok: false,
        message: 'module that the CLI does not generate',
      })
    }
  }
  return findings
}

// A consumer can only run the modules that the package points at, or a
// module that a wildcard export lets it name. Each of them must be one of
// the generated modules, which the checks above compare with their source.
function auditReleaseTree(entry: ReleaseCatalogEntry): AuditFinding[] {
  const releaseDir = packedReleaseDir(entry)
  if (releaseDir === undefined) {
    return []
  }
  return auditTreeFiles(
    entry.configRoot,
    releaseDir,
    new Set(generatedModules(entry)),
  )
}

const INSTALL_SCRIPTS = [
  'preinstall',
  'install',
  'postinstall',
  'preprepare',
  'prepare',
  'postprepare',
]

function packageTargets(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value)
  } else if (Array.isArray(value)) {
    value.forEach(item => {
      packageTargets(item, out)
    })
  } else if (typeof value === 'object' && value !== null) {
    Object.values(value).forEach(item => {
      packageTargets(item, out)
    })
  }
}

function auditPackageSurface(entry: ReleaseCatalogEntry): AuditFinding[] {
  const root = entry.configRoot
  const pkgPath = join(root, 'package.json')
  if (!existsSync(pkgPath)) {
    return []
  }
  const pkg = loadJson(pkgPath) as Record<string, unknown>
  const targets: string[] = []
  for (const field of ['exports', 'main', 'module', 'browser', 'bin']) {
    packageTargets(pkg[field], targets)
  }
  const releases = listReleases(root)
  const releaseDirs = releases
    .map(release => resolveReleaseDir(release))
    .filter((dir): dir is string => dir !== undefined)
    .map(dir => relative(root, dir).split(sep).join('/'))
  const normalized = targets.map(target => posix.normalize(target))
  const files: string[] = []
  packageTargets(pkg.files, files)
  const publishesReleases = [...normalized, ...files].some(target => {
    const path = posix.normalize(target).replace(/\/$/, '')
    return releaseDirs.some(
      dir =>
        path === dir ||
        dir.startsWith(`${path}/`) ||
        path.startsWith(`${dir}/`),
    )
  })
  if (!publishesReleases) {
    return []
  }

  const allowed = new Set(releases.flatMap(generatedModules))
  const findings: AuditFinding[] = []
  for (const target of normalized) {
    const path = join(root, target)
    if (
      !target.includes('*') &&
      existsSync(path) &&
      !lstatSync(path).isFile()
    ) {
      findings.push({
        path: pkgPath,
        ok: false,
        message: `package points at ${target}, which is not a plain file`,
      })
      continue
    }
    if (target.endsWith('.json') || /\.d\.[cm]?ts$/.test(target)) {
      continue
    }
    const star = target.indexOf('*')
    if (star < 0) {
      if (!allowed.has(target)) {
        findings.push({
          path: pkgPath,
          ok: false,
          message: `package points at ${target}, which the CLI does not generate`,
        })
      }
      continue
    }
    const prefix = target.slice(0, star)
    const dir = prefix.slice(0, prefix.lastIndexOf('/') + 1)
    if (dir.startsWith('../') || posix.isAbsolute(dir)) {
      findings.push({
        path: pkgPath,
        ok: false,
        message: `package export ${target} leaves the package`,
      })
      continue
    }
    findings.push(
      ...auditTreeFiles(root, join(root, dir), allowed).filter(finding =>
        relative(root, finding.path).split(sep).join('/').startsWith(prefix),
      ),
    )
  }
  const scripts = (pkg.scripts ?? {}) as Record<string, unknown>
  for (const name of INSTALL_SCRIPTS) {
    if (scripts[name] !== undefined) {
      findings.push({
        path: pkgPath,
        ok: false,
        message: `package runs a ${name} script on install`,
      })
    }
  }
  return findings
}

export function auditRelease(
  releaseId: string,
  configRoot?: string,
): AuditReport {
  const root = configRoot ?? findConfigRoot()
  const entry = getRelease(releaseId, root)
  const findings: AuditFinding[] = []
  const checks: Array<[string, (e: ReleaseCatalogEntry) => AuditFinding[]]> = [
    [entry.releaseId, auditPackedRelease],
    [entry.releaseId, auditConsumerCopies],
    [`${entry.releaseId} typed ABIs`, auditTypedAbis],
    [`${entry.releaseId} entry module`, auditEntryModule],
    [`${entry.releaseId} files`, auditReleaseTree],
    [join(root, 'package.json'), auditPackageSurface],
  ]
  for (const [path, check] of checks) {
    try {
      findings.push(...check(entry))
    } catch (err) {
      findings.push(failure(path, err))
    }
  }
  return {
    releaseId,
    ok: findings.every(f => f.ok),
    findings,
  }
}

export function auditAll(configRoot?: string): AuditReport[] {
  const root = configRoot ?? findConfigRoot()
  return listReleases(root).map(entry => auditRelease(entry.releaseId, root))
}
