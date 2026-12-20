// ZecEvidence web UI. Plain ES module, no external resources, no innerHTML.
// Every value that came from a repository, a provider, or the network is written with textContent (no HTML injection APIs).
const API = "/api/v1";
const STATUS = {
  draft: ["Draft", "none"], evidence_collected: ["Evidence collected", "none"], checked: ["Checks run", "ok"],
  awaiting_payment: ["Awaiting payment", "warn"], payment_pending: ["Payment confirming", "warn"],
  payment_needs_review: ["Payment needs review", "fail"], paid_ready_for_ai: ["Paid: ready for AI review", "ok"],
  ai_review_done: ["AI review done", "ok"], decided_accepted: ["Accepted", "pass"],
  decided_needs_work: ["Needs work", "warn"], decided_rejected: ["Rejected", "fail"],
};
const INVOICE_LABEL = {
  awaiting_payment: ["Awaiting payment", "warn"], pending_confirmations: ["Seen, confirming", "warn"],
  paid: ["Paid", "pass"], needs_review: ["Needs review", "fail"], expired: ["Expired", "none"],
  expired_pending: ["Expired while confirming", "fail"], closed_unpaid: ["Closed unpaid", "none"],
};
let liveAiEnabled = false;
let engineVersion = "?";
const SCENARIOS = ["good", "malformed", "bad_reference", "injection_follow", "audit_claim", "timeout", "final_error"];

let serverMode = "fixture";

// ---- DOM helpers ----------------------------------------------------------
function el(tag, props, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") n.className = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    n.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return n;
}
const badge = (text, cls) => el("span", { class: `badge ${cls}` }, text);
const modeBadge = (m) => badge(m === "live" ? "LIVE" : "FIXTURE", m === "live" ? "live" : "fixture");
const outcomeBadge = (o) => badge(o ?? "not run", { PASS: "pass", FAIL: "fail", UNKNOWN: "unknown" }[o] ?? "none");
const statusBadge = (s) => { const [t, c] = STATUS[s] ?? [s, "none"]; return badge(t, c); };
const invoiceBadge = (s) => { const [t, c] = INVOICE_LABEL[s] ?? [s, "none"]; return badge(t, c); };
const shortId = (s) => (s ?? "").slice(0, 12);
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "—");
const TAZ = (zec) => `${zec} TAZ`;

// UAT-019: in-page targets (#sec-…, #ev-…) must land below the sticky top bar. The bar wraps on narrow
// screens, so its measured height is published as --anchor-offset; CSS scroll-margin uses it.
function syncAnchorOffset() {
  const bar = document.querySelector(".topbar");
  if (bar) document.documentElement.style.setProperty("--anchor-offset", `${Math.ceil(bar.getBoundingClientRect().height) + 16}px`);
}
window.addEventListener("resize", syncAnchorOffset);
// Activating an in-page link by keyboard moves focus to <body> when the browser completes the fragment
// navigation. Return focus to the same link so keyboard users keep their place (and its visible focus ring).
document.addEventListener("click", (e) => {
  const a = e.target instanceof Element ? e.target.closest('a[href^="#sec-"], a[href^="#ev-"]') : null;
  if (!a) return;
  setTimeout(() => { if (document.activeElement === document.body) a.focus({ preventScroll: true }); }, 0);
});

function setView(...nodes) {
  const app = document.getElementById("app");
  app.replaceChildren(...nodes);
  app.focus({ preventScroll: true });
  syncAnchorOffset();
}
function errorBox(err) {
  const code = err?.code ? ` (${err.code})` : "";
  return el("div", { class: "error", role: "alert" }, `${err?.message ?? "Something went wrong"}${code}`);
}
let toastTimer;
function toast(message, isError = false) {
  const t = document.getElementById("toast");
  t.className = isError ? "toast error-toast" : "toast";
  t.textContent = message;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 4200);
}
function copyButton(text, label = "Copy") {
  return el("button", {
    class: "btn small-btn", type: "button",
    onclick: async () => {
      try { await navigator.clipboard.writeText(text); toast("Copied to clipboard"); }
      catch { toast("Copy failed: select the text manually", true); }
    },
  }, label);
}

// ---- API ------------------------------------------------------------------
async function api(method, path, body, extraHeaders = {}) {
  const init = { method, headers: { accept: "application/json", ...extraHeaders } };
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const r = await fetch(API + path, init);
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!r.ok) {
    const e = new Error(data?.error?.message ?? `Request failed (HTTP ${r.status})`);
    e.code = data?.error?.code ?? `http_${r.status}`;
    e.status = r.status;
    throw e;
  }
  return data;
}
const idem = () => ({ "idempotency-key": `ui-${crypto.randomUUID()}` });

// ---- shell ----------------------------------------------------------------
async function loadHealth() {
  try {
    const h = await api("GET", "/health");
    serverMode = h.mode;
    const banner = document.getElementById("mode-banner");
    banner.hidden = false;
    banner.className = `banner ${h.mode}`;
    banner.textContent = h.mode === "live"
      ? `LIVE mode. Repository evidence is read from public GitHub (read-only, no token). Payments are Zcash Testnet only. ${h.live_ai ? "Live AI: one paid Overpay order per budget, capped at USD 0.01." : "Live AI is off (server started without --enable-live-ai)."}`
      : "FIXTURE mode. Technical provenance label. New demo operations here (evidence, checks, payments and AI findings) are synthetic and deterministic, not live evidence. Historical Testnet observations and earlier live records are labelled as such: they are recorded observations, not independently verified blockchain evidence.";
    liveAiEnabled = h.mode === "live" && h.live_ai === true;
    engineVersion = h.engine_version ?? "?";
    const mb = document.getElementById("mode-badge");
    mb.replaceChildren(modeBadge(h.mode));
    mb.title = h.mode === "live" ? "Live data" : "Synthetic data";
  } catch (err) {
    toast(`Server not reachable: ${err.message}`, true);
  }
}

