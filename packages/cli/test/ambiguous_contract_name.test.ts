/**
 * The release recompile must bind each artifact to one compiler output.
 * It must use the fully qualified name in the release manifest.
 * It must fail when that name is absent from the compiler output.
 * It must fail when two outputs share a short name.
 *
 * These tests use the verify, pack, and build commands. Those commands
 * are the paths that compile a release and compare the bytecode.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import solc from 'solc'
import { setSolcForTests } from '../src/adapters/evm'
import { auditRelease } from '../src/audit'
import { run } from '../src/cli'
import { canonicalize } from '../src/canonical'
import { writeTypedAbiModules } from '../src/typed_abis'
import {
  sha256Canonical,
  sha256HexBytes,
  sha256MaskedRuntime,
  parseManifest,
  type Manifest,
} from '../src/manifest'
import { verifyRelease } from '../src/verify'

const RELEASE_ID = 'evm/test/token'
const COMMIT = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

const roots: string[] = []

afterEach(() => {
  setSolcForTests(undefined)
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function tokenSource(value: number): string {
  return `// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

contract Token {
    function kind() external pure returns (uint256) {
        return ${value};
    }
}
`
}

const RENAMED_SOURCE = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

contract TokenRenamed {
    function kind() external pure returns (uint256) {
        return 1;
    }
}
`

interface CompiledContract {
  abi: unknown[]
  creation: string
  runtime: string
  immutableReferences: Record<string, Array<{ start: number; length: number }>>
}

interface CompiledBundle {
  longVersion: string
  input: Record<string, unknown>
  contracts: Record<string, Record<string, CompiledContract>>
}

function compilerLongVersion(): string {
  if (solc.version === undefined) {
    throw new Error('The installed solc does not report a version')
  }
  return solc.version().replace(/\.Emscripten\.clang$/, '')
}

function toHex(object: string): string {
  return object.startsWith('0x') ? object : `0x${object}`
}

/**
 * Compile the sources with the solc package the CLI loads.
 * The artifact bytes come from this same compilation, so a later
 * recompile of the same input can match them.
 */
function compileBundle(sources: Record<string, string>): CompiledBundle {
  const input = {
    language: 'Solidity',
    sources: Object.fromEntries(
      Object.entries(sources).map(([path, content]) => [path, { content }]),
    ),
    settings: {
      optimizer: { enabled: false },
      outputSelection: {
        '*': {
          '*': ['abi', 'evm.bytecode', 'evm.deployedBytecode'],
        },
      },
    },
  }
  const output = JSON.parse(solc.compile(JSON.stringify(input))) as {
    errors?: Array<{ severity?: string; formattedMessage?: string }>
    contracts?: Record<
      string,
      Record<
        string,
        {
          abi?: unknown[]
          evm?: {
            bytecode?: { object?: string }
            deployedBytecode?: {
              object?: string
              immutableReferences?: Record<
                string,
                Array<{ start: number; length: number }>
              >
            }
          }
        }
      >
    >
  }
  const errors = (output.errors ?? []).filter(item => item.severity === 'error')
  if (errors.length > 0) {
    throw new Error(
      errors.map(item => item.formattedMessage ?? 'solc error').join('\n'),
    )
  }
  const contracts: CompiledBundle['contracts'] = {}
  for (const [source, compiled] of Object.entries(output.contracts ?? {})) {
    contracts[source] = {}
    for (const [name, contract] of Object.entries(compiled)) {
      const creation = contract.evm?.bytecode?.object
      const runtime = contract.evm?.deployedBytecode?.object
      if (creation === undefined || creation === '' || runtime === undefined) {
        throw new Error(`${source}:${name} has no bytecode`)
      }
      contracts[source][name] = {
        abi: contract.abi ?? [],
        creation: toHex(creation),
        runtime: toHex(runtime),
        immutableReferences:
          contract.evm?.deployedBytecode?.immutableReferences ?? {},
      }
    }
  }
  return { longVersion: compilerLongVersion(), input, contracts }
}

function contractAt(
  bundle: CompiledBundle,
  source: string,
  name: string,
): CompiledContract {
  const contract = bundle.contracts[source]?.[name]
  if (contract === undefined) {
    throw new Error(`${source}:${name} is not in the compiler output`)
  }
  return contract
}

