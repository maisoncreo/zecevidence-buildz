# Demo script: ZecEvidence (three-minute recording, English)

Target length: about 2 minutes 50 seconds. Hard limit: 3 minutes. Every segment below is required, including the
Evidence Seal segment.

The narration must say which data is FIXTURE and which is historical:

- **FIXTURE (almost all of the video).** The review, AI response, payment receipt and verifier files are synthetic
  examples in `docs/examples/`. Nothing touches the network, a wallet or a paid service.
- **Historical LIVE record (narrated only, not re-run).** A real Testnet payment, a real Overpay inference series and a
  real Evidence Seal transaction were recorded in earlier work. They are described from the project records. The video
  must not say they were made during the recording. No transaction IDs, block heights, invoice addresses, order IDs or
  sender names appear on screen.

Never say that the Evidence Seal is verified independently or confirmed on the blockchain by the product. It is not.

## Before recording

1. From the repository root, initialize the two demonstration reviews once, then start the fixture server (no
   dependencies to install):

   ```bash
   npm run seed:fixture
   npm run start:fixture
   ```

   `seed:fixture` is safe to repeat. It creates no duplicates and never deletes reviews.

   It listens on `http://127.0.0.1:4410`. The page must show FIXTURE. If it says LIVE, stop the server.

2. Open `http://127.0.0.1:4410/#/` in a desktop browser, 1280 px wide.
3. Open `docs/verifier/zecevidence-verifier.html` in a second window (double-click; no server, no network).
4. Do not open any JSON file in an editor during the recording.

## Files used

| Purpose | File |
|---|---|
| Application | `http://127.0.0.1:4410/#/` (fixture, local only) |
| Standalone verifier | `docs/verifier/zecevidence-verifier.html` (file, offline) |
| Trusted demo key | `docs/examples/issuer-public.pem`, key ID `issuer-ed25519-local` |
| Valid disclosure / tampered disclosure | `docs/examples/valid-disclosure.json` / `docs/examples/tampered-disclosure.json` |
| Merkle proof, valid / tampered | `docs/examples/merkle-proof.json` / `docs/examples/tampered-merkle-proof.json`, manifest `docs/examples/commitment-manifest.json` |
| Completion certificate | `docs/examples/valid-certificate.json` |
| Evidence Seal receipt, consistent | `docs/examples/seal-receipt-fixture.json`, parent `docs/examples/fixture-pack.json`, opening `docs/examples/seal-opening-fixture.json` |
| Evidence Seal receipt, memo changed (digest recomputed) | `docs/examples/tampered-seal-receipt.json` |
| Evidence Seal receipt, edited without recomputing the digest | `docs/examples/tampered-seal-receipt-no-rehash.json` |

## Timeline

Every segment below is in the narration. Segments are estimates until the video is recorded.

