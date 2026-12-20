# Artifact privacy classification (ZCASH-022)

ZecEvidence separates three kinds of data. They are never merged into one "private" or "public" label.

| Class | Examples | Rule |
|---|---|---|
| **A. Key material** | seeds and mnemonics, spending keys, viewing keys (UIVK/UFVK), private signing keys, API credentials and tokens, age identities | Must not appear in any exported artifact. Checked by `SECRET_KEYS` (by field name) and `SECRET_PATTERNS` (by value shape). Any finding fails the artifact. |
| **B. Confidential operational metadata** | payment addresses, transaction identifiers, exact amounts, block heights, confirmation counts, AI provider and model names, inference costs, order identifiers | Allowed only in the **internal Evidence Pack**. Must not enter disclosures, certificates, Merkle proofs or manifests. Checked by `METADATA_KEYS`. |
| **C. Permitted disclosure fields** | review repository, commit SHA, criteria version, check outcomes, evidence references and digests, the human decision, the payment *state* and *pool* and a two-confirmation flag | The only fields a selective disclosure or Merkle proof may contain (`DISCLOSURE_FIELDS`, `committedFields`). |

Class A and class B lists are identical in `src/evidence/classification.js` and `src/verifier/verifier-core.js`. `test/evidence-privacy.test.js` (P-12) fails if they diverge.

## Artifact matrix

| Artifact | Signed by | Classification | May contain A | May contain B | Expected verifier outcome for a valid file |
|---|---|---|---|---|---|
| Evidence Pack (full) | pack key (`demo-` or `live-`) | Internal, owner only | No | Yes | Integrity, signature, issuer trust PASS; `no_secret_material` PASS; `confidential_metadata` INFO; `artifact_policy` INFO; `external_sharing` INFO ("not suitable") |
| Selective disclosure | issuer key | External | No | No | `disclosed_scope` PASS |
| Completion certificate | issuer key | External | No | No | `disclosed_scope` PASS (added in ZCASH-022), issuer trust PASS |
| Commitment manifest | issuer key | External (root only) | No | No | Manifest integrity and signature PASS |
| Merkle inclusion proof | none (checked against the signed manifest) | External, committed fields only | No | No | `inclusion` PASS, `disclosed_scope` PASS |
| Markdown report | none | Internal | No | Yes | Not a verified artifact |
| Evidence Seal receipt | unsigned | Reported separately (see THREAT_MODEL.md) | No | Transaction reference only | Local consistency only; authenticity UNVERIFIED |

## Verification outcome semantics

Each outcome is reported separately. A pass on one does not imply another.

- **Document integrity**: `content_integrity` / `body_hash`. The body matches its signed hash.
- **Signature validity**: `signature_validity` / `signature`. The Ed25519 signature verifies with the supplied key.
- **Issuer trust**: `issuer_trust`. The supplied key ID is the one the user chose to trust. A key embedded in a document is never trusted automatically.
- **Secret-material checks**: `no_secret_material`. Absence of detected secrets is a finite check, not a privacy guarantee.
- **Confidential metadata presence**: `confidential_metadata` (INFO). Reports what is present. It does not fail an internal pack.
- **Artifact disclosure policy**: `disclosed_scope` (FAIL when a class A or B field appears in an external artifact) and `artifact_policy` (INFO for the pack).
- **Suitability for external sharing**: `external_sharing` (INFO). A valid internal pack is always "not suitable" when it contains metadata, and is "not established" even without metadata, because it is not a disclosure artifact.

A valid internal pack containing permitted metadata verifies, but it is **not** described as safe to share.

## Limitations

- Absence of detected key-shaped material is not evidence that none exists. The detectors are pattern and field-name checks.
- The field-name lists are fixed. A new sensitive field with a new name would not be caught until it is added to both lists.
- Historical signed packs and certificates are not modified. Their classification is derived when they are verified.

## Key ID collision (documented, not changed)

Each key is named `<role>-ed25519-local`. The label is not a fingerprint: two keys generated on different installations can carry the same Key ID. The identifier of an existing key is never renamed, because that would break historical signatures. Always compare the SHA-256 fingerprint of the PEM with the value published by `GET /api/v1/keys`, not only the Key ID. The static demonstration keys in `docs/examples/` (`issuer-public.pem`, `fixture-pack-public.pem`) are not the active keys of any server; see `docs/examples/KEY_IDS.txt`.
