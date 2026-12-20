// Criteria are declarative only. No code from criteria or from repositories is executed.
import { ZecError } from "../errors/zecError.js";

export const CHECK_TYPES = Object.freeze(["file_exists", "file_contains", "commit_pinned", "check_status_success"]);

export function validateCriteria(doc) {
  if (!doc || typeof doc !== "object") throw new ZecError("invalid_criteria", "criteria must be an object");
  if (typeof doc.criteria_version !== "string" || !/^[\w.-]{1,64}$/.test(doc.criteria_version)) {
    throw new ZecError("invalid_criteria", "criteria_version missing or malformed");
  }
  if (!Array.isArray(doc.items) || doc.items.length < 1 || doc.items.length > 10) {
    throw new ZecError("invalid_criteria", "items must contain 1..10 criteria");
  }
  const ids = new Set();
  for (const item of doc.items) {
    if (!/^[\w-]{1,64}$/.test(item.id ?? "")) throw new ZecError("invalid_criteria", "criterion id malformed");
    if (ids.has(item.id)) throw new ZecError("invalid_criteria", `duplicate criterion id ${item.id}`);
    ids.add(item.id);
    if (typeof item.title !== "string" || item.title.length < 3 || item.title.length > 200) {
      throw new ZecError("invalid_criteria", `title malformed for ${item.id}`);
    }
    const c = item.check;
    if (!c || !CHECK_TYPES.includes(c.type)) throw new ZecError("invalid_criteria", `check type not allowed for ${item.id}`);
    if (c.type === "file_exists" || c.type === "file_contains") {
      validatePath(c.path, item.id);
    }
    if (c.type === "file_contains") {
      if (typeof c.pattern !== "string" || c.pattern.length < 1 || c.pattern.length > 200) {
        throw new ZecError("invalid_criteria", `pattern malformed for ${item.id}`);
      }
    }
    if (c.type === "check_status_success") {
      if (typeof c.name !== "string" || c.name.length < 1 || c.name.length > 100) {
        throw new ZecError("invalid_criteria", `check name malformed for ${item.id}`);
      }
    }
  }
  // Manual criteria are human-verified statements. They are never evaluated by the engine and never produce PASS.
  if (doc.manual_criteria !== undefined) {
    if (!Array.isArray(doc.manual_criteria) || doc.manual_criteria.length > 10) {
      throw new ZecError("invalid_criteria", "manual_criteria must be an array of at most 10 statements");
    }
    for (const m of doc.manual_criteria) {
      if (typeof m !== "string" || m.length < 3 || m.length > 200) throw new ZecError("invalid_criteria", "manual criterion must be 3..200 characters");
    }
  }
  return doc;
}

export function validatePath(p, id = "?") {
  if (typeof p !== "string" || p.length < 1 || p.length > 200) throw new ZecError("invalid_criteria", `path malformed for ${id}`);
  if (p.startsWith("/") || p.includes("..") || p.includes("\\") || /[\u0000-\u001f]/.test(p)) {
    throw new ZecError("invalid_criteria", `path must be relative and inside the repository: ${id}`);
  }
}