const routes = [
  [/^#?\/?$/, () => dashboard()],
  [/^#\/new$/, () => newReview()],
  [/^#\/verify$/, () => verifyPage()],
  [/^#\/business$/, () => businessPage()],
  [/^#\/privacy$/, () => privacyPage()],
  [/^#\/seal-demo$/, () => sealDemoPage()],
  [/^#\/review\/([^/]+)$/, (m) => reviewPage(decodeURIComponent(m[1]))],
];
// Last non-anchor route. In-page step anchors (#sec-…, #ev-…) keep the rendered view and only scroll, so a
// refresh after an action must re-render the page behind the anchor, not stop at the anchor (UAT-016/017).
let baseHash = "#/";
let flashNotice = null; // a notice produced by an action that must survive the re-render that follows it
async function route(opts = {}) {
  const raw = location.hash || "#/";
  const anchor = /^#(sec|ev)-/.test(raw);
  if (anchor && !opts.refresh) return; // plain in-page anchor click: the browser scrolls, the view is unchanged
  const hash = anchor ? baseHash : raw;
  if (!anchor) baseHash = raw;
  for (const [re, fn] of routes) {
    const m = hash.match(re);
    if (m) {
      setView(el("p", { class: "muted", role: "status" }, "Loading…"));
      try { await fn(m); } catch (err) { setView(errorBox(err)); }
      if (anchor) document.getElementById(raw.slice(1))?.scrollIntoView({ block: "start" });
      return;
    }
  }
  setView(el("div", { class: "card" }, el("h2", {}, "Page not found"), el("a", { href: "#/" }, "Back to reviews")));
}

// ---- dashboard ------------------------------------------------------------
async function dashboard() {
  const { reviews } = await api("GET", "/reviews");
  const head = el("div", { class: "page-head" },
    el("div", {}, el("h1", {}, "Reviews"),
      el("p", { class: "muted" }, "Each review pins one commit, collects evidence, runs deterministic checks, and only then unlocks payment and AI analysis. Statuses are derived from stored records.")),
    el("a", { class: "btn primary", href: "#/new" }, "New review"));
  const intro = el("section", { class: "card value-card", "aria-labelledby": "value-title" },
    el("h2", { id: "value-title" }, "Trust the evidence, not the promise."),
    el("p", {}, "Verify completed grants, bounties and software deliverables with evidence-backed AI, private Zcash payments and accountable human decisions."),
    el("p", { class: "small muted" }, "Every result is labelled by its source: deterministic evidence, AI interpretation or a human decision."),
    serverMode === "live"
      ? el("p", { class: "small" }, el("strong", {}, "LIVE mode: "), "evidence comes from public GitHub, payments are Zcash Testnet only, and AI runs are capped and recorded.")
      : el("p", { class: "small" }, el("strong", {}, "Demo Mode (FIXTURE): "), "synthetic repositories, simulated payments and AI findings, so you can try every step without credentials or cost. Records marked LIVE are historical observations from earlier real Testnet and AI runs."));
  const demoOf = (repo) => reviews.find((r) => r.repo === repo && !r.base_review_id);
  const strong = demoOf("example/strong-sample");
  const defective = demoOf("example/defective-sample");
  const demoCard = (title, desc, r, missing) => el("div", { class: "demo-card" },
    el("h3", {}, title),
    el("p", { class: "small" }, desc),
    r ? el("a", { class: "btn", href: `#/review/${r.id}` }, `Open ${title.toLowerCase()}`)
      : el("p", { class: "small muted" }, missing));
  const demos = el("section", { class: "card", "aria-labelledby": "demo-title" },
    el("h2", { id: "demo-title" }, "Demonstration scenarios"),
    el("p", { class: "small muted" }, "Synthetic FIXTURE repositories. They show how checks behave, and they are not real projects or live results."),
    el("div", { class: "demo-grid" },
      demoCard("Strong deliverable", "All checks pass on the sample. Passing checks still need their evidence to be read.", strong, "Not in this database. Run npm run seed:fixture, then reload."),
      demoCard("Defective deliverable", "Several checks fail. Each failure shows the criterion and the evidence behind it.", defective, "Not in this database. Run npm run seed:fixture, then reload.")),
    el("h3", {}, "Evidence Seal demonstration and its limits"),
    el("p", { class: "small" }, "An unsigned receipt recording a historical Zcash Testnet commitment linked to a signed evidence pack. Receipt authenticity is unverified. No independent on-chain check is performed. The Privacy Center explains what was observed and what was not."),
    el("div", { class: "actions" },
      el("a", { class: "btn", href: "#/verify" }, "Verification center"),
      el("a", { class: "btn", href: "#/privacy" }, "Privacy and limits")));
  if (!reviews.length) {
    setView(head, intro, demos, el("div", { class: "card empty" },
      el("h2", {}, "No reviews yet"),
      el("p", { class: "muted" }, serverMode === "live"
        ? "Start with a public repository at a pinned commit. Evidence is read-only from GitHub."
        : "Start with a synthetic FIXTURE repository to walk the full flow offline."),
      el("a", { class: "btn primary", href: "#/new" }, "Create a review")));
    return;
  }
  const rows = reviews.map((r) => el("tr", {},
    el("td", { "data-label": "Repository" }, el("a", { class: "row-link", href: `#/review/${r.id}` }, r.repo), r.base_review_id ? el("span", { class: "muted" }, ` · revision ${r.revision_no}`) : ""),
    el("td", { "data-label": "Commit" }, el("code", {}, shortId(r.commit_sha))),
    el("td", { "data-label": "Mode" }, modeBadge(r.mode)),
    el("td", { "data-label": "Status" }, statusBadge(r.status)),
    el("td", { "data-label": "Evidence" }, String(r.evidence_count)),
    el("td", { "data-label": "Checks" }, r.checks.length ? `${r.checks.filter((c) => c.outcome === "PASS").length}/${r.checks.length} PASS` : "not run"),
    el("td", { "data-label": "Payment" }, r.invoices.length ? invoiceBadge(r.invoices[r.invoices.length - 1].state) : el("span", { class: "muted" }, "no invoice")),
    el("td", { "data-label": "Created" }, fmtTime(r.created_at)),
  ));
  setView(head, intro, demos, el("p", { class: "small muted scroll-hint" }, "Scroll the table sideways to see every column."), el("div", { class: "card flush scroll-x", role: "region", "aria-label": "Reviews table, scrolls horizontally on narrow screens", tabindex: "0" },
    el("table", {},
      el("thead", {}, el("tr", {}, ...["Repository", "Commit", "Mode", "Status", "Evidence", "Checks", "Payment", "Created"].map((h) => el("th", { scope: "col" }, h)))),
      el("tbody", {}, rows))));
}

// ---- new review -----------------------------------------------------------
// ---- ZCASH-012 C1/C2: share (selective disclosure and certificate) -------------------------------------
const DISCLOSURE_SECTIONS = [
  ["review", "Project and commit", "repository, pinned commit, criteria version"],
  ["checks", "Criterion outcomes", "each check's PASS, FAIL or UNKNOWN and its reason"],
  ["evidence", "Evidence records", "the records you select below; cited records must be included"],
  ["findings", "AI findings (interpretation)", "labelled as AI interpretation, not evidence"],
  ["decision", "Human decision", "outcome, reviewer and justification"],
  ["payment_status", "Payment status only", "state and pool; never addresses, transaction IDs or amounts"],
];
const EVIDENCE_FIELDS = ["id", "kind", "path", "content_sha256", "source_url", "observed_at", "mode", "excerpt_sha256"];
function downloadJson(name, doc) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(doc, null, 2) + "\n"], { type: "application/json" }));
  const a = el("a", { href: url, download: name }, "download");
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function shareSection(s, reviewId) {
  const accepted = s.decision?.outcome === "accepted";
  const cert = el("button", { class: "btn", type: "button", disabled: !accepted, onclick: async (e) => {
    const btn = e.currentTarget; btn.disabled = true;
    try { const doc = await api("POST", `/reviews/${reviewId}/certificate`); downloadJson(`certificate-${reviewId}.json`, doc); toast("Certificate issued and downloaded"); }
    catch (err) { toast(err.message, true); }
    finally { btn.disabled = !accepted; }
  } }, "Create and download certificate");
  const certNote = el("p", { class: "hint" }, accepted
    ? `The certificate states the accepted scope, the reviewer, the criteria outcomes, the evidence pack it names and its limitations. It is signed by the issuer key. Its signed provenance statement says ${s.mode === "fixture" ? "FIXTURE: synthetic demonstration data generated on this server, not live evidence" : "LIVE: generated from live evidence on this server"}. Certificates issued before this statement existed do not state their provenance.`
    : "Certificates are issued only for an accepted human decision. This review does not have one.");
  const sectionBoxes = DISCLOSURE_SECTIONS.map(([key, label, hint]) => el("label", { class: "check-line" },
    el("input", { type: "checkbox", value: key, checked: key !== "findings", "data-section": key }),
    el("span", {}, label), el("span", { class: "small muted" }, ` — ${hint}`)));
  const fieldBoxes = EVIDENCE_FIELDS.map((f) => el("label", { class: "check-line small" },
    el("input", { type: "checkbox", value: f, checked: true, "data-field": f }), el("code", {}, f)));
  const evidenceIds = s.evidence_ids ?? null;
  const out = el("div", { role: "status", class: "mt-12" });
  const error = el("div", { role: "alert" });
  const selection = () => {
    const sections = [...document.querySelectorAll("[data-section]")].filter((c) => c.checked).map((c) => c.dataset.section);
    const fields = [...document.querySelectorAll("[data-field]")].filter((c) => c.checked).map((c) => c.dataset.field);
    const includeAll = document.getElementById("disc-all-evidence")?.checked ?? true;
    return { sections, fields: sections.includes("evidence") ? { evidence: fields } : undefined, all_evidence: includeAll };
  };
  const build = async (dryRun) => {
    error.replaceChildren(); out.replaceChildren();
    const sel = selection();
    const body = { sections: sel.sections, fields: sel.fields };
    if (sel.sections.includes("evidence")) body.evidence_ids = sel.all_evidence ? await allEvidenceIds(reviewId) : [];
    if (sel.sections.includes("evidence") && !sel.all_evidence) {
      error.append(errorBox({ message: "Choose 'Include all evidence records' for this version. Selecting single records is not offered in this build." }));
      return;
    }
    if (dryRun) {
      const r = await api("POST", `/reviews/${reviewId}/disclosure/preview`, body);
      out.append(el("h3", {}, "Exact contents (this is what gets signed)"),
        el("p", { class: "small" }, "Excluded in every disclosure: ", r.preview.scope.excluded.join(", "), "."),
        el("pre", { class: "scroll-x", tabindex: "0", "aria-label": "Disclosure contents" }, JSON.stringify(r.preview, null, 2)),
        el("button", { class: "btn primary", type: "button", onclick: async () => { try { const doc = await api("POST", `/reviews/${reviewId}/disclosure`, body); downloadJson(`disclosure-${reviewId}.json`, doc); toast("Signed disclosure downloaded"); } catch (err) { error.append(errorBox(err)); } } }, "Sign and download this disclosure"));
    }
  };
  const previewBtn = el("button", { class: "btn", type: "button", onclick: async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try { await build(true); } catch (err) { error.append(errorBox(err)); } finally { btn.disabled = false; }
  } }, "Preview exact contents");
  const allEv = el("input", { type: "checkbox", id: "disc-all-evidence", checked: true });
  const section = el("section", { class: "card", id: "sec-share", "aria-labelledby": "h-share" },
    el("h2", { id: "h-share" }, "6. Share: certificate and selective disclosure"),
    el("p", { class: "muted" }, "Both are separate signed statements by the issuer. They are not zero-knowledge proofs, and they do not reveal the omitted parts of the evidence pack."),
    el("h3", {}, "Completion certificate"), certNote, cert,
    el("h3", { class: "mt-18" }, "Selective disclosure"),
    el("p", { class: "hint" }, "Payment addresses, transaction IDs, amounts, costs and provider details are never included."),
    el("fieldset", {}, el("legend", {}, "Sections to disclose"), ...sectionBoxes),
    el("fieldset", {}, el("legend", {}, "Evidence fields (when evidence is included)"), el("label", { class: "check-line" }, allEv, el("span", {}, "Include all evidence records (cited records must be included)")), ...fieldBoxes),
    el("div", { class: "actions" }, previewBtn),
    error, out,
    merkleBlock(reviewId, s));
  return section;
}

// ZCASH-012D Track B: salted Merkle commitment for the stored pack. The witness (salts) stays on the server.
// Only the manifest and the proofs for the listed fields are downloaded. Verify them with the standalone verifier.
// ZCASH-019B UAT-009: human-readable selection over the server's committed identifiers. The identifiers are exact;
// the labels are only for reading. Manual identifier entry remains as an advanced option, and the server validates both.
const MERKLE_GROUP_TITLES = {
  review: "Project and commit", checks: "Criterion outcomes", evidence: "Evidence records",
  findings: "AI findings (interpretation, not evidence)", decision: "Human decision", payment_status: "Payment status",
};
function humanize(name) {
  const t = String(name).replace(/_/g, " ");
  return t.charAt(0).toUpperCase() + t.slice(1);
}
function merkleFieldLabel(id, s) {
  const parts = id.split("/");
  const group = parts[0];
  const criterionTitle = (cid) => (s.criteria ?? []).find((c) => c.id === cid)?.title ?? cid;
  let label;
  if (group === "review") label = humanize(parts[1]);
  else if (group === "checks") label = `${criterionTitle(parts[1])}: ${humanize(parts[2])}`;
  else if (group === "evidence") label = `Evidence ${parts[1]}: ${humanize(parts[2])}`;
  else if (group === "findings") label = `AI finding ${Number(parts[1]) + 1}: ${humanize(parts[2])}`;
  else if (group === "decision") label = `Decision ${humanize(parts[1])}`;
  else if (group === "payment_status") label = `Payment ${humanize(parts[1])}`;
  else label = id;
  return { group, title: MERKLE_GROUP_TITLES[group] ?? "Other", label };
}

function merkleBlock(reviewId, s) {
  const status = el("div", { role: "status", class: "mt-12" });
  const selected = new Map(); // exact identifier -> checkbox
  const picks = el("div", { class: "field-picks" }, el("p", { class: "hint" }, "Loading the committed fields…"));
  let committed = false;
  const proveHint = el("p", { id: "merkle-prove-hint", class: "hint" }, "");
  const summary = el("p", { class: "small", role: "status", "aria-live": "polite" }, "No field selected yet.");
  const exact = el("code", { class: "small wrap-code" }, "");
  const manual = el("input", { type: "text", id: "merkle-fields", autocomplete: "off", spellcheck: "false", placeholder: "review/repo, checks/<criterion>/outcome" });
  const selectedIds = () => {
    const ids = [...selected.entries()].filter(([, cb]) => cb.checked).map(([id]) => id);
    const typed = manual.value.split(",").map((x) => x.trim()).filter(Boolean);
    return [...new Set([...ids, ...typed])];
  };
  const updateProve = () => {
    const ids = selectedIds();
    const ready = committed && ids.length > 0;
    prove.disabled = !ready;
    proveHint.textContent = !committed
      ? "The download is available after you create the field commitment."
      : ids.length === 0 ? "The download is available after you select at least one field."
      : "";
  };
  const refreshSummary = () => {
    updateProve();
    const ids = selectedIds();
    if (!ids.length) { summary.textContent = "No field selected yet."; exact.textContent = ""; return; }
    const names = ids.map((id) => merkleFieldLabel(id, s).label);
    summary.textContent = `The proof will include the values and salts of ${ids.length} field(s): ${names.join("; ")}. Values of all other fields stay out of the proof, and so do their salts.`;
    exact.textContent = ids.join(", ");
  };
  const renderPicks = (ids) => {
    selected.clear();
    committed = ids.length > 0;
    if (!ids.length) { picks.replaceChildren(el("p", { class: "hint" }, "Create the field commitment first. Its fields will then appear here.")); return; }
    const groups = new Map();
    for (const id of ids) {
      const info = merkleFieldLabel(id, s);
      if (!groups.has(info.title)) groups.set(info.title, []);
      groups.get(info.title).push({ id, label: info.label });
    }
    const blocks = [...groups.entries()].map(([title, items]) => el("fieldset", { class: "field-group" },
      el("legend", {}, title),
      ...items.map(({ id, label }) => {
        const cb = el("input", { type: "checkbox", value: id, "data-field-id": id, "aria-describedby": "merkle-summary" });
        cb.addEventListener("change", refreshSummary);
        selected.set(id, cb);
        return el("label", { class: "check-line" }, cb, el("span", {}, " ", label), el("span", { class: "small muted" }, `  (${id})`));
      })));
    picks.replaceChildren(...blocks);
    refreshSummary();
  };
  const loadFields = async () => {
    try {
      const r = await api("GET", `/reviews/${reviewId}/merkle/fields`);
      renderPicks(r.field_ids);
    } catch (err) { picks.replaceChildren(errorBox(err)); }
  };
  const create = el("button", { class: "btn", type: "button", onclick: async (e) => {
    const btn = e.currentTarget; btn.disabled = true;
    try {
      const r = await api("POST", `/reviews/${reviewId}/merkle`);
      downloadJson(`commitment-manifest-${reviewId}.json`, r.manifest);
      status.replaceChildren(el("p", { class: "small" }, `Commitment ${r.created ? "created" : "reused"}: ${r.manifest.leaf_count} committed fields, root ${r.manifest.root.slice(0, 16)}…. It is marked as created after the pack was signed (retroactive).`));
      await loadFields();
    } catch (err) { status.replaceChildren(errorBox(err)); }
    finally { btn.disabled = false; }
  } }, "Create field commitment and download manifest");
  const prove = el("button", { class: "btn primary", type: "button", onclick: async (e) => {
    const btn = e.currentTarget; btn.disabled = true;
    const ids = selectedIds();
    if (!ids.length) { status.replaceChildren(errorBox({ message: "Select at least one field to prove." })); btn.disabled = false; return; }
    try {
      const r = await api("POST", `/reviews/${reviewId}/merkle/proof`, { field_ids: ids });
      downloadJson(`inclusion-proof-${reviewId}.json`, r.bundle);
      status.replaceChildren(el("p", { class: "small" }, `Proof for ${ids.length} field(s) downloaded. Hidden fields and their salts are not included.`));
    } catch (err) { status.replaceChildren(errorBox(err)); }
    finally { btn.disabled = false; }
  } }, "Download proof for the selected fields");
  prove.disabled = true;
  prove.setAttribute("aria-describedby", "merkle-prove-hint");
  manual.addEventListener("input", refreshSummary);
  loadFields();
  return el("fieldset", { class: "mt-18" }, el("legend", {}, "Field-level commitment (salted Merkle)"),
    el("p", { class: "hint" }, "Commits to each allowlisted field separately, with its own random salt. You can later prove chosen fields without revealing the rest. This does not prove anything about fields outside the commitment, and it is not a zero-knowledge proof."),
    create,
    el("h3", { class: "mt-12" }, "Choose the fields to disclose"),
    picks,
    el("p", { id: "merkle-summary", class: "small" }, summary),
    el("details", { class: "mt-8" }, el("summary", {}, "Exact identifiers (advanced)"),
      el("p", { class: "small muted" }, "The proof uses exactly these identifiers:"), exact,
      el("label", { for: "merkle-fields", class: "mt-8" }, "Or type identifiers, comma separated"), manual,
      el("p", { class: "hint" }, "Typed identifiers are checked by the server. Unknown identifiers are refused.")),
    el("div", { class: "actions" }, prove),
    proveHint,
    status);
}
async function allEvidenceIds(reviewId) {
  const { evidence } = await api("GET", `/reviews/${reviewId}/evidence`);
  return evidence.map((e) => e.id);
}

// ---- ZCASH-012 C3: Verification Center ----------------------------------------------------------
const CHECK_PLAIN = {
  format: "Is this a ZecEvidence document of the expected format?",
  content_integrity: "Has the content changed since it was signed?",
  signature_validity: "Was it signed with the matching key?",
  issuer_trust: "Was it signed by the issuer key this verifier trusts?",
  disclosed_scope: "Does it contain only what it claims, with no excluded data?",
  evidence_references: "Does every cited evidence record appear in the document?",
  parent_binding: "Does it match the original evidence pack you supplied?",
  decision_accepted: "Does it record an accepted human decision?",
  limitations_present: "Are the limitations part of the signed statement?",
  pack_binding: "Does it name the evidence pack you supplied?",
  confidential_metadata: "Does it contain operational metadata (payment, provider or order fields)?",
  artifact_policy: "Which artifact class is this?",
  external_sharing: "Is it suitable for external sharing?",
  no_secret_material: "Does it contain no key material?",
};
function verifyResult(kind, result) {
  const checks = result.checks ?? [];
  const heading = el("h3", {}, `${kind[0].toUpperCase()}${kind.slice(1)}: ${result.ok ? "all checks that were run passed" : "one or more checks failed"}`);
  const note = el("p", { class: "small muted" }, "Each row is a separate question. NOT_CHECKED means the verifier was not given the material needed to answer it.");
  const rows = checks.map((c) => {
    const status = c.status ?? (c.ok ? "PASS" : "FAIL");
    const cls = status === "PASS" ? "pass" : status === "NOT_CHECKED" || status === "INFO" ? "unknown" : "fail";
    return el("tr", {},
      el("td", { "data-label": "Question" }, CHECK_PLAIN[c.name] ?? c.name),
      el("td", { "data-label": "Result" }, badge(status, cls)),
      el("td", { "data-label": "Detail" }, c.detail ?? ""));
  });
  const table = el("table", {},
    el("thead", {}, el("tr", {}, ...["Question", "Result", "Detail"].map((h) => el("th", { scope: "col" }, h)))),
    el("tbody", {}, ...rows));
  return el("div", {}, heading, note, el("div", { class: "scroll-x" }, table));
}
// UAT-023: the issuer and pack public keys this server signs with, for distribution. Public metadata only.
// Each key is listed with its Key ID and SHA-256 fingerprint, so a verifier can match it to the document it trusts.
function issuerKeysCard() {
  const body = el("div", { role: "status", "aria-live": "polite" }, el("p", { class: "muted" }, "Loading the public keys of this server…"));
  api("GET", "/keys").then((r) => {
    const rows = r.keys.map((k) => {
      const label = k.role === "issuer" ? "Document issuer key" : "Evidence Pack signing key";
      if (!k.present) return el("div", { class: "card" }, el("h3", {}, label), el("p", { class: "muted" }, "No key of this type exists on this server yet. It is created when the first document of this type is signed."));
      const url = URL.createObjectURL(new Blob([k.public_key_pem], { type: "application/x-pem-file" }));
      return el("div", { class: "card" },
        el("h3", {}, label),
        el("p", { class: "small" }, k.purpose),
        el("dl", { class: "kv" },
          el("dt", {}, "Key ID"), el("dd", {}, el("code", {}, k.key_id)),
          el("dt", {}, "Algorithm"), el("dd", {}, k.algorithm),
          el("dt", {}, "SHA-256 of the PEM file"), el("dd", {}, el("code", { class: "mono wrap-code" }, k.sha256_pem))),
        el("div", { class: "actions" }, el("a", { class: "btn", href: url, download: `zecevidence-${k.role}-${k.mode}-public.pem` }, "Download public key (PEM)")));
    });
    body.replaceChildren(...rows, el("p", { class: "small" }, r.note),
      el("p", { class: "small muted" }, "The bundled demonstration keys in docs/examples are different keys. They verify only the demonstration files. A Key ID is a label, not a fingerprint: compare the SHA-256 value."));
  }).catch((err) => body.replaceChildren(errorBox(err)));
  return el("div", { class: "card", id: "issuer-keys", "aria-labelledby": "issuer-keys-title" },
    el("h2", { id: "issuer-keys-title" }, "Trusted issuer keys of this server"),
    el("p", { class: "hint" }, "To verify a document this server generated, obtain the matching public key, check its SHA-256 value through a channel other than this page, and enter its Key ID in the standalone verifier. Getting a key from the issuer does not by itself establish trust in the issuer."),
    body);
}

function verifyPage() {
  const docIn = el("input", { type: "file", id: "verify-doc", accept: "application/json,.json", "aria-describedby": "verify-hint" });
  const parentIn = el("input", { type: "file", id: "verify-parent", accept: "application/json,.json", "aria-describedby": "verify-hint" });
  const out = el("div", { role: "status", "aria-live": "polite" });
  const readJson = (input) => new Promise((resolve, reject) => {
    const f = input.files?.[0]; if (!f) return resolve(null);
    if (f.size > 2_000_000) return reject(new Error("file is larger than 2 MB"));
    const r = new FileReader(); r.onload = () => { try { resolve(JSON.parse(r.result)); } catch { reject(new Error("the file is not valid JSON")); } }; r.onerror = () => reject(new Error("the file could not be read")); r.readAsText(f);
  });
  const run = async () => {
    out.replaceChildren();
    let doc, parent;
    try { doc = await readJson(docIn); parent = await readJson(parentIn); } catch (err) { out.append(errorBox(err)); return; }
    if (!doc) { out.append(errorBox({ message: "Choose a ZecEvidence document first." })); return; }
    const kind = doc.format === "zecevidence-pack" ? "pack" : doc.format === "zecevidence-disclosure" ? "disclosure" : doc.format === "zecevidence-certificate" ? "certificate" : null;
    if (!kind) { out.append(errorBox({ message: "Not a ZecEvidence document (unknown format). Nothing was verified." })); return; }
    try {
      let result;
      if (kind === "pack") result = await api("POST", "/packs/verify", { pack: doc, allow_fixture: doc.mode === "fixture" });
      else result = await api("POST", kind === "disclosure" ? "/verify/disclosure" : "/verify/certificate", { document: doc, parent_pack: parent });
      out.append(verifyResult(kind, result));
    } catch (err) { out.append(errorBox(err)); }
  };
  setView(el("div", { class: "page-head" }, el("div", {}, el("h1", {}, "Verification center"),
    el("p", { class: "muted" }, "Check a ZecEvidence document yourself. Each question is answered separately, so a valid signature is never mistaken for a verified decision."))),
    el("div", { class: "card" },
      el("h2", {}, "Offline verifier"),
      el("p", { class: "hint" }, "Prefer to check without this server? Download the standalone verifier, open it in a browser and check documents from your own disk. It makes no network requests and trusts only the key you enter."),
      el("p", {}, el("a", { href: "/verifier.html", download: "zecevidence-verifier.html", class: "btn" }, "Download the standalone verifier"))),
    issuerKeysCard(),
    el("div", { class: "card" },
      el("h2", {}, "Try a demonstration file"),
      el("p", {}, "This page checks documents with the keys configured on this server. Those keys may differ from the demonstration keys, so for the step-by-step demonstration files use the standalone verifier: its 'Start here' section lists each document, its companion file, the key file and the key ID to enter, and the expected result."),
      el("p", { class: "small muted" }, "Demonstration files are in the project's docs/examples folder. They are synthetic fixtures, not live results.")),
    el("div", { class: "card" },
      el("h2", {}, "1. Choose a document"),
      el("p", { id: "verify-hint", class: "hint" }, "Evidence pack, disclosure or certificate (JSON). For a disclosure or certificate, you may also choose the original evidence pack to check the link to it."),
      el("label", { for: "verify-doc" }, "Document (JSON)"), docIn,
      el("label", { for: "verify-parent", class: "mt-12" }, "Original evidence pack (optional, JSON)"), parentIn,
      el("div", { class: "actions" }, el("button", { class: "btn primary", type: "button", onclick: run }, "Verify")),
      out,
      el("p", { class: "small muted mt-18" }, "Verification uses only public keys held by this server. No payment, AI call or wallet credential is needed.")));
}

// ZCASH-024-R1: the actual cost metric is shown with its explicit state, never as a confirmed zero when data is missing.
function actualCostText(ac) {
  if (!ac) return "not available";
  if (ac.state === "unknown") return "Unknown — incomplete AI cost data";
  if (ac.state === "unavailable_denominator") return "no decided original review yet";
  if (ac.state === "confirmed_zero") return `$0.000000 (confirmed zero: ${ac.reason})`;
  return `$${(ac.cents / 100).toFixed(6)}`;
}

// ---- ZCASH-012 C4: business dashboard (actual ledgers; hypothetical inputs are never stored) -----------
async function businessPage() {
  const b = await api("GET", "/business");
  const money = (c) => (c === null || c === undefined ? "—" : `$${(c / 100).toFixed(6)}`);
  const hyp = el("div", { class: "card" },
    el("h2", {}, "Hypothetical pricing (not revenue)"),
    el("p", { class: "hint" }, "These inputs are for thinking, not for accounting. They are not saved and are not based on any customer or payment."),
    el("label", { for: "h-price" }, "Assumed price per review (USD)"), el("input", { type: "number", id: "h-price", min: "0", step: "0.01", value: "25" }),
    el("label", { for: "h-share", class: "mt-8" }, "Assumed share of reviews completed (0–100 %)"), el("input", { type: "number", id: "h-share", min: "0", max: "100", step: "1", value: "100" }),
    el("div", { id: "h-out", role: "status", class: "mt-12" }));
  const recompute = () => {
    const price = Number(document.getElementById("h-price").value), share = Number(document.getElementById("h-share").value) / 100;
    const ac = b.actual_cost || { state: "unknown" };
    const cost = ac.state === "observed" || ac.state === "confirmed_zero" ? ac.cents / 100 : null;
    const out = document.getElementById("h-out");
    if (!Number.isFinite(price) || price < 0 || !Number.isFinite(share) || share < 0 || share > 1) { out.textContent = "Enter a price of 0 or more and a share between 0 and 100."; return; }
    if (ac.state === "unknown") { out.textContent = "Unknown — incomplete AI cost data. The hypothetical comparison is not computed, because an unknown cost must not be treated as zero."; return; }
    if (cost === null) { out.textContent = "No completed review yet, so no actual cost per review exists to compare. The hypothetical figure is not computed."; return; }
    out.textContent = `Hypothetical: at ${share * 100}% completion, USD ${(price * share).toFixed(2)} per review offered, against an actual AI cost of $${cost.toFixed(6)} per decided original review (${ac.state === "confirmed_zero" ? "confirmed zero: " + ac.reason : "observed"}). This does not show profit: other costs are not included.`;
  };
  setView(el("div", { class: "page-head" }, el("div", {}, el("h1", {}, "Business"),
    el("p", { class: "muted" }, "Actual costs and counts from the ledgers, separate from hypothetical pricing. TAZ on Testnet has no monetary value and is never counted as revenue."))),
    el("div", { class: "card" }, el("h2", {}, "Actual AI expenses (Overpay, USD)"),
      el("dl", { class: "kv" },
        el("dt", {}, "Charged"), el("dd", {}, b.ai.calls_without_observed_cost > 0 ? `${money(b.ai.charged_cents)} recorded; ${b.ai.calls_without_observed_cost} order(s) have no observed cost, so this is not a confirmed zero` : money(b.ai.charged_cents)),
        el("dt", {}, "Released from authorization"), el("dd", {}, b.ai.released_complete === false ? `${money(b.ai.released_cents)} (partial: excludes ${b.ai.calls_without_observed_cost} order(s) without observed cost)` : money(b.ai.released_cents)),
        el("dt", {}, "Orders recorded"), el("dd", {}, String(b.ai.calls_total)),
        el("dt", {}, "Outcomes"), el("dd", {}, Object.entries(b.ai.by_status).map(([k, v]) => `${k}: ${v}`).join(" · ") || "none"),
        el("dt", {}, "Failed or unknown attempts"), el("dd", {}, String(b.ai.failed_or_unknown_attempts)),
        el("dt", {}, "Actual AI cost per decided original review (charged cost ÷ original reviews with a decision)"), el("dd", {}, actualCostText(b.actual_cost)))),
    el("div", { class: "card" }, el("h2", {}, "Reviews and Testnet payments"),
      el("dl", { class: "kv" },
        el("dt", {}, "Environment"), el("dd", {}, b.mode === "fixture" ? "FIXTURE: synthetic demonstration records, no real charges" : `${String(b.mode).toUpperCase()}`),
        el("dt", {}, "Original reviews"), el("dd", {}, String(b.reviews.root_reviews)),
        el("dt", {}, "Revisions (not counted as new reviews, payments or AI orders)"), el("dd", {}, String(b.reviews.revisions ?? 0)),
        el("dt", {}, "Original reviews with a human decision"), el("dd", {}, `${b.reviews.decided} (accepted ${b.reviews.accepted}, not accepted ${b.reviews.not_accepted}). Decisions recorded on revisions are not counted here; see Revisions.`),
        el("dt", {}, "Testnet invoices paid (TAZ, no value)"), el("dd", {}, String(b.testnet_payments.paid_invoices)))),
    el("p", { class: "small muted" }, b.note),
    hyp);
  document.getElementById("h-price")?.addEventListener("input", recompute);
  hyp.querySelectorAll("input").forEach((i) => i.addEventListener("input", recompute));
  recompute();
}

// ---- ZCASH-012 C5: Privacy Center (plain language; limits stated) ----------------------------------
function privacyPage() {
  const rows = [
    ["Public blockchain observers", "Public transaction metadata only: that a transaction exists, its time, its size and fee, and the pool it uses. Knowing a shielded receiving address does not let anyone decrypt incoming transactions.", "Amounts, recipients and memos of shielded transactions are encrypted. An observer who only has the address cannot read them. Anyone who obtains a viewing key for the address can read the incoming payments."],
    ["Customer (the person paying)", "Their own wallet, the transaction they sent, and the invoice address and amount they were given.", "They cannot see the evidence unless it is shared with them."],
    ["Merchant (the project receiving payment)", "The receiving addresses and the amounts received, through its own wallet.", "Invoice matching uses the exact address and amount. A memo is never used for matching."],
    ["Watch-only operator (ZecEvidence server)", "Incoming shielded payments to the invoice addresses, through a viewing key held by the server.", "It cannot spend, and it holds no spending key. Holding a viewing key reveals every incoming payment to the watched addresses."],
    ["GitHub", "Only public repository data. Requests are read-only and carry no token.", "GitHub sees the public reads this tool makes. The tool adds no private data."],
    ["Overpay and model providers", "The public evidence context and the task criteria sent for analysis. Never payment addresses, transaction identifiers or keys.", "The provider sees what it is sent and bills per order. Provider output is an interpretation, not a verified fact."],
    ["Evidence recipients", "Whatever you choose to export: a signed pack, a disclosure, a Merkle proof or a certificate.", "A disclosure shows the selected fields. It does not prove that the omitted fields are absent or correct."],
  ];
  setView(el("div", { class: "page-head" }, el("div", {}, el("h1", {}, "Privacy"),
    el("p", { class: "muted" }, "Who can see what. Several different mechanisms are involved, and they protect different things."))),
    el("div", { class: "card" }, el("h2", {}, "Who can see what"),
      el("div", { class: "scroll-x" }, el("table", {}, el("thead", {}, el("tr", {}, ...["Party", "Can see", "Limits"].map((h) => el("th", { scope: "col" }, h)))),
        el("tbody", {}, rows.map(([p, c, l]) => el("tr", {}, el("td", { "data-label": "Party" }, p), el("td", { "data-label": "Can see" }, c), el("td", { "data-label": "Limits" }, l))))))),
    el("div", { class: "card" }, el("h2", {}, "Shielded payments and memos"),
      el("ul", {},
        el("li", {}, el("strong", {}, "Original merchant payment adapter: "), "its watch-only path (the pinned zcash-devtool build) detected and matched the payments, but it did not retrieve the memo of those Ironwood payments. Memo fields were empty. Invoices are matched by address and exact amount, so this limitation does not affect them."),
        el("li", {}, el("strong", {}, "Historical memo retrieval: "), "a newer upstream zcash-devtool build recovered the memo of an earlier Testnet payment, on a fresh view-only wallet. This was a read-only test. It is not part of the payment adapter."),
        el("li", {}, el("strong", {}, "Evidence Seal memo matching: "), "the recipient wallet (Vizor) displayed the memo of the commitment transaction, and a manual visual comparison matched it with the expected value. This is recipient-side wallet inspection, not a tool decryption by the product."),
        el("li", {}, el("strong", {}, "Independent on-chain verification: "), "not implemented. The product does not decrypt and check the shielded transaction contents itself, so a seal is CONFIRMED, not VERIFIED.")),
      el("p", { class: "hint" }, "Testnet only. TAZ has no monetary value.")),
    el("div", { class: "card" }, el("h2", {}, "Different protections, different limits"),
      el("ul", {},
        el("li", {}, el("strong", {}, "Payment privacy: "), "shielded payments hide amounts, recipients and memos from public observers. This is not a guarantee against a holder of a viewing key, and it does not hide the fact that a transaction happened."),
        el("li", {}, el("strong", {}, "Document privacy: "), "the evidence pack stays private unless you export it. Repository content is public by definition."),
        el("li", {}, el("strong", {}, "Application-level disclosure: "), "a disclosure includes only the sections and fields you choose. The omitted fields are not cryptographically hidden in that disclosure itself."),
        el("li", {}, el("strong", {}, "Salted Merkle commitments and inclusion proofs: "), "implemented. A commitment manifest is signed, and each field has its own random salt. A proof shows that the selected fields belong to the signed commitment. It does not prove that the undisclosed information is complete, correct or absent."),
        el("li", {}, el("strong", {}, "Cryptographic integrity: "), "signatures show that a document was not changed after signing and was signed by the key you chose to trust. They do not make the contents secret.")),
      el("p", { class: "hint" }, "Not implemented: zero-knowledge proofs and unlinkable credentials. A Merkle proof is not zero-knowledge: it reveals the structure and size of the field set.")));
}

// ---- new review (ZCASH-012 F01/F02/F13): template, pinned commit, editable criteria, task import ----
const CHECK_TYPES = [
  { type: "file_exists", label: "File exists at the pinned commit" },
  { type: "file_contains", label: "File contains this text" },
  { type: "check_status_success", label: "CI check concluded success" },
  { type: "commit_pinned", label: "Evidence matches the pinned commit" },
];
const rowFromItem = (i) => ({ title: i.title, type: i.check.type, path: i.check.path ?? "", pattern: i.check.pattern ?? "", name: i.check.name ?? "" });
const itemFromRow = (row, n) => {
  const check = { type: row.type };
  if (row.type === "file_exists" || row.type === "file_contains") check.path = row.path.trim();
  if (row.type === "file_contains") check.pattern = row.pattern;
  if (row.type === "check_status_success") check.name = row.name.trim();
  return { id: `C${n + 1}`, title: row.title.trim(), check };
};
async function shortHash(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].slice(0, 6).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function newReview() {
  const [{ templates }, { presets }] = await Promise.all([
    api("GET", "/templates"),
    serverMode === "fixture" ? api("GET", "/criteria-presets") : Promise.resolve({ presets: [] }),
  ]);
  const st = { templateId: templates[0].id, repo: "", sha: "", from: "", rows: [], manual: [], pending: [] };
  const error = el("div", { role: "alert" });
  const showError = (err) => error.replaceChildren(err ? errorBox(err) : "");

  // 1. Review type
  const typeGroup = el("div", { class: "tpl-grid", role: "radiogroup", "aria-label": "Review type" });
  const applyTemplate = (t) => {
    st.templateId = t.id;
    st.rows = t.criteria.items.map(rowFromItem);
    st.manual = [...t.criteria.manual_criteria];
    renderRows(); renderManual();
  };
  for (const t of templates) {
    typeGroup.append(el("label", { class: "tpl-card" },
      el("input", { type: "radio", name: "tpl", value: t.id, checked: t.id === st.templateId, onchange: () => applyTemplate(t) }),
      el("span", { class: "tpl-name" }, t.name),
      el("span", { class: "small muted" }, t.purpose)));
  }

  // 2. Repository and pinned commit
  const repoIn = el("input", { type: "text", id: "repo-input", placeholder: "https://github.com/owner/name or owner/name", autocomplete: "off", spellcheck: false, "aria-describedby": "repo-hint" });
  const resolved = el("div", { role: "status", class: "resolved" });
  const shaIn = el("input", { type: "text", id: "sha", placeholder: "40 lowercase hex characters", maxlength: 40, spellcheck: false, autocomplete: "off" });
  const presetSel = el("select", { id: "preset", "aria-label": "Sample repository" }, presets.map((p) => el("option", { value: p.id }, p.label)));
  const repoField = el("input", { type: "text", id: "repo", readonly: true, "aria-label": "Repository (from the sample)" });
  const showResolved = () => {
    resolved.replaceChildren();
    if (st.sha) resolved.append(el("p", {}, "Pinned to commit ", el("code", {}, st.sha.slice(0, 12)), " ", el("span", { class: "muted" }, st.from ? `(${st.from})` : "")));
    shaIn.value = st.sha;
  };
  const findBtn = el("button", {
    class: "btn", type: "button",
    onclick: async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true; showError(null);
      try {
        const r = await api("POST", "/github/resolve", { input: repoIn.value.trim() });
        st.repo = r.repo; st.sha = r.commit_sha; st.from = r.resolved_from;
        showResolved();
        toast("Commit resolved from the link");
      } catch (err) { st.sha = ""; showResolved(); showError(err); }
      finally { btn.disabled = false; }
    },
  }, "Find the commit");
  let applyPreset = null;
  const repoRow = serverMode === "live"
    ? el("div", {}, el("label", { for: "repo-input" }, "GitHub link or owner/name"), repoIn,
        el("p", { id: "repo-hint", class: "hint" }, "Paste a repository, branch, commit, pull request or issue link. We look up its current commit and pin your review to it. Mutable branch names are not stored."),
        el("div", { class: "actions" }, findBtn), resolved)
    : el("div", {}, el("label", { for: "preset" }, "Sample repository (FIXTURE)"), presetSel,
        el("label", { for: "repo", class: "mt-8" }, "Repository"), repoField,
        el("p", { id: "repo-hint", class: "hint" }, "FIXTURE samples are synthetic and load their own criteria. Live GitHub lookup needs a LIVE server."));
  if (serverMode === "fixture") {
    const apply = () => {
      const p = presets.find((x) => x.id === presetSel.value);
      st.repo = p.suggested.repo; st.sha = p.suggested.commit_sha; st.from = "sample";
      repoField.value = st.repo;
      st.rows = p.criteria.items.map(rowFromItem); st.manual = [...(p.criteria.manual_criteria ?? [])];
      renderRows(); renderManual(); showResolved();
    };
    presetSel.addEventListener("change", apply);
    applyPreset = presets.length ? apply : null; // applied at the end, after the default template
  }
  const manualSha = el("details", { class: "mt-12" },
    el("summary", {}, "Advanced: enter a full commit SHA instead"),
    el("label", { for: "sha", class: "mt-8" }, "Full commit SHA"), shaIn,
    el("p", { class: "hint" }, "Use this only if you already have the exact 40-character commit."));
  shaIn.addEventListener("input", () => { st.sha = shaIn.value.trim(); st.from = "entered by hand"; resolved.replaceChildren(); });

  // 3. Criteria rows (automated checks)
  const rowsBox = el("div", { id: "criteria-rows" });
  const addBtn = el("button", { class: "btn", type: "button", onclick: () => { if (st.rows.length < 10) { st.rows.push({ title: "", type: "file_exists", path: "", pattern: "", name: "" }); renderRows(); } } }, "Add a check");
  function renderRows() {
    rowsBox.replaceChildren(...st.rows.map((row, idx) => {
      const title = el("input", { type: "text", "aria-label": `Check ${idx + 1} description`, placeholder: "What must be true", value: row.title, oninput: (e) => { row.title = e.target.value; } });
      const type = el("select", { "aria-label": `Check ${idx + 1} type`, onchange: (e) => { row.type = e.target.value; renderRows(); } },
        CHECK_TYPES.map((k) => el("option", { value: k.type, selected: k.type === row.type }, k.label)));
      const valueField = row.type === "file_exists" || row.type === "file_contains"
        ? el("input", { type: "text", "aria-label": `Check ${idx + 1} file path`, placeholder: "README.md", value: row.path, oninput: (e) => { row.path = e.target.value; } })
        : row.type === "check_status_success"
          ? el("input", { type: "text", "aria-label": `Check ${idx + 1} CI check name`, placeholder: "test", value: row.name, oninput: (e) => { row.name = e.target.value; } })
          : el("span", { class: "small muted" }, "No extra value needed");
      const pattern = row.type === "file_contains"
        ? el("input", { type: "text", "aria-label": `Check ${idx + 1} text to find`, placeholder: "text that must appear", value: row.pattern, oninput: (e) => { row.pattern = e.target.value; } })
        : null;
      const remove = el("button", { class: "btn small-btn", type: "button", disabled: st.rows.length === 1, onclick: () => { st.rows.splice(idx, 1); renderRows(); } }, "Remove");
      return el("div", { class: "crit-row" },
        el("div", { class: "crit-num" }, `${idx + 1}`), title, type, valueField, pattern, remove);
    }));
    addBtn.disabled = st.rows.length >= 10;
  }

  // 4. Manual statements (human-confirmed, never automated)
  const manualBox = el("textarea", { id: "manual", rows: 4, "aria-describedby": "manual-hint", spellcheck: true, oninput: (e) => { st.manual = e.target.value.split("\n").map((x) => x.trim()).filter(Boolean); } });
  function renderManual() { manualBox.value = st.manual.join("\n"); }

  // 5. Task import (LIVE): checklist items from an Issue or Pull Request become manual statements
  const taskIn = el("input", { type: "text", id: "task-input", placeholder: "https://github.com/owner/name/issues/12", autocomplete: "off", spellcheck: false });
  const taskOut = el("div", { role: "status" });
  const importBtn = el("button", {
    class: "btn", type: "button", disabled: serverMode !== "live",
    onclick: async (e) => {
      const btn = e.currentTarget; btn.disabled = true; showError(null);
      try {
        const t = await api("POST", "/github/task", { input: taskIn.value.trim() });
        st.pending = t.requirements;
        taskOut.replaceChildren(
          el("p", { class: "small muted" }, t.note),
          t.requirements.length ? el("fieldset", {}, el("legend", {}, `Requirements from "${t.title}"`),
            ...t.requirements.map((r, i) => el("label", { class: "check-line" },
              el("input", { type: "checkbox", checked: true, "data-req": String(i) }), el("span", {}, r.text), el("span", { class: "small muted" }, r.checked_in_source ? " (ticked in the source)" : "")))) : "",
          t.requirements.length ? el("button", { class: "btn", type: "button", onclick: () => {
            const picked = [...taskOut.querySelectorAll("input[data-req]:checked")].map((c) => st.pending[Number(c.dataset.req)].text);
            st.manual = [...new Set([...st.manual, ...picked])].slice(0, 10);
            renderManual();
            toast(`${picked.length} requirement(s) added as manual statements`);
          } }, "Add selected requirements") : "");
      } catch (err) { taskOut.replaceChildren(); showError(err); }
      finally { btn.disabled = serverMode !== "live"; }
    },
  }, "Import checklist");

  // Submit: criteria_version is derived from the content, so a different criteria set can never reuse a review.
  const submit = el("button", { class: "btn primary", type: "submit" }, "Create review");
  const form = el("form", {
    class: "card", novalidate: true,
    onsubmit: async (e) => {
      e.preventDefault(); showError(null);
      if (!st.sha || !/^[0-9a-f]{40}$/.test(st.sha)) return showError({ message: "Find the commit first, or enter a full commit SHA under Advanced." });
      if (st.rows.length < 1) return showError({ message: "Add at least one automated check." });
      for (const [i, row] of st.rows.entries()) {
        if (row.title.trim().length < 3) return showError({ message: `Check ${i + 1}: describe it in at least 3 characters.` });
        if (row.type === "file_exists" || row.type === "file_contains") { if (!row.path.trim()) return showError({ message: `Check ${i + 1}: enter the file path, for example README.md.` }); }
        if (row.type === "file_contains" && !row.pattern) return showError({ message: `Check ${i + 1}: enter the text that must appear.` });
        if (row.type === "check_status_success" && !row.name.trim()) return showError({ message: `Check ${i + 1}: enter the CI check name exactly as GitHub shows it.` });
      }
      const criteria = { criteria_version: "", items: st.rows.map(itemFromRow), manual_criteria: st.manual };
      criteria.criteria_version = `user-${st.templateId}-${await shortHash(JSON.stringify({ items: criteria.items, manual: criteria.manual_criteria }))}-v1`;
      submit.disabled = true;
      try {
        const r = await api("POST", "/reviews", { repo: st.repo, commit_sha: st.sha, criteria });
        location.hash = `#/review/${r.id}`;
      } catch (err) { showError(err); }
      finally { submit.disabled = false; }
    },
  },
    el("h2", { id: "h-tpl" }, "1. Choose a review type"), typeGroup,
    el("h2", { class: "mt-18" }, "2. Repository and pinned commit"), repoRow, manualSha,
    el("h2", { class: "mt-18" }, "3. Automated checks"),
    el("p", { class: "hint" }, "These run against the pinned commit. Each one passes, fails or stays UNKNOWN when evidence is missing. No repository code runs."),
    rowsBox, el("div", { class: "actions" }, addBtn),
    el("h2", { class: "mt-18" }, "4. Statements a person must confirm"),
    el("p", { id: "manual-hint", class: "hint" }, "One statement per line. These are never automated: they are recorded as human-confirmed items for the reviewer's decision."),
    el("label", { for: "manual" }, "Statements to confirm, one per line"),
    manualBox,
    el("h2", { class: "mt-18" }, "5. Import from an Issue or Pull Request (optional)"),
    serverMode === "live"
      ? el("p", { class: "hint" }, "Reads the task's checklist items as requirements. Nothing is inferred and nothing is executed.")
      : el("p", { class: "hint" }, "Task import needs a LIVE server."),
    el("label", { for: "task-input" }, "Issue or Pull Request link"), taskIn,
    el("div", { class: "actions" }, importBtn), taskOut,
    error,
    el("div", { class: "actions" }, submit, el("a", { href: "#/" }, "Cancel")));

  applyTemplate(templates[0]);
  if (applyPreset) applyPreset();
  setView(el("div", { class: "page-head" }, el("div", {}, el("h1", {}, "New review"),
    el("p", { class: "muted" }, "Choose what you are checking, pin it to a commit, and define what must be true. Payment and AI analysis come later, and only for this review."))), form);
}

const STEPS = [["criteria", "Criteria"], ["evidence", "Evidence"], ["checkout", "Private payment"], ["ai", "AI review"], ["challenges", "Challenges"], ["decision", "Human decision"], ["pack", "Verify and share"]];

// One next step per review, derived from the stored status (no new state). Optional steps are labelled as optional.
// ZCASH-019B UAT-008/010: summary and next action are derived from the stored state. Never from hard-coded samples.
const STAGE_LABELS = {
  draft: "Draft: no evidence collected yet",
  evidence_collected: "Evidence collected: checks not run yet",
  checked: "Checks run: no human decision yet",
  awaiting_payment: "Optional private payment is open",
  payment_pending: "Optional private payment is waiting for confirmations",
  payment_needs_review: "A payment needs review",
  paid_ready_for_ai: "Optional payment confirmed: AI review is available",
  ai_review_done: "AI review done: no human decision yet",
  decided_accepted: "Human decision recorded: ACCEPTED",
  decided_needs_work: "Human decision recorded: NEEDS WORK",
  decided_rejected: "Human decision recorded: REJECTED",
};
const DECISION_LABELS = { accepted: "Accepted", needs_work: "Needs work", rejected: "Rejected" };

function criteriaState(crit) {
  const st = crit?.status;
  if (!st) return { label: "Unknown", note: "The criteria could not be read." };
  if (st.changed_since_confirmation) return { label: "Changed since confirmation", note: "Read the criteria again and confirm them." };
  if (st.confirmed) return { label: "Confirmed for this version", note: `Confirmed by ${st.confirmations[st.confirmations.length - 1].confirmed_by || "an unnamed reviewer"}. This records one reader, not an agreement between parties.` };
  return { label: "Not confirmed", note: "Confirming records that you read this version of the criteria." };
}

// The primary action follows the real records. Optional payment and AI steps are never presented as required.
function recommendedAction(s, crit) {
  const optional = "Private payment and AI review are optional. Neither is needed to record a human decision.";
  if (s.status?.startsWith("decided_") || s.decision) {
    return { title: "Sign and export the Evidence Pack", text: "The decision is recorded and is not replaced. Sign and download the pack under Evidence pack. Certificates are issued only for an ACCEPTED decision.", target: "#sec-pack" };
  }
  if (crit?.status?.changed_since_confirmation) return { title: "Read the changed criteria again", text: "The criteria changed after your last confirmation. Read them and confirm again before you rely on the result.", target: "#sec-criteria", alt: optional };
  if (!crit?.status?.confirmed) return { title: "Confirm the acceptance criteria", text: "Read the criteria for this review and confirm them as its scope. This only records that you read this version.", target: "#sec-criteria", alt: optional };
  if (!s.evidence_count) return { title: "Collect evidence", text: "Collect public evidence for the pinned commit. Nothing in the repository is executed.", target: "#sec-evidence", alt: optional };
  if (!s.checks.length) return { title: "Run the deterministic checks", text: "Each criterion ends as PASS, FAIL or UNKNOWN. UNKNOWN means the evidence did not decide the criterion.", target: "#sec-evidence", alt: optional };
  return { title: "Record a human decision", text: "Checks are not a verdict. A person decides whether the work is accepted, and can justify NEEDS WORK or REJECTED too.", target: "#sec-decision", alt: optional };
}

function reviewSummary(s, crit) {
  const counts = { PASS: 0, FAIL: 0, UNKNOWN: 0 };
  for (const c of s.checks) counts[c.outcome] = (counts[c.outcome] ?? 0) + 1;
  const total = s.checks.length;
  const cs = criteriaState(crit);
  const decisionValue = s.decision ? `${DECISION_LABELS[s.decision.outcome] ?? s.decision.outcome} (by ${s.decision.reviewer})` : "No human decision";
  const rec = recommendedAction(s, crit);
  const cell = (label, value, note) => el("div", { class: "sum-cell" },
    el("span", { class: "sum-label" }, label), el("strong", { class: "sum-value" }, value), note ? el("span", { class: "small muted" }, note) : "");
  const unavailable = [];
  if (s.decision) unavailable.push("Collecting evidence, running checks and recording a decision are closed for this review. Create a revision to re-check it.");
  else {
    if (!s.evidence_count) unavailable.push("Running checks and recording a decision need collected evidence.");
    else if (!s.checks.length) unavailable.push("Recording a decision needs the checks to be run first.");
  }
  if (!s.decision || s.decision.outcome !== "accepted") unavailable.push("Completion certificates are issued only for an ACCEPTED decision.");
  return el("section", { class: "card review-summary", "aria-labelledby": "summary-title", id: "sec-summary" },
    el("h2", { id: "summary-title" }, "Review summary"),
    el("p", { class: "small" }, "Repository ", el("strong", {}, s.repo), " · reviewed revision ", el("code", {}, s.commit_sha)),
    el("div", { class: "sum-grid" },
      cell("Automated checks", total ? `${total} run` : "Not run", total ? `${counts.PASS} PASS · ${counts.FAIL} FAIL · ${counts.UNKNOWN} UNKNOWN` : "Collect evidence, then run the checks"),
      cell("Evidence records", String(s.evidence_count), "Public records collected from the pinned commit"),
      cell("Criteria", cs.label, cs.note),
      cell("Human decision", decisionValue, "Only a person records this. Automated PASS results never count as acceptance."),
      cell("Current stage", STAGE_LABELS[s.status] ?? s.status, null)),
    el("div", { class: "notice next-step", role: "status" },
      el("strong", {}, "Recommended next action: "), rec.title, ". ", rec.text, " ", el("a", { href: rec.target }, "Go to this step"),
      rec.alt ? el("span", { class: "small muted block" }, " ", rec.alt) : ""),
    unavailable.length ? el("div", { class: "small muted" }, el("strong", {}, "Not available now: "), unavailable.join(" ")) : "",
    el("details", { class: "mt-12" }, el("summary", {}, "Technical details"),
      el("p", { class: "small" }, "Status code ", el("code", {}, s.status), " · criteria version ", el("code", {}, s.criteria_version), " · mode ", el("code", {}, s.mode), " · evidence records and checks are listed in their sections below.")));
}

async function reviewPage(id) {
  const [s, ev, fx] = await Promise.all([
    api("GET", `/reviews/${id}`),
    api("GET", `/reviews/${id}/evidence`),
    api("GET", `/reviews/${id}/findings`),
  ]);
  const cmp = s.base_review_id ? await api("GET", `/reviews/${id}/comparison`) : null;
  const crit = await api("GET", `/reviews/${id}/criteria`);
  const chal = await api("GET", `/reviews/${id}/challenges`);
  const critDiff = s.base_review_id ? await api("GET", `/reviews/${id}/criteria/diff`) : null;
  const seal = await api("GET", `/reviews/${id}/seal`);
  const title = s.base_review_id ? `${s.repo} · revision ${s.revision_no}` : s.repo;
  const head = el("div", { class: "page-head" },
    el("div", {},
      el("div", { class: "crumbs" }, el("a", { href: "#/" }, "Reviews"), " / ", s.base_review_id ? el("a", { href: `#/review/${s.base_review_id}` }, s.repo) : "", s.base_review_id ? ` / revision ${s.revision_no}` : s.repo),
      el("h1", {}, title),
      el("p", { class: "muted" }, "Pinned commit ", el("code", {}, s.commit_sha), " · criteria ", el("code", {}, s.criteria_version), " · created ", fmtTime(s.created_at))),
    el("div", { class: "actions actions-top" }, modeBadge(s.mode), statusBadge(s.status)));
  const steps = s.base_review_id ? [["compare", "Comparison"], ...STEPS] : [...STEPS, ["revisions", "Revisions"]];
  const nav = el("nav", { class: "steps", "aria-label": "Review steps" },
    el("ol", {}, steps.map(([k, label], i) => el("li", {}, el("a", { href: `#sec-${k}` }, el("span", { class: "step-num" }, `${i + 1}.`), label)))));
  // Step links target sec-<key>. Each key must exist on the page, or the link does nothing visible.
  const anchored = (key, node) => { if (node && node.nodeType === 1 && !node.id) node.id = `sec-${key}`; return node; };
  const main = el("div", {},
    reviewSummary(s, crit),
    // A revision shows its comparison first. An original review keeps revisions as the last step, after the work.
    s.base_review_id ? anchored("compare", comparisonSection(s, cmp, id)) : "",
    anchored("criteria", criteriaSection(s, id, crit, critDiff)),
    anchored("evidence", evidenceSection(s, ev.evidence, id)),
    anchored("checkout", checkoutSection(s, id)),
    anchored("ai", aiSection(s, fx, id)),
    anchored("challenges", challengesSection(s, id, crit, chal)),
    anchored("decision", decisionSection(s, id)),
    anchored("pack", packSection(s, id)),
    anchored("seal", sealSection(seal)),
    shareSection(s, id),
    s.base_review_id ? "" : anchored("revisions", revisionsSection(s, id)));
  setView(head, el("div", { class: "review-layout" }, nav, main));
}

// ZCASH-012D Track D: sealed criteria. Stored locally; a confirmation records one person, never a two-party agreement.
function criteriaSection(s, reviewId, crit, diff) {
  const snap = crit.snapshot, st = crit.status;
  const nodes = [el("div", { class: "notice" }, "These criteria are stored on this ZecEvidence server and are not anchored on Zcash. Confirming them records only that you read this version. It does not record anyone else's agreement.")];
  nodes.push(el("p", { class: "small" }, el("span", { class: "muted" }, "Commitment (SHA-256): "), el("code", { title: snap.commitment_sha256 }, snap.commitment_sha256.slice(0, 16) + "…")));
  nodes.push(el("h3", {}, "Automated checks (the tool runs these)"));
  nodes.push(el("ol", {}, snap.automated.map((a) => el("li", {}, el("strong", {}, a.title), el("br"), el("span", { class: "muted small" }, a.check)))));
  if (snap.manual_statements.length) {
    nodes.push(el("h3", {}, "Statements a person must confirm (the tool does not check these)"));
    nodes.push(el("ul", {}, snap.manual_statements.map((m) => el("li", {}, m.text))));
  }
  if (diff) {
    const d = diff.diff;
    const summary = d.identical ? "The criteria are identical to the original review." : `Compared with the original review: ${d.automated.added.length} added, ${d.automated.removed.length} removed, ${d.automated.changed.length} changed automated checks; ${d.manual_statements.added.length} added and ${d.manual_statements.removed.length} removed statements.`;
    nodes.push(el("p", { class: "small", role: "status" }, summary));
  }
  if (st.changed_since_confirmation) {
    nodes.push(el("div", { class: "error", role: "alert" }, "These criteria changed after the last confirmation. Read them again before you rely on the confirmation."));
  } else if (st.confirmed) {
    const last = st.confirmations[st.confirmations.length - 1];
    nodes.push(el("div", { class: "notice" }, `Confirmed for this version by ${last.confirmed_by} at ${fmtTime(last.confirmed_at)}.`));
  } else {
    const name = el("input", { type: "text", id: "criteria-name", maxlength: 80, autocomplete: "name", placeholder: "Your name or handle" });
    const ack = el("input", { type: "checkbox", id: "criteria-ack" });
    nodes.push(el("label", { for: "criteria-name" }, "Your name"), name);
    nodes.push(el("label", { class: "check-line", for: "criteria-ack" }, ack, " I have read these criteria, and I confirm them as the scope of this review."));
    nodes.push(el("button", {
      class: "btn", type: "button",
      onclick: async (e) => {
        const btn = e.currentTarget;
        if (!ack.checked) { toast("Tick the box to confirm that you have read the criteria.", true); return; }
        btn.disabled = true;
        try {
          await api("POST", `/reviews/${reviewId}/criteria/confirm`, { confirmed_by: name.value.trim(), commitment: snap.commitment_sha256 });
          toast("Criteria confirmed for this version");
          route({ refresh: true });
        } catch (err) { btn.disabled = false; toast(err.message, true); }
      },
    }, "Confirm these criteria"));
  }
  return section("criteria", "Criteria for this review", ...nodes);
}

// ZCASH-012D Track D: challenges never change evidence, checks or the decision. Reconsideration creates a linked revision.
function challengesSection(s, reviewId, crit, chal) {
  const titles = Object.fromEntries(crit.snapshot.automated.map((a) => [a.id, a.title]));
  const nodes = [el("p", { class: "muted" }, "Disagree with a criterion? Record the reason and any public references. A challenge does not change the evidence, the checks or the decision. Requesting reconsideration creates a new linked revision, and the original stays as it was.")];
  const all = [...chal.challenges, ...chal.linked_from];
  if (all.length === 0) nodes.push(el("p", { class: "muted" }, "No challenges have been recorded for this review."));
  for (const c of chal.challenges) {
    const items = [
      el("strong", {}, titles[c.criterion_id] ?? c.criterion_id), " ",
      el("span", { class: `badge ${c.status === "open" ? "warn" : "none"}` }, c.status.replace(/_/g, " ")),
      el("p", { class: "small" }, c.disagreement),
      el("p", { class: "small muted" }, `Raised by ${c.created_by} at ${fmtTime(c.created_at)}${c.decision_id_at_creation ? " under the decision on record" : ""}.`),
    ];
    if (c.references.length) items.push(el("ul", { class: "small" }, c.references.map((r) => el("li", {}, r.startsWith("https://") ? el("a", { href: r, target: "_blank", rel: "noopener noreferrer" }, r) : el("code", {}, r)))));
    if (c.revision_review_id) items.push(el("p", { class: "small" }, "Reconsideration: ", el("a", { href: `#/review/${c.revision_review_id}` }, "open the linked revision")));
    if (c.status === "open") {
      items.push(el("div", { class: "actions" },
        el("button", { class: "btn", type: "button", onclick: async (e) => {
          const btn = e.currentTarget; btn.disabled = true;
          try { const r = await api("POST", `/reviews/${reviewId}/challenges/${c.id}/reconsider`, {}); toast("Reconsideration requested; a linked revision was created"); location.hash = `#/review/${r.revision_id}`; }
          catch (err) { btn.disabled = false; toast(err.message, true); }
        } }, "Request reconsideration"),
        el("button", { class: "btn", type: "button", onclick: async (e) => {
          const btn = e.currentTarget; btn.disabled = true;
          try { await api("POST", `/reviews/${reviewId}/challenges/${c.id}/withdraw`, {}); toast("Challenge withdrawn"); route({ refresh: true }); }
          catch (err) { btn.disabled = false; toast(err.message, true); }
        } }, "Withdraw")));
    }
    nodes.push(el("article", { class: "challenge" }, ...items));
  }
  for (const l of chal.linked_from) {
    nodes.push(el("p", { class: "notice" }, `This revision was opened to reconsider a challenge on ${titles[l.criterion_id] ?? l.criterion_id} from the original review.`));
  }
  const sel = el("select", { id: "challenge-criterion" }, crit.snapshot.automated.map((a) => el("option", { value: a.id }, a.title)));
  const text = el("textarea", { id: "challenge-text", rows: 4, maxlength: 1000, "aria-describedby": "challenge-help" });
  const refs = el("textarea", { id: "challenge-refs", rows: 3, maxlength: 2000, "aria-describedby": "challenge-help" });
  const name = el("input", { type: "text", id: "challenge-name", maxlength: 80, autocomplete: "name", placeholder: "Your name or handle" });
  nodes.push(el("h3", {}, "Record a challenge"));
  nodes.push(el("label", { for: "challenge-criterion" }, "Criterion"), sel);
  nodes.push(el("label", { for: "challenge-text" }, "What do you disagree with, and why? (20 to 1000 characters)"), text);
  nodes.push(el("label", { for: "challenge-refs" }, "Public references, one per line (optional, up to 5): a https link or a repository path"), refs);
  nodes.push(el("p", { id: "challenge-help", class: "small muted" }, "Do not paste secrets, wallet data or private files. Such text is refused."));
  nodes.push(el("label", { for: "challenge-name" }, "Your name"), name);
  nodes.push(el("button", {
    class: "btn", type: "button",
    onclick: async (e) => {
      const btn = e.currentTarget; btn.disabled = true;
      const references = refs.value.split("\n").map((x) => x.trim()).filter(Boolean);
      try {
        await api("POST", `/reviews/${reviewId}/challenges`, { criterion_id: sel.value, disagreement: text.value.trim(), references, created_by: name.value.trim() });
        toast("Challenge recorded");
        route({ refresh: true });
      } catch (err) { btn.disabled = false; toast(err.message, true); }
    },
  }, "Record challenge"));
  return section("challenges", "Challenges", ...nodes);
}

function section(key, title, ...children) {
  return el("section", { class: "card", id: `sec-${key}`, "aria-labelledby": `h-${key}` }, el("h2", { id: `h-${key}` }, title), ...children);
}

// ZCASH-012 F03 / DEF-23: bounded, filterable evidence explorer. Records stay complete; rendering is bounded.
function evidenceExplorer(s, evidence) {
  const rank = { FAIL: 3, UNKNOWN: 2, PASS: 1 };
  const linked = new Map(); // evidence id -> worst outcome of a criterion that cites it
  for (const c of s.checks ?? []) for (const eid of c.evidence_ids ?? []) {
    const prev = linked.get(eid);
    if (!prev || (rank[c.outcome] ?? 0) > (rank[prev] ?? 0)) linked.set(eid, c.outcome);
  }
  const KIND_LABEL = { commit_meta: "Commit", file: "Files at the pinned commit", missing: "Files not found", check_status: "CI check runs" };
  const PAGE = 10;
  const state = { q: "", filter: "all", onlyId: null, shown: {} };
  const reset = () => { state.shown = {}; };
  const search = el("input", {
    type: "search", id: "ev-search", placeholder: "Search by path, name or ID", "aria-label": "Search evidence",
    oninput: (e) => { state.q = e.target.value.trim().toLowerCase(); state.onlyId = null; reset(); render(); },
  });
  const filter = el("select", {
    id: "ev-filter", "aria-label": "Filter by criterion outcome",
    onchange: (e) => { state.filter = e.target.value; state.onlyId = null; reset(); render(); },
  }, [["all", "All records"], ["FAIL", "Cited by a FAIL"], ["UNKNOWN", "Cited by an UNKNOWN"], ["PASS", "Cited by a PASS"], ["none", "Not cited by any criterion"]]
    .map(([v, l]) => el("option", { value: v }, l)));
  const clearFocus = el("button", { type: "button", class: "btn small-btn", onclick: () => { state.onlyId = null; reset(); render(); } }, "Show all records");
  const status = el("p", { class: "small muted", role: "status" });
  const body = el("div", { class: "explorer-body" });

  function matches(e) {
    if (state.onlyId) return e.id === state.onlyId;
    const outcome = linked.get(e.id) ?? "none";
    if (state.filter !== "all" && outcome !== state.filter) return false;
    if (state.q) {
      const hay = `${e.path ?? ""} ${e.kind} ${e.id} ${e.excerpt_preview ?? ""}`.toLowerCase();
      if (!hay.includes(state.q)) return false;
    }
    return true;
  }
  function render() {
    const list = evidence.filter(matches);
    status.textContent = `${list.length} of ${evidence.length} evidence records shown${state.onlyId ? " (focused on one record)" : ""}.`;
    clearFocus.hidden = !state.onlyId;
    const groups = new Map();
    for (const e of list) { if (!groups.has(e.kind)) groups.set(e.kind, []); groups.get(e.kind).push(e); }
    if (!list.length) { body.replaceChildren(el("p", { class: "muted" }, "No evidence matches this filter.")); return; }
    body.replaceChildren(...[...groups].map(([kind, items]) => {
      const limit = state.shown[kind] ?? PAGE;
      const more = items.length > limit
        ? el("button", { type: "button", class: "btn small-btn mt-8", onclick: () => { state.shown[kind] = limit + PAGE; render(); } }, `Show ${Math.min(PAGE, items.length - limit)} more`)
        : null;
      return el("details", { class: "evidence-group", open: items.length <= PAGE || state.onlyId ? true : null },
        el("summary", {}, `${KIND_LABEL[kind] ?? kind} (${items.length})`),
        ...items.slice(0, limit).map((e) => evidenceItem(e)),
        more);
    }));
  }
  function focus(eid) {
    state.onlyId = eid; state.q = ""; state.filter = "all"; search.value = ""; filter.value = "all"; reset(); render();
    document.getElementById(`ev-${eid}`)?.scrollIntoView({ block: "center" });
  }
  const node = el("div", { class: "explorer" },
    el("div", { class: "legend-grid" },
      el("p", { class: "small" }, el("strong", {}, "Observed evidence: "), "facts captured from GitHub at the pinned commit. Each record has an ID and a content hash."),
      el("p", { class: "small" }, el("strong", {}, "AI interpretation: "), "see AI review. It is not evidence."),
      el("p", { class: "small" }, el("strong", {}, "Human decision: "), "see Human decision.")),
    el("p", { class: "small" }, el("strong", {}, "Collection: "), collectionText(s.collection)),
    s.base_review_id ? el("p", { class: "hint" }, "This is a revision. Its evidence is the current re-check; the original review's evidence is preserved separately.") : null,
    s.revisions?.length ? el("p", { class: "hint" }, "This review has revisions. Records here belong to this review's commit and are not replaced by the revision.") : null,
    el("div", { class: "explorer-controls" }, search, filter, clearFocus),
    status, body);
  render();
  return { node, focus };
}

// 1. Evidence explorer ----------------------------------------------------
function evidenceSection(s, evidence, reviewId) {
  const isLive = s.mode === "live";
  const decided = !!s.decision;
  const explorer = evidence.length ? evidenceExplorer(s, evidence) : null; // a decided review is preserved: evidence and checks are not replaced in place
  const collect = el("button", {
    class: "btn primary", type: "button", disabled: decided,
    onclick: async (e) => {
      const btn = e.currentTarget; // captured before any await: currentTarget is null afterwards
      btn.disabled = true;
      try {
        const r = await api("POST", `/reviews/${reviewId}/evidence`);
        toast(`${r.evidence_count} evidence records stored (${r.source} source)`);
        await route({ refresh: true });
      } catch (err) { toast(err.message, true); btn.disabled = false; }
    },
  }, isLive ? "Collect from public GitHub (read-only)" : "Load FIXTURE evidence");
  const runChecks = el("button", {
    class: "btn", type: "button", disabled: s.evidence_count === 0 || decided,
    onclick: async () => { try { await api("POST", `/reviews/${reviewId}/checks`); toast("Deterministic checks completed"); await route({ refresh: true }); } catch (err) { toast(err.message, true); } },
  }, "Run checks");
  const nodes = [
    el("p", { class: "muted" }, isLive
      ? "Read-only public GitHub data at the pinned SHA. Missing or unobservable items are UNKNOWN, never PASS. No token is used and no repository code runs."
      : "Synthetic FIXTURE repository snapshot. Results are deterministic and labelled as fixture."),
    el("div", { class: "actions" }, collect, runChecks),
    ...(decided ? [el("p", { class: "hint" }, "This review has a human decision and is preserved. Its evidence and checks cannot be replaced; use Create revision to re-check the commit.")] : []),
  ];
  if (s.manual_criteria?.length) {
    nodes.push(el("div", { class: "manual-box", "aria-labelledby": "h-manual" },
      el("h3", { id: "h-manual", class: "mt-12" }, "Statements a person must confirm"),
      el("p", { class: "hint" }, "Not automated. These are recorded for the reviewer's decision and never count as a PASS."),
      el("ul", {}, s.manual_criteria.map((m) => el("li", {}, m)))));
  }
  if (s.checks.length) {
    const titles = Object.fromEntries((s.criteria ?? []).map((c) => [c.id, c.title]));
    const rows = s.checks.map((c) => el("tr", {},
      el("td", { "data-label": "Criterion" }, el("code", {}, c.criterion_id), el("div", { class: "small muted" }, titles[c.criterion_id] ?? "")),
      el("td", { "data-label": "Outcome" }, outcomeBadge(c.outcome)),
      el("td", { "data-label": "Reason" }, c.reason),
      el("td", { "data-label": "Evidence" }, el("span", { class: "chips" }, c.evidence_ids.length ? c.evidence_ids.map((eid) => el("button", { type: "button", class: "chip-btn", onclick: () => explorer?.focus(eid), "aria-label": `Show evidence ${shortId(eid)}` }, shortId(eid))) : el("span", { class: "muted" }, "none")))));
    nodes.push(el("div", { class: "scroll-x" }, el("table", {},
      el("thead", {}, el("tr", {}, ...["Criterion", "Outcome", "Reason", "Evidence"].map((h) => el("th", { scope: "col" }, h)))),
      el("tbody", {}, rows))));
    const counts = ["PASS", "FAIL", "UNKNOWN"].map((o) => `${s.checks.filter((c) => c.outcome === o).length} ${o}`).join(" · ");
    nodes.push(el("p", { class: "small muted mt-8" }, `Engine v${engineVersion} · ${counts}`));
  }
  if (evidence.length) {
    nodes.push(el("h3", { class: "mt-18" }, `Evidence records (${evidence.length})`));
    nodes.push(explorer.node);
  } else {
    nodes.push(el("p", { class: "muted mt-12" }, "No evidence collected yet."));
  }
  return section("evidence", "Evidence", ...nodes);
}

function evidenceItem(e) {
  const lines = e.line_start ? `lines ${e.line_start}–${e.line_end}` : null;
  const src = typeof e.source_url === "string" && e.source_url.startsWith("https://github.com/") ? e.source_url : null;
  return el("div", { class: "evidence-item", id: `ev-${e.id}` },
    el("div", { class: "row-inline" },
      badge(e.kind, "none"), badge(e.mode === "live" ? "LIVE" : "FIXTURE", e.mode === "live" ? "live" : "fixture"),
      e.path ? el("code", {}, e.path) : null, lines ? el("span", { class: "small muted" }, lines) : null,
      e.truncated ? badge("content not retrieved", "unknown") : null),
    el("dl", { class: "kv small mt-8" },
      el("dt", {}, "Evidence ID"), el("dd", {}, el("code", {}, e.id)),
      el("dt", {}, "Content SHA-256"), el("dd", {}, el("code", {}, e.content_sha256 ? e.content_sha256.slice(0, 32) + "…" : "—")),
      el("dt", {}, "Blob SHA"), el("dd", {}, el("code", {}, e.blob_sha ? shortId(e.blob_sha) : "—")),
      el("dt", {}, "Observed"), el("dd", {}, fmtTime(e.observed_at)),
      el("dt", {}, "Source"), el("dd", {}, src ? el("a", { href: src, target: "_blank", rel: "noopener noreferrer" }, "GitHub") : "—")),
    e.excerpt_preview ? el("details", { class: "mt-8" }, el("summary", {}, "Excerpt (repository content, shown as text)"), el("pre", {}, e.excerpt_preview)) : null);
}

// 2. Private checkout -----------------------------------------------------
function checkoutSection(s, reviewId) {
  const nodes = [];
  const inv = s.invoices[s.invoices.length - 1];
  if (s.base_review_id) {
    nodes.push(el("p", { class: "notice" }, "This revision inherits the payment of the original review. No invoice or payment is created for a revision."));
    if (inv) nodes.push(el("p", {}, "Original invoice ", el("code", {}, inv.id), " · ", invoiceBadge(inv.state), " · ", el("code", {}, `${inv.expected_zec} TAZ`)));
    return section("checkout", "Private payment", ...nodes);
  }
  if (!s.checks.length) {
    nodes.push(el("p", { class: "muted" }, "Run the deterministic checks first. An invoice is created only for a checked review."));
  }
  if (!inv) {
    const amount = el("input", { type: "text", id: "amount", value: "0.001", inputmode: "decimal" });
    nodes.push(el("label", { for: "amount" }, "Exact amount (TAZ, up to 8 decimals)"), amount,
      el("p", { class: "hint" }, "Each invoice gets its own unique shielded address. Amount must match exactly. A memo is optional and never used for matching."),
      el("div", { class: "actions" }, el("button", {
        class: "btn primary", type: "button", disabled: !s.checks.length,
        onclick: async () => {
          try { await api("POST", `/reviews/${reviewId}/invoices`, { expected_zec: amount.value.trim() }, idem()); toast("Invoice created"); await route({ refresh: true }); }
          catch (err) { toast(err.message, true); }
        },
      }, "Create invoice")));
    return section("checkout", "Private payment", ...nodes);
  }
  const label = INVOICE_LABEL[inv.state]?.[0] ?? inv.state;
  nodes.push(el("div", { class: "row-inline" }, invoiceBadge(inv.state), el("span", { class: "small muted" }, label)));
  nodes.push(el("dl", { class: "kv mt-12" },
    el("dt", {}, "Invoice"), el("dd", {}, el("code", {}, inv.id)),
    el("dt", {}, "Exact amount"), el("dd", {}, TAZ(inv.expected_zec), el("span", { class: "small muted" }, `  (${inv.expected_zat} zatoshi)`)),
    el("dt", {}, "Pool"), el("dd", {}, inv.pool === "ironwood" ? "Ironwood (required)" : inv.pool),
    el("dt", {}, "Expires"), el("dd", {}, fmtTime(inv.expires_at)),
    el("dt", {}, "Confirmations"), el("dd", {}, inv.state === "paid" ? `${inv.confirmations} (minimum 2)` : "—"),
    el("dt", {}, "Paid by TXID"), el("dd", {}, inv.paid_txid ? el("code", { class: "mono" }, inv.paid_txid) : "—")));
  nodes.push(el("h3", { class: "mt-14" }, "Receiving address"));
  nodes.push(el("div", { class: "copy-row" }, el("code", {}, inv.address), copyButton(inv.address, "Copy address")));
  nodes.push(el("h3", { class: "mt-10" }, "ZIP-321 payment request"));
  nodes.push(el("div", { class: "copy-row" }, el("code", {}, inv.zip321), copyButton(inv.zip321, "Copy URI")));
  nodes.push(el("p", { class: "hint" }, "Send exactly this amount from an external wallet. Overpayments, underpayments and other pools go to review. Payment is detected by a watch-only wallet, never by this app holding spending keys."));
  const result = el("div", { role: "status", "aria-live": "polite" }, flashNotice ? el("div", { class: "notice" }, flashNotice) : null);
  flashNotice = null;
  nodes.push(el("div", { class: "actions" }, el("button", {
    class: "btn primary", type: "button",
    onclick: async (e) => {
      const btn = e.currentTarget; // captured before any await: currentTarget is null afterwards
      btn.disabled = true;
      try {
        const r = await api("POST", `/invoices/${inv.id}/verify`);
        // Re-render from the server state at once; the notice is carried into the new checkout section.
        flashNotice = `Watch-only check (${r.mode.toUpperCase()}) at ${fmtTime(r.checked_at)}, tip ${r.tip}: invoice is ${r.invoice.state.replace(/_/g, " ")}.`;
        await route({ refresh: true });
      } catch (err) { result.replaceChildren(errorBox(err)); }
      finally { btn.disabled = false; }
    },
  }, "Verify payment (watch-only)")), result);
  nodes.push(el("p", { class: "small muted" }, "Verification status: the paid state is set only after a matching output reaches at least 2 confirmations on Ironwood."));
  if (s.mode === "fixture") {
    const pool = el("select", { id: "fx-pool" }, ["ironwood", "orchard", "sapling"].map((p) => el("option", { value: p }, p)));
    const zat = el("input", { type: "text", id: "fx-zat", value: String(inv.expected_zat), inputmode: "numeric" });
    nodes.push(el("div", { class: "card simulator" },
      el("h3", {}, "FIXTURE payment simulator"),
      el("p", { class: "small" }, "Adds a synthetic output on the local fixture chain. Only available on a FIXTURE server. Not a Zcash transaction."),
      el("div", { class: "grid-2" },
        el("div", {}, el("label", { for: "fx-zat" }, "Amount (zatoshi, integer)"), zat),
        el("div", {}, el("label", { for: "fx-pool" }, "Pool"), pool)),
      el("div", { class: "actions" },
        el("button", {
          class: "btn", type: "button",
          onclick: async () => {
            try { await api("POST", "/fixture/payments", { invoice_id: inv.id, zat: Number(zat.value), pool: pool.value }); toast("FIXTURE output added"); }
            catch (err) { toast(err.message, true); }
          },
        }, "Add FIXTURE output"),
        el("button", { class: "btn", type: "button", onclick: async () => { try { await api("POST", "/fixture/advance", { blocks: 1 }); toast("FIXTURE chain advanced by 1 block"); } catch (err) { toast(err.message, true); } } }, "Advance FIXTURE chain by 1 block"))));
  } else {
    nodes.push(el("p", { class: "notice" }, "LIVE: this server reads a configured watch-only wallet. It never sends funds and holds no spending key."));
  }
  return section("checkout", "Private payment", ...nodes);
}

// 3. AI review -----------------------------------------------------------
function aiSection(s, fx, reviewId) {
  if (s.base_review_id) {
    return section("ai", "AI review", el("p", { class: "notice interp" },
      "No new AI order is placed for a revision. The original findings are shown in the comparison, marked as historical and re-mapped to this revision's evidence, or stale."));
  }
  const nodes = [el("p", { class: "notice interp" },
    "Interpretation layer. Findings are model output, linked to evidence IDs and validated against a schema. They are not evidence, not a decision, and not a formal security audit.")];
  if (!s.paid_invoice_id) {
    nodes.push(el("p", { class: "muted" }, "AI review unlocks after the invoice is paid. The server enforces this (HTTP 402); the button is only a convenience."));
    nodes.push(el("div", { class: "actions" }, el("button", { class: "btn primary", type: "button", disabled: true }, "Run AI review")));
  } else {
    if (s.mode === "fixture") {
      const scenario = el("select", { id: "scenario" }, SCENARIOS.map((x) => el("option", { value: x }, x)));
      nodes.push(el("div", {}, el("label", { for: "scenario" }, "FIXTURE provider scenario"), scenario,
        el("p", { class: "hint" }, "Scenarios exercise validation, injection resistance, retries and failures. The FIXTURE provider bills nothing.")));
      nodes.push(el("div", { class: "actions" }, el("button", {
        class: "btn primary", type: "button",
        onclick: async (e) => {
          const btn = e.currentTarget; // captured before any await: currentTarget is null afterwards
          btn.disabled = true;
          try {
            const r = await api("POST", `/reviews/${reviewId}/ai-review`, { scenario: scenario.value }, idem());
            toast(r.reused ? "Existing AI result reused. No provider call was made." : `AI review: ${r.accepted} accepted, ${r.rejected.length} rejected`);
            await route({ refresh: true });
          } catch (err) { toast(err.message, true); btn.disabled = false; }
        },
      }, "Run AI review")));
    } else if (!liveAiEnabled) {
      nodes.push(el("p", { class: "notice" }, "Live AI is off. Start the server with --enable-live-ai to allow one capped paid Overpay order."));
    } else {
      const used = fx.calls.some((c) => c.provider === "overpay" && c.status !== "failed_retryable");
      nodes.push(el("p", { class: "notice" },
        "This runs ONE paid Overpay order (authorization cap USD 0.01 = 1 cent). A paid order is never retried automatically. If its outcome is unknown, use Reconcile: it only reads the existing order."));
      nodes.push(el("div", { class: "actions" }, el("button", {
        class: "btn primary", type: "button", disabled: used,
        onclick: async (e) => {
          const btn = e.currentTarget; // captured before any await
          if (!window.confirm("Run one paid Overpay AI order now?\n\nCap: USD 0.01 (1 cent). One order only. It will not be retried automatically.")) return;
          btn.disabled = true;
          try {
            const r = await api("POST", `/reviews/${reviewId}/ai-review`, {}, idem());
            toast(r.reused ? "Existing AI result reused. No new paid order." : `Live AI: ${r.accepted} accepted, ${r.rejected.length} rejected`);
            await route({ refresh: true });
          } catch (err) { toast(err.message, true); btn.disabled = false; }
        },
      }, used ? "Paid AI order already used" : "Run one paid AI order (max USD 0.01)")));
      if (used) nodes.push(el("p", { class: "hint" }, "This review already has a paid AI order. The findings shown above come from it. No further paid order is started from this page; a new paid order needs a new decision by the operator."));
    }
  }
  if (fx.findings.length) {
    nodes.push(el("h3", { class: "mt-16" }, `Findings (${fx.findings.length})`));
    for (const f of fx.findings) {
      nodes.push(el("div", { class: `finding ${f.severity}` },
        el("div", { class: "row-inline" }, badge(f.severity, f.severity === "blocker" ? "fail" : "none"), el("strong", {}, f.claim)),
        el("p", { class: "small mt-6" }, el("span", { class: "muted" }, "Limitation: "), f.limitation),
        f.remediation ? el("p", { class: "small mt-6" }, el("span", { class: "muted" }, "Remediation: "), f.remediation) : null,
        el("span", { class: "chips" }, "Cites ", f.evidence_ids.map((eid) => el("a", { href: `#ev-${eid}` }, shortId(eid))))));
    }
  } else {
    nodes.push(el("p", { class: "muted mt-14" }, "No validated findings yet."));
  }
  if (fx.calls.length) {
    nodes.push(el("h3", { class: "mt-16" }, "Provider calls"));
    nodes.push(el("div", { class: "scroll-x" }, el("table", {},
      el("thead", {}, el("tr", {}, ...["Call", "Status", "Attempt", "Provider · model", "Cap", "Observed cost"].map((h) => el("th", { scope: "col" }, h)))),
      el("tbody", {}, fx.calls.map((c) => el("tr", {},
        el("td", { "data-label": "Call" }, el("code", {}, shortId(c.id))),
        el("td", { "data-label": "Status" }, c.status),
        el("td", { "data-label": "Attempt" }, String(c.attempt)),
        el("td", { "data-label": "Provider" }, `${c.provider} · ${c.model_id}`),
        el("td", { "data-label": "Cap" }, `${c.max_authorization_cents} c`),
        el("td", { "data-label": "Observed cost" }, c.cost_cents_observed === null ? (c.mode === "fixture" ? "not billed (FIXTURE)" : "not reported") : `${c.cost_cents_observed} c`)))))));
    const unknown = fx.calls.filter((c) => c.status === "unknown_outcome" && c.provider_ref);
    for (const c of unknown) {
      nodes.push(el("p", { class: "notice" }, `Call ${shortId(c.id)} has an unknown outcome. Reconcile reads the existing order (GET only); it does not create a new one.`));
      nodes.push(el("div", { class: "actions" }, el("button", {
        class: "btn", type: "button",
        onclick: async (e) => {
          const btn = e.currentTarget;
          btn.disabled = true;
          try {
            const r = await api("POST", `/reviews/${reviewId}/ai-reconcile`, { call_id: c.id });
            toast(`Reconcile: ${r.status}`);
            await route({ refresh: true });
          } catch (err) { toast(err.message, true); btn.disabled = false; }
        },
      }, "Reconcile order")));
    }
  }
  return section("ai", "AI review", ...nodes);
}

// 4. Human decision ------------------------------------------------------
// Revisions (ZCASH-010-R1) -------------------------------------------------
function cmpTable(headers, rows) {
  return el("div", { class: "scroll-x" }, el("table", {},
    el("thead", {}, el("tr", {}, ...headers.map((h) => el("th", { scope: "col" }, h)))),
    el("tbody", {}, rows.map((cells) => el("tr", {}, ...cells.map((c, i) => el("td", { "data-label": headers[i] }, c)))))));
}
const outcomeText = (x) => (x ? `${x.outcome} (engine ${x.engine_version})` : "not run");
const collectionText = (c) => (c ? `${c.complete ? "complete" : "INCOMPLETE"} · ${c.pages_fetched} page(s) · ${c.runs_observed} of ${c.total_count ?? "?"} runs${c.reason ? ` · ${c.reason}` : ""}` : "not recorded (collected before completeness tracking; first page only)");

function revisionsSection(s, reviewId) {
  const revs = s.revisions ?? [];
  const nodes = [el("p", { class: "muted" }, "A revision re-collects this commit's public GitHub evidence with complete check-run pagination, under the current engine. It creates no invoice, no payment and no AI order, and it does not change this review, its evidence, its checks, its decision or its pack.")];
  if (revs.length) {
    nodes.push(el("ul", {}, revs.map((r) => el("li", {}, el("a", { href: `#/review/${r.id}` }, `Revision ${r.revision_no}`), " · ", statusBadge(r.status)))));
  }
  nodes.push(el("div", { class: "actions" }, el("button", {
    class: "btn", type: "button",
    onclick: async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const r = await api("POST", `/reviews/${reviewId}/revisions`);
        toast(`Revision ${r.revision_no} created`);
        location.hash = `#/review/${r.id}`;
      } catch (err) { btn.disabled = false; toast(err.message, true); }
    },
  }, "Create revision")));
  return section("revisions", "Revisions", ...nodes);
}

