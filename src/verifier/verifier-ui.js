// ZCASH-012D Track C: user interface of the standalone verifier. Appended after verifier-core.js by the build.
// Rendering uses textContent only: document contents are untrusted and are never parsed as HTML.
(function () {
  const $ = (id) => document.getElementById(id);
  const QUESTIONS = {
    format: "Is this a ZecEvidence document of a known type?",
    content_integrity: "Has the document been changed since it was signed?",
    signature_validity: "Is the signature valid for this document?",
    issuer_trust: "Was it signed by the key you chose to trust?",
    receipt_signature: "Is there a signature to verify? (Unsigned receipts: not checked)",
    independent_blockchain_verification: "Did an independent check confirm the transaction contents? (Not performed by this product)",
    no_secret_material: "Does it contain no key material (seed, viewing or spending key, signing key, credential)?",
    confidential_metadata: "Does it contain operational metadata such as payment, provider or order fields?",
    artifact_policy: "Which artifact class is this?",
    external_sharing: "Is it suitable for external sharing?",
    disclosed_scope: "Does it avoid excluded payment and cost data?",
    evidence_references: "Does every cited evidence record appear?",
    receipt_integrity: "Does the recorded digest match the current contents?",
    commitment_recomputation: "Do the document and salt reproduce the commitment?",
    memo_match: "Does the recovered memo equal the expected commitment memo?",
    verification_method: "How was the on-chain fact obtained?",
    status_consistency: "Does the stated status follow from the recorded facts?",
    status_shape: "Is the status one this format allows?",
    parent_binding: "Does it match the evidence pack you supplied?",
    manifest_format: "Is the commitment manifest well formed?",
    manifest_integrity: "Has the commitment manifest been changed?",
    manifest_signature: "Is the manifest signature valid?",
    root_binding: "Does the proof belong to this signed manifest?",
    inclusion: "Do the shown fields reproduce the signed root?",
    decision_accepted: "Is the certified decision an accepted human decision?",
    limitations_present: "Does it state its limitations?",
    pack_binding: "Does it name the evidence pack you supplied?",
    offline_commitment: "Does the document match the commitment (offline)?",
    on_chain: "Is it confirmed on the Zcash blockchain?",
  };
  const TYPE_NAMES = {
    pack: "INTERNAL signed evidence pack (owner only; may contain operational metadata)",
    disclosure: "Selective disclosure (the artifact to share externally)",
    certificate: "Completion certificate",
    manifest: "Commitment manifest",
    proof: "Merkle inclusion proof",
    seal: "Local evidence commitment (seal)",
    "seal-receipt": "Evidence Seal receipt (Testnet, observation-based)",
  };
  const PANEL_NOTE = "Everything runs in this page. No file is uploaded and no network request is made. Trust comes only from the key you enter, never from a key inside a document.";

  async function readText(input) {
    const f = input.files && input.files[0];
    if (!f) return null;
    if (f.size > 512 * 1024) throw new Error(`${f.name} is larger than 512 KB`);
    return f.text();
  }
  async function readJson(input, label) {
    const text = await readText(input);
    if (text === null) return null;
    let doc;
    try { doc = JSON.parse(text); } catch { throw new Error(`${label} is not valid JSON`); }
    return doc;
  }

  function badge(status) {
    const s = document.createElement("span");
    s.className = "badge badge-" + status.toLowerCase().replace("_", "-");
    s.textContent = status === "NOT_CHECKED" ? "Not checked" : status === "PASS" ? "Pass" : status === "INFO" ? "Information" : "Fail";
    return s;
  }

  function render(kind, result, notes) {
    const out = $("result");
    out.textContent = "";
    const head = document.createElement("h2");
    const passed = kind === "seal-receipt" ? "internally consistent: authenticity not verified (unsigned receipt)" : "all performed checks passed";
    head.textContent = (TYPE_NAMES[kind] ?? "Document") + ": " + (result.ok ? passed : "one or more checks failed");
    head.setAttribute("tabindex", "-1");
    out.appendChild(head);
    head.focus();
    for (const n of notes) {
      const p = document.createElement("p");
      p.className = "note";
      p.textContent = n;
      out.appendChild(p);
    }
    const table = document.createElement("table");
    table.setAttribute("aria-label", "Verification checks");
    const thead = table.createTHead().insertRow();
    ["Question", "Result", "What this means"].forEach((h) => { const th = document.createElement("th"); th.scope = "col"; th.textContent = h; thead.appendChild(th); });
    const tbody = table.createTBody();
    for (const c of result.checks) {
      const row = tbody.insertRow();
      row.insertCell().textContent = QUESTIONS[c.name] ?? c.name;
      const cell = row.insertCell();
      cell.appendChild(badge(c.status));
      row.insertCell().textContent = c.detail;
    }
    out.appendChild(table);
    const unchecked = result.checks.filter((c) => c.status === "NOT_CHECKED").map((c) => QUESTIONS[c.name] ?? c.name);
    if (unchecked.length) {
      const p = document.createElement("p");
      p.className = "note";
      p.textContent = "Not checked in this run: " + unchecked.join(" ");
      out.appendChild(p);
    }
    const onChainNote = document.createElement("p");
    onChainNote.className = "note";
    onChainNote.textContent = "This verifier proves integrity and signature against the key you trust. It does not prove that the work is complete, secure or audited. Blockchain confirmation needs a separate online check and is never shown as passed here.";
    out.appendChild(onChainNote);
  }

  async function run() {
    const status = $("status");
    status.textContent = "";
    $("result").textContent = "";
    try {
      const doc = await readJson($("doc"), "The document");
      if (!doc) throw new Error("Choose the document to verify.");
      const parent = await readJson($("parent"), "The parent evidence pack or original document");
      const manifest = await readJson($("manifest"), "The commitment manifest");
      if (detectType(doc) === "seal-receipt") {
        // A receipt is unsigned: its checks are integrity, binding and consistency. No trusted key is involved.
        const r = await verifySealReceiptDoc(doc, { pack: parent, opening: manifest });
        render("seal-receipt", r, [
          "An Evidence Seal receipt is not signed, so no trusted key is needed. Its checks show integrity and consistency only.",
          "Authenticity: UNVERIFIED. " + r.authenticity.replace(/^UNVERIFIED: /, ""),
          "Not checked offline: " + r.cannot_check_offline.join("; ") + ".",
          "Choose the commitment opening in the second file field only if you accept that it reveals the document and salt.",
        ]);
        status.textContent = "Verification finished.";
        return;
      }
      const keyPem = await readText($("key-pem"));
      const keyId = $("key-id").value.trim();
      if (!keyPem || !keyId) throw new Error("Enter the trusted key: choose the public key file and type its key ID. Trust is never taken from the document.");
      const trusted = { keyPem, keyId };
      const kind = detectType(doc);
      if (!kind) throw new Error("This file is not a ZecEvidence document this verifier knows.");
      let result;
      const notes = [];
      if (kind === "pack") result = await verifyPack(doc, trusted);
      else if (kind === "disclosure") result = await verifyDisclosure(doc, trusted, parent);
      else if (kind === "certificate") result = await verifyCertificate(doc, trusted, parent);
      else if (kind === "proof") {
        if (!manifest) throw new Error("A Merkle proof needs its commitment manifest. Choose it in the second file field.");
        result = await verifyMerkleProof(doc, { manifest, trusted, parentPack: parent });
        if (!parent) notes.push("No evidence pack was supplied, so the field values are not compared with the original pack.");
      } else if (kind === "manifest") {
        result = await verifyManifest(doc, trusted);
        notes.push("This checks the manifest only. Field values are checked when a proof is supplied with it.");
      } else if (kind === "seal") {
        result = await verifySeal(doc, parent);
        notes.push("A seal is a commitment prepared locally. It is not a blockchain transaction, and this page does not check one.");
      }
      render(kind, result, notes);
      status.textContent = "Verification finished.";
    } catch (e) {
      status.textContent = e.message;
    }
  }

  // UAT-023: show which key is loaded, by SHA-256 of the file text, so it can be compared with a value obtained separately.
  // The two demonstration keys are named here so that a user does not mistake them for the key of their own server.
  const KNOWN_DEMO_KEYS = {
    "7e877016cfb3c0a32974606d2b0dc48e11e2201e5e126ffc47a8b6dd53a8b9a1": "the static DEMONSTRATION issuer key in docs/examples (for the demonstration files only)",
    "ec1951fefa6b574babff94ae1daccfd0b5ab7ca5b3061fa18636abd1157df079": "the static DEMONSTRATION Evidence Pack key in docs/examples (for the demonstration files only)",
  };
  async function sha256Hex(text) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  $("key-pem").addEventListener("change", async () => {
    const out = $("key-fingerprint");
    const f = $("key-pem").files && $("key-pem").files[0];
    if (!f) { out.textContent = "No key file chosen yet. Compare the fingerprint shown here with the value you obtained separately from the issuer."; return; }
    try {
      const fp = await sha256Hex(await f.text());
      const known = KNOWN_DEMO_KEYS[fp];
      out.textContent = `Key file loaded. SHA-256 fingerprint: ${fp}. ${known ? "This is " + known + "." : "This is not one of the bundled demonstration keys; it is trusted only if this fingerprint matches the one you obtained from the issuer."}`;
    } catch (e) {
      out.textContent = "The key file could not be read.";
    }
  });

  $("verify").addEventListener("click", run);
  // ZCASH-022: clears every chosen file, the key ID and the previous result, so that nothing from one check carries into the next.
  $("clear").addEventListener("click", () => {
    for (const id of ["doc", "parent", "manifest", "key-pem"]) $(id).value = "";
    $("key-id").value = "";
    $("key-fingerprint").textContent = "No key file chosen yet. Compare the fingerprint shown here with the value you obtained separately from the issuer.";
    $("status").textContent = "Cleared. Choose a document to start again.";
    $("result").textContent = "";
  });
  $("panel-note").textContent = PANEL_NOTE;
})();
