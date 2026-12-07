/**
 * Drift gate for a packed release and for consumer copies
 * (docs static assets and vendor/abi).
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { mergeAbis, type AbiEntry } from './abi_merge'
import { evmAdapter, sameAbi } from './adapters/evm'
import type { ReproduceArtifactResult } from './adapters/types'
import { canonicalize } from './canonical'
import { loadJson, loadReleaseArtifacts, resolveReleaseDir } from './artifacts'
import {
  findConfigRoot,
  getRelease,
  listReleases,
  type ReleaseCatalogEntry,
} from './config'
import { parseManifest, sha256Canonical, type Manifest } from './manifest'
import { diffGeneratedAbis, generateAbisForRelease } from './generate_abis'
import { generateTypedAbisForRelease } from './typed_abis'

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

  if (manifest.build.kind === 'solc-standard-json') {
    if (existsSync(bundlePath)) {
      findings.push(
        ...auditCompilerOutput(entry, releaseDir, manifest, bundlePath),
      )
    }
  } else if (entry.chainFamily === 'evm' || manifest.chainFamily === 'evm') {
    findings.push({
      path: manifestPath,
      ok: false,
      message:
        'an EVM release must name a solc standard-json build, so that ' +
        'its ABIs can be compared with the compiler output',
    })
  }

  return findings
}

// The hashes above show only that each file agrees with the manifest, and
// a change to a file can change its hash in the same commit. Only the
// compiler says which ABI the audited bytecode has. So the release is
// compiled again, and each ABI that a consumer reads is compared with the
// compiler output: the artifact, the ABI of each contract, and each merged
// call surface. The typed modules are compared with these files below.
function auditCompilerOutput(
  entry: ReleaseCatalogEntry,
  releaseDir: string,
  manifest: Manifest,
  bundlePath: string,
): AuditFinding[] {
  const findings: AuditFinding[] = []
  const manifestPath = join(releaseDir, 'manifest.json')

  // The typed modules read the ABI at the path the manifest names. Only
  // the paths below are compared with the compiler output.
  const packedArtifacts = manifest.artifacts.map(a => ({
    name: a.name,
    path: a.abi.path,
  }))
  const expectedArtifacts = entry.artifacts.map(name => ({
    name,
    path: `abi/${name}.json`,
  }))
  const packedSurfaces = manifest.callSurfaces.map(s => ({
    name: s.name,
    path: s.abi.path,
    mergedFrom: s.mergedFrom,
  }))
  const expectedSurfaces = entry.callSurfaces.map(s => ({
    name: s.name,
    path: `abi/merged/${s.name}.json`,
    mergedFrom: s.mergedFrom,
  }))
  const layout =
    canonicalize(packedArtifacts) === canonicalize(expectedArtifacts) &&
    canonicalize(packedSurfaces) === canonicalize(expectedSurfaces)
  findings.push({
    path: manifestPath,
    ok: layout,
    message: layout
      ? 'manifest lists the ABIs of the config'
      : 'manifest ABIs differ from the contracts and call surfaces of the config',
  })

  // A consumer can read any file in the package by its name. A file that
  // the config does not list is not compared with the compiler output.
  for (const path of unlistedAbiFiles(entry, releaseDir)) {
    findings.push({
      path,
      ok: false,
      message:
        'the config does not list this file, so it is not compared with ' +
        'the compiler ABI',
    })
  }

  let compiled: ReproduceArtifactResult[]
  let artifactPaths: string[]
  try {
    const bundle = loadJson(bundlePath) as Record<string, unknown>
    const artifacts = loadReleaseArtifacts(entry)
    artifactPaths = artifacts.map(a => a.path)
    compiled = evmAdapter.reproduceSync({
      standardJson: bundle.input as Record<string, unknown>,
      compilerLongVersion: String(bundle.solcLongVersion),
      artifacts,
    })
  } catch (error) {
    findings.push({
      path: bundlePath,
      ok: false,
      message: `cannot compare the release with the compiler output: ${
        error instanceof Error ? error.message : String(error)
      }`,
    })
    return findings
  }

  // A reproduced artifact has the compiler ABI, so only those give an ABI
  // to compare the other files with.
  const compilerAbis = new Map<string, unknown[]>()
  compiled.forEach((result, i) => {
    if (result.reproduced) {
      compilerAbis.set(result.name, result.abi)
    }
    findings.push({
      path: artifactPaths[i],
      ok: result.reproduced,
      message: result.reproduced
        ? 'artifact bytecode and ABI match the compiler output'
        : `${result.message ?? 'artifact does not match'} (compiler output)`,
    })
  })

  for (const name of entry.artifacts) {
    const path = join(releaseDir, 'abi', `${name}.json`)
    if (!existsSync(path)) {
      findings.push({ path, ok: false, message: 'missing ABI' })
      continue
    }
    findings.push(compareWithCompiler(path, compilerAbis.get(name), name))
  }

  for (const surface of entry.callSurfaces) {
    const path = join(releaseDir, 'abi', 'merged', `${surface.name}.json`)
    if (!existsSync(path)) {
      findings.push({ path, ok: false, message: 'missing merged ABI' })
      continue
    }
    const parts = surface.mergedFrom.map(name => compilerAbis.get(name))
    const expected = parts.every(part => part !== undefined)
      ? mergeAbis(parts as AbiEntry[][])
      : undefined
    findings.push(compareWithCompiler(path, expected, surface.name))
  }

  return findings
}

function unlistedAbiFiles(
  entry: ReleaseCatalogEntry,
  releaseDir: string,
): string[] {
  const listed = new Set([
    ...entry.artifacts.map(name => join(releaseDir, 'abi', `${name}.json`)),
    ...entry.artifacts.map(name =>
      join(releaseDir, 'artifacts', `${name}.json`),
    ),
    ...entry.callSurfaces.map(s =>
      join(releaseDir, 'abi', 'merged', `${s.name}.json`),
    ),
  ])
  const files: string[] = []
  const walk = (dir: string): void => {
    if (!existsSync(dir)) {
      return
    }
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) {
        walk(path)
      } else {
        files.push(path)
      }
    }
  }
  walk(join(releaseDir, 'abi'))
  walk(join(releaseDir, 'artifacts'))
  return files.filter(path => !listed.has(path)).sort()
}

function compareWithCompiler(
  path: string,
  compilerAbi: unknown[] | undefined,
  name: string,
): AuditFinding {
  if (compilerAbi === undefined) {
    return {
      path,
      ok: false,
      message: `no compiler ABI for ${name} to compare with, because an artifact does not reproduce`,
    }
  }
  const match = sameAbi(compilerAbi, loadJson(path))
  return {
    path,
    ok: match,
    message: match
      ? 'ABI matches the compiler ABI'
      : 'ABI differs from the compiler ABI',
  }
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

export function auditRelease(
  releaseId: string,
  configRoot?: string,
): AuditReport {
  const root = configRoot ?? findConfigRoot()
  const entry = getRelease(releaseId, root)
  const findings = [
    ...auditPackedRelease(entry),
    ...auditConsumerCopies(entry),
    ...auditTypedAbis(entry),
  ]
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
