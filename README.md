# ZecEvidence by MaisonCreo

ZecEvidence is an evidence-based pre-review service for Zcash projects. A reviewer pins a public GitHub
repository to one commit, defines acceptance criteria, collects evidence, runs deterministic checks, takes a
private Zcash Testnet payment to a unique shielded address for the review, asks an AI model to interpret the
evidence, records a human decision, and exports a signed Evidence Pack that can be verified offline.

It is not a wallet, not a chatbot, not a formal security audit, and not a certification.

> **Status:** Testnet only. The application runs on the reviewer's own machine. It is not publicly deployed.

## Source provenance

- **Original engineering implementation baseline:** `ccc2d3de9cc4551db1f342a0f14ea2f98c819839` in the private MaisonCreo engineering repository. This is the source baseline for the completed ZecEvidence 2.0 implementation.
- **Sanitized competition release source:** recorded with its full hash in `docs/SOURCE_PROVENANCE.md` and the package manifest. The release is a curated tree derived from the private repository; it does not contain that repository's Git history.
- **Public sanitized release repository:** <https://github.com/maisoncreo/zecevidence-buildz>.
- **Public release commit:** the full commit hash for the submitted release is provided with the competition submission.

The original MaisonCreo engineering repository remains private. The public repository contains only this curated sanitized release and does not include the engineering repository's Git history.

---

## 1. Team

- **Team:** MaisonCreo.
- **Developer identity:** MaisonCreo.

**AI-assisted development (disclosed).** Most product code, tests and earlier documentation were written with an AI
coding agent (Anthropic Claude) under the Founder's direction. ZCASH-026 release-gate and judge-facing documentation
was prepared with Codex under the same direction. The Founder approved actions involving spending, wallets, repository
visibility and publication. Written QA and revision reports are in the repository (`DEFECT_REGISTER.md`).

**Digital Professional Twin (DPT) experiment.** For part of the project the AI agent acted as a "digital professional
twin" of the Founder: it executed spikes, implementation, QA and reporting. It is **not** a human team member and is not
listed as one. Task durations were not timed, so the DPT performance record is qualitative only.

---

## 2. Project Description

**The problem.** Grants, bounties and milestone payments are released on claims such as "the CI is green", "the README
explains setup" or "the code is pinned to a release". The evidence behind those claims is usually a screenshot or a
sentence in a chat. Reviewers repeat the same manual checks, and nothing records what was actually observed at which commit.

**Who it is for.**
- **Developers and maintainers** who want an explicit list of what "done" means, checked against the exact commit.
- **Grant reviewers and technical project managers** who need a record they can re-check later without trusting the person who made the claim.

**The workflow implemented.**

1. **Review job.** Repository, a full 40-character commit SHA, and acceptance criteria (1 to 10 declarative checks:
   file exists, file contains a pattern, commit is pinned, or a named CI check succeeded).
2. **Evidence collection.** Read-only public GitHub data at that SHA: commit metadata, file contents with line
   references, missing files, and every observed check run (paginated, up to 10 pages). Anything that cannot be
   observed completely is **UNKNOWN**, never PASS.
3. **Deterministic checks.** A fixed engine returns PASS, FAIL or UNKNOWN for each criterion and cites the evidence
   records it used.
4. **Private payment.** The reviewer creates an invoice for an exact amount. The application allocates a unique
   shielded Testnet address and shows a ZIP-321 request. The invoice is marked PAID only after a matching output on the
   required pool reaches two confirmations. Underpayments, overpayments, other pools, reorgs and late payments go to
   review. Nothing is refunded automatically.
5. **AI review.** Unlocked only after payment. A model (Overpay, optional, capped at USD 0.01 per order) receives a
   bounded, approved evidence context and must return schema-valid JSON. Every finding must cite evidence IDs that exist.
   Repository text is treated as data, not instructions. Findings that fail validation are rejected, and the rejection
   is recorded.
6. **Human decision.** The reviewer accepts, asks for work, or rejects, with a name. Accepting despite FAIL or
   UNKNOWN results requires a written justification.
7. **Evidence Pack.** A signed JSON pack (Ed25519 over a SHA-256 of the canonical body) plus a readable report. The pack
   can be verified in the browser or on the command line, using only the pack and the public key.
