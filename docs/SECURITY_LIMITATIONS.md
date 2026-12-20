# Security and privacy limitations for the competition release

This summary describes the sanitized competition tree and the product. It does not contain the private engineering incident record.

## Product boundaries

- The application is a local, single-user Testnet prototype. It has no user authentication and is not a public service.
- The application does not hold a spending key or seed and cannot send Zcash payments. LIVE payment observation depends on the operator's separate view-only wallet and a public lightwalletd service.
- The wallet adapter and its upstream tool are not formally audited. A view-only key reveals incoming transactions for its account; it must be protected as sensitive data.
- Testnet data and test funds have no commercial value. No production or revenue claim is made.
- AI findings are interpretations, not acceptance decisions or security audits. Human review is authoritative.
- Evidence Pack privacy is selective and field-based. Merkle proofs are not zero knowledge. A signature authenticates content under a chosen key, not the truth of its claims or the identity of the signer.
- Evidence Seal receipts are unsigned. Their digest can detect an edit that is not rehashed, but cannot establish who created a consistently rehashed receipt or independently prove shielded chain contents.

## Private engineering environment

The private development environment has unresolved wallet-security findings. The affected Testnet account is not approved for reuse. This competition package contains no wallet material, private signing keys, runtime databases or private incident records. These package contents do not resolve the private environment's incident or establish production readiness.

## Practical use

The complete default FIXTURE demonstration needs no wallet, token or network access. Keep all LIVE wallet material and API credentials outside this repository. Optional paid Overpay testing is described in `JUDGE_QUICKSTART.md` and `LIVE_SETUP.md`; it is not necessary to reproduce the default demonstration.
