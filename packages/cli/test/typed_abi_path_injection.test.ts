/**
 * The typed ABI module copies manifest strings into JavaScript that the
 * package runs. A string that closes a quote or a comment adds a statement.
 * These tests require the generator to reject that string. They also require
 * that no module file is written, and that the statement does not run.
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
import { dirname, join } from 'node:path'
import { setSolcForTests } from '../src/adapters/evm'
import { auditRelease } from '../src/audit'
import { getRelease } from '../src/config'
import type { GeneratedFile } from '../src/generate_abis'
import { sha256Canonical } from '../src/manifest'
import {
  generateTypedAbisForRelease,
  writeTypedAbiModules,
} from '../src/typed_abis'
import { verifyRelease } from '../src/verify'

const COMMIT = 'ab'.repeat(20)
const RELEASE_ID = 'evm/test/inject'
const ABI = [
  {
    type: 'function',
    name: 'admin',
    inputs: [],
    outputs: [],
    stateMutability: 'nonpayable',
  },
]
const BUNDLE = {
  solcLongVersion: '0.8.28+commit.7893614a',
  input: { language: 'Solidity', sources: {}, settings: {} },
}

// Closes the single quote, runs a statement, then starts a new require.
// The generator adds the closing quote. The file still parses.
const QUOTE_BREAK =
  '\');require("fs").writeFileSync(process.env.INJECT_MARKER,"1");require(\''

// Same statement on the next line. A newline in the path is not safe.
const NEWLINE_BREAK =
  '\');\nrequire("fs").writeFileSync(process.env.INJECT_MARKER,"1");require(\''

// The export name is one identifier. This name adds a statement after it.
const NAME_BREAK =
  'TokenAbi = require("../abi/Token.json"); require("fs").writeFileSync(process.env.INJECT_MARKER,"1"); exports.ignored'

interface FixtureOptions {
  artifactPath?: string
  artifactName?: string
  surfacePath?: string
  surfaceName?: string
  releaseId?: string
  withSurface?: boolean
}

interface Fixture {
  root: string
  releaseDir: string
  marker: string
}

function writeAt(releaseDir: string, rel: string, contents: string): void {
  const dest = join(releaseDir, rel)
  mkdirSync(dirname(dest), { recursive: true })
  writeFileSync(dest, contents, 'utf8')
}

function makeFixture(options: FixtureOptions = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'abi-path-'))
  const releaseDir = join(root, 'releases', 'demo')
  const marker = join(root, 'payload-ran')
  const artifactPath = options.artifactPath ?? 'abi/Token.json'
  const artifactName = options.artifactName ?? 'Token'
  const withSurface = options.withSurface === true
  const surfacePath = options.surfacePath ?? 'abi/merged/Token.json'
  const surfaceName = options.surfaceName ?? 'Token'
  const releaseId = options.releaseId ?? RELEASE_ID
  const abiHash = sha256Canonical(ABI)
  const codeHash = 'c'.repeat(64)

  mkdirSync(releaseDir, { recursive: true })
  writeAt(releaseDir, 'verification-source-codes.json', JSON.stringify(BUNDLE))
  writeAt(
    releaseDir,
    join('artifacts', 'Token.json'),
    JSON.stringify({
      abi: ABI,
      bytecode: '0x1122',
      deployedBytecode: '0x1122',
    }),
  )
  // The manifest path is the file the audit hashes. The module load can
  // name a shorter path, the text before the closed quote. Write both.
  writeAt(releaseDir, 'abi/Token.json', JSON.stringify(ABI))
  writeAt(releaseDir, artifactPath, JSON.stringify(ABI))

  const callSurfaces = withSurface
    ? [
        {
          name: surfaceName,
          abi: {
            path: surfacePath,
            sha256: abiHash,
            entryCount: ABI.length,
          },
          mergedFrom: ['Token'],
        },
      ]
    : []
  if (withSurface) {
    writeAt(releaseDir, 'abi/merged/Token.json', JSON.stringify(ABI))
    writeAt(releaseDir, surfacePath, JSON.stringify(ABI))
  }

  writeAt(
    releaseDir,
    'manifest.json',
    JSON.stringify({
      schemaVersion: '1.0',
      releaseId,
      chainFamily: 'evm',
      audit: { status: 'unaudited' },
      source: { commit: COMMIT },
      build: {
        kind: 'solc-standard-json',
        compilerLongVersion: BUNDLE.solcLongVersion,
        standardJson: {
          path: 'verification-source-codes.json',
          sha256: sha256Canonical(BUNDLE),
        },
      },
      artifacts: [
        {
          name: artifactName,
          fullyQualifiedName: 'contracts/Token.sol:Token',
          abi: {
            path: artifactPath,
            sha256: abiHash,
            entryCount: ABI.length,
          },
          creationCode: { sha256: codeHash, length: 2 },
          runtimeCode: {
            sha256: codeHash,
            length: 2,
            immutableReferences: {},
          },
          reproduced: true,
        },
      ],
      callSurfaces,
    }),
  )

  writeFileSync(
    join(root, 'contract-artifacts.config.json'),
    JSON.stringify({
      schemaVersion: '1.0',
      defaultRelease: RELEASE_ID,
      releases: {
        [RELEASE_ID]: {
          chainFamily: 'evm',
          releaseDir: 'releases/demo',
          source: { commit: COMMIT },
          audit: { status: 'unaudited' },
          artifacts: ['Token'],
          callSurfaces: withSurface
            ? [{ name: 'Token', mergedFrom: ['Token'] }]
            : [],
          vendorCopies: [],
        },
      },
    }),
    'utf8',
  )

  return { root, releaseDir, marker }
}

function useFixture(options: FixtureOptions, run: (fx: Fixture) => void): void {
  const fx = makeFixture(options)
  process.env.INJECT_MARKER = fx.marker
  try {
    run(fx)
  } finally {
    delete process.env.INJECT_MARKER
    rmSync(fx.root, { recursive: true, force: true })
  }
}

function loadTypedModules(releaseDir: string): void {
  for (const name of ['abis.js', 'merged.js']) {
    const runtime = join(releaseDir, 'typed', name)
    if (!existsSync(runtime)) {
      continue
    }
    try {
      require(runtime)
    } catch {
      // A module that does not parse is still a module the writer left behind.
    }
  }
}

function expectWriterRefuses(fx: Fixture): void {
  let refused = false
  try {
    writeTypedAbiModules(fx.releaseDir)
  } catch {
    refused = true
  }
  loadTypedModules(fx.releaseDir)
  expect({
    marker: existsSync(fx.marker),
    refused,
    plainModule: existsSync(join(fx.releaseDir, 'typed', 'abis.js')),
    mergedModule: existsSync(join(fx.releaseDir, 'typed', 'merged.js')),
  }).toEqual({
    marker: false,
    refused: true,
    plainModule: false,
    mergedModule: false,
  })
}

function loadReturnedModules(releaseDir: string, files: GeneratedFile[]): void {
  for (const file of files) {
    if (!file.path.endsWith('.js')) {
      continue
    }
    const dest = join(releaseDir, 'typed', file.path.split('/').pop() ?? '')
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, file.contents, 'utf8')
    try {
      require(dest)
    } catch {
      // A module that does not parse is still output the generator returned.
    }
  }
}

describe('typed ABI path injection', () => {
  afterEach(() => {
    setSolcForTests(undefined)
  })

  it('rejects an artifact path that closes the quote in the module', () => {
    useFixture({ artifactPath: `abi/Token.json${QUOTE_BREAK}` }, fx => {
      expectWriterRefuses(fx)
    })
  })

  it('rejects a merged path that closes the quote in the module', () => {
    useFixture(
      {
        withSurface: true,
        surfacePath: `abi/merged/Token.json${QUOTE_BREAK}`,
      },
      fx => {
        expectWriterRefuses(fx)
      },
    )
  })

  it('rejects an artifact path that contains a newline', () => {
    useFixture({ artifactPath: `abi/Token.json${NEWLINE_BREAK}` }, fx => {
      expectWriterRefuses(fx)
    })
  })

  it('rejects a merged path that contains a newline', () => {
    useFixture(
      {
        withSurface: true,
        surfacePath: `abi/merged/Token.json${NEWLINE_BREAK}`,
      },
      fx => {
        expectWriterRefuses(fx)
      },
    )
  })

  it('rejects an artifact path that contains a parent directory', () => {
    useFixture({ artifactPath: 'abi/../Token.json' }, fx => {
      expectWriterRefuses(fx)
    })
  })

  it('rejects a merged path that contains a parent directory', () => {
    useFixture(
      { withSurface: true, surfacePath: 'abi/merged/../Token.json' },
      fx => {
        expectWriterRefuses(fx)
      },
    )
  })

  it('rejects an absolute ABI path', () => {
    useFixture({}, fx => {
      const absolute = '/outside/Token.json'
      writeAt(fx.releaseDir, absolute, JSON.stringify(ABI))
      const manifestPath = join(fx.releaseDir, 'manifest.json')
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        artifacts: Array<{ abi: { path: string } }>
      }
      manifest.artifacts[0].abi.path = absolute
      writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8')
      expectWriterRefuses(fx)
    })
  })

  it('rejects a release id that breaks out of the module comment', () => {
    useFixture(
      {
        releaseId: `${RELEASE_ID}\nrequire("fs").writeFileSync(process.env.INJECT_MARKER,"1");//`,
      },
      fx => {
        expectWriterRefuses(fx)
      },
    )
  })

  it('rejects an artifact name that closes the export statement', () => {
    useFixture(
      {
        artifactName: NAME_BREAK,
      },
      fx => {
        expectWriterRefuses(fx)
      },
    )
  })

  it('rejects a call surface name that closes the export statement', () => {
    useFixture(
      {
        withSurface: true,
        surfaceName: NAME_BREAK,
      },
      fx => {
        expectWriterRefuses(fx)
      },
    )
  })

  it('returns no module source for an artifact path that adds a statement', () => {
    useFixture({ artifactPath: `abi/Token.json${QUOTE_BREAK}` }, fx => {
      let files: GeneratedFile[] | undefined
      let refused = false
      try {
        files = generateTypedAbisForRelease(getRelease(RELEASE_ID, fx.root))
      } catch {
        refused = true
      }
      if (files !== undefined) {
        loadReturnedModules(fx.releaseDir, files)
      }
      expect({
        marker: existsSync(fx.marker),
        refused,
        returnedSource: files !== undefined,
      }).toEqual({
        marker: false,
        refused: true,
        returnedSource: false,
      })
    })
  })

  it('keeps a plain path and a merged path as JSON loads', () => {
    useFixture({ withSurface: true }, fx => {
      const files = writeTypedAbiModules(fx.releaseDir)
      const plain = join(fx.releaseDir, 'typed', 'abis.js')
      const merged = join(fx.releaseDir, 'typed', 'merged.js')
      const plainModule = require(plain) as { tokenAbi: unknown }
      const mergedModule = require(merged) as { tokenAbi: unknown }

      expect(plainModule.tokenAbi).toEqual(ABI)
      expect(mergedModule.tokenAbi).toEqual(ABI)
      expect(existsSync(fx.marker)).toBe(false)
      expect(readFileSync(plain, 'utf8')).toContain(
        "exports.tokenAbi = require('../abi/Token.json')\n",
      )
      expect(readFileSync(merged, 'utf8')).toContain(
        "exports.tokenAbi = require('../abi/merged/Token.json')\n",
      )
      expect(files.map(file => file.path)).toEqual([
        'typed/abis.d.ts',
        'typed/abis.js',
        'typed/merged.d.ts',
        'typed/merged.js',
      ])

      const report = auditRelease(RELEASE_ID, fx.root)
      expect(report.ok).toBe(true)
    })
  })

  it('does not accept the audit when the ABI path adds a statement', async () => {
    const fx = makeFixture({ artifactPath: `abi/Token.json${QUOTE_BREAK}` })
    process.env.INJECT_MARKER = fx.marker
    try {
      let files: GeneratedFile[] | undefined
      try {
        files = generateTypedAbisForRelease(getRelease(RELEASE_ID, fx.root))
      } catch {
        files = undefined
      }
      if (files !== undefined) {
        for (const file of files) {
          const dest = join(fx.root, file.path)
          mkdirSync(dirname(dest), { recursive: true })
          writeFileSync(dest, file.contents, 'utf8')
        }
        loadTypedModules(fx.releaseDir)
      }

      let accepted = false
      try {
        accepted = auditRelease(RELEASE_ID, fx.root).ok
      } catch {
        accepted = false
      }

      setSolcForTests({
        compile: () =>
          JSON.stringify({
            contracts: {
              'contracts/Token.sol': {
                Token: {
                  abi: ABI,
                  evm: {
                    bytecode: { object: '1122' },
                    deployedBytecode: { object: '1122' },
                  },
                },
              },
            },
          }),
      })
      const report = await verifyRelease({
        releaseId: RELEASE_ID,
        configRoot: fx.root,
        skipProofA: true,
      })

      // The recompile reads the contract name and the bytecode file.
      // It does not read the ABI path. That proof still passes.
      expect({
        proofB: report.proofB.ok,
        marker: existsSync(fx.marker),
        accepted,
      }).toEqual({
        proofB: true,
        marker: false,
        accepted: false,
      })
    } finally {
      delete process.env.INJECT_MARKER
      rmSync(fx.root, { recursive: true, force: true })
    }
  })
})