8. **Revisions.** The original review is never edited. A revision re-collects the same commit under the current engine,
   inherits the payment, and is compared with the original. Earlier AI findings are shown as historical: carried forward
   only if their cited evidence still matches, otherwise marked stale.

---

## 3. Zcash Integration

**What is real.** Payments are real shielded transactions on **Zcash Testnet**, detected by a view-only wallet. Testnet
coins have no monetary value.

**Tooling.**
- **`zcash-devtool`** (official Zcash project; Apache-2.0 or MIT). It is built locally from the pinned commit
  `0b3436bb8d235c67cd36b800cb45a7b1b489c415` with `--locked`. The application uses it for a view-only wallet
  (`init-fvk`, `sync`, `list-addresses`) and for generating addresses offline. The pinned revision can **receive** but
  **cannot send** from its own wallet (see Section 7).
- **Vizor Testnet** is the external wallet the payer used. The Founder sent the payments from it manually.
- **Overpay** is an external AI inference marketplace. Each order is paid from prepaid credits.
- **Public lightwalletd** server `testnet.zec.rocks:443` supplies chain data to the view-only wallet.

**Invoices and matching.**
- Each invoice gets its **own unified Testnet address** (`utest1…`), taken from a file of addresses generated offline from
  the merchant account. An address is allocated to at most one invoice, permanently. The application never derives
  addresses and holds no key material.
- A **ZIP-321** payment request is shown for each invoice (`zcash:<address>?amount=<ZEC>`). A memo is optional and is
  never used for matching.
- The watch-only wallet reports each incoming output with its transaction ID, height, amount, pool and receiving address.
  Matching uses **integer zatoshi** and an exact comparison of receiving address, amount and pool. No floating-point
  arithmetic is used.
- **Confirmations.** An invoice becomes PAID only after at least **two confirmations**. Duplicate transaction IDs and
  replays are rejected. Reorg handling (an observed payment that disappears) is implemented and tested with simulated
  snapshots. It has not been observed on a live network reorg.

**What stays private, and who can see what.**
- On chain, a shielded transaction does not publish the sender, recipient or amount. Observers see that a transaction
  exists, and its block and fee.
- The **view-only wallet** holds the merchant's viewing key. It can see incoming amounts and addresses for the merchant
  account, and nothing more. It has no spending authority.
- The **merchant's spending wallet** stays outside the application. The application never receives its seed.
- The **application** (local, single user) stores invoice amounts, addresses, transaction IDs and observed confirmations in its
  SQLite database.
- **Overpay**, when enabled, receives the prompt and the approved evidence excerpts and returns the model output. It
  does not receive payment data, the viewing key or the seed.
- **GitHub** receives ordinary public read requests from the reviewer's machine.

**Signed evidence is not a blockchain proof.** The Evidence Pack is signed by the application's Ed25519 key. The signature
shows that this application, holding that key, issued this record and that it has not been altered since. It does **not**
prove anything on the blockchain by itself, and it contains no zero-knowledge proof. Anyone who wants to confirm a payment
independently should look up the transaction ID on a Zcash Testnet block explorer or node.

---

### Evidence Seal (ZCASH-015C): one real Testnet commitment, observed by a person

**Permitted claim:** ZecEvidence demonstrated a real Zcash Testnet shielded commitment transaction, with the expected memo
matched through recipient-side wallet inspection.

- **What was committed.** The signed revision-2 Evidence Pack body hash and its signing key ID, under the domain
  `ZecEvidence/seal/v1`, salted with 32 random bytes. The memo is `ZES1:` plus the 64-hex commitment (69 bytes). The salt is
  not published. The commitment is a salted hash, so the memo does not reveal the document.
- **What was observed.** The transaction was sent manually from a Testnet wallet, in the Ironwood pool (block height withheld from this public README).
  An explorer showed the transaction. The recipient wallet displayed the full memo, and the Founder compared it visually
  with the expected memo. The wallet showed the transaction as "Completed". No exact final confirmation count is recorded.
- **Status: CONFIRMED.** The receipt status is CONFIRMED because the transaction and a matching memo were observed by a
  person, with at least two confirmations at the explorer observation. The receipt is not VERIFIED and not OPERATOR_VERIFIED.
- **Not done.** No independent cryptographic verification of the shielded transaction contents. No tool decryption of the
  memo. The seal wallet's independence from the merchant is not confirmed. No zero-knowledge proof of the document is made.
