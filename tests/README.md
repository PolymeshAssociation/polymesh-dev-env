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