interface PackedRelease {
  root: string
  releaseDir: string
  artifactPath: string
}

/**
 * Write a packed release. The manifest digest matches the artifact
 * bytes, and the standard-json digest matches the bundle. The audit
 * command accepts this tree. The recompile must still decide from the
 * fully qualified name.
 */
function writePackedRelease(options: {
  sources: Record<string, string>
  bytecodeFrom: { source: string; name: string }
  manifestFullyQualifiedName: string
}): PackedRelease {
  const bundle = compileBundle(options.sources)
  const selected = contractAt(
    bundle,
    options.bytecodeFrom.source,
    options.bytecodeFrom.name,
  )
  const root = mkdtempSync(join(tmpdir(), 'ambiguous-name-'))
  roots.push(root)
  const releaseDir = join(root, 'releases', 'token')
  mkdirSync(join(releaseDir, 'artifacts'), { recursive: true })
  mkdirSync(join(releaseDir, 'abi'), { recursive: true })

  writeFileSync(
    join(root, 'contract-artifacts.config.json'),
    JSON.stringify({
      schemaVersion: '1.0',
      defaultRelease: RELEASE_ID,
      releases: {
        [RELEASE_ID]: {
          chainFamily: 'evm',
          releaseDir: 'releases/token',
          releasedAt: '2026-01-01',
          source: { commit: COMMIT },
          audit: { status: 'unaudited' },
          artifacts: ['Token'],
          callSurfaces: [],
          vendorCopies: [],
        },
      },
    }),
  )

  const artifactPath = join(releaseDir, 'artifacts', 'Token.json')
  writeFileSync(
    artifactPath,
    JSON.stringify({
      abi: selected.abi,
      bytecode: selected.creation,
      deployedBytecode: selected.runtime,
      immutableReferences: selected.immutableReferences,
    }),
  )
  writeFileSync(
    join(releaseDir, 'abi', 'Token.json'),
    JSON.stringify(selected.abi),
  )

  const verificationBundle = {
    solcLongVersion: bundle.longVersion,
    input: bundle.input,
  }
  writeFileSync(
    join(releaseDir, 'verification-source-codes.json'),
    JSON.stringify(verificationBundle),
  )

  const manifest: Manifest = {
    schemaVersion: '1.0',
    releaseId: RELEASE_ID,
    chainFamily: 'evm',
    releasedAt: '2026-01-01',
    audit: { status: 'unaudited' },
    source: { commit: COMMIT },
    build: {
      kind: 'solc-standard-json',
      compilerLongVersion: bundle.longVersion,
      standardJson: {
        path: 'verification-source-codes.json',
        sha256: sha256Canonical(verificationBundle),
      },
    },
    artifacts: [
      {
        name: 'Token',
        fullyQualifiedName: options.manifestFullyQualifiedName,
        abi: {
          path: 'abi/Token.json',
          sha256: sha256Canonical(selected.abi),
          entryCount: selected.abi.length,
        },
        creationCode: {
          sha256: sha256HexBytes(selected.creation),
          length: selected.creation.slice(2).length / 2,
        },
        runtimeCode: {
          sha256: sha256MaskedRuntime(
            selected.runtime,
            selected.immutableReferences,
          ),
          length: selected.runtime.slice(2).length / 2,
          immutableReferences: selected.immutableReferences,
        },
        reproduced: true,
      },
    ],
    callSurfaces: [],
  }
  parseManifest(manifest)
  writeFileSync(
    join(releaseDir, 'manifest.json'),
    canonicalize(manifest),
    'utf8',
  )
  writeTypedAbiModules(releaseDir)

  const audit = auditRelease(RELEASE_ID, root)
  if (!audit.ok) {
    throw new Error(
      audit.findings
        .filter(finding => !finding.ok)
        .map(finding => `${finding.path}: ${finding.message}`)
        .join('\n'),
    )
  }

  return { root, releaseDir, artifactPath }
}