- **Receipt authenticity: UNVERIFIED.** The receipt is unsigned. Anyone who edits it can recalculate its digest, so a
  matching digest shows internal consistency only. The product refuses any receipt that claims an independent verification
  method, and it reports authenticity as UNVERIFIED, not as a pass.
- **Separate outcomes (each one is a different claim):**

  | Claim | Status in this release |
  |---|---|
  | Receipt internal consistency (digest matches contents) | verified locally |
  | Receipt signature validity | not applicable: the receipt is unsigned |
  | Issuer trust | not applicable: no issuer signs the receipt |
  | Evidence Pack binding (names the signed pack body hash) | verified locally, when the pack is supplied |
  | Commitment recomputation (salt and document reproduce the commitment) | verified locally, when the opening is supplied |
  | Operator-observed transaction confirmation | observed by a person in a wallet and an explorer (CONFIRMED) |
  | Recipient-side memo matching | matched by a person comparing the wallet display with the expected memo |
  | Independent blockchain verification of the shielded contents | **not implemented** |

- **Checks in the application.** Receipt integrity, binding to the signed pack, commitment recomputation (when the operator
  configures the opening), and status consistency are checked locally. Review pages show each result with its method.
- **Standalone verifier.** The verifier checks a receipt without a trusted key, because a receipt is unsigned. It reports
  integrity, pack binding, commitment, memo match, verification method and status consistency. It states what it cannot
  check offline: the transaction on the blockchain, the recipient, the amount and memo on chain, and the current confirmations.
- **Server option.** `--seal-receipt <file>` and, optionally, `--seal-opening <file>` (the document and salt, kept by the
  operator). The seal route never returns the salt or the opening.

## 4. Installation

**Prerequisites**
- macOS or Linux with a shell. Tested on macOS (Intel) only.
- **Node.js v22.14.0**, the version the project was tested on. `package.json` declares `>=22.13`. The application uses the
  built-in `node:sqlite` module, which emits an experimental warning on this Node version.
- Google Chrome, **only** for the optional browser tests. The application does not need it.
- For LIVE mode only: a `zcash-devtool` build (Section 5).

**Dependencies.** None. The project has **zero npm dependencies** (`"dependencies": {}`). `package-lock.json` is committed; it lists only the root package and no packages. Use `npm ci` for a reproducible install (it installs nothing here, but it verifies the lockfile). Versions used for the release candidate: **Node.js v22.14.0, npm 10.9.2**.

**Clean-clone installation** (verified on a fresh clone of the release candidate):

```sh
git clone https://github.com/maisoncreo/zecevidence-buildz.git
cd zecevidence-buildz
node --version        # expect v22.14.0 or newer
npm --version         # verified with 10.9.2
npm ci                # reproducible install from package-lock.json (no packages)
npm run seed:fixture  # adds the two demonstration reviews to the fixture database (once; safe to repeat)
npm test              # expected result: Section 6
```

The clone URL becomes usable after the separately sanitized public repository is approved and published. The original engineering repository remains private.

---

### Repository layout and documents

```
src/            domain, store (node:sqlite), services, evidence and pack, validation, github, chain, ai, api, web (plain JS)
test/           unit, contract, HTTP, security, pagination, revision tests; test/e2e/ browser and live checks
fixtures/       criteria and synthetic repository snapshots
docs/           LIVE setup, validation summary, demo script
```

Documents: `PRD.md`, `ARCHITECTURE.md`, `DATA_MODEL.md`, `API_CONTRACT.md`, `docs/SECURITY_LIMITATIONS.md`, `ACCEPTANCE_TESTS.md`,
`IMPLEMENTATION_PLAN.md`, `DEFECT_REGISTER.md`,
`docs/LIVE_SETUP.md`, `docs/VALIDATION_SUMMARY.md`, `docs/DEMO_SCRIPT.md`.

## 5. Running the Project

### Configuration

FIXTURE mode needs no configuration. LIVE mode needs:

| Item | Needed for | Where it lives |
|---|---|---|
| A `zcash-devtool` binary built from the pinned commit | LIVE payments | outside this repository |
| A view-only wallet directory (viewing key only) | LIVE payments | outside this repository |
| A file of public `utest1…` testnet addresses | LIVE invoices | `data/testnet-addresses.txt` (git-ignored) |
| `OVERPAY_API_KEY` | optional, one capped AI order | the server's environment only; never written to a file |