function comparisonSection(s, cmp, reviewId) {
  const nodes = [];
  nodes.push(el("p", { class: "notice" }, "Revision ", String(s.revision_no), " of the original review ",
    el("a", { href: `#/review/${s.base_review_id}` }, "(open)"),
    ". Payment is inherited from the original review. There is no decision on this revision yet: the original human decision applies only to the original review."));
  nodes.push(el("h3", {}, "Check-run collection completeness"));
  nodes.push(cmpTable(["Collection", "Completeness"], [
    ["Original review", collectionText(cmp.base.collection)],
    ["This revision", collectionText(cmp.revision.collection)],
  ]));
  nodes.push(el("h3", {}, "Criteria"));
  nodes.push(cmpTable(["Criterion", "Original (stored)", "Original re-evaluated now", "This revision", "Changed"],
    cmp.criteria.map((c) => [`${c.criterion_id} — ${c.title}`, outcomeText(c.base_stored), outcomeText(c.base_reevaluated), outcomeText(c.revision), c.changed ? "outcome changed" : c.basis_changed ? "basis only" : "no"])));
  const changed = cmp.criteria.filter((c) => c.changed);
  const basis = cmp.criteria.filter((c) => c.basis_changed);
  nodes.push(el("p", {}, changed.length ? `${changed.length} criterion outcome(s) changed: ${changed.map((c) => c.criterion_id).join(", ")}.` : "No criterion outcome changed against the stored original.",
    basis.length ? ` ${basis.length} kept the same outcome on a different basis: ${basis.map((c) => c.criterion_id).join(", ")}.` : ""));
  nodes.push(el("h3", {}, "Evidence inventory"));
  nodes.push(el("p", {}, `Unchanged: ${cmp.evidence.unchanged} · Added in revision: ${cmp.evidence.added.length} · Removed from original: ${cmp.evidence.removed.length} (original ${cmp.evidence.base_count}, revision ${cmp.evidence.revision_count})`));
  if (cmp.evidence.added.length) nodes.push(el("ul", {}, cmp.evidence.added.map((e) => el("li", {}, "+ ", e.description))));
  if (cmp.evidence.removed.length) nodes.push(el("ul", {}, cmp.evidence.removed.map((e) => el("li", {}, "− ", e.description))));
  nodes.push(el("h3", {}, "Historical AI findings"));
  nodes.push(el("p", { class: "notice interp" }, "These are model outputs from the original review, not new inferences. A finding is carried forward only when every evidence record it cites exists in this revision with the same content. Otherwise it is stale."));
  const rv = cmp.findings;
  if (!rv.length) {
    nodes.push(el("p", { class: "muted" }, "No revalidation recorded yet. Collect evidence, run checks, then revalidate."));
  } else {
    nodes.push(el("ul", { class: "findings" }, rv.map((f) => el("li", {},
      el("strong", {}, f.status === "carried_forward" ? "Carried forward" : "Stale"), " · ", f.severity, " · historical AI interpretation (call ", el("code", {}, f.inference_call_id.slice(0, 12)), ")",
      el("p", {}, f.claim),
      el("p", { class: "hint" }, f.reason)))));
  }
  nodes.push(el("div", { class: "actions" }, el("button", {
    class: "btn", type: "button",
    onclick: async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try { await api("POST", `/reviews/${reviewId}/revalidate-findings`); toast("Findings revalidated against this revision"); await route({ refresh: true }); }
      catch (err) { btn.disabled = false; toast(err.message, true); }
    },
  }, "Revalidate AI findings")));
  return section("compare", "Comparison with the original", ...nodes);
}

