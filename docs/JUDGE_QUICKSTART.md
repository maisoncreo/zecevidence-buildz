# Judge Quickstart

The complete default demonstration is synthetic **FIXTURE** data. It needs no wallet, API token, paid service, private key or network call. Historical LIVE observations are described separately and are not reproduced by these steps.

## 1. Offline verification in about one minute

Open `docs/verifier/zecevidence-verifier.html` in a current Chrome or Safari. The page does not upload files or make network requests.

### Valid and tampered signed document

1. Trusted public key: `docs/examples/issuer-public.pem`.
2. Key ID: `issuer-ed25519-local`.
3. Document: `docs/examples/valid-certificate.json`.
4. Parent pack: `docs/examples/fixture-pack.json`.

Expected: content integrity and signature pass. The result still does not prove that an outside party agreed with the decision.

Repeat with `docs/examples/tampered-certificate.json`. Expected: content integrity fails.

### Synthetic Evidence Seal receipt

Use the same verifier with:

| Field | File |
|---|---|
| Document | `docs/examples/seal-receipt-fixture.json` |
| Parent pack | `docs/examples/fixture-pack.json` |
| Commitment opening | `docs/examples/seal-opening-fixture.json` |

No trusted key is required because the receipt is unsigned. Expected: internal integrity, pack binding, commitment recomputation and memo match pass; authenticity remains **UNVERIFIED**.

Negative cases:

- `tampered-seal-receipt-no-rehash.json`: receipt integrity fails.
- `tampered-seal-receipt.json`: integrity passes after recalculation, but memo matching fails.

All transaction-like identifiers, observations and memos in these receipt examples are deterministic synthetic values. They are not real blockchain transactions. A matching digest proves internal consistency only.

## 2. Run the complete FIXTURE application

Requirements: Node.js 22.13 or newer. After authorized publication, clone the public repository:

```sh
git clone https://github.com/maisoncreo/zecevidence-buildz.git
cd zecevidence-buildz
npm ci
npm test
npm run seed:fixture
npm start
```

Until publication, run the same commands from the supplied local package directory. Open <http://127.0.0.1:4410/>.

The UI carries a yellow FIXTURE banner. Follow this route:

1. **Reviews:** open the satisfactory synthetic review (6 PASS) or the defective review (2 PASS, 4 FAIL).
2. Inspect deterministic criteria, collected evidence, synthetic payment state and AI interpretation.
3. Confirm that the human decision is a separate record; AI findings do not decide acceptance.
4. Open the challenge/reconsideration and linked revision comparison.
5. Open **Verify and share** to see signed-pack, certificate and selective-disclosure concepts.
6. Open **Verification center** or `/verifier.html` and repeat section 1.
7. Open the Evidence Seal demo and its stated limits.

Command-line alternative:

```sh
npm run demo:fixture
node src/cli.js verify out/demo/strong/pack.json \
  --pubkey out/demo/strong/public-key.pem --allow-fixture
```

`demo:fixture` creates local runtime outputs and a demonstration signing key. It must be run only in a working or temporary copy, not in a pristine distributable directory.

## 3. What is real and what is synthetic

| Item | Classification |
|---|---|
| Default reviews, payments, AI findings, decisions and Evidence Seal receipt examples | Synthetic FIXTURE data |
| Deterministic engine, Ed25519 signing, selective disclosure and offline verification | Implemented and locally testable |
| Historical Zcash payments | Actual shielded **Testnet** observations; Testnet TAZ is not revenue |
| Historical Overpay integration | Actual paid provider usage; four provider-recorded uses, USD 0.005934 cumulative charges |
| Accepted historical AI findings | Two findings from the final schema-valid review order; not all four provider uses produced accepted output |
| Historical Evidence Seal | Founder/operator-observed Testnet transaction and recipient-wallet memo match; status CONFIRMED |
| Independent cryptographic verification of shielded seal contents | Not implemented; not claimed |
| Human acceptance | Human authority remains final; AI is interpretation only |

The four provider-recorded Overpay uses consist of an authorization spike and three review orders. One review result failed output validation, one returned zero findings under the rule then in force, and the final schema-valid order produced two accepted findings. Historical records are not modified or replayed for this demonstration.

## 4. Optional judge-owned Overpay test

The organizer confirmed that this step is optional: the reproducible FIXTURE demo plus documented historical LIVE integration is sufficient. A judge who chooses to run it bears the provider charge and must use a judge-owned token. MaisonCreo credentials are not supplied.

### Understand the controls first

| Control | Meaning |
|---|---|
| Organizer-recommended USD 5 reserve | Suggested account-credit allocation; not an enforced limit |
| Judge provider-side cumulative limit | Configured by the judge in the provider account, if currently offered. A conservative example is USD 0.25; it is not organizer-mandated. |
| `--ai-max-orders 1` | At most one submitted paid order for that application database; not a monetary cap |
| Application authorization | Exactly USD 0.01 maximum for the one order |
| Actual charge | Provider-recorded amount, normally lower than the authorization; not known in advance |

Judge tokens do not inherit the spending limit configured for MaisonCreo's internal token. ZecEvidence implements no provider-account cumulative monetary cap and no automatic credit replenishment.

### Secure setup

Complete all non-secret LIVE prerequisites in `docs/LIVE_SETUP.md`, including a view-only Testnet wallet and public address file. Then use a dedicated local shell:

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

# Stop the server, then remove the value from this shell:
unset OVERPAY_API_KEY
```

Never put the token in the repository, an `.env` file, shell history, command argument, transcript or screen recording. The server reads it only when LIVE AI is explicitly enabled, keeps it in process memory, does not print it, and does not pass it into the watch-only subprocess.

The paid order POST is issued once. An ambiguous transport or polling outcome is marked unknown and is **not** automatically retried; use the application's GET-only reconciliation path. A definite failure before an order is submitted can be retried manually, so the judge should still stop after the intended test and review the ledger before any retry. There is no automatic replenishment.

After testing, stop the server, unset the variable, remove the token through the provider dashboard if it was temporary, and delete or archive the judge's local runtime database according to the judge's own security policy.

## 5. Trust and limitations

- The verifier trusts only the public key and key ID supplied by the judge. A key embedded in a document is never automatically trusted.
- Signatures show that the issuer key signed unchanged content; they do not prove that the work was correct or independently accepted.
- Evidence Pack privacy is selective, not zero knowledge.
- Evidence Seal receipts are unsigned. Observation-based CONFIRMED is not independently verified blockchain proof.
- The project is a local Testnet competition prototype, not a wallet, certification, formal security audit or production service.
- The private development environment has unresolved wallet-security findings. No wallet material or credential from it is required for FIXTURE verification.