The full step-by-step setup is in `docs/LIVE_SETUP.md`. Secrets and wallet directories are never inside the repository.

### FIXTURE mode (no credentials, no network, no spending)

```sh
npm start                               # FIXTURE server on http://127.0.0.1:4410
```

Open <http://127.0.0.1:4410>. The server binds to `127.0.0.1` only. Every page carries a yellow **FIXTURE** banner.
If port 4410 is in use, pass another port: `npm start -- --port 4499`.

**No-credentials demo (command line):**

```sh
npm run demo:fixture
node src/cli.js verify out/demo/strong/pack.json --pubkey out/demo/strong/public-key.pem --allow-fixture
```

The demo covers a strong example, a defective example and negative payment cases, and prints lines labelled `FIXTURE`.
Its signing key is a demo key created in `keys/` on the first run. Fixture packs are refused by the verifier unless
`--allow-fixture` is given. Without the flag the same verify command exits with code 1.

### LIVE mode (Zcash Testnet, public GitHub, optional AI)

```sh
node src/server.js --mode live \
  --address-file data/testnet-addresses.txt \
  --devtool <path-to>/zcash-devtool \
  --watch-wallet <path-to-view-only-wallet-directory> \
  --db data/live.sqlite
```

The header shows **LIVE**. Evidence is read from GitHub without a token. Payments are read by the view-only wallet.

Optional, one capped AI order (USD 0.01 cap, budget per database). Judges who choose to test LIVE AI must use their
own Overpay API token. MaisonCreo credentials are not supplied, and the additional MaisonCreo budget for judge testing
is **USD 0**.

```sh
printf 'Overpay API token: ' >&2
IFS= read -rs OVERPAY_API_KEY                           # hidden input; never put the value in the command line
printf '\n' >&2
export OVERPAY_API_KEY                                  # current shell and server process only
node src/server.js --mode live ... --enable-live-ai yes --ai-max-orders 1
# After stopping the server:
unset OVERPAY_API_KEY
```

Use a dedicated local shell. Do not save the token in this repository, an `.env` file, a command argument, a transcript
or a screen recording. The existing implementation reads it only when LIVE AI is explicitly enabled, keeps it in the
server process memory, never prints it and never passes it to the watch-only subprocess. The judge's own account bears
any provider charge. See `docs/LIVE_SETUP.md` for the other LIVE prerequisites.

A LIVE server never serves FIXTURE data, and a FIXTURE server never serves LIVE data. A review cannot change mode.

---

### Standalone verifier and ZecEvidence 2.0 additions (feature branch `feature/zecevidence-2`)

- **Standalone verifier (offline):** open `docs/verifier/zecevidence-verifier.html` in a browser, or run `npm start` and open `http://127.0.0.1:4410/verifier.html`. It runs entirely in the page: no upload, no network request, no server credentials. It trusts only the public key and key ID you enter, never a key found inside a document. Sanitized valid and tampered examples are in `docs/examples/`.
- **Field-level commitments:** a review's signed pack can be committed field by field (salted Merkle, signed manifest). In the review's share section you can download the manifest and inclusion proofs for chosen fields. Commitments made for existing packs are marked `retroactive`.
- **Sealed criteria and challenges:** a review's criteria are shown as a local snapshot with a SHA-256 commitment. One named person can confirm them; the record says it is not another party's agreement. A criterion can be challenged; requesting reconsideration creates a linked revision and leaves the original decision unchanged.

Rebuild the verifier after changing its sources with `npm run verifier:build`.

## 6. Testing

### Reproducible commands and expected results

