/**
 * EVM adapter: recompile a solc standard-json input and compare the
 * result with the checked-in artifacts.
 */

import { createRequire } from 'node:module'
import { canonicalize } from '../canonical'
import {
  extractMetadataHash,
  normalizeHex,
  sha256HexBytes,
  sha256MaskedRuntime,
} from '../manifest'
import type {
  ArtifactInput,
  ChainFamilyAdapter,
  ReproduceArtifactResult,
  ReproduceInput,
  VerifyDeployedInput,
  VerifyDeployedResult,
} from './types'

interface SolcContract {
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
  metadata?: string
}

interface SolcOutput {
  errors?: Array<{ severity?: string; formattedMessage?: string }>
  contracts?: Record<string, Record<string, SolcContract>>
}

export interface SolcLike {
  compile: (input: string) => string
  version?: () => string
}

let cachedSolc: SolcLike | undefined

/** The audit is synchronous, so it cannot wait for a dynamic import. */
export function loadSolcSync(): SolcLike {
  if (cachedSolc !== undefined) {
    return cachedSolc
  }
  const mod = createRequire(__filename)('solc') as {
    default?: SolcLike
  } & SolcLike
  cachedSolc = mod.default ?? mod
  return cachedSolc
}

export async function loadSolc(): Promise<SolcLike> {
  return loadSolcSync()
}

export function setSolcForTests(solc: SolcLike | undefined): void {
  cachedSolc = solc
}

/**
 * Only the compiler the release was built with reproduces its bytecode.
 * Another version compiles the same sources into a different metadata
 * hash, which reads as a bytecode mismatch and sends the reader looking
 * for a problem in the sources.
 */
export function assertSolcVersion(
  solc: SolcLike,
  expected: string | undefined,
): void {
  if (expected === undefined || solc.version === undefined) {
    return
  }
  // solc reports '0.8.28+commit.7893614a.Emscripten.clang' for the
  // '0.8.28+commit.7893614a' a release names.
  const loaded = solc.version()
  if (!loaded.startsWith(expected)) {
    throw new Error(
      `This release was built with solc ${expected}, and the loaded ` +
        `compiler is ${loaded}. Install the compiler the release names.`,
    )
  }
}

function compiledIndex(
  output: SolcOutput,
): Map<string, { source: string; contract: SolcContract }> {
  const index = new Map<string, { source: string; contract: SolcContract }>()
  for (const [source, contracts] of Object.entries(output.contracts ?? {})) {
    for (const [name, contract] of Object.entries(contracts)) {
      index.set(name, { source, contract })
      index.set(`${source}:${name}`, { source, contract })
    }
  }
  return index
}

function toHex(object: string | undefined): string {
  if (object === undefined || object === '') {
    return '0x'
  }
  return object.startsWith('0x') ? object : `0x${object}`
}

export function compareArtifact(
  artifact: ArtifactInput,
  compiled: SolcContract | undefined,
): ReproduceArtifactResult {
  const creation = toHex(compiled?.evm?.bytecode?.object)
  const runtime = toHex(compiled?.evm?.deployedBytecode?.object)
  const refs = compiled?.evm?.deployedBytecode?.immutableReferences ?? {}
  const expectedCreation = toHex(artifact.bytecode)
  const expectedRuntime = artifact.deployedBytecode
    ? toHex(artifact.deployedBytecode)
    : undefined

  // A caller encodes its calls from the published ABI. The selector holds
  // only the input types, so an ABI with two inputs of one type swapped
  // still selects the audited function, and the contract reads each
  // argument in the place of the other.
  const abiMismatch = !sameAbi(compiled?.abi, artifact.abi)

  let reproduced = normalizeHex(creation) === normalizeHex(expectedCreation)
  let message: string | undefined
  if (!reproduced) {
    message = `creation bytecode mismatch (expected ${expectedCreation.length} hex chars, got ${creation.length})`
  } else if (
    expectedRuntime !== undefined &&
    normalizeHex(runtime) !== normalizeHex(expectedRuntime)
  ) {
    reproduced = false
    message = `runtime bytecode mismatch (expected ${expectedRuntime.length} hex chars, got ${runtime.length})`
  } else if (abiMismatch) {
    reproduced = false
    message =
      compiled?.abi === undefined
        ? 'the compiler output has no ABI to compare with the artifact ABI'
        : 'artifact ABI differs from the compiler ABI'
  }

  return {
    name: artifact.name,
    fullyQualifiedName: artifact.fullyQualifiedName,
    abi: compiled?.abi ?? artifact.abi,
    creationCode: creation,
    runtimeCode: runtime,
    immutableReferences: refs,
    metadataHash: extractMetadataHash(runtime),
    reproduced,
    abiMismatch,
    message,
  }
}

