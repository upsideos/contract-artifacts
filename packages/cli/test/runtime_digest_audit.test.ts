/**
 * The release gate must bind manifest runtime digests to compiler output.
 * These tests fail while a manifest can name other runtime bytecode and
 * the audit, the verify command, and the on-chain check still accept it.
 */

import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { evmAdapter, loadSolc } from '../src/adapters/evm'
import { auditRelease } from '../src/audit'
import {
  loadJson,
  loadReleaseArtifacts,
  loadVerificationBundle,
} from '../src/artifacts'
import { canonicalize } from '../src/canonical'
import { run } from '../src/cli'
import { getRelease } from '../src/config'
import {
  normalizeHex,
  parseManifest,
  sha256MaskedRuntime,
  type Manifest,
} from '../src/manifest'
import { verifyLoadedRelease } from '../src/verify'
import {
  verifyDeployedBytecode,
  verifyOnchainFromUrl,
} from '../src/verify_onchain'
import { writeReleaseFiles } from '../src/pack'

const RELEASE_ID = 'evm/test/runtime-digest'
const COMMIT = '45b32eaeea1d96f1f64ef0d74796a5a80ec154ce'
const SOLC_VERSION = '0.8.28+commit.7893614a'
const CLI_DIR = join(__dirname, '..')
const ADDRESS = '0x1111111111111111111111111111111111111111'

const SOURCE = `pragma solidity 0.8.28;
contract PlainToken {
    uint256 public supply;
    function setSupply(uint256 next) external {
        supply = next;
    }
}
contract GatedToken {
    address public immutable forwarder;
    constructor(address forwarder_) {
        forwarder = forwarder_;
    }
    function ping() external pure returns (uint256) {
        return 1;
    }
}
`

interface ArtifactFile {
  abi: unknown[]
  bytecode: string
  deployedBytecode?: string | null
  immutableReferences?: Record<string, Array<{ start: number; length: number }>>
}

interface CliResult {
  status: number | null
  stdout: string
  stderr: string
}

let honestRoot: string

async function runInProcess(args: string[]): Promise<CliResult> {
  const stdout: string[] = []
  const stderr: string[] = []
  const log = jest.spyOn(console, 'log').mockImplementation(line => {
    stdout.push(String(line))
  })
  const error = jest.spyOn(console, 'error').mockImplementation(line => {
    stderr.push(String(line))
  })
  try {
    const status = await run(args)
    return { status, stdout: stdout.join('\n'), stderr: stderr.join('\n') }
  } finally {
    log.mockRestore()
    error.mockRestore()
  }
}

function runCli(args: string[]): CliResult {
  const result = spawnSync(
    join(CLI_DIR, 'node_modules', '.bin', 'tsx'),
    ['src/cli.ts', ...args],
    { cwd: CLI_DIR, encoding: 'utf8' },
  )
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

function treeDigest(root: string): string {
  const hash = createHash('sha256')
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      const rel = path.slice(root.length + 1)
      if (statSync(path).isDirectory()) {
        hash.update(`dir ${rel}\n`)
        walk(path)
        continue
      }
      hash.update(`file ${rel}\n`)
      hash.update(readFileSync(path))
    }
  }
  walk(root)
  return hash.digest('hex')
}

function releaseDir(root: string): string {
  return join(root, 'releases', 'v5')
}

function manifestPath(root: string): string {
  return join(releaseDir(root), 'manifest.json')
}

function artifactPath(root: string, name: string): string {
  return join(releaseDir(root), 'artifacts', `${name}.json`)
}

function readManifest(root: string): Manifest {
  return parseManifest(loadJson(manifestPath(root)))
}

function writeManifest(root: string, manifest: Manifest): void {
  writeFileSync(manifestPath(root), canonicalize(manifest))
  parseManifest(loadJson(manifestPath(root)))
}

function readArtifact(root: string, name: string): ArtifactFile {
  return loadJson(artifactPath(root, name)) as ArtifactFile
}

function writeArtifact(
  root: string,
  name: string,
  artifact: ArtifactFile,
): void {
  writeFileSync(artifactPath(root, name), canonicalize(artifact))
}

function copyRelease(): string {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-digest-case-'))
  cpSync(honestRoot, dir, { recursive: true })
  return dir
}

function artifactRecord(
  manifest: Manifest,
  name: string,
): Manifest['artifacts'][number] {
  const found = manifest.artifacts.find(item => item.name === name)
  if (found === undefined) {
    throw new Error(`missing ${name}`)
  }
  return found
}

