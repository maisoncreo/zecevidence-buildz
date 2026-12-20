# Community discovery (ZCASH-012 Wave A, timeboxed)

Scope: a short check of public sources to find user problems that ZecEvidence can address. No partnership, adoption or
willingness to pay is claimed. Sources were read on the date of this work; the items marked **unverified** were not opened.

## Sources read

| Source | What it shows |
|---|---|
| ZEC Bounties, `github.com/ZecHub/zec-bounties` | Bounties are paid in shielded ZEC. Work is linked to an approved bounty by a pull request. The README does not describe acceptance criteria or who approves deliverables. The status doc was not reachable from the page. |
| Build Weekend category "records verification", `buildz.cash/category/records-verification` | Teams build tools for proving specific shielded transactions to third parties (receipts, expenses, selective disclosure, timestamping, proof of funds). Prize pool USD 650. Judging criteria and deadlines are not on the page. |
| ZCG Grants Prototype, `zcg.pgpz.org` | Independent prototype, which states it is **not an official ZCG system**. It mirrors public grant records and reconciles them. Its own page says progress updates, payment requests, approvals and settlement verification are "not yet first-class workflows". |
| OpenZcash, `openzcash.org` | News and data hub: ecosystem news, grant proposals, treasury tracking. Operator not stated on the page. |
| zOpenTimestamps, `github.com/AbdelStark/zopentimestamps` | Experimental, unaudited, MIT. Hashes a file and places the hash in the memo of a shielded self-send. Verification needs the sender's viewing keys. Testnet use only, per its README. |

## Target users

1. **Bounty owners and maintainers** who need to decide whether a submitted pull request meets stated requirements.
2. **Grant administrators and reviewers** who must check a milestone against an agreed scope before a payment decision.
3. **Developers and integrators** who want evidence that a Zcash integration was built against Testnet and pinned to a commit.

## Jobs to be done

- Turn a vague deliverable ("the feature is done") into checks that can be run against an exact commit.
- Record who decided, on what evidence, and what was not verified.
- Share a result that a third party can check without trusting the tool's server.

## Existing workflows and pain points (from the sources above)

- **Milestones are tracked in spreadsheets and forum posts.** The ZCG prototype's own page lists progress updates and settlement verification as missing. This is the gap a verification record addresses.
- **Bounties name a deliverable but not its acceptance criteria** in the public README. The reviewer decides informally.
- **Private payments make it hard for a third party to see what was paid for**, since shielded payments are, by design, not public. A reviewer needs a way to verify a payment without seeing the whole wallet.

## Product opportunities (not validated)

- A criteria-first review form with templates for bounties, milestones and Zcash integrations.
- A record that separates automated evidence, AI interpretation and human decision.
- Selective disclosure of a review, so a reviewer can share the decision without the payment history.

## Unvalidated assumptions

- That grant administrators will adopt a structured checklist in place of their current process. Not tested with users.
- That a shielded payment gives enough assurance for a grant reviewer. Not tested.
- That the Build Weekend judges weigh a verification workflow highly. Judging criteria were not published on the page read.
- That the ZCG prototype's public data reflects the official process. It says it does not.