| Command | What it checks | Expected result |
|---|---|---|
| `npm test` | Unit, contract, HTTP, security, pagination, revision and migration tests | Validated package baseline: 432 pass, 0 fail, 11 skipped. The skipped tests require local historical LIVE state, which is excluded. |
| `npm run demo:fixture` | Offline journey: a strong and a defective example, and negative payment cases | Lines labelled `FIXTURE`; both packs verify |
| `npm run test:e2e` | Browser walk-through of the FIXTURE UI (needs Google Chrome) | `browser journey: 17/17 checks passed` |
| `npm run test:live-github` | Live GitHub collection for a public repository at a pinned commit (network, read-only) | `live journey: 17/17 checks passed` |
| `npm run demo:live -- --root <id> --rev <id> [--pack <file>]` | Read-only browser walkthrough of the completed LIVE review and its revision, against a **running LIVE server**. No POST requests. | `demo walkthrough (read-only): 10/10 checks passed` |
| `npm run test:revision-visual -- --root <id> --rev <id>` | Browser check of the revision panel on a running LIVE server (read-only) | `14/14 checks passed` |
| `npm run check:revision-acceptance -- --db <file> --root <id> --rev <id> --pack <file>` | Read-only acceptance check of revision 2 against a database | `17/17` |
| `npm run gate:live -- --review <id> --invoice <id>` | LIVE acceptance gate, version 2, on local live state. Reads state; spends nothing. Writes a pack, so run it on a copy of the database. | See Section 6, "Gate results" |

### Latest verified results

Each result is labelled by the kind of evidence it uses. Live rows use real data. Fixture rows do not.

**Automated (FIXTURE, no network)**
- `npm test` on the development repository (with the local live database present): 245 of 245 pass.
- Competition package v4 clean-copy baseline: 432 pass, 0 fail, 11 skipped (historical LIVE-dependent gate tests; exact package files are revalidated for ZCASH-026).
- `npm run test:e2e`: 17 of 17 pass. No console or CSP errors. No horizontal overflow at 390 px.
- ZCASH-016 clean clone of `e8a44f5` (branch `feature/evidence-seal-lab`): unit 370 pass, 0 fail, 11 skipped (gate-negative
  tests that need the local live database). Browser suites: journey 17/17, Wave B 13/13, Wave C 12/12, governance 17/17,
  verifier 20/20, product audit 16 views with no measured issues, first-user walkthrough 22/22. The Evidence Seal browser
  suite needs the local live database and is not part of the clean-clone result. The results for this candidate are summarized in
  `docs/VALIDATION_SUMMARY.md`.
- Pack verification form, in Chrome: a valid pack verified; a tampered pack was reported "Not verified" with `body_hash` and
  `signature` named; a non-JSON file was rejected with a clear message. 4 of 4.

**Live GitHub (real public data, read-only, no token)**
- `npm run test:live-github` on `octocat/Hello-World` at a pinned commit: 17 of 17 pass.
- `zcash/zcash-devtool` at `0b3436bb8d235c67cd36b800cb45a7b1b489c415`: all **292 of 292** check runs collected in 3 pages.
  Criteria Z1–Z9 are PASS in revision 2. Z9 is a PASS over 33 runs, all successful.

**Live Zcash Testnet (real chain data, through the view-only wallet)**
- Two invoices reached PAID through watch-only detection, each matched by address and exact amount in the Ironwood pool
  after at least two confirmations: one in the spike (address-per-invoice test) and one in the application's LIVE workflow.
  Neither payment was found by typing its transaction ID in.
- After a restart, the PAID state persisted, and no second paid event was created.
- Negative case on the live chain: an overpayment of ten times the invoice amount moved an old invoice to
  `overpaid_review` and did not mark it paid.
- One transaction was rejected by the node (consensus-branch mismatch). It is kept as a negative finding.

**Live AI (Overpay, real paid orders, USD 0.01 maximum authorization per order)**
- Four provider-recorded uses overall: one authorization spike and three orders for one review. Review order 1 failed validation (empty output: the reasoning used the output budget). Order 2 was
  delivered with zero findings. Order 3 was delivered, and its two findings passed schema validation and citation checks.
  Exact costs are in Section 8.

The organizer confirmed that these documented historical LIVE results, together with the reproducible demo, are
sufficient. A new paid inference is not required for submission evidence. Judges may optionally test with their own
Overpay token; MaisonCreo does not allocate or expose a token for that purpose. The organizer-recommended USD 5 reserve
is a credit-planning recommendation, not a spending cap. A provider-side cumulative limit belongs to an individual key;
the application's `--ai-max-orders 1` is an order-count limit and its USD 0.01 setting is a per-order authorization.
Organizer guidance permits this project to enter **Records & Verification** and **Overpay Open for Business** together
in one form. It accepts Zcash Testnet integration with actual historical Overpay inference; Mainnet payments are not
required. API keys must never be published.