function decisionSection(s, reviewId) {
  const nodes = [];
  const failing = s.checks.filter((c) => c.outcome !== "PASS").length;
  if (s.decision) {
    nodes.push(el("div", { class: "notice" },
      `Latest decision: ${s.decision.outcome.replace("_", " ")} by ${s.decision.reviewer} at ${fmtTime(s.decision.created_at)}${s.decision.is_override ? " (override of non-PASS checks)" : ""}.`));
    if (s.decision.justification) nodes.push(el("p", { class: "small" }, el("span", { class: "muted" }, "Justification: "), s.decision.justification));
  }
  if (!s.checks.length) {
    nodes.push(el("p", { class: "muted" }, "Run the checks before recording a decision."));
  }
  const reviewer = el("input", { type: "text", id: "reviewer", maxlength: 80, placeholder: "Your name or handle", autocomplete: "name" });
  const justification = el("textarea", { id: "justification", maxlength: 2000, "aria-describedby": "just-hint", placeholder: "Explain the decision in your own words (at least 20 characters when overriding)." });
  // No outcome is preselected: a human must choose one. Automated PASS results never imply acceptance.
  const radios = ["accepted", "needs_work", "rejected"].map((v) => el("label", {}, el("input", { type: "radio", name: "outcome", value: v }), " ", v.replace("_", " ")));
  const hint = el("p", { id: "just-hint", class: "hint" }, failing
    ? `${failing} check(s) are not PASS. Accepting requires a justification of at least 20 characters.`
    : "All checks are PASS. A justification is optional.");
  const error = el("div", { role: "alert" });
  if (s.decision) {
    nodes.push(el("p", { class: "hint" }, "A decision is on record and is not replaced. To reconsider with new evidence, create a revision: the original decision stays as it is."));
    return section("decision", "Human decision", ...nodes);
  }
  nodes.push(el("label", { for: "reviewer" }, "Reviewer"), reviewer);
  nodes.push(el("label", {}, "Outcome"), el("div", { class: "radio-row" }, radios));
  nodes.push(el("label", { for: "justification" }, "Justification"), justification, hint, error);
  nodes.push(el("div", { class: "actions" }, el("button", {
    class: "btn primary", type: "button", disabled: !s.checks.length,
    onclick: async (e) => {
      const btn = e.currentTarget; // captured before any await: currentTarget is null afterwards
      error.replaceChildren();
      const outcome = document.querySelector("input[name=outcome]:checked")?.value;
      if (!outcome) { error.append(errorBox({ message: "Choose an outcome first: accepted, needs work or rejected." })); return; }
      btn.disabled = true;
      try {
        await api("POST", `/reviews/${reviewId}/decision`, { outcome, reviewer: reviewer.value.trim(), justification: justification.value.trim() || null });
        toast("Decision recorded");
        await route({ refresh: true });
      } catch (err) { error.append(errorBox(err)); btn.disabled = false; }
    },
  }, "Record decision")));
  return section("decision", "Human decision", ...nodes);
}

