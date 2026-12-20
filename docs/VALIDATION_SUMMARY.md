# Validation summary for judges

This summary separates synthetic checks from historical live observations. It is not a security audit or production certification.

## Automated validation

On the exact proposed package copied to an isolated temporary directory:

| Check | Result |
|---|---|
| `npm ci` | Passed; no third-party packages and zero vulnerabilities reported |
| `npm test` | 432 passed, 0 failed, 11 skipped; the skips require private historical LIVE database state excluded from this package |
| `npm run test:verifier` | 35 Node tests passed; browser verifier 20/20 passed, including valid and tampered receipt scenarios |
| `npm run test:pack-privacy` | 17/17 browser checks passed |
| `npm run test:wave-c` | 12/12 browser checks passed, including business-cost and privacy presentation |
| FIXTURE server smoke check | Two synthetic reviews seeded; health showed `mode=fixture` with all LIVE integrations disabled; root, review list and verifier returned HTTP 200 |
| `npm run demo:fixture` plus CLI offline verification | Strong and defective examples completed in FIXTURE mode; both packs verified |

Tests ran only in an isolated copy, not in the distributable directory. No paid inference, public GitHub collection or blockchain activity was used in these checks.

## Historical observations

- Two Zcash Testnet invoices reached PAID through the view-only detection workflow. Testnet TAZ has no commercial value.
- Four provider-recorded Overpay uses cost USD 0.005934 in total: one authorization spike and three review orders. One review output failed validation; the final schema-valid order produced two accepted findings. Provider use count is not the same as accepted-result count.
- A human Founder made the recorded acceptance decisions. AI findings are interpretations, not decisions.
- A historical Testnet Evidence Seal was marked CONFIRMED after operator observation and recipient-wallet memo comparison. Independent cryptographic verification of shielded transaction contents is not implemented.

These results are historical and were not recreated for this package. The default judge path uses FIXTURE data and makes no paid call.

## Limitations

- The application is local, single-user and Testnet-only; it is not a production service or formal security audit.
- The offline verifier checks signatures and content integrity against a public key supplied by the verifier user. It does not establish real-world issuer trust on its own.
- Evidence Seal receipts are unsigned observations; a digest establishes internal consistency, not authenticity or blockchain truth.
- See the [README](../README.md), [security limitations](SECURITY_LIMITATIONS.md), and [artifact privacy](ARTIFACT_PRIVACY.md) for privacy and security boundaries.
