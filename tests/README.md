# Polymesh Integration Tests

Integration tests for Polymesh chain services, REST APIs, and SDK workflows.

## Prerequisites

From this `tests` directory:

```sh
yarn
```

## Runtime options

Optional services are grouped into compose profiles:

- `rest-api` adds both REST API instances and Vault. The suite signs with Vault
  and drives the REST API, so the test scripts enable this profile themselves.
- `evm` adds eth-rpc and the Blockscout API and explorer.

## Default mode workflow

```sh
export COMPOSE_ENV=envs/local
yarn test:start      # starts environment with --profile rest-api
yarn test:run        # runs integration tests
yarn test:stop       # stops environment, keeping volumes
yarn test:stop:clean # stops and also removes named volumes (clean slate)
```

Or run the full flow with one command:

```sh
yarn test
```

## EVM tooling workflow

```sh
yarn test:start:evm  # starts environment with --profile rest-api,evm
yarn test:evm:smoke  # EVM RPC + Blockscout API smoke checks
yarn test:run        # optional: run integration tests while env is up
yarn test:stop       # stops the environment, whichever profiles it used
```

## Notes

- `test:stop` leaves the named volumes in place so the next start resumes from
  the existing state; `test:stop:clean` removes them. Calling `stop-env.sh`
  directly, the flag is `--volumes` (or `-v`).
- EVM tooling is only expected on chain v8+ presets.
- The suite uses SDK v32, which needs **Polymesh SubQuery v20.0.0-alpha.5 or later** and a REST API built on
  SDK v32. Only `envs/local` has both, so run it with `COMPOSE_ENV=envs/local`, as CI does. With an older
  middleware the SDK only logs a warning when it connects, and then every read from the middleware fails.
- SubQuery v20 indexes into a schema that v19 can't migrate to. When moving a preset from v19 to v20, start
  from empty volumes: run `yarn test:stop:clean` first.
- The suite needs chain v8: SDK v31 dropped v7 and throws on connecting to a v7 node, so `envs/7.2` can no
  longer be used here.

## Direct SubQuery checks

Some flows also query the SubQuery GraphQL API directly (`GRAPHQL_URL`, `http://localhost:3000` by
default), for data the SDK doesn't read and for the query features the SDK doesn't use: filters,
ordering, cursor pagination and aggregates. The helpers are in `src/helpers/subquery.ts`:

- `subquery(query, variables)` sends a query and throws on any GraphQL error.
- `expectConsistentPaging(...)` pages through a connection forwards and backwards, and checks both
  walks against one unpaged read: the same rows in the same order, nothing twice, and the same
  `totalCount` on every page.
- `expectOrdered(values, direction)` checks a column's order.

Every query filters on rows the test created itself, such as its asset or its accounts, so suites
running at the same time don't see each other's data. Each check waits for the indexer to reach
the chain's latest block first.

These flows have them:

| Flow | Entities checked |
| --- | --- |
| `sdk/identities/registerDid` | `Identity`, `Account`, `IdentityKey` (the primary key's open interval) |
| `sdk/identities/manageSecondaryKeys` | `IdentityKey` (join, permissions change, removal), `Account` once unlinked |
| `sdk/assets/createAsset` | `Asset`, `AssetDocument` (paging, ordering, filters) |
| `sdk/assets/manageMetadata` | `AssetMetadata` (paging, scope ordering, lock and value filters), `GlobalMetadataKey` |
| `sdk/accounts/balance` | `AccountBalance` rollups, `PolyxEntry` (paging, ordering, filters, `aggregates`) |
| `sdk/assets/transferFunds` | `AssetTransaction` (paging, ordering, filters, `groupedAggregates`, NFT ids) |

### Future checks

Entities the existing flows already create, which no test reads yet:

| Flow | Entities |
| --- | --- |
| `fundingRound` | `Funding`: running `totalFundingAmount`, ordered by event |
| `addAssetAgent`, `permissionGroups` | `AgentGroup`, `AgentGroupMembership` |
| `manageCheckpoints` | `Checkpoint` (`totalSupply`), `CheckpointSchedule` (`removedEvent`) |
| `manageCAA`, `manageDistributions` | `CorporateAction`: kind, targets, withholding, checkpoint |
| `createSto` | `Sto`, `Venue` |
| settlements | `Venue` signers, `InstructionParty` (`isMediator`), `AssetMandatoryMediator`, `OffChainReceipt` |
| compliance, transfer restrictions | `Compliance`, `TransferCompliance`, `TransferComplianceExemption`, `StatType` |
| `manageNft`, `nfts` | `Nft`, `NftApproval`, `NftOperatorApproval` |
| `multiSig` | `MultiSig`, `MultiSigSigner` (status after `modify`), `MultiSigAdmin` |
| `subsidy` | `Subsidy`: `isAccepted`, `isRemoved`, `totalDebited` |
| `tickerReservation` | `TickerReservation`, linked to its asset once created |

Two checks that need no flow of their own:

- `indexerAnomalies` should be empty after a run. On a clean test chain any anomaly is an indexer
  bug, so one assertion covers every handler.
- `subqueryVersions` should report the version the preset pins.

No local flow creates `Confidential*`, `CorporateBallot`, `Proposal`, `BridgeEvent` or
`EvmTransaction` rows, so those need new flows before they can be checked.