| Time | Screen and action | Narration (English) |
|---|---|---|
| 0:00–0:15 | `#/`. Point at the FIXTURE banner and the value line. | "Finished grants, bounties and software deliverables are hard to verify. ZecEvidence checks a deliverable against explicit criteria, keeps evidence, AI interpretation and the human decision apart, and produces records anyone can verify offline. This demonstration is synthetic." |
| 0:15–0:28 | **New review**. Choose **Bounty review**. Paste the repository link. Show the resolved commit. | "The reviewer pastes a GitHub link. It resolves to an immutable commit, so the review refers to fixed code." |
| 0:28–0:38 | **Criteria**. Show which criteria are automated and which need a person. Confirm. | "Each criterion is marked automated or needing human evidence. Confirming records what was agreed." |
| 0:38–0:50 | **Evidence**. Show PASS, FAIL and UNKNOWN counts and use the search box. | "Checks are deterministic. Missing evidence is UNKNOWN, never PASS." |
| 0:50–1:00 | **Private payment**. Show the address, exact amount and ZIP-321 URI. Add the synthetic output and verify. | "Payment goes to a unique Testnet address with an exact amount. The invoice is marked paid only after confirmations. This payment is synthetic." |
| 1:00–1:10 | **AI review** (FIXTURE). Show one finding and its evidence IDs. | "The AI reads only approved public evidence. Each finding must cite evidence that exists. This is interpretation, not evidence." |
| 1:10–1:18 | **Human decision**. Choose **Accepted** and enter a justification. | "A person decides and writes why. Automated PASS results never count as acceptance." |
| 1:18–1:28 | **Evidence pack**. Read the warning: "Internal Evidence Pack — contains operational metadata. Use selective disclosure for external sharing." Show the completion certificate. | "The full pack is for the owner only. Others receive a certificate, a selective disclosure or a Merkle proof, each scoped to what it reveals." |
| 1:28–1:38 | Open the standalone verifier. Choose `valid-disclosure.json`, `issuer-public.pem`, Key ID `issuer-ed25519-local`. Show PASS. | "This runs in the browser with no server and no account. Signature, issuer key and disclosed scope are checked separately. The key is a demonstration key; trust depends on a fingerprint you obtained separately." |
| 1:38–1:46 | Choose `tampered-disclosure.json` with the same key. Show FAIL. | "Change one byte and the check fails. The result says which property broke." |
| 1:46–1:54 | `merkle-proof.json` with `commitment-manifest.json`, then `tampered-merkle-proof.json`. | "A Merkle proof shows that chosen fields belong to a signed commitment. It says nothing about undisclosed fields and is not zero-knowledge." |
| 1:54–2:06 | **Challenges** and **Revisions** on a review. Show a criterion challenge and the linked Revision 2. Point out that the original decision remains. | "A reviewer challenges one criterion and attaches evidence. The result is a new linked revision. The original decision and its signatures are not rewritten." |
| 2:06–2:20 | `#/seal-demo`. Show the status fields: local consistency, binding, observed transaction, "authenticity UNVERIFIED", "independent on-chain verification not performed". | "The Evidence Seal ties a commitment to a signed pack through a Testnet memo. The receipt here is unsigned: anyone can edit it and recompute its digest. A matching digest shows consistency, not authenticity. Independent on-chain verification is not implemented." |
| 2:20–2:32 | `#/privacy`. Point at the table of who sees what. | "Public observers see that a transaction exists, not its amounts or memos. The limits are written next to each mechanism." |
| 2:32–2:46 | `#/business`. Point at "FIXTURE: synthetic demonstration records, no real charges", and the original and revision counts. | "Testnet TAZ has no monetary value and is not revenue. Costs appear only when observed. Pricing is a hypothesis, not a result." |
| 2:46–2:55 | Title card. | "ZecEvidence. Limits and open items are in the repository." |

Estimated total: **2:55**. If the recording runs long, shorten the privacy and business segments first. Do not shorten the verification and seal segments.

## What the verifier can and cannot prove

It proves:
- The document content matches its signature (integrity), for signed packs, disclosures and certificates.
- The signature was made by the key you chose. Trust in that key is your decision.
- The disclosed fields belong to the signed root, when a Merkle proof and manifest are supplied.
- For a seal receipt: internal consistency, binding to the supplied pack, and that the supplied opening recomputes the
  commitment.

It does not prove:
- That a payment was made, or that a commitment is on the blockchain. Offline, the verifier cannot check that.
- Who wrote an unsigned receipt. Its authenticity is **UNVERIFIED**.
- That the reviewed work is correct, complete, secure or compatible with any network upgrade.
- What the hidden fields contain.

## Do not show on screen or in the video

- Transaction IDs, block heights, invoice addresses, Overpay order IDs, amounts tied to a specific invoice, or the
  sender name shown by a wallet.
- Any key, seed, viewing key, API key or key file contents.
- Command lines with paths outside the repository, or environment values.
- Quarantined wallet directories or any `keys/` directory.
- Any statement that an offline commitment or receipt is confirmed on-chain or independently verified.

## Duration

Estimated 2:55 from the timeline above. Not measured on a recording. Measure the recording before submission and record the result in the submission checklist.
