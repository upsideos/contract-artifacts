import { execFileSync } from 'node:child_process'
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
import { auditRelease } from '../src/audit'
import { findConfigRoot, getRelease } from '../src/config'
import { sha256Canonical } from '../src/manifest'
import { writeReleaseIndex } from '../src/pack'
import { run } from '../src/cli'
import {
  generateTypedAbisForRelease,
  writeTypedAbiModules,
} from '../src/typed_abis'

const COMMIT = 'a'.repeat(40)

const ABI = [{ type: 'function', name: 'admin', inputs: [] }]

// A consumer import runs the module. The statement in the name writes this
// file when the generator copies the name into the module.
const MARKER = 'surface-marker'

function statement(marker: string): string {
  return `require("fs").writeFileSync("${marker}","1")`
}

function newlineName(marker: string): string {
  return `RestrictedLockupToken\n${statement(marker)}\n//`
}

function statementName(marker: string): string {
  return `a;${statement(marker)};var `
}

function artifactStatementName(marker: string): string {
  return `a:${statement(marker)},b`
}

function importModule(file: string, cwd: string): void {
  try {
    execFileSync(process.execPath, ['-e', `require(${JSON.stringify(file)})`], {
      cwd,
      stdio: 'pipe',
    })
  } catch {
    // The module can throw after the injected statement. The marker records
    // that the statement ran.
  }
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value))
}

interface ReleaseFixture {
  root: string
  releaseDir: string
  cwd: string
}

function writeReleaseFixture(options: {
  releaseId?: string
  artifactName?: string
  surfaceName?: string
}): ReleaseFixture {
  const root = mkdtempSync(join(tmpdir(), 'surface-'))
  const releaseDir = join(root, 'releases', 'v5')
  const artifactName = options.artifactName ?? 'AccessControl'
  const releaseId = options.releaseId ?? 'evm/test/1'
  mkdirSync(join(releaseDir, 'abi', 'merged'), { recursive: true })
  mkdirSync(join(releaseDir, 'artifacts'), { recursive: true })
  writeJson(join(releaseDir, 'abi', 'AccessControl.json'), ABI)
  writeJson(
    join(releaseDir, 'abi', 'merged', 'RestrictedLockupToken.json'),
    ABI,
  )
  writeJson(join(releaseDir, 'artifacts', 'AccessControl.json'), {
    abi: ABI,
    bytecode: '0x1122',
    deployedBytecode: '0x3344',
    immutableReferences: {},
  })
  const bundle = { solcLongVersion: '0.8.28+commit.7893614a', input: {} }
  writeJson(join(releaseDir, 'verification-source-codes.json'), bundle)
  const artifact = {
    name: artifactName,
    fullyQualifiedName: 'contracts/AccessControl.sol:AccessControl',
    abi: {
      path: 'abi/AccessControl.json',
      sha256: sha256Canonical(ABI),
    },
    creationCode: { sha256: 'b'.repeat(64), length: 1 },
    runtimeCode: { sha256: 'c'.repeat(64), length: 1 },
    reproduced: true,
  }
  const callSurfaces =
    options.surfaceName === undefined
      ? []
      : [
          {
            name: options.surfaceName,
            abi: {
              path: 'abi/merged/RestrictedLockupToken.json',
              sha256: sha256Canonical(ABI),
              entryCount: ABI.length,
            },
            mergedFrom: ['AccessControl'],
          },
        ]
  writeJson(join(releaseDir, 'manifest.json'), {
    schemaVersion: '1.0',
    releaseId,
    chainFamily: 'evm',
    audit: { status: 'unaudited' },
    source: { commit: COMMIT },
    build: {
      kind: 'solc-standard-json',
      compilerLongVersion: '0.8.28+commit.7893614a',
      standardJson: {
        path: 'verification-source-codes.json',
        sha256: sha256Canonical(bundle),
      },
    },
    artifacts: [artifact],
    callSurfaces,
  })
  // The catalog name stays a single identifier. The packed manifest carries
  // the other name. Audit reads the manifest.
  writeJson(join(root, 'contract-artifacts.config.json'), {
    schemaVersion: '1.0',
    defaultRelease: 'evm/test/1',
    releases: {
      'evm/test/1': {
        chainFamily: 'evm',
        releaseDir: 'releases/v5',
        source: { commit: COMMIT },
        audit: { status: 'unaudited' },
        artifacts: ['AccessControl'],
        callSurfaces:
          options.surfaceName === undefined
            ? []
            : [
                {
                  name: 'RestrictedLockupToken',
                  mergedFrom: ['AccessControl'],
                },
              ],
        vendorCopies: [],
      },
    },
  })
  return {
    root,
    releaseDir,
    cwd: mkdtempSync(join(tmpdir(), 'import-')),
  }
}

