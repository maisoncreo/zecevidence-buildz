# UX audit of the release candidate (ZCASH-012 Wave A)

Method: inspected the running LIVE server in Chrome at desktop width, and the screenshots taken by the read-only demo walkthrough
(`out/demo-live/`, local only). Five problems, in order of consequence for a first-time user. Each was seen on screen or in the code.

| # | Problem | Evidence | Status after Wave B |
|---|---|---|---|
| 1 | New review asked for a 40-character commit SHA and raw JSON criteria. A first-time user cannot complete it without terminal knowledge. | Former new-review form (code, `src/web/app.js`) | Fixed: GitHub link input, "Find the commit", criteria editor (test: wave-b-live-browser, wave-b-browser) |
| 2 | Evidence page listed every record inline (298 items for the accepted revision). Full-page capture was about 75,000 px tall. | Known as DEF-23 | Fixed: grouped, bounded, filterable explorer (wave-b-browser) |
| 3 | After a decision was recorded, the decision form and its "Record decision" button stayed active. | `out/demo-live/05-revision-decision.png` | **Open.** A decided review still shows an active form (append-only by design). Needs a clearer state. |
| 4 | Step names used internal terms ("Checkout", "Evidence pack"). | Navigation bar on the review page | Fixed: "Private payment", "Human decision", "Verify and share" |
| 5 | Verification outcomes are not explained where the user acts (pack verification shows checks but not what each one proves). | `out/demo-live/06-revision-pack.png` | **Open.** Belongs to Wave C (Verification Center). |

Not yet audited: the Payments and Business screens (not built), mobile layout of the review page beyond the new-review form.
