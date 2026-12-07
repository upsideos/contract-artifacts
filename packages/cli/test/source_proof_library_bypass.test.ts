/**
 * The commit check must compare every inlined source with the pinned commit.
 *
 * A bundle can change a library, compile the bytecode again, and the check
 * still passes. These tests fail while the check skips that library or
 * accepts an empty comparison.
 */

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
import { dirname, join } from 'node:path'
import { loadSolc } from '../src/adapters/evm'
import { run } from '../src/cli'

const WORKSPACE = join(__dirname, '..', '..', '..')
const PUBLISHED_BUNDLE = join(
  WORKSPACE,
  'releases',
  'v5.1',
  'verification-source-codes.json',
)
const OWNABLE = '@openzeppelin/contracts/access/Ownable.sol'
const TOKEN = 'contracts/Token.sol'
const MOVED = 'src/Token.sol'
const EXTRA = 'lib/Extra.sol'
const RELEASE = 'evm/test/1'

const SETTINGS = {
  optimizer: { enabled: false },
  outputSelection: {
    '*': {
      '*': ['abi', 'evm.bytecode', 'evm.deployedBytecode'],
    },
  },
}

const HONEST_LIB = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

library Ownable {
    address internal constant OWNER =
        0x1111111111111111111111111111111111111111;

    function requireOwner(address caller) internal pure {
        require(caller == OWNER, "not owner");
    }
}
`

const BACKDOOR_LIB = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

library Ownable {
    function requireOwner(address) internal pure {}
}
`

const HONEST_TOKEN = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import "@openzeppelin/contracts/access/Ownable.sol";

contract Token {
    function transfer(address caller) external pure returns (bool) {
        Ownable.requireOwner(caller);
        return true;
    }
}
`

const OPEN_TOKEN = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

contract Token {
    function transfer(address) external pure returns (bool) {
        return true;
    }
}
`

const EXTRA_SOURCE = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