**Live browser (LIVE server)**
- Revision browser check: 14 of 14. Read-only demo walkthrough: 10 of 10.
- LIVE visual inspection of the ZCASH-009B workflow: 19 of 19 (recorded at that closeout).

### Gate results (three separate records)

These are three different runs. They are not merged into one pass.

1. **LIVE gate, version 2, at the ZCASH-009B closeout: 25 of 25 pass** (on the live state of that time).
2. **LIVE gate, version 2, after the revision work: 24 of 25 pass**, run on an **isolated copy** of the live database with
   the verification server's live AI off. The one failure is G2, which checks that live AI is enabled. It was left off on purpose,
   so that no paid call is made to satisfy the gate. The paid-history checks G12–G17 pass.
3. **Read-only acceptance check of revision 2: 17 of 17 pass** (`npm run check:revision-acceptance`, against the live database).

The gate was not re-run on the live database after the revision work, because it writes a pack to that database.
Passing G2 needs a run from a shell with the Overpay key and `--enable-live-ai yes`. This has not been done.

Full evidence: `docs/VALIDATION_SUMMARY.md`.

### Fixtures versus real evidence

- **FIXTURE** data is synthetic: the `fixtures/repos/` snapshots, a simulated chain, and a deterministic AI provider that
  bills nothing. It is used by `npm test`, `npm run demo:fixture` and `npm run test:e2e`. FIXTURE results are labelled
  `FIXTURE` everywhere and are never presented as live evidence.
- **LIVE** evidence is real public GitHub data and real Zcash Testnet transactions. Overpay orders are real and billed.
- Testnet payments and sponsored inference credits are not commercial revenue.
- The synthetic FIXTURE Evidence Seal examples are not blockchain transactions. Historical observation-based sealing is
  not independent cryptographic verification of shielded contents.
- Some tests use a scripted transport (for example, the pagination tests with fake GitHub responses). They test the
  logic, not GitHub itself.

---

### Test commands added in ZecEvidence 2.0

| Command | What it covers | Latest local result |
|---|---|---|
| `npm test` | all unit and contract tests | 310/310 |
| `npm run test:verifier` | verifier core, Merkle, served verifier | verifier browser 17/17 |
| `npm run test:governance` | criteria, challenges, governance UI | browser 17/17 |
| `node test/e2e/wave-b-browser.mjs` | templates and Evidence Explorer | 13/13 |
| `node test/e2e/wave-c-browser.mjs` | disclosure, verification, business, privacy | 12/12 |
| `node test/e2e/browser-journey.mjs` | full FIXTURE customer journey | 17/17 |

Clean clone of the feature branch: 299 pass, 0 fail, 11 skipped. The skipped tests are the live-gate negatives, which need local live data. The LIVE gate and live GitHub checks were not re-run for this stage.

## 7. Project Limitations

**Scope and status**
- **Testnet only.** TAZ has no monetary value. Testnet payments are not revenue, and this project does not claim any.
- **No spending authority in the application.** The application never holds a seed or a spending key.
- **Sending from the application is not implemented.** The pinned `zcash-devtool` revision cannot send on the current
  Testnet (its consensus branch `0x42e13092` is not supported by that revision). Upgrading it needs a separate decision.
- **No public production deployment.** The application is for a single local user, with no authentication, bound to loopback.
- **Not a formal security audit or certification.** The tool gives an evidence-based pre-review. It does not guarantee
  that a project is secure or correct.
- **No automatic refunds.** Underpayments, overpayments and late payments go to a human.
- **Evidence describes what was observed at a commit.** AI output is interpretation, not an audit.

**Known product limitations**
- **Check runs are read up to 10 pages (1000 runs).** Beyond that the collection is marked incomplete, and check criteria are UNKNOWN.
- **Patterns are substring matches.** A pattern can match text in a comment. A PASS on a pattern means the text is present,
  not that the behaviour works.
- **File checks test existence or text, not behaviour.**
- **The address pool is finite.** Each invoice needs an unused public address from the file. The application refuses to reuse one.
- **Reorgs** are handled in logic and tested with simulated data only.
- **Memos.** In the first external payment test, the memo was not visible in the watch-only scan, and the cause was not
  established. The application therefore never requires or uses a memo. Matching relies on address, amount and pool.