/** Key order is not part of an ABI. Entry and input order is. */
export function sameAbi(
  compiled: unknown[] | undefined,
  published: unknown,
): boolean {
  return (
    compiled !== undefined &&
    Array.isArray(published) &&
    canonicalize(compiled) === canonicalize(published)
  )
}

// The comparison must not depend on what the release asks the compiler
// for. A bundle that leaves 'abi' out of its outputSelection would
// otherwise give nothing to compare. The selection does not change the
// bytecode, because solc keeps it out of the metadata.
const COMPARED_OUTPUTS = [
  'abi',
  'evm.bytecode.object',
  'evm.deployedBytecode.object',
  'evm.deployedBytecode.immutableReferences',
]

export function withComparedOutputs(
  standardJson: Record<string, unknown>,
): Record<string, unknown> {
  const settings =
    standardJson.settings !== null && typeof standardJson.settings === 'object'
      ? (standardJson.settings as Record<string, unknown>)
      : {}
  return {
    ...standardJson,
    settings: {
      ...settings,
      outputSelection: { '*': { '*': COMPARED_OUTPUTS } },
    },
  }
}

export class EvmAdapter implements ChainFamilyAdapter {
  family = 'evm' as const

  async reproduce(input: ReproduceInput): Promise<ReproduceArtifactResult[]> {
    return this.reproduceSync(input)
  }

  reproduceSync(input: ReproduceInput): ReproduceArtifactResult[] {
    const solc = loadSolcSync()
    assertSolcVersion(solc, input.compilerLongVersion)
    const raw = solc.compile(
      JSON.stringify(withComparedOutputs(input.standardJson)),
    )
    const output = JSON.parse(raw) as SolcOutput
    const errors = (output.errors ?? []).filter(e => e.severity === 'error')
    if (errors.length > 0) {
      throw new Error(
        `solc failed: ${errors
          .slice(0, 3)
          .map(e => e.formattedMessage ?? 'unknown error')
          .join('\n')}`,
      )
    }
    const index = compiledIndex(output)
    return input.artifacts.map(artifact => {
      const hit =
        index.get(artifact.fullyQualifiedName) ?? index.get(artifact.name)
      if (hit === undefined) {
        return {
          name: artifact.name,
          fullyQualifiedName: artifact.fullyQualifiedName,
          abi: artifact.abi,
          creationCode: '0x',
          runtimeCode: '0x',
          immutableReferences: {},
          reproduced: false,
          abiMismatch: false,
          message: `contract ${artifact.fullyQualifiedName} is not in the compiler output`,
        }
      }
      return compareArtifact(artifact, hit.contract)
    })
  }

  verifyDeployed(input: VerifyDeployedInput): VerifyDeployedResult {
    const actual = sha256MaskedRuntime(
      input.runtimeHex,
      input.expected.runtimeCode.immutableReferences,
    )
    const expected = input.expected.runtimeCode.sha256
    const match = actual === expected
    return {
      name: input.expected.name,
      match,
      expectedSha256: expected,
      actualSha256: actual,
      message: match
        ? 'runtime bytecode matches the audited release'
        : 'runtime bytecode does not match the audited release',
    }
  }
}

export const evmAdapter = new EvmAdapter()

export function creationCodeSha256(hex: string): string {
  return sha256HexBytes(hex)
}