// 5. Evidence pack -------------------------------------------------------
function packSection(s, reviewId) {
  const nodes = [el("p", { class: "muted" }, "The pack contains evidence, engine results, AI findings and the human decision as separate sections. It is signed with Ed25519 and can be verified offline with the public key.")];
  // ZCASH-022: state the audience before the download is offered.
  nodes.push(el("div", { class: "notice interp", id: "pack-audience", role: "note" },
    el("p", {}, el("strong", {}, "Internal Evidence Pack — contains operational metadata. Use selective disclosure for external sharing."))),
    el("p", { class: "small muted" }, "Audience: the owner of this review. It can include payment addresses, transaction identifiers, amounts, block heights, AI provider and model names, and inference costs. Do not send it to reviewers or the public; create a selective disclosure, a completion certificate or a Merkle proof for that."));
  nodes.push(el("div", { class: "actions" },
    el("button", {
      class: "btn primary", type: "button", disabled: !s.decision,
      onclick: async (e) => {
      const btn = e.currentTarget; // captured before any await: currentTarget is null afterwards
        btn.disabled = true;
        try { const r = await api("POST", `/reviews/${reviewId}/pack`, undefined, idem()); toast(`Pack signed (body ${shortId(r.body_sha256)}…)`); await route({ refresh: true }); }
        catch (err) { toast(err.message, true); btn.disabled = false; }
      },
    }, "Sign evidence pack"),
    // ZCASH-022: the pack download needs a human decision on this review (or revision). Disabled with the reason, never a failing link.
    s.decision
      ? el("a", { class: "btn", href: `${API}/reviews/${reviewId}/pack`, download: "" }, "Download pack (JSON)")
      : el("span", { class: "btn", "aria-disabled": "true", id: "pack-download-disabled" }, "Download pack (JSON)"),
    s.decision
      ? el("a", { class: "btn", href: `${API}/reviews/${reviewId}/report`, target: "_blank", rel: "noopener" }, "Open report (Markdown)")
      : el("span", { class: "btn", "aria-disabled": "true" }, "Open report (Markdown)")));
  if (!s.decision) nodes.push(el("p", { class: "hint" }, "A human decision is required before a pack can be signed or downloaded. This review or revision has none yet; record one in the Human decision section first."));

  const file = el("input", { type: "file", id: "pack-file", accept: "application/json,.json" });
  const allowFixture = el("input", { type: "checkbox", id: "allow-fixture" });
  const out = el("div", { role: "status", "aria-live": "polite" });
  nodes.push(el("h3", { class: "mt-20" }, "Verify a pack"));
  nodes.push(el("p", { class: "small muted" }, "Verification is performed by the server with the pinned public key. Fixture packs are refused unless you explicitly allow them."));
  nodes.push(el("label", { for: "pack-file" }, "Pack file"), file);
  nodes.push(el("label", { class: "checkbox", for: "allow-fixture" }, allowFixture, "Allow FIXTURE pack (not live evidence)"));
  nodes.push(el("div", { class: "actions" }, el("button", {
    class: "btn", type: "button",
    onclick: async () => {
      out.replaceChildren();
      const f = file.files?.[0];
      if (!f) { out.append(errorBox({ message: "Choose a pack file first." })); return; }
      try {
        const pack = JSON.parse(await f.text());
        const r = await api("POST", "/packs/verify", { pack, allow_fixture: allowFixture.checked });
        out.append(el("div", { class: r.ok ? "notice" : "error", role: "status" },
          r.ok ? `Verified: ${r.banner}. All integrity checks passed.` : `Not verified. Failed: ${r.failed.join(", ")}.`),
        el("ul", { class: "small" }, r.checks.map((c) => el("li", {}, `${c.ok ? "passed" : "FAILED"}: ${c.name}`))));
      } catch (err) { out.append(errorBox(err instanceof SyntaxError ? { message: "File is not valid JSON." } : err)); }
    },
  }, "Verify pack"), out));
  return section("pack", "Evidence pack", ...nodes);
}

