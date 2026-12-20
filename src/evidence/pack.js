// Signed evidence pack: canonical JSON, SHA-256 over the body, Ed25519 over that hash.
// The verifier is offline: it needs only the pack and a pinned public key.
import { createHash, sign, verify, createPublicKey } from "node:crypto";
import { ZecError } from "../errors/zecError.js";
import { secretFindings, metadataFindings, packClassification } from "./classification.js";

export const PACK_FORMAT = "zecevidence-pack";
export const PACK_FORMAT_VERSION = 1;

export function canonicalize(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(",")}}`;
}

const sha256hex = (s) => createHash("sha256").update(s).digest("hex");

/** Sign a body. The body must not contain a signature field. */
export function signPack(body, { privateKey, keyId }) {
  if ("signature" in body) throw new ZecError("invalid_pack", "body must not include a signature");
  const bodyHash = sha256hex(canonicalize(body));
  const sig = sign(null, Buffer.from(bodyHash, "utf8"), privateKey).toString("base64");
  return { ...body, signature: { alg: "Ed25519", key_id: keyId, body_sha256: bodyHash, sig } };
}

/**
 * Verify offline. Returns { ok, checks: [{name, ok, detail}] }.
 * Fixture packs are refused unless allowFixture is explicitly true.
 */
export function verifyPack(pack, { publicKey, allowFixture = false }) {
  const checks = [];
  const add = (name, ok, detail = "") => checks.push({ name, ok, detail });
  const { signature, ...body } = pack ?? {};
  add("format", pack?.format === PACK_FORMAT && pack?.format_version === PACK_FORMAT_VERSION, "format and version");
  add("signature_present", !!signature && signature.alg === "Ed25519", "Ed25519 signature block");
  const bodyHash = sha256hex(canonicalize(body));
  add("body_hash", signature?.body_sha256 === bodyHash, "SHA-256 of canonical body");
  let sigOk = false;
  try {
    sigOk = !!signature && verify(null, Buffer.from(bodyHash, "utf8"), createPublicKey(publicKey), Buffer.from(signature.sig, "base64"));
  } catch {
    sigOk = false;
  }
  add("signature", sigOk, "Ed25519 over body hash with pinned key");
  const isFixture = pack?.mode === "fixture";
  add("mode_allowed", !isFixture || allowFixture, isFixture ? "fixture pack" : "live pack");
  const evIds = new Set((pack?.evidence ?? []).map((e) => e.id));
  const refsOk = [...(pack?.checks ?? []), ...(pack?.findings ?? []), ...(pack?.historical_findings ?? [])].every((x) => (x.evidence_ids ?? []).every((id) => evIds.has(id)));
  add("evidence_references", refsOk, "every cited evidence ID exists in the pack");
  // ZCASH-022: secret material (A) fails the pack. Confidential metadata (B) is allowed in the internal pack and is
  // reported as classification, never as a pass for external sharing.
  const text = canonicalize(body);
  const secrets = secretFindings(body, text);
  add("no_secret_material", secrets.keys.length === 0 && !secrets.pattern, "no key material (seed, viewing or spending key, signing key, API credential) in pack");
  const metadata = metadataFindings(body);
  const classification = packClassification(metadata);
  // Informational rows (status INFO): they never fail the pack, and they are never presented as a pass for sharing.
  checks.push(
    { name: "confidential_metadata", ok: true, status: "INFO", detail: metadata.length ? `operational metadata is present (${metadata.join(", ")}); permitted only in the internal pack` : "no operational metadata is present" },
    { name: "artifact_policy", ok: true, status: "INFO", detail: "internal owner-controlled evidence pack, not a disclosure artifact" },
    { name: "external_sharing", ok: true, status: "INFO", detail: classification.external_sharing },
  );
  const failed = checks.filter((c) => !c.ok).map((c) => c.name);
  return { ok: failed.length === 0, checks, failed, classification };
}

/** Readable report built from the same pack object. Three layers are kept apart. */
export function renderReport(pack) {
  const banner = pack.mode === "fixture" ? "> FIXTURE — не живое свидетельство. Данные детерминированы и не получены из сети." : "> LIVE — свидетельства получены из сети в указанное время.";
  const lines = [];
  lines.push(`# ZecEvidence — отчёт ${pack.review.repo} @ ${pack.review.commit_sha.slice(0, 12)}`, "", banner, "");
  lines.push("## 1. Свидетельства (факты)", "");
  for (const e of pack.evidence) lines.push(`- \`${e.id}\` ${e.kind}${e.path ? ` ${e.path}` : ""}${e.content_sha256 ? ` sha256=${e.content_sha256.slice(0, 16)}` : ""}`);
  lines.push("", "## 2. Проверки движка (детерминированные)", "");
  for (const c of pack.checks) lines.push(`- **${c.outcome}** ${c.criterion_id}: ${c.reason} (${c.evidence_ids.join(", ") || "нет свидетельств"})`);
  lines.push("", "## 3. Интерпретация AI (не свидетельство)", "");
  if (pack.findings.length === 0) lines.push("- находок нет");
  for (const f of pack.findings) lines.push(`- [${f.severity}] ${f.claim} — ссылки: ${f.evidence_ids.join(", ")}. Ограничение: ${f.limitation}`);
  if (pack.historical_findings?.length) {
    lines.push("", "## 3a. Исторические находки оригинального обзора (не новый вывод AI)", "");
    for (const f of pack.historical_findings) lines.push(`- ${f.status === "carried_forward" ? "СОХРАНЕНА" : "УСТАРЕЛА"} [${f.severity}] ${f.claim} — исходный вызов ${f.original_inference_call_id}; ссылки на записи ревизии: ${f.evidence_ids.join(", ") || "нет"}. ${f.reason}`);
  }
  lines.push("", "## 4. Решение человека", "");
  lines.push(pack.decision ? `- ${pack.decision.outcome}${pack.decision.is_override ? " (override)" : ""} — ${pack.decision.reviewer}${pack.decision.justification ? `: ${pack.decision.justification}` : ""}` : "- решения нет");
  lines.push("", "## 5. Платёж", "");
  lines.push(pack.payment ? `- инвойс ${pack.payment.invoice_id}, состояние ${pack.payment.state}, ${pack.payment.zat} зат, пул ${pack.payment.pool}, подтверждения ${pack.payment.confirmations}` : "- платежа нет");
  lines.push("", "## 6. Ограничения", "", "- AI-интерпретация не является формальным аудитом безопасности.", "- Поведение кода не выполнялось.", "- Проверки ограничены публичными файлами и наблюдаемыми статусами коммита.");
  return lines.join("\n") + "\n";
}