function removeFixture(fixture: ReleaseFixture): void {
  rmSync(fixture.root, { recursive: true, force: true })
  rmSync(fixture.cwd, { recursive: true, force: true })
}

function markerExists(cwd: string, marker: string): boolean {
  return existsSync(join(cwd, marker))
}

// Import first, then require refusal. A write that happens before the
// generator throws still leaves a module a consumer can run.
function expectNoExecutableModule(options: {
  run: () => void
  modulePath: string
  cwd: string
  marker: string
  extraPaths?: string[]
}): void {
  let error: unknown
  try {
    options.run()
  } catch (caught) {
    error = caught
  }
  if (existsSync(options.modulePath)) {
    importModule(options.modulePath, options.cwd)
  }
  expect(markerExists(options.cwd, options.marker)).toBe(false)
  expect(existsSync(options.modulePath)).toBe(false)
  for (const path of options.extraPaths ?? []) {
    expect(existsSync(path)).toBe(false)
  }
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toMatch(/identifier/i)
}

describe('call surface names in generated modules', () => {
  it('does not run a newline in a call surface name on import', () => {
    const marker = MARKER
    const fixture = writeReleaseFixture({ surfaceName: newlineName(marker) })
    const merged = join(fixture.releaseDir, 'typed', 'merged.js')

    try {
      expectNoExecutableModule({
        run: () => {
          writeTypedAbiModules(fixture.releaseDir)
        },
        modulePath: merged,
        cwd: fixture.cwd,
        marker,
        extraPaths: [join(fixture.releaseDir, 'typed', 'merged.d.ts')],
      })
    } finally {
      removeFixture(fixture)
    }
  })

  it('does not run a statement in a call surface name on import', () => {
    const marker = 'statement-marker'
    const fixture = writeReleaseFixture({
      surfaceName: statementName(marker),
    })

    try {
      expectNoExecutableModule({
        run: () => {
          writeTypedAbiModules(fixture.releaseDir)
        },
        modulePath: join(fixture.releaseDir, 'typed', 'merged.js'),
        cwd: fixture.cwd,
        marker,
      })
    } finally {
      removeFixture(fixture)
    }
  })

  it('does not run a line separator in a call surface name on import', () => {
    const marker = 'separator-marker'
    const fixture = writeReleaseFixture({
      surfaceName: `RestrictedLockupToken\u2028${statement(marker)}\u2028//`,
    })

    try {
      expectNoExecutableModule({
        run: () => {
          writeTypedAbiModules(fixture.releaseDir)
        },
        modulePath: join(fixture.releaseDir, 'typed', 'merged.js'),
        cwd: fixture.cwd,
        marker,
      })
    } finally {
      removeFixture(fixture)
    }
  })

  it('does not let audit accept a module built from a call surface name', () => {
    const marker = 'audit-marker'
    const fixture = writeReleaseFixture({ surfaceName: newlineName(marker) })

    try {
      let error: unknown
      try {
        writeTypedAbiModules(fixture.releaseDir)
      } catch (caught) {
        error = caught
      }
      const merged = join(fixture.releaseDir, 'typed', 'merged.js')
      if (existsSync(merged)) {
        importModule(merged, fixture.cwd)
      }
      let accepted = false
      try {
        accepted = auditRelease('evm/test/1', fixture.root).ok
      } catch (caught) {
        accepted = false
        expect(caught).toBeInstanceOf(Error)
        expect((caught as Error).message).toMatch(/identifier/i)
      }
      expect(markerExists(fixture.cwd, marker)).toBe(false)
      expect(accepted).toBe(false)
      expect(existsSync(merged)).toBe(false)
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toMatch(/identifier/i)
    } finally {
      removeFixture(fixture)
    }
  })

  it('does not pack a call surface name that is a statement', async () => {
    const marker = 'pack-marker'
    const root = mkdtempSync(join(tmpdir(), 'pack-surface-'))
    const out = join(root, 'out')
    const cwd = mkdtempSync(join(tmpdir(), 'pack-import-'))
    const rel = join(root, 'releases', 'v5')
    mkdirSync(join(rel, 'artifacts'), { recursive: true })
    writeJson(join(rel, 'artifacts', 'AccessControl.json'), {
      abi: ABI,
      bytecode: '0x1122',
      deployedBytecode: '0x3344',
      immutableReferences: {},
    })
    writeJson(join(rel, 'verification-source-codes.json'), {
      solcLongVersion: '0.8.28+commit.7893614a',
      input: { language: 'Solidity', sources: {}, settings: {} },
    })
    writeJson(join(root, 'contract-artifacts.config.json'), {
      schemaVersion: '1.0',
      defaultRelease: 'evm/test/1',
      releases: {
        'evm/test/1': {
          chainFamily: 'evm',
          releaseDir: 'releases/v5',
          source: { commit: COMMIT },
          audit: { status: 'unaudited' },
          artifacts: ['AccessControl'],
          callSurfaces: [
            {
              name: statementName(marker),
              mergedFrom: ['AccessControl'],
            },
          ],
          vendorCopies: [],
        },
      },
    })

    try {
      let refused = false
      try {
        const code = await run([
          'pack',
          '--release',
          'evm/test/1',
          '--out-dir',
          out,
          '--config-root',
          root,
          '--skip-compile',
          '--skip-proof-a',
        ])
        refused = code !== 0
      } catch (error) {
        refused = true
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toMatch(/identifier/i)
      }
      const merged = join(out, 'typed', 'merged.js')
      if (existsSync(merged)) {
        importModule(merged, cwd)
      }
      expect(markerExists(cwd, marker)).toBe(false)
      expect(existsSync(merged)).toBe(false)
      expect(refused).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('does not write a call surface path outside the release directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pack-escape-'))
    const out = join(root, 'out')
    const escaped = join(root, 'ca-escape.json')
    const rel = join(root, 'releases', 'v5')
    mkdirSync(join(rel, 'artifacts'), { recursive: true })
    writeJson(join(rel, 'artifacts', 'AccessControl.json'), {
      abi: ABI,
      bytecode: '0x1122',
      deployedBytecode: '0x3344',
      immutableReferences: {},
    })
    writeJson(join(rel, 'verification-source-codes.json'), {
      solcLongVersion: '0.8.28+commit.7893614a',
      input: {},
    })
    writeJson(join(root, 'contract-artifacts.config.json'), {
      schemaVersion: '1.0',
      defaultRelease: 'evm/test/1',
      releases: {
        'evm/test/1': {
          chainFamily: 'evm',
          releaseDir: 'releases/v5',
          source: { commit: COMMIT },
          audit: { status: 'unaudited' },
          artifacts: ['AccessControl'],
          callSurfaces: [
            { name: '../../../ca-escape', mergedFrom: ['AccessControl'] },
          ],
          vendorCopies: [],
        },
      },
    })

    try {
      let refused = false
      try {
        const code = await run([
          'pack',
          '--release',
          'evm/test/1',
          '--out-dir',
          out,
          '--config-root',
          root,
          '--skip-compile',
          '--skip-proof-a',
        ])
        refused = code !== 0
      } catch (error) {
        refused = true
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toMatch(/identifier/i)
      }
      expect(existsSync(escaped)).toBe(false)
      expect(existsSync(join(out, 'typed', 'merged.js'))).toBe(false)
      expect(refused).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('emits a safe call surface with a quoted require path', () => {
    const configRoot = findConfigRoot(join(__dirname, '..'))
    const files = generateTypedAbisForRelease(
      getRelease(
        'evm/comakery_security_token_v5_1/2026-11-16-halborn',
        configRoot,
      ),
    )
    const merged = files.find(file => file.path.endsWith('typed/merged.js'))
    const abis = files.find(file => file.path.endsWith('typed/abis.js'))

    expect(merged?.contents).toContain(
      `exports.restrictedLockupTokenAbi = require(${JSON.stringify('../abi/merged/RestrictedLockupToken.json')})`,
    )
    expect(abis?.contents).toContain(
      `exports.accessControlAbi = require(${JSON.stringify('../abi/AccessControl.json')})`,
    )

    const fixture = writeReleaseFixture({
      surfaceName: 'RestrictedLockupToken',
    })
    try {
      const written = writeTypedAbiModules(fixture.releaseDir)
      const mergedFile = written.find(file => file.path.endsWith('merged.js'))
      expect(mergedFile?.contents).toContain(
        `exports.restrictedLockupTokenAbi = require(${JSON.stringify('../abi/merged/RestrictedLockupToken.json')})`,
      )
      const exported = require(
        join(fixture.releaseDir, 'typed', 'merged.js'),
      ) as {
        restrictedLockupTokenAbi: Array<{ name?: string }>
      }
      expect(exported.restrictedLockupTokenAbi[0]?.name).toBe('admin')
      expect(markerExists(fixture.cwd, MARKER)).toBe(false)
    } finally {
      removeFixture(fixture)
    }
  })
})

describe('artifact names in generated modules', () => {
  it('does not run an artifact name on import of the abi module', () => {
    const marker = 'artifact-marker'
    const fixture = writeReleaseFixture({
      artifactName: `AccessControl\n${statement(marker)}\n//`,
    })

    try {
      expectNoExecutableModule({
        run: () => {
          writeTypedAbiModules(fixture.releaseDir)
        },
        modulePath: join(fixture.releaseDir, 'typed', 'abis.js'),
        cwd: fixture.cwd,
        marker,
        extraPaths: [join(fixture.releaseDir, 'typed', 'abis.d.ts')],
      })
    } finally {
      removeFixture(fixture)
    }
  })

  it('does not run an artifact name on import of the release index', () => {
    const marker = 'index-marker'
    const dir = mkdtempSync(join(tmpdir(), 'index-surface-'))
    const cwd = mkdtempSync(join(tmpdir(), 'index-import-'))

    try {
      expectNoExecutableModule({
        run: () => {
          writeReleaseIndex(dir, [artifactStatementName(marker)])
        },
        modulePath: join(dir, 'index.js'),
        cwd,
        marker,
        extraPaths: [join(dir, 'index.d.ts')],
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})

describe('release ids in generated modules', () => {
  it('does not run a release id on import', () => {
    const marker = 'release-marker'
    const fixture = writeReleaseFixture({
      releaseId: `evm/test\n${statement(marker)}\n//`,
    })

    try {
      let refused = false
      try {
        writeTypedAbiModules(fixture.releaseDir)
      } catch (error) {
        refused = true
        expect(error).toBeInstanceOf(Error)
      }
      const abis = join(fixture.releaseDir, 'typed', 'abis.js')
      if (existsSync(abis)) {
        importModule(abis, fixture.cwd)
      }
      const text = existsSync(abis) ? readFileSync(abis, 'utf8') : ''
      // A release id can contain slashes. It must not end the comment and
      // start a statement. Refusal and a safe comment both meet this test.
      const ran = markerExists(fixture.cwd, marker)
      expect(ran).toBe(false)
      if (!refused) {
        expect(text).not.toMatch(/^require\(/m)
        expect(existsSync(abis)).toBe(true)
      }
    } finally {
      removeFixture(fixture)
    }
  })
})
