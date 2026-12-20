# Competitive landscape (ZCASH-012 Wave A, timeboxed)

Position: ZecEvidence is a **post-delivery verification workspace** for Zcash projects. It is not a grant application
dashboard, a bounty marketplace, a generic AI reviewer or a wallet.

## What was checked, and what was not

The brief lists twelve links. In the time available, only two were opened and read: zOpenTimestamps and the ZCG Grants
Prototype. The rest are **unverified** here and must be checked before any comparison is published. Their names are listed so
the gap is visible, not as a claim about what they do.

| Link from the brief | Status | Notes |
|---|---|---|
| github.com/AbdelStark/zopentimestamps | Read | Shielded self-send memo timestamp; verification needs viewing keys; Testnet only, experimental. |
| zcg.pgpz.org | Read | Independent ZCG Grants Prototype, states it is not official. Mirrors and reconciles public grant records. |
| github.com/ZecHub/zec-bounties | Read (repo page) | Bounty board; no acceptance-criteria model visible on the page. |
| openzcash.org | Read (home page) | News and treasury data hub. Not a verification product. |
| buildz.cash category page | Read | Challenge context, not a product. |
| github.com/Manablaq/proofpilot | Unverified | |
| docs.veyra.surf verification overview | Unverified | |
| prooftask.com verifiable acceptance | Unverified | |
| github.com/deep453/ProofPay-AI | Unverified | |
| github.com/PhiBao/tranche | Unverified | |
| github.com/Haserjian/assay | Unverified | |
| github.com/SethGammon/proofjudge | Unverified | |
| github.com/RengGyu/AgentProof | Unverified | |

## Overlaps (stated as things that exist elsewhere, from the two sources read)

- **Blockchain timestamping of files on Zcash** exists (zOpenTimestamps). It is experimental, unaudited and needs viewing keys to verify.
- **Public tracking of grant milestones** exists in some form (ZCG prototype, OpenZcash treasury data).

Neither source shows a combined workflow of criteria, pinned commit, deterministic checks, AI interpretation, human decision
and a signed, independently verifiable record. That is an observation from two sources, not proof that no such product exists.

## Differences ZecEvidence is building toward

1. Criteria are versioned and tied to an exact commit. A changed criteria set gets its own record.
2. Deterministic checks report PASS, FAIL or UNKNOWN. A missing check is never PASS.
3. AI output is labelled as interpretation and must cite evidence records. It never makes the decision.
4. The human decision is a separate, signed record with an explicit scope.
5. Payment is private by default. Verification of a payment uses an address and amount, not a public ledger lookup.

## Not claimed

- Novelty of AI milestone verification, signed evidence packs, human acceptance, blockchain timestamping or selective disclosure, individually.
- Endorsement, partnership, adoption or willingness to pay.