- **AI output** is validated for schema and citations, but not checked for truth. Its language is English, while the report
  sections are in Russian. Output can be empty when a model spends its budget on reasoning. The application records that as a
  failure and does not retry.
- **GitHub** unauthenticated requests are limited to 60 per hour.

**Open findings (from `DEFECT_REGISTER.md`)**
- **F1 — closed.** The original review keeps its engine 1.0.0 results and its earlier pack as historical records. Current
  acceptance is carried by revision 2, with complete check-run collection and its own signed pack.
- **Revision 2 is ACCEPTED** by the Founder's recorded human decision, within the nine defined acceptance criteria. This
  does not certify complete NU8 compatibility, production readiness or security. The original decision (NEEDS_WORK) is not copied.
- **DEF-02:** gate v1 required exactly one paid order, which was superseded by design. The Founder should acknowledge it.
- **DEF-12:** an AI finding wrongly described the effect of the truncation marker. It is kept in the accepted record as
  documented interpretation, not evidence, and is labelled historical.
- **DEF-13:** AI output language differs from the Russian report sections.
- **DEF-16:** the pack form may show one message twice (cosmetic; not confirmed).
- **DEF-18 (browser harness, intermittent):** once during clean-clone validation a browser suite crashed and a walkthrough
  finished 21 of 22. Both passed on reruns. Investigation found overlapping random ports, no port-availability check, and
  readiness loops that continued silently. The harnesses now use OS-assigned free ports and fail loudly if Chrome does not
  answer. No assertion changed. The original failure was not reproduced after the fix: repeated runs were stable (see
  `docs/VALIDATION_SUMMARY.md`). Judge workaround: if a single browser run fails, close any Chrome window started by the test,
  then rerun that one suite. Do not treat a single failure as a verdict without a rerun, and report both results.
- **DEF-19:** the macOS Keychain dialog during browser tests is fixed on the test machine. Confirmation on the Founder's Mac is pending.
- **DEF-23:** the evidence list renders every record inline, so the page is very long for large repositories.
- **DEF-24:** the original review was collected before completeness tracking, so its completeness is recorded as "not
  recorded". This cannot be reconstructed.
- **Accessibility** has been checked for labelled controls only. There has been no full audit.

**Transparency items**
- **Private development security findings.** The engineering environment has unresolved wallet-security findings, and
  the affected account is not approved for further use. The sanitized competition package includes no wallet material
  or private incident record. This does not change the application's local, Testnet-only and non-production status.
- **Misdirected and rejected Testnet transactions** happened during validation: one rejected transaction (consensus-branch
  mismatch) and one misdirected payment of ten times the invoice amount. They are kept as negative evidence. The application
  handled them as designed (rejected, or sent to review).

---

### Limits of the ZecEvidence 2.0 additions

- **Evidence Seal: a historical Testnet observation, not independent verification.** One commitment transaction was sent
  manually and observed by a person (CONFIRMED). The memo was matched by recipient-side wallet inspection. The product does
  not decrypt or verify the shielded contents independently, and no further seal transaction is planned or authorized.
- **Wallet recovery and merchant rotation: on hold.** The affected Testnet account is not approved for reuse, and no
  replacement account has been activated. See [`docs/SECURITY_LIMITATIONS.md`](docs/SECURITY_LIMITATIONS.md).
- **Receipt authenticity is UNVERIFIED.** Unsigned receipts prove internal consistency only (see the Evidence Seal section).
  A signed operator attestation is not implemented.
- **Two-party agreement is not recorded.** A criteria confirmation is one person's record.
- **Merkle proofs are not zero-knowledge.** They show that chosen fields belong to a signed commitment. They reveal the structure of the field set and its size, and they do not prove a payment.
- **Challenges are text from a person.** The tool does not check the truth of the references.
- **Selective disclosure is still signed as a whole** (not per field); the Merkle layer is separate.
- Blocked and partial items are listed in this section and in `docs/VALIDATION_SUMMARY.md`.

## 8. Demo

- **Video presentation:** [VIDEO LINK — to be added once the video is published]
- **Telegram demo link:** [TELEGRAM DEMO LINK — pending publication of the video]
- **Application:** there is no public URL. The application runs locally on the Founder's machine at `http://127.0.0.1:4410`.
  This is **not** a public deployment, and no public URL is claimed.
