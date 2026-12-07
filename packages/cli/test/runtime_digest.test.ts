/**
 * Tests for the on-chain runtime digest.
 * The digest must be the deployed runtime.
 * A match on creation code is a failed check.
 */

import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  compareArtifact,
  evmAdapter,
  setSolcForTests,
} from '../src/adapters/evm'
import type { ArtifactInput } from '../src/adapters/types'
import {
  loadArtifactFile,
  loadJson,
  type LoadedArtifact,
} from '../src/artifacts'
import { buildRelease } from '../src/build'
import { run } from '../src/cli'
import type { ReleaseCatalogEntry } from '../src/config'
import {
  hexToBytes,
  hexToUint8Array,
  parseManifest,
  sha256HexBytes,
  sha256MaskedRuntime,
  uint8ToHex,
  type Manifest,
} from '../src/manifest'
import { verifyLoadedRelease, type VerifyReport } from '../src/verify'
import { verifyDeployedBytecode, verifyOnchain } from '../src/verify_onchain'

const ROOT = join(__dirname, '..', '..', '..')
const COMMIT = '45b32eaeea1d96f1f64ef0d74796a5a80ec154ce'
const ADDRESS = '0x0000000000000000000000000000000000000001'
const RPC = 'http://127.0.0.1:8545'

const VULNERABLE = [
  {
    dir: 'v5',
    releaseId: 'evm/comakery_security_token_v5/2026-09-17-quantstamp',
  },
  {
    dir: 'recallable-payment',
    releaseId: 'evm/recallable_payment/v1.0.0',
  },
] as const

interface CodeRow {
  record: Manifest['artifacts'][number]
  artifact: LoadedArtifact
  creationHex: string
  runtimeHex: string
  refs: Record<string, Array<{ start: number; length: number }>>
}

interface CompiledRelease {
  dir: string
  releaseId: string
  manifest: Manifest
  byName: Map<string, CodeRow>
}

interface MatchResult {
  match: boolean
  actualSha256: string
  expectedSha256: string
  message: string
}

function releaseDir(dir: string): string {
  return join(ROOT, 'releases', dir)
}

function loadPacked(dir: string): {
  manifest: Manifest
  artifacts: Map<string, LoadedArtifact>
} {
  const packed = releaseDir(dir)
  const manifest = parseManifest(loadJson(join(packed, 'manifest.json')))
  const artifacts = new Map(
    manifest.artifacts.map(record => [
      record.name,
      loadArtifactFile(
        join(packed, 'artifacts', `${record.name}.json`),
        record.name,
      ),
    ]),
  )
  return { manifest, artifacts }
}

function hasRanges(
  refs: Record<string, Array<{ start: number; length: number }>> | undefined,
): boolean {
  if (refs === undefined) {
    return false
  }
  return Object.values(refs).some(ranges => ranges.length > 0)
}

function fillImmutableRanges(
  runtimeHex: string,
  refs: Record<string, Array<{ start: number; length: number }>>,
): string {
  const bytes = hexToUint8Array(runtimeHex)
  for (const ranges of Object.values(refs)) {
    for (const range of ranges) {
      for (
        let index = range.start;
        index < range.start + range.length;
        index++
      ) {
        bytes[index] = bytes[index] === 0xab ? 0xcd : 0xab
      }
    }
  }
  return `0x${uint8ToHex(bytes)}`
}

const PASS_MESSAGES = [
  'on-chain runtime matches the audited release',
  'runtime bytecode matches the audited release',
]

function assertDecision(
  result: MatchResult,
  suppliedDigest: string,
  shouldMatch: boolean,
): void {
  expect(result.actualSha256).toBe(suppliedDigest)
  expect(result.match).toBe(result.actualSha256 === result.expectedSha256)
  expect(result.match).toBe(shouldMatch)
  if (shouldMatch) {
    expect(PASS_MESSAGES).toContain(result.message)
  } else {
    expect(PASS_MESSAGES).not.toContain(result.message)
  }
}

