/**
 * Proof A (sources == git tree) and proof B (recompile == bytecode).
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { evmAdapter } from './adapters/evm'
import type { ReproduceArtifactResult } from './adapters/types'
import {
  loadReleaseArtifacts,
  loadVerificationBundle,
  type LoadedArtifact,
} from './artifacts'
import { findConfigRoot, getRelease, type ReleaseCatalogEntry } from './config'
import { mergeAbis, type AbiEntry } from './abi_merge'
import {
  extractMetadataHash,
  hexToBytes,
  sha256Canonical,
  sha256Hex,
  sha256HexBytes,
  sha256MaskedRuntime,
  type Manifest,
} from './manifest'

export interface SourceCheck {
  path: string
  match: boolean
  message: string
}

export interface VerifyReport {
  releaseId: string
  commit: string
  proofA: { ok: boolean; skipped: boolean; sources: SourceCheck[] }
  proofB: { ok: boolean; artifacts: ReproduceArtifactResult[] }
  manifest: Manifest
}

export interface VerifyOptions {
  releaseId: string
  commit?: string
  configRoot?: string
  skipCompile?: boolean
  skipProofA?: boolean
  allowUnreproduced?: string[]
  contractsRepo?: string
}

const MAX_SOURCE_BYTES = 64 * 1024 * 1024

/**
 * Resolve the commit to its tree object once. Every source is read from
 * this tree id, and the manifest records the same id, so all comparisons
 * refer to one immutable object.
 */