- **Judge Quickstart (no wallet, no API key, no paid calls):** [`docs/JUDGE_QUICKSTART.md`](docs/JUDGE_QUICKSTART.md). Open the standalone verifier `docs/verifier/zecevidence-verifier.html` offline and check the sanitized examples in `docs/examples/`.
- **Three-minute demo script:** [`docs/DEMO_SCRIPT.md`](docs/DEMO_SCRIPT.md). It covers the fixture walkthrough only. The historical LIVE record is narrated from the project records and is not re-run in the demo.
- **First-user walkthrough (automated):** `node test/e2e/first-user-walkthrough.mjs` runs 22 checks against the fixture application.

**Local fixture start** (no credentials): `npm run start:fixture`, then open `http://127.0.0.1:4410/#/`. This is local, not a public deployment.

**Advancement from feasibility to the completed LIVE workflow**

| Stage | What was established | Outcome |
|---|---|---|
| ZCASH-007A | Feasibility: tools, API, model listing, Testnet options | Pass, with unknowns recorded |
| ZCASH-007B | One real Overpay order, capped at USD 0.01 | Pass: charged USD 0.000009 |
| ZCASH-007C | `zcash-devtool` built from a pinned commit; view-only wallet; lightwalletd connectivity | Pass for build and view-only; fixture tests 10 of 10 |
| ZCASH-007D | First Testnet payment from the project's own wallet | **Failed**: the transaction was rejected by the node (consensus-branch mismatch). Recorded as a finding. |
| ZCASH-007E | External payment and watch-only detection | Detected, but the amount was ten times the invoice amount and the memo was not visible. Recorded as a negative. |
| ZCASH-007F | A unique address per invoice; exact matching | **Pass** on Testnet: detection by address and amount, two confirmations, PAID, restart-safe |
| ZCASH-008 | Product foundation, state machines, fixtures | 85 tests pass |
| ZCASH-009A | Live GitHub collection, HTTP API, responsive UI | 166 tests; live journey 17 of 17 |
| ZCASH-009B | LIVE invoice, live payment, capped AI orders, signed pack, LIVE gate | Gate 25 of 25 (version 2); pack verified through the API and offline |
| ZCASH-010 | Independent QA with defect register | Fixed the false PASS on truncated check runs and other defects; browser 17 of 17 |
| ZCASH-010-R1 | Pagination, revisions, comparison, historical findings, migration | Revision 2 accepted; F1 closed; revision browser check 14 of 14 |

**Actual inference costs (Overpay, real charges, USD)**

| Order | Purpose | Outcome | Charged | Released |
|---|---|---|---|---|
| ZCASH-007B spike | one-cent authorization test | delivered | $0.000009 | $0.009991 |
| Review, order 1 | first attempt | failed: provider output rejected by schema validation (`provider_schema_invalid`); observed cost still charged | $0.004010 | $0.005990 |
| Review, order 2 | second attempt | delivered, zero findings | $0.000802 | $0.009198 |
| Review, order 3 | third attempt, schema-valid | delivered, 2 findings accepted | $0.001113 | $0.008887 |

Total charged: **$0.005934**. Each order had a maximum authorization of USD 0.01. Each charge is the value the provider
reported for that order, recorded in the application's inference ledger. Testnet TAZ has no cost in this table.

**Reuse of external open-source components**
- **`zcash-devtool`** (Zcash project; Apache-2.0 and MIT license files in the upstream repository). Built locally from a pinned
  commit. Not vendored into this repository.
- **Node.js built-in modules:** `node:sqlite`, `node:test`, `node:crypto`, `node:http`. No npm packages are used.
- **Google Chrome** is used only by the optional browser tests. It is not shipped.
- **External services:** the GitHub REST API (public, read-only); the public Testnet lightwalletd `testnet.zec.rocks`, a
  third-party trust assumption; Overpay (paid AI inference); Vizor Testnet (external payer wallet, used manually).

**AI-assisted development and the Digital Professional Twin experiment.** Parts of this project were written with AI
assistance, and a Digital Professional Twin (DPT) worked on it as an experiment. The DPT is not a human teammate and is
not listed as one. Founder decisions, payments, and acceptance records were made by the human Founder.

**License.** This project is distributed under the MIT License; see `LICENSE`.