async function decide(
  runCheck: () => Promise<MatchResult> | MatchResult,
  suppliedDigest: string,
  shouldMatch: boolean,
): Promise<void> {
  let result: MatchResult
  try {
    result = await runCheck()
  } catch (error) {
    if (shouldMatch) {
      throw error
    }
    expect(error).toBeInstanceOf(Error)
    return
  }
  assertDecision(result, suppliedDigest, shouldMatch)
}

async function withFetch(
  runtimeHex: string,
  body: () => Promise<void>,
): Promise<void> {
  const previous = global.fetch
  global.fetch = jest.fn(async () => ({
    ok: true,
    json: async () => ({ result: runtimeHex }),
  })) as unknown as typeof fetch
  try {
    await body()
  } finally {
    global.fetch = previous
  }
}

async function expectChecked(
  manifest: Manifest,
  name: string,
  runtimeHex: string,
  shouldMatch: boolean,
): Promise<void> {
  const expected = manifest.artifacts.find(artifact => artifact.name === name)
  if (expected === undefined) {
    throw new Error(`missing ${name}`)
  }
  const refs = expected.runtimeCode.immutableReferences ?? {}
  const digest = sha256MaskedRuntime(runtimeHex, refs)
  await decide(
    () => verifyDeployedBytecode({ runtimeHex, expected }),
    digest,
    shouldMatch,
  )
  await decide(
    () => evmAdapter.verifyDeployed({ runtimeHex, expected }),
    digest,
    shouldMatch,
  )
  await withFetch(runtimeHex, async () => {
    await decide(
      () =>
        verifyOnchain({
          rpcUrl: RPC,
          address: ADDRESS,
          contractName: name,
          manifest,
        }),
      digest,
      shouldMatch,
    )
  })
}

async function runCli(
  args: string[],
): Promise<{ code: number; logs: string[] }> {
  const logs: string[] = []
  const log = jest.spyOn(console, 'log').mockImplementation(line => {
    logs.push(String(line))
  })
  const error = jest.spyOn(console, 'error').mockImplementation(() => undefined)
  try {
    const code = await run(args)
    return { code, logs }
  } catch (caught) {
    expect(caught).toBeInstanceOf(Error)
    return { code: 1, logs }
  } finally {
    log.mockRestore()
    error.mockRestore()
  }
}

function catalog(): ReleaseCatalogEntry {
  return {
    releaseId: 'evm/test/1',
    configRoot: ROOT,
    chainFamily: 'evm',
    source: { commit: COMMIT },
    audit: { status: 'unaudited' },
    artifacts: ['AccessControl'],
    callSurfaces: [],
    vendorCopies: [],
  }
}

function accessControl(bytecode: string, deployed?: string): LoadedArtifact {
  const artifact: LoadedArtifact = {
    name: 'AccessControl',
    fullyQualifiedName: 'contracts/AccessControl.sol:AccessControl',
    abi: [{ type: 'function', name: 'admin', inputs: [] }],
    bytecode,
    path: 'AccessControl.json',
    raw: {},
  }
  if (deployed !== undefined) {
    artifact.deployedBytecode = deployed
    artifact.immutableReferences = { '7': [{ start: 1, length: 1 }] }
  }
  return artifact
}

const bundle = {
  solcLongVersion: '0.8.28+commit.7893614a',
  input: { language: 'Solidity', sources: {}, settings: {} },
}

function compilerOutput(runtimeObject: string): string {
  return JSON.stringify({
    contracts: {
      'contracts/AccessControl.sol': {
        AccessControl: {
          evm: {
            bytecode: { object: '1122' },
            deployedBytecode: {
              object: runtimeObject,
              immutableReferences: { '7': [{ start: 1, length: 1 }] },
            },
          },
        },
      },
    },
  })
}

function writeConfig(dir: string, artifact: Record<string, unknown>): void {
  mkdirSync(join(dir, 'releases', 'demo', 'artifacts'), { recursive: true })
  writeFileSync(
    join(dir, 'contract-artifacts.config.json'),
    JSON.stringify({
      schemaVersion: '1.0',
      defaultRelease: 'evm/test/1',
      releases: {
        'evm/test/1': {
          chainFamily: 'evm',
          releaseDir: 'releases/demo',
          source: { commit: COMMIT },
          audit: { status: 'unaudited' },
          artifacts: ['AccessControl'],
          callSurfaces: [],
        },
      },
    }),
  )
  writeFileSync(
    join(dir, 'releases', 'demo', 'artifacts', 'AccessControl.json'),
    JSON.stringify(artifact),
  )
  writeFileSync(
    join(dir, 'releases', 'demo', 'verification-source-codes.json'),
    JSON.stringify(bundle),
  )
}