function byteLength(hex: string): number {
  return normalizeHex(hex).length / 2
}

function flipLastByte(hex: string): string {
  const body = normalizeHex(hex)
  const flipped = (parseInt(body.slice(-2), 16) ^ 0xff)
    .toString(16)
    .padStart(2, '0')
  return `0x${body.slice(0, -2)}${flipped}`
}

function zeroDigest(length: number): string {
  return createHash('sha256').update(Buffer.alloc(length)).digest('hex')
}

function fullRange(
  length: number,
): Record<string, Array<{ start: number; length: number }>> {
  return { '0': [{ start: 0, length }] }
}

function partitionedRange(
  length: number,
): Record<string, Array<{ start: number; length: number }>> {
  return {
    head: [{ start: 0, length: length - 1 }],
    tail: [{ start: length - 1, length: 1 }],
  }
}

async function compilerAgrees(root: string): Promise<void> {
  const entry = getRelease(RELEASE_ID, root)
  const bundle = loadVerificationBundle(entry)
  const compiled = await evmAdapter.reproduce({
    standardJson: bundle.input as Record<string, unknown>,
    compilerLongVersion: String(bundle.solcLongVersion),
    artifacts: loadReleaseArtifacts(entry),
  })
  expect(compiled.map(item => item.reproduced)).toEqual([true, true])
}

function standardJson(): Record<string, unknown> {
  return {
    language: 'Solidity',
    sources: {
      'contracts/Token.sol': { content: SOURCE },
    },
    settings: {
      outputSelection: {
        '*': {
          '*': ['abi', 'evm.bytecode', 'evm.deployedBytecode', 'metadata'],
        },
      },
    },
  }
}

async function buildHonestRelease(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'runtime-digest-honest-'))
  const solc = await loadSolc()
  const loaded = solc.version?.() ?? ''
  if (!loaded.startsWith(SOLC_VERSION)) {
    throw new Error(`loaded solc ${loaded}`)
  }
  const input = standardJson()
  const output = JSON.parse(solc.compile(JSON.stringify(input))) as {
    errors?: Array<{ severity?: string; formattedMessage?: string }>
    contracts: Record<
      string,
      Record<
        string,
        {
          abi: unknown[]
          evm: {
            bytecode: { object: string }
            deployedBytecode: {
              object: string
              immutableReferences?: ArtifactFile['immutableReferences']
            }
          }
        }
      >
    >
  }
  const errors = (output.errors ?? []).filter(item => item.severity === 'error')
  if (errors.length > 0) {
    throw new Error(errors.map(item => item.formattedMessage).join('\n'))
  }

  const rel = releaseDir(root)
  mkdirSync(join(rel, 'artifacts'), { recursive: true })
  const contracts = output.contracts['contracts/Token.sol']
  for (const name of ['PlainToken', 'GatedToken']) {
    const compiled = contracts[name]
    const artifact: ArtifactFile = {
      abi: compiled.abi,
      bytecode: `0x${compiled.evm.bytecode.object}`,
      deployedBytecode: `0x${compiled.evm.deployedBytecode.object}`,
      immutableReferences:
        compiled.evm.deployedBytecode.immutableReferences ?? {},
    }
    mkdirSync(join(rel, 'artifacts'), { recursive: true })
    writeFileSync(
      join(rel, 'artifacts', `${name}.json`),
      JSON.stringify(artifact),
    )
  }
  writeFileSync(
    join(rel, 'verification-source-codes.json'),
    JSON.stringify({ solcLongVersion: SOLC_VERSION, input }),
  )
  writeFileSync(
    join(root, 'contract-artifacts.config.json'),
    JSON.stringify({
      schemaVersion: '1.0',
      defaultRelease: RELEASE_ID,
      releases: {
        [RELEASE_ID]: {
          chainFamily: 'evm',
          releaseDir: 'releases/v5',
          releasedAt: '2026-11-16',
          source: { commit: COMMIT },
          audit: {
            status: 'audited',
            auditor: 'Halborn',
            commit: COMMIT,
            completedAt: '2026-09-29',
          },
          artifacts: ['PlainToken', 'GatedToken'],
          callSurfaces: [
            {
              name: 'GatedToken',
              mergedFrom: ['PlainToken', 'GatedToken'],
            },
          ],
        },
      },
    }),
  )

  const entry = getRelease(RELEASE_ID, root)
  const report = await verifyLoadedRelease({
    entry,
    artifacts: loadReleaseArtifacts(entry),
    bundle: loadVerificationBundle(entry),
    skipProofA: true,
  })
  if (!report.proofB.ok) {
    throw new Error(
      report.proofB.artifacts.map(item => item.message ?? item.name).join('; '),
    )
  }
  writeReleaseFiles(
    rel,
    report,
    loadReleaseArtifacts(entry),
    loadVerificationBundle(entry),
  )
  return root
}

