# Optional LIVE setup (Zcash Testnet and Overpay)

FIXTURE mode is the supported zero-credential judge path. This guide is only for an operator who already has a safely provisioned Testnet view-only wallet and its own public invoice-address pool. It does not describe wallet-key provisioning because this release has no verified safe provisioning procedure. Never pass a viewing key or seed as a command-line argument.

## Prerequisites

- Node.js 22.13 or newer.
- `zcash-devtool` built from the pinned upstream commit documented in the README. It is outside this repository and is used for receive-only observation.
- A view-only wallet directory created and verified by the operator using a separately trusted procedure.
- A file containing the operator's public Testnet unified addresses, one `utest1…` address per line, stored outside version control at `data/testnet-addresses.txt`.
- Optional: a judge-owned Overpay API token, configured using hidden shell input below.

The application never handles a seed or spending key. Addresses are allocated locally; no blockchain transaction is sent by the app. Mainnet is not supported by this demonstration.

## Start LIVE without Overpay AI

```sh
node src/server.js --mode live \
  --address-file data/testnet-addresses.txt \
  --devtool /absolute/path/to/zcash-devtool \
  --watch-wallet /absolute/path/to/view-only-wallet \
  --db data/judge-live.sqlite
```

Check `GET /api/v1/health` for `mode=live`, `live_watch_only=true`, and `live_ai=false`. Use only Testnet. The application requires exact address, amount and pool matching and two confirmations before an invoice becomes paid.

## Optional one-order Overpay test

Use a dedicated token owned by the judge. If the provider offers it, set a conservative provider-side cumulative spending limit (USD 0.25 is an example recommendation, not an organizer requirement). Provider limits are separate from application controls and are not inherited from MaisonCreo.

```sh
printf 'Overpay API token: ' >&2
IFS= read -rs OVERPAY_API_KEY
printf '\n' >&2
export OVERPAY_API_KEY

node src/server.js --mode live \
  --address-file data/testnet-addresses.txt \
  --devtool /absolute/path/to/zcash-devtool \
  --watch-wallet /absolute/path/to/view-only-wallet \
  --db data/judge-live.sqlite \
  --enable-live-ai yes \
  --ai-max-orders 1

# Stop the server first, then clear the shell variable:
unset OVERPAY_API_KEY
```

The hidden input avoids displaying the token while typing. Never place it in a command argument, `.env` file, repository, transcript or screen recording. The server reads it only when LIVE AI is explicitly enabled, keeps it in process memory, does not print it, and does not pass it to the watch-only subprocess.

`--ai-max-orders 1` is an order-count limit for that database, not a monetary cap. The application authorizes at most USD 0.01 for the order and does not implement a cumulative provider spending limit. The provider may charge less than the authorization. A submitted paid POST is never automatically repeated; an ambiguous outcome must be reconciled with read-only GET requests. A definite pre-send failure can be retried manually, so inspect the ledger before retrying. There is no automatic credit replenishment.

After testing, stop the server, run `unset OVERPAY_API_KEY`, and remove any temporary judge token in the provider dashboard. Do not run LIVE tests with a MaisonCreo credential.