describe('runtime digest gate', () => {
  afterEach(() => {
    setSolcForTests(undefined)
  })

  it('does not treat a creation-code match as a reproduced runtime', () => {
    const artifact: ArtifactInput = {
      name: 'AccessControl',
      fullyQualifiedName: 'contracts/AccessControl.sol:AccessControl',
      abi: [],
      bytecode: '0x1122',
    }
    const result = compareArtifact(artifact, {
      evm: {
        bytecode: { object: '1122' },
        deployedBytecode: {
          object: '3344',
          immutableReferences: { '1': [{ start: 0, length: 1 }] },
        },
      },
    })
    expect(result.reproduced).toBe(false)
    expect(result.creationCode).toBe('0x1122')
    expect(result.runtimeCode).toBe('0x3344')
    expect(result.immutableReferences).toEqual({
      '1': [{ start: 0, length: 1 }],
    })
  })

  it('accepts a runtime that matches the deployed bytecode field', () => {
    const result = compareArtifact(
      {
        name: 'AccessControl',
        fullyQualifiedName: 'contracts/AccessControl.sol:AccessControl',
        abi: [],
        bytecode: '0x1122',
        deployedBytecode: '0x3344',
      },
      {
        evm: {
          bytecode: { object: '1122' },
          deployedBytecode: { object: '3344' },
        },
      },
    )
    expect(result.reproduced).toBe(true)
    expect(result.runtimeCode).toBe('0x3344')
  })

  it('does not pass proof B without deployed bytecode', async () => {
    const refs = { '7': [{ start: 1, length: 1 }] }
    const runtime = '0x334455'
    setSolcForTests({
      compile: () => compilerOutput('334455'),
      version: () => '0.8.28+commit.7893614a.Emscripten.clang',
    })
    let report: VerifyReport | undefined
    try {
      report = await verifyLoadedRelease({
        entry: catalog(),
        artifacts: [accessControl('0x1122')],
        bundle,
        skipProofA: true,
        allowUnreproduced: ['AccessControl'],
      })
    } catch (error) {
      expect(error).toBeInstanceOf(Error)
      return
    }
    expect(report.proofB.ok).toBe(false)
    const art = report.manifest.artifacts[0]
    expect(art.reproduced).toBe(false)
    expect(art.runtimeCode.sha256).toBe(sha256MaskedRuntime(runtime, refs))
    expect(art.runtimeCode.sha256).not.toBe(sha256HexBytes('0x1122'))
  })

  it('records deployed bytecode when compile is skipped', async () => {
    const report = await verifyLoadedRelease({
      entry: catalog(),
      artifacts: [accessControl('0x1122', '0x334455')],
      bundle,
      skipCompile: true,
      skipProofA: true,
    })
    const art = report.manifest.artifacts[0]
    const refs = { '7': [{ start: 1, length: 1 }] }
    expect(art.runtimeCode.sha256).toBe(sha256MaskedRuntime('0x334455', refs))
    expect(art.runtimeCode.sha256).not.toBe(art.creationCode.sha256)
    expect(art.reproduced).toBe(false)
  })

  it('does not record creation code as the runtime when compile is skipped', async () => {
    let report: VerifyReport | undefined
    try {
      report = await verifyLoadedRelease({
        entry: catalog(),
        artifacts: [accessControl('0x1122')],
        bundle,
        skipCompile: true,
        skipProofA: true,
        allowUnreproduced: ['AccessControl'],
      })
    } catch (error) {
      expect(error).toBeInstanceOf(Error)
      return
    }
    expect(report.proofB.ok).toBe(false)
    const art = report.manifest.artifacts[0]
    expect(art.reproduced).toBe(false)
    expect(art.runtimeCode.sha256).not.toBe(art.creationCode.sha256)
  })

  it('does not match an unreproduced manifest when the hash is equal', async () => {
    const runtime = '0x112233'
    const manifest = manifestFor(false, runtime)
    await expectChecked(manifest, 'AccessControl', runtime, false)
  })

  it('matches a reproduced manifest when the hash is equal', async () => {
    const runtime = '0x112233'
    const manifest = manifestFor(true, runtime)
    await expectChecked(manifest, 'AccessControl', runtime, true)
  })

  it('v5.1 accepts deployed bytecode and rejects creation code', async () => {
    const packed = loadPacked('v5.1')
    for (const record of packed.manifest.artifacts) {
      const artifact = packed.artifacts.get(record.name)
      if (artifact?.deployedBytecode === undefined) {
        throw new Error(`${record.name} has no deployed bytecode`)
      }
      await expectChecked(
        packed.manifest,
        record.name,
        artifact.deployedBytecode,
        true,
      )
      await expectChecked(
        packed.manifest,
        record.name,
        artifact.bytecode,
        false,
      )
    }
    const manifestPath = join(releaseDir('v5.1'), 'manifest.json')
    const artifact = packed.artifacts.get('AccessControl')
    if (artifact?.deployedBytecode === undefined) {
      throw new Error('AccessControl has no deployed bytecode')
    }
    const args = onchainArgs(
      'evm/comakery_security_token_v5_1/2026-11-16-halborn',
      manifestPath,
      'AccessControl',
    )
    await withFetch(artifact.bytecode, async () => {
      const outcome = await runCli(args)
      expect(outcome.code).not.toBe(0)
      expect(outcome.logs.some(line => line.includes('PASS'))).toBe(false)
    })
    await withFetch(artifact.deployedBytecode, async () => {
      const outcome = await runCli(args)
      expect(outcome.code).toBe(0)
      expect(outcome.logs.some(line => line.includes('PASS'))).toBe(true)
    })
  })

  it('verify does not pass a release that omits deployed bytecode', async () => {
    for (const item of VULNERABLE) {
      const names = loadPacked(item.dir).manifest.artifacts.map(
        artifact => artifact.name,
      )
      const args = [
        'verify',
        '--release',
        item.releaseId,
        '--skip-compile',
        '--skip-proof-a',
        '--config-root',
        ROOT,
      ]
      for (const name of names) {
        args.push('--allow-unreproduced', name)
      }
      const outcome = await runCli(args)
      expect(outcome.code).not.toBe(0)
    }
  })

  it('pack does not write a creation-code runtime digest', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pack-bad-'))
    const out = mkdtempSync(join(tmpdir(), 'pack-out-'))
    try {
      writeConfig(dir, {
        abi: [{ type: 'function', name: 'admin', inputs: [] }],
        bytecode: '0x1122',
        deployedBytecode: null,
      })
      const outcome = await runCli([
        'pack',
        '--release',
        'evm/test/1',
        '--out-dir',
        out,
        '--skip-compile',
        '--skip-proof-a',
        '--allow-unreproduced',
        'AccessControl',
        '--config-root',
        dir,
      ])
      expect(outcome.code).not.toBe(0)
      expect(existsSync(join(out, 'manifest.json'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(out, { recursive: true, force: true })
    }
  })

  it('pack stores deployed bytecode when the field is present', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pack-ok-'))
    const out = mkdtempSync(join(tmpdir(), 'pack-ok-out-'))
    try {
      writeConfig(dir, {
        abi: [{ type: 'function', name: 'admin', inputs: [] }],
        bytecode: '0x1122',
        deployedBytecode: '0x3344',
      })
      const outcome = await runCli([
        'pack',
        '--release',
        'evm/test/1',
        '--out-dir',
        out,
        '--skip-compile',
        '--skip-proof-a',
        '--config-root',
        dir,
      ])
      expect(outcome.code).toBe(0)
      const manifest = parseManifest(loadJson(join(out, 'manifest.json')))
      const art = manifest.artifacts[0]
      expect(art.runtimeCode.sha256).toBe(sha256MaskedRuntime('0x3344', {}))
      expect(art.runtimeCode.sha256).not.toBe(art.creationCode.sha256)
      expect(art.reproduced).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(out, { recursive: true, force: true })
    }
  })

  it('build does not accept a release without deployed bytecode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'build-bad-'))
    const artifacts = join(dir, 'hh')
    const out = join(dir, 'out')
    try {
      writeConfig(dir, {
        abi: [{ type: 'function', name: 'admin', inputs: [] }],
        bytecode: '0x1122',
      })
      mkdirSync(join(artifacts, 'build-info'), { recursive: true })
      mkdirSync(join(artifacts, 'contracts', 'AccessControl.sol'), {
        recursive: true,
      })
      writeFileSync(
        join(artifacts, 'build-info', 'aaa.json'),
        JSON.stringify({
          solcLongVersion: '0.8.28+commit.7893614a',
          input: {
            language: 'Solidity',
            sources: {
              'contracts/AccessControl.sol': {
                content: 'pragma solidity ^0.8.0;',
              },
            },
            settings: {},
          },
        }),
      )
      writeFileSync(
        join(artifacts, 'contracts', 'AccessControl.sol', 'AccessControl.json'),
        JSON.stringify({
          abi: [{ type: 'function', name: 'admin', inputs: [] }],
          bytecode: '0x1122',
        }),
      )
      let result: { reproduced: boolean } | undefined
      let thrown: unknown
      try {
        result = await buildRelease({
          releaseId: 'evm/test/1',
          artifactsDir: artifacts,
          outDir: out,
          configRoot: dir,
          skipCompile: true,
          skipProofA: true,
          allowUnreproduced: ['AccessControl'],
        })
      } catch (error) {
        thrown = error
      }
      if (thrown !== undefined) {
        expect(thrown).toBeInstanceOf(Error)
      } else {
        expect(result?.reproduced).toBe(false)
      }
      const manifestPath = join(out, 'manifest.json')
      if (existsSync(manifestPath)) {
        const manifest = parseManifest(loadJson(manifestPath))
        const art = manifest.artifacts[0]
        expect(art.runtimeCode.sha256).not.toBe(art.creationCode.sha256)
        expect(art.reproduced).toBe(false)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

function manifestFor(reproduced: boolean, runtimeHex: string): Manifest {
  const runtimeSha = sha256MaskedRuntime(runtimeHex, {})
  return {
    schemaVersion: '1.0',
    releaseId: 'evm/test/1',
    chainFamily: 'evm',
    audit: { status: 'unaudited' },
    source: { commit: COMMIT },
    build: {
      kind: 'solc-standard-json',
      compilerLongVersion: '0.8.28+commit.7893614a',
      standardJson: {
        path: 'verification-source-codes.json',
        sha256: 'ab'.repeat(32),
      },
    },
    artifacts: [
      {
        name: 'AccessControl',
        fullyQualifiedName: 'contracts/AccessControl.sol:AccessControl',
        abi: { path: 'abi/AccessControl.json', sha256: 'cd'.repeat(32) },
        creationCode: { sha256: 'ef'.repeat(32), length: 2 },
        runtimeCode: {
          sha256: runtimeSha,
          length: hexToBytes(runtimeHex).length,
        },
        reproduced,
      },
    ],
    callSurfaces: [],
  }
}

function onchainArgs(
  releaseId: string,
  manifestPath: string,
  contractName: string,
): string[] {
  return [
    'verify-onchain',
    '--release',
    releaseId,
    '--manifest',
    manifestPath,
    '--contract',
    contractName,
    '--address',
    ADDRESS,
    '--rpc',
    RPC,
    '--config-root',
    ROOT,
  ]
}

describe('published creation code', () => {
  const compiled: CompiledRelease[] = []

  beforeAll(async () => {
    setSolcForTests(undefined)
    for (const item of VULNERABLE) {
      const packedDir = releaseDir(item.dir)
      const bundleFile = loadJson(
        join(packedDir, 'verification-source-codes.json'),
      ) as { input: Record<string, unknown>; solcLongVersion: string }
      const manifest = parseManifest(loadJson(join(packedDir, 'manifest.json')))
      const artifacts = manifest.artifacts.map(record =>
        loadArtifactFile(
          join(packedDir, 'artifacts', `${record.name}.json`),
          record.name,
        ),
      )
      const results = await evmAdapter.reproduce({
        standardJson: bundleFile.input,
        compilerLongVersion: bundleFile.solcLongVersion,
        artifacts,
      })
      const byName = new Map<string, CodeRow>()
      for (const record of manifest.artifacts) {
        const artifact = artifacts.find(item => item.name === record.name)
        const result = results.find(item => item.name === record.name)
        if (artifact === undefined || result === undefined) {
          throw new Error(`${item.dir} ${record.name} is absent`)
        }
        if (result.creationCode === '0x' || result.runtimeCode === '0x') {
          throw new Error(
            `${item.dir} ${record.name}: ${result.message ?? 'empty code'}`,
          )
        }
        byName.set(record.name, {
          record,
          artifact,
          creationHex: result.creationCode,
          runtimeHex: result.runtimeCode,
          refs: result.immutableReferences,
        })
      }
      compiled.push({
        dir: item.dir,
        releaseId: item.releaseId,
        manifest,
        byName,
      })
    }
  }, 300000)

  it('stores the compiler runtime in the manifest and the artifact', () => {
    for (const release of compiled) {
      for (const [name, row] of release.byName) {
        expect(sha256HexBytes(row.creationHex)).not.toBe(
          sha256HexBytes(row.runtimeHex),
        )
        expect(sha256HexBytes(row.creationHex)).toBe(
          sha256HexBytes(row.artifact.bytecode),
        )
        expect(row.artifact.deployedBytecode).toEqual(expect.any(String))
        expect(sha256HexBytes(row.artifact.deployedBytecode ?? '')).toBe(
          sha256HexBytes(row.runtimeHex),
        )
        expect(row.record.reproduced).toBe(true)
        expect(row.record.creationCode.sha256).toBe(
          sha256HexBytes(row.creationHex),
        )
        expect(row.record.runtimeCode.sha256).toBe(
          sha256MaskedRuntime(row.runtimeHex, row.refs),
        )
        expect(row.record.runtimeCode.sha256).not.toBe(
          row.record.creationCode.sha256,
        )
        expect(row.record.runtimeCode.length).toBe(
          hexToBytes(row.runtimeHex).length,
        )
        expect(row.record.runtimeCode.immutableReferences ?? {}).toEqual(
          row.refs,
        )
        expect(name).toBe(row.record.name)
      }
    }
  })

  it('does not accept creation code as the audited runtime', async () => {
    for (const release of compiled) {
      for (const [name, row] of release.byName) {
        await expectChecked(
          release.manifest,
          name,
          row.artifact.bytecode,
          false,
        )
      }
    }
  })

  it('accepts the compiler runtime as the audited runtime', async () => {
    for (const release of compiled) {
      for (const [name, row] of release.byName) {
        await expectChecked(release.manifest, name, row.runtimeHex, true)
        const refs = row.record.runtimeCode.immutableReferences ?? {}
        if (hasRanges(refs)) {
          await expectChecked(
            release.manifest,
            name,
            fillImmutableRanges(row.runtimeHex, refs),
            true,
          )
        }
      }
    }
  })

  it('verify-onchain exits 0 only for the compiler runtime', async () => {
    for (const release of compiled) {
      const manifestPath = join(releaseDir(release.dir), 'manifest.json')
      for (const [name, row] of release.byName) {
        const args = onchainArgs(release.releaseId, manifestPath, name)
        await withFetch(row.artifact.bytecode, async () => {
          const outcome = await runCli(args)
          expect(outcome.code).not.toBe(0)
          expect(outcome.logs.some(line => line.includes('PASS'))).toBe(false)
        })
        await withFetch(row.runtimeHex, async () => {
          const outcome = await runCli(args)
          expect(outcome.code).toBe(0)
          expect(outcome.logs.some(line => line.includes('PASS'))).toBe(true)
        })
      }
    }
  })
})
