import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { auditRelease } from '../src/audit'
import { sha256Canonical } from '../src/manifest'
import { writeTypedAbiModules } from '../src/typed_abis'

/**
 * The generator copies manifest text into the JavaScript modules that the
 * package publishes. A consumer load of those modules must not run a
 * statement that came from the manifest. The audit compares the modules
 * with the generator, so a module that matches can still be the module
 * that runs.
 */

const CATALOG_ID = 'evm/test/injected'
const COMMIT = 'ab'.repeat(20)
const ABI = [
  {
    type: 'function',
    name: 'balanceOf',
    inputs: [],
    outputs: [],
    stateMutability: 'view',
  },
]
const BUNDLE = {
  input: { language: 'Solidity', sources: {} },
  solcLongVersion: '0.8.28+commit.7893614a',
}

const LINE_BREAKS: Array<[string, string]> = [
  ['line feed', '\n'],
  ['carriage return', '\r'],
  ['carriage return and line feed', '\r\n'],
  ['unicode line separator', '\u2028'],
  ['unicode paragraph separator', '\u2029'],
]

const RELEASE_MODULES = [
  'typed/abis.js',
  'typed/abis.d.ts',
  'typed/merged.js',
  'typed/merged.d.ts',
]

interface PackedRelease {
  root: string
  releaseDir: string
}

function writePackedRelease(options: {
  releaseId: string
  artifactName?: string
  abiPath?: string
  surfaceName?: string
  surfacePath?: string
  withSurface: boolean
}): PackedRelease {
  const root = mkdtempSync(join(tmpdir(), 'typed-abi-'))
  const releaseDir = join(root, 'releases', 'injected')
  const abiPath = options.abiPath ?? 'abi/Token.json'
  const surfacePath = options.surfacePath ?? 'abi/merged/Token.json'
  const abiHash = sha256Canonical(ABI)
  const bundleHash = sha256Canonical(BUNDLE)

  mkdirSync(join(releaseDir, 'abi', 'merged'), { recursive: true })
  writeFileSync(join(releaseDir, 'abi', 'Token.json'), JSON.stringify(ABI))
  writeFileSync(
    join(releaseDir, 'abi', 'merged', 'Token.json'),
    JSON.stringify(ABI),
  )
  writeFileSync(join(releaseDir, abiPath), JSON.stringify(ABI))
  if (options.withSurface) {
    writeFileSync(join(releaseDir, surfacePath), JSON.stringify(ABI))
  }
  writeFileSync(
    join(releaseDir, 'verification-source-codes.json'),
    JSON.stringify(BUNDLE),
  )

  const artifact = {
    name: options.artifactName ?? 'Token',
    fullyQualifiedName: 'contracts/Token.sol:Token',
    abi: { path: abiPath, sha256: abiHash, entryCount: ABI.length },
    creationCode: { sha256: 'c'.repeat(64), length: 1 },
    runtimeCode: { sha256: 'd'.repeat(64), length: 1 },
    reproduced: false,
  }
  const callSurfaces = options.withSurface
    ? [
        {
          name: options.surfaceName ?? 'Token',
          abi: { path: surfacePath, sha256: abiHash },
          mergedFrom: ['Token'],
        },
      ]
    : []

  writeFileSync(
    join(releaseDir, 'manifest.json'),
    JSON.stringify({
      schemaVersion: '1.0',
      releaseId: options.releaseId,
      chainFamily: 'evm',
      audit: { status: 'unaudited' },
      source: {
        repository: 'https://github.com/example/contracts',
        commit: COMMIT,
      },
      build: {
        kind: 'solc-standard-json',
        compilerLongVersion: BUNDLE.solcLongVersion,
        standardJson: {
          path: 'verification-source-codes.json',
          sha256: bundleHash,
        },
      },
      artifacts: [artifact],
      callSurfaces,
    }),
  )
  writeFileSync(
    join(root, 'contract-artifacts.config.json'),
    JSON.stringify({
      schemaVersion: '1.0',
      defaultRelease: CATALOG_ID,
      releases: {
        [CATALOG_ID]: {
          chainFamily: 'evm',
          releaseDir: 'releases/injected',
          source: {
            repository: 'https://github.com/example/contracts',
            commit: COMMIT,
          },
          audit: { status: 'unaudited' },
          artifacts: ['Token'],
          callSurfaces: options.withSurface
            ? [{ name: 'Token', mergedFrom: ['Token'] }]
            : [],
          vendorCopies: [],
        },
      },
    }),
  )
  return { root, releaseDir }
}