// ---- boot -----------------------------------------------------------------
window.addEventListener("hashchange", route);
loadHealth().then(route);

// ZCASH-015C: Evidence Seal. Every line states what was checked locally, what a person observed, and what was not checked.
// A wallet observation is never shown as independent verification, and no status here is a blockchain claim beyond the observation.
// ZCASH-019B UAT-007: a fixture review has no seal, and the historical LIVE receipt is never attached to it.
function sealEmptyState(seal) {
  return el("section", { class: "card", "aria-labelledby": "seal-title", id: "sec-seal" },
    el("h2", { id: "seal-title" }, "Evidence Seal"),
    el("p", {}, "This review has no Evidence Seal. A seal is a Zcash Testnet transaction whose memo commits to one signed evidence pack. Nothing was sealed for this review, so no blockchain confirmation is shown here."),
    seal?.note ? el("p", { class: "small muted" }, `Server note: ${seal.note}.`) : "",
    el("p", { class: "small" }, "The one historical Testnet seal observed by the project operator belongs to a separate live review and is not attached to this one. You can inspect it, with its limits, here:"),
    el("div", { class: "actions" }, el("a", { class: "btn", href: "#/seal-demo" }, "Evidence Seal demonstration and limits")));
}

// Sanitized: no TXID, block height, sender name, wallet address, memo prefix or fee. Synthetic examples are named as such.
function sealDemoPage() {
  const rows = [
    ["Was a Testnet transaction observed?", "Yes. A shielded Zcash Testnet transaction on the Ironwood pool was observed by the project operator in a block explorer and in the recipient wallet. The wallet showed it as Completed.", "Manual observation (historical LIVE record)"],
    ["Does the memo match the commitment?", "Yes. The full memo shown in the recipient wallet was compared by eye with the prepared commitment and matched exactly.", "manual-wallet-display. Not a decryption by this product or by any independent tool."],
    ["Is the commitment bound to the signed pack?", "Yes. The commitment was recomputed from the signed revision-2 evidence pack and its opening, and matched.", "Recomputed locally by the operator's tooling. The opening stays private."],
    ["Is the receipt authentic?", "UNVERIFIED. The receipt is unsigned. Anyone who edits it can recompute its digest, so internal consistency does not prove authenticity.", "Explicit limitation. Signing is not implemented."],
    ["Was the chain checked independently?", "Not performed. This product does not decrypt or check the shielded transaction contents itself.", "Independent on-chain verification is not implemented."],
    ["Who controls the seal wallet?", "UNKNOWN. Independence of its seed family is not confirmed.", "Operator to confirm, if required."],
    ["What status is the seal?", "CONFIRMED. It is not VERIFIED and not OPERATOR_VERIFIED.", "Status rules in the Evidence Seal receipt."],
  ];
  setView(el("div", { class: "page-head" }, el("div", {},
      el("div", { class: "crumbs" }, el("a", { href: "#/" }, "Reviews"), " / Evidence Seal demonstration"),
      el("h1", {}, "Evidence Seal demonstration"),
      el("p", { class: "muted" }, "What one real Testnet seal showed, what it did not show, and how you can check the offline part yourself."))),
    el("div", { class: "card" }, el("h2", {}, "The historical observation"),
      el("p", {}, "This is a real record from a live Testnet workflow. It is a historical observation, not a transaction made for this page, and no payment is needed to read it."),
      el("div", { class: "scroll-x", role: "region", "aria-label": "Evidence Seal statements, scrolls horizontally on narrow screens", tabindex: "0" },
        el("table", {}, el("thead", {}, el("tr", {}, ...["Question", "Answer", "Basis and limit"].map((h) => el("th", { scope: "col" }, h)))),
          el("tbody", {}, rows.map(([q, a, b]) => el("tr", {}, el("td", { "data-label": "Question" }, q), el("td", { "data-label": "Answer" }, a), el("td", { "data-label": "Basis and limit" }, b))))))),
    el("div", { class: "card" }, el("h2", {}, "Check the offline part yourself (synthetic example)"),
      el("p", { class: "hint" }, "These files are synthetic fixtures in the project's docs/examples folder. They are not the historical transaction."),
      el("ol", {},
        el("li", {}, "Open the standalone verifier from the Verification center, or from the project file docs/verifier/zecevidence-verifier.html."),
        el("li", {}, "Choose seal-receipt-fixture.json as the document, fixture-pack.json as the original evidence pack and seal-opening-fixture.json as the opening. Leave the key empty: a receipt needs no trusted key. Expected: integrity, binding, commitment and memo pass. Authenticity is shown as UNVERIFIED and the on-chain check is not performed."),
        el("li", {}, "Choose tampered-seal-receipt.json with the same companions. Expected: the memo check fails, and the verdict says so.")),
      el("div", { class: "actions" }, el("a", { class: "btn", href: "#/verify" }, "Verification center"), el("a", { class: "btn", href: "#/privacy" }, "Privacy and limits"), el("a", { class: "btn", href: "#/" }, "Back to reviews"))));
}