async function verifyPacked(root: string): Promise<{
  code: number
  proofBOk: boolean
  reproduced: boolean[]
}> {
  const report = await verifyRelease({
    releaseId: RELEASE_ID,
    configRoot: root,
    skipProofA: true,
  })
  const code = await run([
    'verify',
    '--release',
    RELEASE_ID,
    '--config-root',
    root,
    '--skip-proof-a',
  ])
  return {
    code,
    proofBOk: report.proofB.ok,
    reproduced: report.proofB.artifacts.map(artifact => artifact.reproduced),
  }
}

describe('release recompile contract name', () => {
  it('accepts bytecode from the single contract the manifest names', async () => {
    const packed = writePackedRelease({
      sources: {
        'contracts/Token.sol': tokenSource(1),
      },
      bytecodeFrom: { source: 'contracts/Token.sol', name: 'Token' },
      manifestFullyQualifiedName: 'contracts/Token.sol:Token',
    })

    const result = await verifyPacked(packed.root)

    expect(result.proofBOk).toBe(true)
    expect(result.reproduced).toEqual([true])
    expect(result.code).toBe(0)
  })

  it('accepts a manifest path other than contracts/Token.sol:Token', async () => {
    const source = 'contracts/audited/Token.sol'
    const packed = writePackedRelease({
      sources: { [source]: tokenSource(1) },
      bytecodeFrom: { source, name: 'Token' },
      manifestFullyQualifiedName: `${source}:Token`,
    })

    const result = await verifyPacked(packed.root)

    expect(result.proofBOk).toBe(true)
    expect(result.reproduced).toEqual([true])
    expect(result.code).toBe(0)
  })

  it('rejects creation code compiled from a file the manifest does not name', async () => {
    const manifestSource = 'contracts/Token.sol'
    const otherSource = 'contracts/other/Token.sol'
    const bundle = compileBundle({
      [manifestSource]: RENAMED_SOURCE,
      [otherSource]: tokenSource(2),
    })
    expect(bundle.contracts[manifestSource]?.Token).toBeUndefined()
    const substitute = contractAt(bundle, otherSource, 'Token')
    const packed = writePackedRelease({
      sources: {
        [manifestSource]: RENAMED_SOURCE,
        [otherSource]: tokenSource(2),
      },
      bytecodeFrom: { source: otherSource, name: 'Token' },
      manifestFullyQualifiedName: `${manifestSource}:Token`,
    })
    const artifact = JSON.parse(readFileSync(packed.artifactPath, 'utf8')) as {
      bytecode: string
    }
    expect(artifact.bytecode).toBe(substitute.creation)
    expect(artifact.bytecode).not.toBe(
      bundle.contracts[manifestSource]?.Token?.creation,
    )
    const before = readFileSync(packed.artifactPath)

    const result = await verifyPacked(packed.root)

    expect(readFileSync(packed.artifactPath).equals(before)).toBe(true)
    expect(result.proofBOk).toBe(false)
    expect(result.reproduced).toEqual([false])
    expect(result.code).toBe(1)
  })

  it('rejects two compiler outputs that share a short name', async () => {
    const manifestSource = 'contracts/Token.sol'
    const otherSource = 'contracts/other/Token.sol'
    const bundle = compileBundle({
      [manifestSource]: tokenSource(1),
      [otherSource]: tokenSource(2),
    })
    const named = contractAt(bundle, manifestSource, 'Token')
    const other = contractAt(bundle, otherSource, 'Token')
    expect(named.creation).not.toBe(other.creation)
    const packed = writePackedRelease({
      sources: {
        [manifestSource]: tokenSource(1),
        [otherSource]: tokenSource(2),
      },
      bytecodeFrom: { source: manifestSource, name: 'Token' },
      manifestFullyQualifiedName: `${manifestSource}:Token`,
    })

    const result = await verifyPacked(packed.root)

    expect(result.proofBOk).toBe(false)
    expect(result.reproduced).toEqual([false])
    expect(result.code).toBe(1)
  })

  it('rejects bytecode from contracts/Token.sol when the manifest names another path', async () => {
    const manifestSource = 'contracts/audited/Token.sol'
    const synthesizedSource = 'contracts/Token.sol'
    const bundle = compileBundle({
      [manifestSource]: tokenSource(1),
      [synthesizedSource]: tokenSource(2),
    })
    const named = contractAt(bundle, manifestSource, 'Token')
    const synthesized = contractAt(bundle, synthesizedSource, 'Token')
    expect(named.creation).not.toBe(synthesized.creation)
    const packed = writePackedRelease({
      sources: {
        [manifestSource]: tokenSource(1),
        [synthesizedSource]: tokenSource(2),
      },
      bytecodeFrom: { source: synthesizedSource, name: 'Token' },
      manifestFullyQualifiedName: `${manifestSource}:Token`,
    })
    const artifact = JSON.parse(readFileSync(packed.artifactPath, 'utf8')) as {
      bytecode: string
    }
    expect(artifact.bytecode).toBe(synthesized.creation)

    const result = await verifyPacked(packed.root)

    expect(result.proofBOk).toBe(false)
    expect(result.reproduced).toEqual([false])
    expect(result.code).toBe(1)
  })

  it('does not pack a release whose manifest path does not emit the contract', async () => {
    const packed = writePackedRelease({
      sources: {
        'contracts/Token.sol': RENAMED_SOURCE,
        'contracts/other/Token.sol': tokenSource(2),
      },
      bytecodeFrom: { source: 'contracts/other/Token.sol', name: 'Token' },
      manifestFullyQualifiedName: 'contracts/Token.sol:Token',
    })
    const outDir = join(packed.root, 'packed-out')

    const code = await run([
      'pack',
      '--release',
      RELEASE_ID,
      '--config-root',
      packed.root,
      '--out-dir',
      outDir,
      '--skip-proof-a',
    ])

    expect(code).toBe(1)
    expect(existsSync(join(outDir, 'manifest.json'))).toBe(false)
    expect(existsSync(join(outDir, 'artifacts', 'Token.json'))).toBe(false)
  })

  it('does not accept a build when contracts/Token.sol does not emit Token', async () => {
    const otherSource = 'contracts/other/Token.sol'
    const bundle = compileBundle({
      'contracts/Token.sol': RENAMED_SOURCE,
      [otherSource]: tokenSource(2),
    })
    const substitute = contractAt(bundle, otherSource, 'Token')
    const root = mkdtempSync(join(tmpdir(), 'ambiguous-build-'))
    roots.push(root)
    writeFileSync(
      join(root, 'contract-artifacts.config.json'),
      JSON.stringify({
        schemaVersion: '1.0',
        defaultRelease: RELEASE_ID,
        releases: {
          [RELEASE_ID]: {
            chainFamily: 'evm',
            releasedAt: '2026-01-01',
            source: { commit: COMMIT },
            audit: { status: 'unaudited' },
            artifacts: ['Token'],
            callSurfaces: [],
            vendorCopies: [],
          },
        },
      }),
    )
    const artifactsDir = join(root, 'hardhat')
    mkdirSync(join(artifactsDir, 'build-info'), { recursive: true })
    mkdirSync(join(artifactsDir, 'contracts', 'Token.sol'), { recursive: true })
    writeFileSync(
      join(artifactsDir, 'build-info', 'token.json'),
      JSON.stringify({
        solcLongVersion: bundle.longVersion,
        input: bundle.input,
      }),
    )
    writeFileSync(
      join(artifactsDir, 'contracts', 'Token.sol', 'Token.json'),
      JSON.stringify({
        abi: substitute.abi,
        bytecode: substitute.creation,
        deployedBytecode: substitute.runtime,
      }),
    )
    const outDir = join(root, 'built')

    const code = await run([
      'build',
      '--release',
      RELEASE_ID,
      '--artifacts-dir',
      artifactsDir,
      '--out-dir',
      outDir,
      '--config-root',
      root,
      '--skip-proof-a',
    ])

    expect(code).toBe(1)
  })
})

describe('installed compiler', () => {
  it('reports the solc version the CLI package pins', () => {
    const pkg = JSON.parse(
      readFileSync(join(__dirname, '..', 'package.json'), 'utf8'),
    ) as { devDependencies: { solc: string } }
    expect(compilerLongVersion().startsWith(pkg.devDependencies.solc)).toBe(
      true,
    )
  })
})
