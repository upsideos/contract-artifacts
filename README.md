# Contract artifacts

Bytecode, ABIs and verification sources for audited Upside contract releases.

| Package | Contents |
| --- | --- |
| [`@upsideos/evm-rwa-artifacts`](https://www.npmjs.com/package/@upsideos/evm-rwa-artifacts) | EVM Security Token v5, v5.1 and Recallable Payment |
| [`@upsideos/contract-artifacts-cli`](./packages/cli) | Verify a release and check a deployed contract |
| [`@upsideos/evm-explorer-verify`](./packages/explorer-verify) | Submit a deployment for source verification on a block explorer |
| [`upsideos_evm_rwa_artifacts`](./packages/ruby) | Ruby gem with the same ABIs and verification sources |

Every release directory in [`releases/`](./releases) is committed here, so the
published bytes are reviewable in git as well as in the npm tarball.

## Install

```bash
npm install @upsideos/evm-rwa-artifacts
```

## Use

```js
const { AccessControl } = require('@upsideos/evm-rwa-artifacts/v5')
const manifest = require('@upsideos/evm-rwa-artifacts/v5/manifest.json')
const sources = require('@upsideos/evm-rwa-artifacts/v5/verification-source-codes.json')
```

`AccessControl.abi` and `AccessControl.bytecode` are the fields a deployer
needs. The verification bundle is about 1 MB, so it stays on its own export and
loads only when you ask for it.

Available exports:

| Export | Contents |
| --- | --- |
| `/v5`, `/v5.1`, `/recallable-payment` | Artifacts keyed by contract name |
| `/v5/manifest.json` | Release record, source commit and per-artifact hashes |
| `/v5/artifacts/<Name>.json` | ABI, creation code, runtime code, immutable slots |
| `/v5/abis/<Name>.json` | Per-contract ABI |
| `/v5/abis` | The same ABIs, typed for viem |
| `/v5/abis/merged` | The merged call surfaces, typed for viem |
| `/v5/verification-source-codes.json` | solc standard-json input |
| `/releases/<release>/...` | The same files, by their path in the package |

The `/releases/...` paths read the same files as the named exports. They are
there for a toolchain that resolves by file path and reads no `exports` map,
such as TypeScript under `moduleResolution: node10`. Prefer the named exports
where the toolchain supports them.

`manifest.json` also lists `callSurfaces`. The token forwards unknown selectors
into its extensions, so a client that talks to the token address needs the
merged ABI, not the token ABI alone.

### Typed ABIs

viem and abitype read event and function names out of the ABI type. A JSON
import widens every `"type": "uint256"` to `string`, which no longer satisfies
`Abi`, and the names go with it. The `/abis` exports carry the literal type, so
the names survive:

```ts
import { restrictedLockupTokenAbi } from '@upsideos/evm-rwa-artifacts/v5.1/abis/merged'
import { interestPaymentAbi } from '@upsideos/evm-rwa-artifacts/v5.1/abis'

// "Transfer" | "AddressFrozen" | ..., not string
type Events = ExtractAbiEventNames<typeof restrictedLockupTokenAbi>
```

The export name is the contract in camel case with an `Abi` suffix:
`RestrictedLockupToken` becomes `restrictedLockupTokenAbi`. Each module reads
the JSON the release already ships, so the ABI appears once in the package no
matter how many modules name it.

## Ruby

The [`upsideos_evm_rwa_artifacts`](./packages/ruby) gem carries the same ABIs,
creation code and verification sources, built from the same audited commit. It
ships no tooling, because a Ruby consumer reads contracts and hands them on but
does not compile them.

```ruby
require 'upsideos_evm_rwa_artifacts'

UpsideosEvmRwaArtifacts.merged_abi('v5', 'RestrictedLockupToken')
UpsideosEvmRwaArtifacts.verification_source_codes_path('v5')
```

## Check a deployed contract

Constructor-set immutables, such as the trusted forwarder address, differ per
deployment. Zero those ranges before you hash.

```js
const manifest = require('@upsideos/evm-rwa-artifacts/v5/manifest.json')

async function check(rpcUrl, address, name) {
  const expected = manifest.artifacts.find(a => a.name === name)
  const body = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_getCode',
      params: [address, 'latest'],
    }),
  }).then(r => r.json())

  const hex = body.result.slice(2)
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  // Deployment fills the immutables in place, so the code length does not
  // change. Ranges that zero every byte make all code of that length match.
  if (bytes.length !== expected.runtimeCode.length) return false
  const refs = expected.runtimeCode.immutableReferences || {}
  const ranges = Object.values(refs)
    .flat()
    .sort((a, b) => a.start - b.start)
  let end = 0
  let masked = 0
  for (const { start, length } of ranges) {
    if (start < end || start + length > bytes.length) return false
    bytes.fill(0, start, start + length)
    end = start + length
    masked += length
  }
  if (masked >= bytes.length) return false

  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const actual = [...new Uint8Array(digest)]
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')
  return actual === expected.runtimeCode.sha256
}
```

The CLI does the same check:

```bash
npx @upsideos/contract-artifacts-cli verify-onchain \
  --release evm/comakery_security_token_v5/2026-09-17-quantstamp \
  --manifest node_modules/@upsideos/evm-rwa-artifacts/releases/v5/manifest.json \
  --contract AccessControl \
  --address 0x... \
  --rpc https://...
```

## Recompile the sources

1. Load `verification-source-codes.json`.
2. Check its canonical SHA-256 against `build.standardJson.sha256` in the
   manifest.
3. Compile with the `solcLongVersion` from the bundle.
4. Compare the creation bytecode to `artifacts/<Name>.json`.
5. Hash the compiled runtime code with the compiler's immutable ranges set to
   zero, and compare it, its length and those ranges to `runtimeCode` in the
   manifest. The on-chain check above uses these values.

The bundle inlines every source, so this needs no git checkout and no Hardhat.
`npx @upsideos/contract-artifacts-cli verify --release <id>` runs it for you.

This is the same check the `Verify releases` workflow runs on every pull
request, across every release in the catalog. A release that no longer
recompiles to its published bytecode cannot merge.

## What you can verify

- The published sources recompile to the published bytecode.
- The published bytecode matches `eth_getCode` after masking immutable ranges.
- The npm tarball matches this repository, through the Sigstore provenance
  attestation that npm records for each published version.

`manifest.json` records the audit status, the auditor and the source commit for
each release.

## Verify a deployment on a block explorer

Explorer verification is bound to a deployed address, so it happens after
deployment rather than at publish time.
[`@upsideos/evm-explorer-verify`](./packages/explorer-verify) submits the
published bundle for you:

```bash
npx evm-verify-explorer --release v5 --contract AccessControl \
  --address 0x... --chain-id 84532 --api-key "$EXPLORER_API_KEY"
```

## Releases

Pushing a tag publishes through OIDC trusted publishing, so no long-lived
registry credentials exist in this repository:

- `evm@x.y.z` publishes `@upsideos/evm-rwa-artifacts` to npm
- `cli@x.y.z` publishes `@upsideos/contract-artifacts-cli` to npm
- `explorer@x.y.z` publishes `@upsideos/evm-explorer-verify` to npm
- `ruby@x.y.z` publishes `upsideos_evm_rwa_artifacts` to RubyGems

## Solana and Sui

The manifest envelope already accepts `solana-verifiable-build` and `sui-move`.
Adapters for those chain families are not in this release. The generated Solana
client is [`@upsideos/solana-rwa`](https://www.npmjs.com/package/@upsideos/solana-rwa).