function sealSection(seal) {
  const nodes = [el("h2", {}, "Evidence Seal")];
  if (!seal || !seal.seal) return sealEmptyState(seal);
  const r = seal.seal;
  const checks = Object.fromEntries((seal.evidence?.checks ?? []).map((c) => [c.name, c]));
  const label = (c, yes, no, none) => !c ? none : c.ok === null ? none : c.ok ? yes : no;
  const short = (v) => (typeof v === "string" && v.length > 20 ? `${v.slice(0, 10)}…${v.slice(-6)}` : v ?? "");
  const tx = r.transaction;
  const memoLine = label(checks.memo_match, "Matches the expected commitment memo in the recipient wallet (visual comparison by the Founder)",
    "Does not match, or was not recorded", "Not recorded");
  const rows = [
    ["Receipt integrity", label(checks.receipt_integrity, "Verified locally: the digest matches the contents (internal consistency only)", "Failed: the receipt was changed", "Not checked")],
    ["Authenticity", "UNVERIFIED: the receipt is unsigned. Anyone who edits it can recompute the digest, so a matching digest does not prove who wrote it."],
    ["Evidence pack binding", label(checks.pack_binding, "Verified locally: the receipt names a signed pack of this review", "Failed: the receipt names another pack", "Not checked")],
    ["Commitment", `${short(r.commitment_sha256)} · ${label(checks.commitment_recomputation, "recomputed locally from the opening", "recomputation failed", "not recomputed here: no opening configured on this server")}`],
    ["Testnet transaction", tx ? `${short(tx.txid)} · testnet · block ${tx.block_height ?? "not recorded"} · Founder-observed confirmation` : "No transaction recorded"],
    ["Confirmations", tx?.confirmations != null ? `${tx.confirmations} at the explorer observation. The wallet later showed "4 of 6"; no exact final count is recorded.` : "Not recorded"],
    ["Shielded memo", memoLine],
    ["Wallet status", r.wallet_status ? `${r.wallet_status} (wallet label, not a confirmation count)` : "Not recorded"],
    ["Verification method", r.verification?.method ?? "none"],
    ["Independent on-chain verification", "Not performed"],
    ["Receipt status", r.status],
  ];
  nodes.push(el("dl", { class: "kv" }, rows.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, String(v))])));
  const obs = r.observations?.sender;
  if (obs && obs.matches_plan === false) {
    nodes.push(el("div", { class: "notice" }, "The sender shown by the wallet differs from the planned sender. The sender is not part of the commitment, and it is not verified."));
  }
  nodes.push(el("p", { class: "muted" }, "Status meanings: CONFIRMED means a transaction and a matching memo were observed, with a person's confirmation. VERIFIED would need an independent cryptographic check, which this product does not perform. OPERATOR_VERIFIED would need a tool decryption, which has not been done."));
  nodes.push(el("h3", {}, "Trust assumptions"));
  nodes.push(el("ul", {}, (r.trust_assumptions ?? []).map((t) => el("li", {}, t))));
  nodes.push(el("h3", {}, "Limits of this check"));
  nodes.push(el("ul", {}, (seal.evidence?.cannot_check_offline ?? []).map((t) => el("li", {}, t))));
  if (seal.bound_to_this_review === false) nodes.push(el("p", { class: "notice" }, seal.note || "The receipt does not name a pack of this review."));
  return el("section", { class: "card" }, ...nodes);
}