function loadMarker(modulePath: string, marker: string): 'ran' | 'safe' {
  // A later line can throw after the statement. Keep the marker.
  const script = [
    'try { require(process.argv[2]) } catch (error) {}',
    'const value = globalThis[process.argv[1]]',
    "process.stdout.write(value === 1 ? 'ran' : 'safe')",
  ].join('\n')
  const result = spawnSync(
    process.execPath,
    ['-e', script, marker, modulePath],
    {
      encoding: 'utf8',
    },
  )
  if (result.stdout !== 'ran' && result.stdout !== 'safe') {
    throw new Error(`Cannot load ${modulePath}: ${result.stderr}`)
  }
  return result.stdout
}

function modulesThatRun(
  packed: PackedRelease,
  marker: string,
  relativePaths: string[],
): { auditOk: boolean | 'threw'; ran: string[] } {
  try {
    writeTypedAbiModules(packed.releaseDir)
  } catch {
    // The generator can reject the manifest. It must not leave a module.
  }
  let auditOk: boolean | 'threw'
  try {
    auditOk = auditRelease(CATALOG_ID, packed.root).ok
  } catch {
    auditOk = 'threw'
  }
  const ran = relativePaths.filter(relativePath => {
    const full = join(packed.releaseDir, relativePath)
    return existsSync(full) && loadMarker(full, marker) === 'ran'
  })
  return { auditOk, ran }
}

function expectNoStatement(
  packed: PackedRelease,
  marker: string,
  relativePaths: string[],
): void {
  const result = modulesThatRun(packed, marker, relativePaths)
  expect({ auditOk: result.auditOk, ran: result.ran }).toEqual({
    auditOk: result.auditOk,
    ran: [],
  })
}

describe('typed ABI modules from a packed manifest', () => {
  // The release identifier is placed in a line comment. Each of these
  // breaks ends that comment. Node then runs the following statement.
  it.each(LINE_BREAKS)(
    'does not run a statement after a %s in the release identifier',
    (_label, breakChar) => {
      const packed = writePackedRelease({
        releaseId: `evm/test/1${breakChar}globalThis.__releaseBreak = 1${breakChar}//`,
        withSurface: true,
      })
      try {
        expectNoStatement(packed, '__releaseBreak', RELEASE_MODULES)
      } finally {
        rmSync(packed.root, { recursive: true, force: true })
      }
    },
  )

  // The plain runtime module copies the artifact name into an assignment.
  it('does not run a statement from the artifact name', () => {
    const packed = writePackedRelease({
      releaseId: 'evm/test/1',
      artifactName: 'T\nglobalThis.__artifactName = 1\n//',
      withSurface: false,
    })
    try {
      expectNoStatement(packed, '__artifactName', ['typed/abis.js'])
    } finally {
      rmSync(packed.root, { recursive: true, force: true })
    }
  })

  // The merged runtime module copies the call surface name the same way.
  it('does not run a statement from the call surface name', () => {
    const packed = writePackedRelease({
      releaseId: 'evm/test/1',
      surfaceName: 'S\nglobalThis.__surfaceName = 1\n//',
      withSurface: true,
    })
    try {
      expectNoStatement(packed, '__surfaceName', ['typed/merged.js'])
    } finally {
      rmSync(packed.root, { recursive: true, force: true })
    }
  })

  // The runtime module copies the ABI path into a require string.
  it('does not run a statement from the plain ABI path', () => {
    const packed = writePackedRelease({
      releaseId: 'evm/test/1',
      abiPath: "abi/Token.json');\nglobalThis.__abiPath = 1;\nvoid('",
      withSurface: false,
    })
    try {
      expectNoStatement(packed, '__abiPath', ['typed/abis.js'])
    } finally {
      rmSync(packed.root, { recursive: true, force: true })
    }
  })

  it('does not run a statement from the merged ABI path', () => {
    const packed = writePackedRelease({
      releaseId: 'evm/test/1',
      surfacePath:
        "abi/merged/Token.json');\nglobalThis.__mergedPath = 1;\nvoid('",
      withSurface: true,
    })
    try {
      expectNoStatement(packed, '__mergedPath', ['typed/merged.js'])
    } finally {
      rmSync(packed.root, { recursive: true, force: true })
    }
  })
})