function withServer(
  manifest: Manifest,
  runtimeHex: string,
  use: (base: string) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => {
      chunks.push(chunk as Buffer)
    })
    req.on('end', () => {
      if (req.method === 'POST') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          method?: string
        }
        if (body.method !== 'eth_getCode') {
          res.statusCode = 400
          res.end('{}')
          return
        }
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: runtimeHex }))
        return
      }
      if ((req.url ?? '').endsWith('/manifest.json')) {
        res.setHeader('content-type', 'application/json')
        res.end(canonicalize(manifest))
        return
      }
      res.statusCode = 404
      res.end('{}')
    })
  })

  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        reject(new Error('test server has no port'))
        return
      }
      const base = `http://127.0.0.1:${address.port}`
      use(base)
        .then(() => {
          server.close(err => {
            if (err !== undefined) reject(err)
            else resolve()
          })
        })
        .catch(error => {
          server.close(() => {
            reject(error instanceof Error ? error : new Error(String(error)))
          })
        })
    })
  })
}

describe('runtime digest gate', () => {
  beforeAll(async () => {
    honestRoot = await buildHonestRelease()
  }, 60000)

  afterAll(() => {
    if (honestRoot !== undefined) {
      rmSync(honestRoot, { recursive: true, force: true })
    }
  })

  it('accepts a manifest digest that the compiler produced', async () => {
    const root = copyRelease()
    try {
      await compilerAgrees(root)
      const audit = auditRelease(RELEASE_ID, root)
      expect(audit.ok).toBe(true)
      const auditCli = runCli(['audit', '--config-root', root])
      expect(auditCli.status).toBe(0)
      const verifyCli = runCli([
        'verify',
        '--release',
        RELEASE_ID,
        '--config-root',
        root,
        '--skip-proof-a',
      ])
      expect(verifyCli.status).toBe(0)
      expect(verifyCli.stdout).toMatch(/Proof B: PASS/)

      const manifest = readManifest(root)
      const runtime = String(readArtifact(root, 'GatedToken').deployedBytecode)
      const record = artifactRecord(manifest, 'GatedToken')
      const checked = await verifyDeployedBytecode({
        runtimeHex: runtime,
        expected: record,
      })
      expect(checked.match).toBe(true)

      await withServer(manifest, runtime, async base => {
        const cli = await runInProcess([
          'verify-onchain',
          '--release',
          RELEASE_ID,
          '--address',
          ADDRESS,
          '--rpc',
          `${base}/rpc`,
          '--contract',
          'GatedToken',
          '--config-root',
          root,
        ])
        expect(cli.status).toBe(0)
        expect(cli.stdout).toMatch(/GatedToken: PASS/)
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a substituted runtime digest for one artifact', async () => {
    const root = copyRelease()
    try {
      const runtime = String(readArtifact(root, 'GatedToken').deployedBytecode)
      const manifest = readManifest(root)
      const record = artifactRecord(manifest, 'GatedToken')
      const attacker = flipLastByte(runtime)
      const attackerDigest = sha256MaskedRuntime(
        attacker,
        record.runtimeCode.immutableReferences,
      )
      expect(attackerDigest).not.toBe(record.runtimeCode.sha256)
      record.runtimeCode.sha256 = attackerDigest
      record.runtimeCode.length = byteLength(attacker)
      writeManifest(root, manifest)

      await compilerAgrees(root)
      const before = treeDigest(root)
      const library = auditRelease(RELEASE_ID, root)
      const auditAll = runCli(['audit', '--config-root', root])
      const auditOne = runCli([
        'audit',
        '--config-root',
        root,
        '--release',
        RELEASE_ID,
      ])
      const verifyCli = runCli([
        'verify',
        '--release',
        RELEASE_ID,
        '--config-root',
        root,
        '--skip-proof-a',
      ])
      expect(treeDigest(root)).toBe(before)
      expect({
        libraryOk: library.ok,
        auditAll: auditAll.status,
        auditOne: auditOne.status,
        verify: verifyCli.status,
      }).toEqual({
        libraryOk: false,
        auditAll: 1,
        auditOne: 1,
        verify: 1,
      })
      const output = `${auditAll.stdout}${auditOne.stdout}${verifyCli.stdout}${auditAll.stderr}${auditOne.stderr}${verifyCli.stderr}`
      expect(output).toMatch(/GatedToken/)
      expect(output).toMatch(/runtime/i)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a substituted digest when the artifact has no deployed bytecode', async () => {
    const root = copyRelease()
    try {
      const artifact = readArtifact(root, 'PlainToken')
      const runtime = String(artifact.deployedBytecode)
      delete artifact.deployedBytecode
      writeArtifact(root, 'PlainToken', artifact)
      const manifest = readManifest(root)
      const record = artifactRecord(manifest, 'PlainToken')
      const attacker = flipLastByte(runtime)
      record.runtimeCode.sha256 = sha256MaskedRuntime(attacker, {})
      record.runtimeCode.length = byteLength(attacker)
      record.runtimeCode.immutableReferences = {}
      writeManifest(root, manifest)

      await compilerAgrees(root)
      const before = treeDigest(root)
      const auditCli = runCli(['audit', '--config-root', root])
      const verifyCli = runCli([
        'verify',
        '--release',
        RELEASE_ID,
        '--config-root',
        root,
        '--skip-proof-a',
      ])
      expect(treeDigest(root)).toBe(before)
      expect({
        audit: auditCli.status,
        verify: verifyCli.status,
      }).toEqual({ audit: 1, verify: 1 })
      expect(
        `${auditCli.stdout}${verifyCli.stdout}${verifyCli.stderr}`,
      ).toMatch(/PlainToken/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a full-runtime range the compiler did not emit', async () => {
    const root = copyRelease()
    try {
      const runtime = String(readArtifact(root, 'PlainToken').deployedBytecode)
      const length = byteLength(runtime)
      const manifest = readManifest(root)
      const record = artifactRecord(manifest, 'PlainToken')
      record.runtimeCode.immutableReferences = fullRange(length)
      record.runtimeCode.sha256 = zeroDigest(length)
      record.runtimeCode.length = length
      writeManifest(root, manifest)

      await compilerAgrees(root)
      const before = treeDigest(root)
      const library = auditRelease(RELEASE_ID, root)
      const auditCli = runCli(['audit', '--config-root', root])
      const verifyCli = runCli([
        'verify',
        '--release',
        RELEASE_ID,
        '--config-root',
        root,
        '--skip-proof-a',
      ])
      expect(treeDigest(root)).toBe(before)
      expect({
        libraryOk: library.ok,
        audit: auditCli.status,
        verify: verifyCli.status,
      }).toEqual({ libraryOk: false, audit: 1, verify: 1 })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a full-runtime range that the artifact file also lists', async () => {
    const root = copyRelease()
    try {
      const artifact = readArtifact(root, 'PlainToken')
      const runtime = String(artifact.deployedBytecode)
      const length = byteLength(runtime)
      const refs = fullRange(length)
      artifact.immutableReferences = refs
      writeArtifact(root, 'PlainToken', artifact)
      const manifest = readManifest(root)
      const record = artifactRecord(manifest, 'PlainToken')
      record.runtimeCode.immutableReferences = refs
      record.runtimeCode.sha256 = zeroDigest(length)
      record.runtimeCode.length = length
      writeManifest(root, manifest)

      await compilerAgrees(root)
      const before = treeDigest(root)
      const verifyCli = runCli([
        'verify',
        '--release',
        RELEASE_ID,
        '--config-root',
        root,
        '--skip-proof-a',
      ])
      const auditCli = runCli(['audit', '--config-root', root])
      expect(treeDigest(root)).toBe(before)
      expect({ audit: auditCli.status, verify: verifyCli.status }).toEqual({
        audit: 1,
        verify: 1,
      })
      expect(
        `${auditCli.stdout}${verifyCli.stdout}${auditCli.stderr}${verifyCli.stderr}`,
      ).toMatch(/PlainToken/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('does not report a match when one range covers the runtime', async () => {
    const root = copyRelease()
    try {
      const runtime = String(readArtifact(root, 'PlainToken').deployedBytecode)
      const length = byteLength(runtime)
      const manifest = readManifest(root)
      const record = artifactRecord(manifest, 'PlainToken')
      record.runtimeCode.immutableReferences = fullRange(length)
      record.runtimeCode.sha256 = zeroDigest(length)
      record.runtimeCode.length = length
      writeManifest(root, manifest)
      const expected = artifactRecord(readManifest(root), 'PlainToken')
      const other = flipLastByte(runtime)

      const direct = await verifyDeployedBytecode({
        runtimeHex: runtime,
        expected,
      })
      const otherDirect = await verifyDeployedBytecode({
        runtimeHex: other,
        expected,
      })
      const adapter = evmAdapter.verifyDeployed({
        runtimeHex: runtime,
        expected,
      })

      await withServer(readManifest(root), runtime, async base => {
        const fromUrl = await verifyOnchainFromUrl({
          registryUrl: base,
          releaseId: RELEASE_ID,
          rpcUrl: `${base}/rpc`,
          address: ADDRESS,
          contractName: 'PlainToken',
        })
        const onDisk = await runInProcess([
          'verify-onchain',
          '--release',
          RELEASE_ID,
          '--address',
          ADDRESS,
          '--rpc',
          `${base}/rpc`,
          '--contract',
          'PlainToken',
          '--config-root',
          root,
        ])
        const fromRegistry = await runInProcess([
          'verify-onchain',
          '--release',
          RELEASE_ID,
          '--address',
          ADDRESS,
          '--rpc',
          `${base}/rpc`,
          '--contract',
          'PlainToken',
          '--registry-url',
          base,
        ])
        expect({
          direct: direct.match,
          other: otherDirect.match,
          adapter: adapter.match,
          fromUrl: fromUrl.match,
          onDisk: onDisk.status,
          onDiskOut: onDisk.stdout,
          fromRegistry: fromRegistry.status,
          fromRegistryOut: fromRegistry.stdout,
        }).toEqual({
          direct: false,
          other: false,
          adapter: false,
          fromUrl: false,
          onDisk: 1,
          onDiskOut: expect.stringMatching(/PlainToken: FAIL/),
          fromRegistry: 1,
          fromRegistryOut: expect.stringMatching(/PlainToken: FAIL/),
        })
        expect(direct.message).toBe(
          'on-chain runtime does not match the audited release',
        )
        expect(adapter.message).toBe(
          'runtime bytecode does not match the audited release',
        )
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('does not report a match when ranges together cover the runtime', async () => {
    const manifest = readManifest(honestRoot)
    const runtime = String(
      readArtifact(honestRoot, 'PlainToken').deployedBytecode,
    )
    const length = byteLength(runtime)
    const record = artifactRecord(manifest, 'PlainToken')
    record.runtimeCode.immutableReferences = partitionedRange(length)
    record.runtimeCode.sha256 = zeroDigest(length)
    const checked = await verifyDeployedBytecode({
      runtimeHex: runtime,
      expected: record,
    })
    const other = await verifyDeployedBytecode({
      runtimeHex: flipLastByte(runtime),
      expected: record,
    })
    expect(checked.match).toBe(false)
    expect(other.match).toBe(false)
    expect(
      evmAdapter.verifyDeployed({ runtimeHex: runtime, expected: record })
        .match,
    ).toBe(false)
  })

  it('still accepts a difference inside a compiler immutable range', async () => {
    const manifest = readManifest(honestRoot)
    const record = artifactRecord(manifest, 'GatedToken')
    const refs = record.runtimeCode.immutableReferences ?? {}
    const range = Object.values(refs)[0]?.[0]
    if (range === undefined) {
      throw new Error('compiler emitted no immutable range')
    }
    const runtime = String(
      readArtifact(honestRoot, 'GatedToken').deployedBytecode,
    )
    const length = byteLength(runtime)
    expect(range.start + range.length).toBeLessThan(length)
    const bytes = Buffer.from(normalizeHex(runtime), 'hex')
    bytes[range.start] = bytes[range.start] ^ 0xff
    const inside = `0x${bytes.toString('hex')}`
    const outside = flipLastByte(runtime)

    const insideResult = await verifyDeployedBytecode({
      runtimeHex: inside,
      expected: record,
    })
    const outsideResult = await verifyDeployedBytecode({
      runtimeHex: outside,
      expected: record,
    })
    expect(insideResult.match).toBe(true)
    expect(outsideResult.match).toBe(false)
    expect(
      evmAdapter.verifyDeployed({ runtimeHex: inside, expected: record }).match,
    ).toBe(true)
  })
})