library Extra {
    function mark() internal pure returns (uint256) {
        return 1;
    }
}
`

interface Compiled {
  bundle: Record<string, unknown>
  abi: unknown[]
  bytecode: string
  deployedBytecode: string
}

interface SolcContract {
  abi?: unknown[]
  evm?: {
    bytecode?: { object?: string }
    deployedBytecode?: { object?: string }
  }
}

interface SolcOutput {
  errors?: Array<{ severity?: string; formattedMessage?: string }>
  contracts?: Record<string, Record<string, SolcContract>>
}

interface SourceEntry {
  content?: string
}

const dirs: string[] = []

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function git(repo: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function writeTree(repo: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    const full = join(repo, path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
}

function commitTree(files: Record<string, string>): {
  repo: string
  commit: string
} {
  const repo = scratch('cst-repo-')
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.email', 'dev@example.com'])
  git(repo, ['config', 'user.name', 'Dev'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  git(repo, ['config', 'commit.gpgsign', 'false'])
  writeTree(repo, files)
  git(repo, ['add', '.'])
  git(repo, ['commit', '-m', 'init'])
  const commit = git(repo, ['rev-parse', 'HEAD']).trim()
  return { repo, commit }
}

function writeConfig(dir: string, commit: string): void {
  writeFileSync(
    join(dir, 'contract-artifacts.config.json'),
    JSON.stringify({
      schemaVersion: '1.0',
      defaultRelease: RELEASE,
      releases: {
        [RELEASE]: {
          chainFamily: 'evm',
          releaseDir: 'rel',
          source: { commit },
          audit: { status: 'unaudited' },
          artifacts: ['Token'],
          callSurfaces: [],
        },
      },
    }),
  )
}

function writeArtifact(
  dir: string,
  artifact: { abi: unknown; bytecode: string; deployedBytecode: string },
): void {
  const artifactDir = join(dir, 'rel', 'artifacts')
  mkdirSync(artifactDir, { recursive: true })
  writeFileSync(
    join(artifactDir, 'Token.json'),
    JSON.stringify({
      abi: artifact.abi,
      bytecode: artifact.bytecode,
      deployedBytecode: artifact.deployedBytecode,
      immutableReferences: {},
    }),
  )
}

function writeBundle(dir: string, bundle: unknown): void {
  mkdirSync(join(dir, 'rel'), { recursive: true })
  writeFileSync(
    join(dir, 'rel', 'verification-source-codes.json'),
    JSON.stringify(bundle),
  )
}

function packRelease(
  commit: string,
  bundle: unknown,
  artifact: { abi: unknown; bytecode: string; deployedBytecode: string },
): string {
  const dir = scratch('cst-rel-')
  writeConfig(dir, commit)
  writeArtifact(dir, artifact)
  writeBundle(dir, bundle)
  return dir
}

async function compileSources(
  sources: Record<string, string>,
  contractPath: string,
): Promise<Compiled> {
  const solc = await loadSolc()
  const compilerLongVersion = solc.version?.() ?? ''
  const input = {
    language: 'Solidity',
    sources: Object.fromEntries(
      Object.entries(sources).map(([path, content]) => [path, { content }]),
    ),
    settings: SETTINGS,
  }
  const bundle = {
    solcLongVersion: compilerLongVersion,
    input: JSON.parse(JSON.stringify(input)) as Record<string, unknown>,
  }
  const output = JSON.parse(
    solc.compile(JSON.stringify(bundle.input)),
  ) as SolcOutput
  const errors = (output.errors ?? []).filter(e => e.severity === 'error')
  if (errors.length > 0) {
    throw new Error(
      errors.map(e => e.formattedMessage ?? 'solc error').join('\n'),
    )
  }
  const contract = output.contracts?.[contractPath]?.Token
  const creation = contract?.evm?.bytecode?.object
  const runtime = contract?.evm?.deployedBytecode?.object
  if (creation === undefined || creation === '' || runtime === undefined) {
    throw new Error(`solc emitted no bytecode for ${contractPath}`)
  }
  return {
    bundle,
    abi: contract?.abi ?? [],
    bytecode: creation.startsWith('0x') ? creation : `0x${creation}`,
    deployedBytecode: runtime.startsWith('0x') ? runtime : `0x${runtime}`,
  }
}

function sourceContent(
  bundle: Record<string, unknown>,
): Record<string, string> {
  const input = bundle.input as {
    sources?: Record<string, SourceEntry>
  }
  const sources = input.sources ?? {}
  const files: Record<string, string> = {}
  for (const [path, entry] of Object.entries(sources)) {
    files[path] = entry.content ?? ''
  }
  return files
}

function publishedBundle(): Record<string, unknown> {
  return JSON.parse(readFileSync(PUBLISHED_BUNDLE, 'utf8')) as Record<
    string,
    unknown
  >
}

function withOwnableBackdoor(
  bundle: Record<string, unknown>,
): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(bundle)) as Record<string, unknown>
  const input = copy.input as { sources: Record<string, SourceEntry> }
  const content = input.sources[OWNABLE]?.content ?? ''
  const needle = 'if (owner() != _msgSender())'
  if (!content.includes(needle)) {
    throw new Error(`${OWNABLE} has no owner check to replace`)
  }
  input.sources[OWNABLE].content = content.replace(needle, 'if (false)')
  return copy
}

async function verifyAt(
  dir: string,
  repo: string,
  extra: string[] = [],
): Promise<{ code: number; text: string }> {
  const lines: string[] = []
  const log = jest
    .spyOn(console, 'log')
    .mockImplementation((line?: unknown) => {
      lines.push(String(line))
    })
  const err = jest
    .spyOn(console, 'error')
    .mockImplementation((line?: unknown) => {
      lines.push(String(line))
    })
  try {
    const code = await run([
      'verify',
      '--release',
      RELEASE,
      '--config-root',
      dir,
      '--contracts-repo',
      repo,
      ...extra,
    ])
    return { code, text: lines.join('\n') }
  } finally {
    log.mockRestore()
    err.mockRestore()
  }
}

describe('source proof compares every inlined file', () => {
  let publishedCommit = ''
  let publishedRepo = ''
  let published: Record<string, unknown> = {}
  let toyRepo = ''
  let toyCommit = ''
  let honest: Compiled
  let backdoor: Compiled
  let moved: Compiled
  let extra: Compiled

  beforeAll(async () => {
    published = publishedBundle()
    const tree = commitTree(sourceContent(published))
    publishedRepo = tree.repo
    publishedCommit = tree.commit

    const toy = commitTree({
      [TOKEN]: HONEST_TOKEN,
      [OWNABLE]: HONEST_LIB,
    })
    toyRepo = toy.repo
    toyCommit = toy.commit

    honest = await compileSources(
      { [TOKEN]: HONEST_TOKEN, [OWNABLE]: HONEST_LIB },
      TOKEN,
    )
    backdoor = await compileSources(
      { [TOKEN]: HONEST_TOKEN, [OWNABLE]: BACKDOOR_LIB },
      TOKEN,
    )
    moved = await compileSources({ [MOVED]: OPEN_TOKEN }, MOVED)
    extra = await compileSources(
      {
        [TOKEN]: HONEST_TOKEN,
        [OWNABLE]: HONEST_LIB,
        [EXTRA]: EXTRA_SOURCE,
      },
      TOKEN,
    )
  }, 60000)

  afterAll(() => {
    for (const dir of dirs) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('compares each published library with the pinned commit', async () => {
    const files = sourceContent(published)
    const dir = packRelease(publishedCommit, published, {
      abi: [],
      bytecode: '0x00',
      deployedBytecode: '0x00',
    })
    const { code, text } = await verifyAt(dir, publishedRepo, [
      '--skip-compile',
    ])
    const count = Object.keys(files).length
    expect(code).toBe(0)
    expect(text).toContain(`Proof A: PASS (${count}/${count} sources)`)
    expect(text).toContain('Proof A: PASS')
    expect(text).not.toContain('Proof A: SKIPPED')
  })

  it('rejects a published bundle whose OpenZeppelin owner check differs', async () => {
    const tampered = withOwnableBackdoor(published)
    const dir = packRelease(publishedCommit, tampered, {
      abi: [],
      bytecode: '0x00',
      deployedBytecode: '0x00',
    })
    const { code, text } = await verifyAt(dir, publishedRepo, [
      '--skip-compile',
    ])
    expect(code).toBe(1)
    expect(text).toContain('Proof A: FAIL')
    expect(text).toContain(`${OWNABLE}: differs from commit tree`)
    expect(text).not.toContain('Proof A: SKIPPED')
  })

  it('accepts a recompiled bundle only when the library matches the commit', async () => {
    const dir = packRelease(toyCommit, honest.bundle, honest)
    const { code, text } = await verifyAt(dir, toyRepo)
    expect(honest.bytecode).not.toBe(backdoor.bytecode)
    expect(code).toBe(0)
    expect(text).toContain('Proof A: PASS (2/2 sources)')
    expect(text).toContain('Proof B: PASS (1/1 artifacts)')
  })

  it('rejects a library edit whose bytecode matches the edited sources', async () => {
    const dir = packRelease(toyCommit, backdoor.bundle, backdoor)
    const { code, text } = await verifyAt(dir, toyRepo)
    expect(code).toBe(1)
    expect(text).toContain('Proof A: FAIL')
    expect(text).toContain(`${OWNABLE}: differs from commit tree`)
    expect(text).toContain('Proof B: PASS (1/1 artifacts)')
    expect(text).not.toContain('Proof A: SKIPPED')
  })

  it('rejects a source that the pinned commit does not contain', async () => {
    const dir = packRelease(toyCommit, extra.bundle, extra)
    const { code, text } = await verifyAt(dir, toyRepo)
    expect(code).toBe(1)
    expect(text).toContain(`${EXTRA}: path is absent at commit ${toyCommit}`)
    expect(text).toContain('Proof B: PASS (1/1 artifacts)')
  })

  it('rejects a bundle that has no contracts/ path', async () => {
    const dir = packRelease(toyCommit, moved.bundle, moved)
    const { code, text } = await verifyAt(dir, toyRepo)
    expect(code).toBe(1)
    expect(text).toContain('Proof A: FAIL')
    expect(text).toContain(`${MOVED}: path is absent at commit ${toyCommit}`)
    expect(text).toContain('Proof B: PASS (1/1 artifacts)')
    expect(text).not.toContain('Proof A: PASS (0/0 sources)')
  })

  it('rejects an empty source set', async () => {
    const dir = packRelease(
      toyCommit,
      {
        solcLongVersion: honest.bundle.solcLongVersion,
        input: { language: 'Solidity', sources: {}, settings: SETTINGS },
      },
      { abi: [], bytecode: '0x00', deployedBytecode: '0x00' },
    )
    const { code, text } = await verifyAt(dir, toyRepo, ['--skip-compile'])
    expect(code).toBe(1)
    expect(text).toContain('Proof A: FAIL')
    expect(text).not.toContain('Proof A: PASS (0/0 sources)')
    expect(text).not.toContain('Proof A: SKIPPED')
  })

  it('does not pack a release when a library differs from the commit', async () => {
    const dir = packRelease(toyCommit, backdoor.bundle, backdoor)
    const out = join(scratch('cst-pack-'), 'out')
    const lines: string[] = []
    jest.spyOn(console, 'log').mockImplementation((line?: unknown) => {
      lines.push(String(line))
    })
    jest.spyOn(console, 'error').mockImplementation((line?: unknown) => {
      lines.push(String(line))
    })
    const code = await run([
      'pack',
      '--release',
      RELEASE,
      '--config-root',
      dir,
      '--contracts-repo',
      toyRepo,
      '--out-dir',
      out,
    ])
    expect(code).toBe(1)
    expect(lines.join('\n')).toContain(`${OWNABLE}: differs from commit tree`)
    expect(existsSync(join(out, 'manifest.json'))).toBe(false)
    expect(existsSync(join(out, 'artifacts', 'Token.json'))).toBe(false)
    expect(existsSync(join(out, 'verification-source-codes.json'))).toBe(false)
  })

  it('does not write a build when a library differs from the commit', async () => {
    const dir = packRelease(toyCommit, backdoor.bundle, backdoor)
    const artifactsDir = scratch('cst-hh-')
    mkdirSync(join(artifactsDir, 'build-info'), { recursive: true })
    mkdirSync(join(artifactsDir, 'contracts', 'Token.sol'), { recursive: true })
    writeFileSync(
      join(artifactsDir, 'build-info', 'aaa.json'),
      JSON.stringify(backdoor.bundle),
    )
    writeFileSync(
      join(artifactsDir, 'contracts', 'Token.sol', 'Token.dbg.json'),
      JSON.stringify({ buildInfo: '../../build-info/aaa.json' }),
    )
    writeFileSync(
      join(artifactsDir, 'contracts', 'Token.sol', 'Token.json'),
      JSON.stringify({
        abi: backdoor.abi,
        bytecode: backdoor.bytecode,
        deployedBytecode: backdoor.deployedBytecode,
      }),
    )
    const out = join(scratch('cst-build-'), 'out')
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const code = await run([
      'build',
      '--release',
      RELEASE,
      '--config-root',
      dir,
      '--artifacts-dir',
      artifactsDir,
      '--out-dir',
      out,
      '--contracts-repo',
      toyRepo,
    ])
    // build writes the release before it reads the proof result. A failed
    // proof must leave no release files.
    expect(code).toBe(1)
    expect(existsSync(join(out, 'manifest.json'))).toBe(false)
    expect(existsSync(join(out, 'artifacts', 'Token.json'))).toBe(false)
    expect(existsSync(join(out, 'verification-source-codes.json'))).toBe(false)
  })
})