export function resolveCommitTree(
  contractsRepo: string,
  commit: string,
): string {
  try {
    return execFileSync(
      'git',
      [
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${commit}^{commit}^{tree}`,
      ],
      {
        cwd: contractsRepo,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    ).trim()
  } catch {
    throw new Error(`Cannot resolve commit ${commit} in ${contractsRepo}`)
  }
}

function readTreeBlob(repo: string, tree: string, path: string): Buffer | null {
  try {
    return execFileSync('git', ['cat-file', 'blob', `${tree}:${path}`], {
      cwd: repo,
      maxBuffer: MAX_SOURCE_BYTES,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch {
    return null
  }
}

// Git resolves "./" and "../" in "<tree>:<path>" against the working
// directory. A source name must name exactly one file of the tree, so such
// names are refused instead of resolved.
function isPlainTreePath(path: string): boolean {
  if (path === '' || path.includes('\0')) {
    return false
  }
  return path
    .split('/')
    .every(segment => segment !== '' && segment !== '.' && segment !== '..')
}

export function cloneContractsRepo(url: string, commit: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'contract-artifacts-'))
  execFileSync('git', ['clone', '--quiet', url, dir], { stdio: 'pipe' })
  execFileSync('git', ['checkout', '--quiet', commit], {
    cwd: dir,
    stdio: 'pipe',
  })
  return dir
}

/**
 * Compare every source that the bundle inlines with the file at the same
 * path in the commit tree. Libraries such as OpenZeppelin go into the
 * bytecode the same as the contracts/ sources, so no path is exempt.
 */
export function checkSourcesAgainstCommit(
  bundle: Record<string, unknown>,
  contractsRepo: string,
  commit: string,
  tree: string = resolveCommitTree(contractsRepo, commit),
): SourceCheck[] {
  const input = bundle.input as { sources?: unknown } | undefined
  const sources =
    input !== null &&
    typeof input === 'object' &&
    input.sources !== null &&
    typeof input.sources === 'object'
      ? (input.sources as Record<string, unknown>)
      : {}
  const checks: SourceCheck[] = []
  for (const [path, entry] of Object.entries(sources)) {
    const content =
      entry !== null && typeof entry === 'object'
        ? (entry as { content?: unknown }).content
        : undefined
    if (typeof content !== 'string') {
      checks.push({ path, match: false, message: 'has no inlined content' })
      continue
    }
    if (!isPlainTreePath(path)) {
      checks.push({
        path,
        match: false,
        message: 'is not a plain path in the commit tree',
      })
      continue
    }
    const got = readTreeBlob(contractsRepo, tree, path)
    if (got === null) {
      checks.push({
        path,
        match: false,
        message: `path is absent at commit ${commit}`,
      })
      continue
    }
    const match = got.equals(Buffer.from(content, 'utf8'))
    checks.push({
      path,
      match,
      message: match ? 'matches commit tree' : 'differs from commit tree',
    })
  }
  return checks
}

/**
 * A proof that compared nothing proves nothing, so an empty source set
 * fails.
 */
export function sourcesMatchCommit(sources: SourceCheck[]): boolean {
  return sources.length > 0 && sources.every(s => s.match)
}

// A proof that did not run is not a proof that passed. Only a caller who
// asked to skip proof A gets a release without one.
export function proofsAccepted(
  report: Pick<VerifyReport, 'proofA' | 'proofB'>,
  allowSkippedProofA: boolean,
): boolean {
  const proofA = report.proofA.skipped ? allowSkippedProofA : report.proofA.ok
  return proofA && report.proofB.ok
}

function artifactRecordFrom(
  artifact: LoadedArtifact,
  reproduced: ReproduceArtifactResult | undefined,
): Manifest['artifacts'][number] {
  const creation = reproduced?.creationCode ?? artifact.bytecode
  const runtime =
    reproduced?.runtimeCode ?? artifact.deployedBytecode ?? artifact.bytecode
  const refs =
    reproduced?.immutableReferences ?? artifact.immutableReferences ?? {}
  return {
    name: artifact.name,
    fullyQualifiedName: artifact.fullyQualifiedName,
    abi: {
      path: `abi/${artifact.name}.json`,
      sha256: sha256Canonical(artifact.abi),
      entryCount: artifact.abi.length,
    },
    creationCode: {
      sha256: sha256HexBytes(creation),
      length: hexToBytes(creation).length,
    },
    runtimeCode: {
      sha256: sha256MaskedRuntime(runtime, refs),
      length: hexToBytes(runtime).length,
      immutableReferences: refs,
    },
    metadataHash: reproduced?.metadataHash ?? extractMetadataHash(runtime),
    reproduced: reproduced?.reproduced ?? false,
  }
}

export function buildCallSurfaces(
  entry: ReleaseCatalogEntry,
  artifacts: LoadedArtifact[],
): Manifest['callSurfaces'] {
  const byName = new Map(artifacts.map(a => [a.name, a]))
  return entry.callSurfaces.map(surface => {
    const parts = surface.mergedFrom.map(name => {
      const artifact = byName.get(name)
      if (artifact === undefined) {
        throw new Error(`call surface ${surface.name} missing part ${name}`)
      }
      return artifact.abi as AbiEntry[]
    })
    const merged = mergeAbis(parts)
    return {
      name: surface.name,
      abi: {
        path: `abi/merged/${surface.name}.json`,
        sha256: sha256Canonical(merged),
        entryCount: merged.length,
      },
      mergedFrom: surface.mergedFrom,
    }
  })
}

export async function verifyLoadedRelease(options: {
  entry: ReleaseCatalogEntry
  artifacts: LoadedArtifact[]
  bundle: Record<string, unknown>
  commit?: string
  skipCompile?: boolean
  skipProofA?: boolean
  allowUnreproduced?: string[]
  contractsRepo?: string
}): Promise<VerifyReport> {
  const commit = options.commit ?? options.entry.source.commit
  const repository = options.entry.source.repository
  let contractsRepo = options.contractsRepo
  let cloned = false
  const haveLocalRepo = contractsRepo !== undefined && existsSync(contractsRepo)
  // Without a source repository a caller can only compare against a checkout
  // it already has. The report says that this proof did not run, because a
  // proof nobody made must not read as a proof that passed.
  const skipProofA =
    options.skipProofA === true || (repository === undefined && !haveLocalRepo)
  if (!skipProofA && repository !== undefined && !haveLocalRepo) {
    contractsRepo = cloneContractsRepo(repository, commit)
    cloned = true
  }

  try {
    const tree =
      contractsRepo !== undefined
        ? resolveCommitTree(contractsRepo, commit)
        : undefined
    const proofASources =
      skipProofA || contractsRepo === undefined || tree === undefined
        ? []
        : checkSourcesAgainstCommit(options.bundle, contractsRepo, commit, tree)
    const proofAOk = skipProofA ? true : sourcesMatchCommit(proofASources)

    let compiled: ReproduceArtifactResult[] = []
    if (options.skipCompile !== true) {
      const input = options.bundle.input as Record<string, unknown>
      compiled = await evmAdapter.reproduce({
        standardJson: input,
        compilerLongVersion: String(options.bundle.solcLongVersion),
        artifacts: options.artifacts,
      })
    }

    const allow = new Set(options.allowUnreproduced ?? [])
    const proofBOk =
      options.skipCompile === true
        ? true
        : compiled.every(a => a.reproduced || allow.has(a.name))

    const artifactRecords = options.artifacts.map(artifact =>
      artifactRecordFrom(
        artifact,
        compiled.find(c => c.name === artifact.name),
      ),
    )

    const manifest: Manifest = {
      schemaVersion: '1.0',
      releaseId: options.entry.releaseId,
      chainFamily: options.entry.chainFamily,
      releasedAt: options.entry.releasedAt,
      audit: { ...options.entry.audit },
      source: {
        repository: options.entry.source.repository,
        commit,
        treeSha256: tree !== undefined ? sha256Hex(tree) : undefined,
      },
      build: {
        kind: 'solc-standard-json',
        compilerLongVersion: String(options.bundle.solcLongVersion),
        standardJson: {
          path: 'verification-source-codes.json',
          sha256: sha256Canonical(options.bundle),
        },
      },
      artifacts: artifactRecords,
      callSurfaces: buildCallSurfaces(options.entry, options.artifacts),
    }

    return {
      releaseId: options.entry.releaseId,
      commit,
      proofA: { ok: proofAOk, skipped: skipProofA, sources: proofASources },
      proofB: { ok: proofBOk, artifacts: compiled },
      manifest,
    }
  } finally {
    if (cloned && contractsRepo !== undefined) {
      rmSync(contractsRepo, { recursive: true, force: true })
    }
  }
}

export async function verifyRelease(
  options: VerifyOptions,
): Promise<VerifyReport> {
  const configRoot = options.configRoot ?? findConfigRoot()
  const entry = getRelease(options.releaseId, configRoot)
  return verifyLoadedRelease({
    entry,
    artifacts: loadReleaseArtifacts(entry),
    bundle: loadVerificationBundle(entry),
    commit: options.commit,
    skipCompile: options.skipCompile,
    skipProofA: options.skipProofA,
    allowUnreproduced: options.allowUnreproduced,
    contractsRepo: options.contractsRepo,
  })
}
