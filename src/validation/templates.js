// Review templates (ZCASH-012 F01). Each template is an ordinary criteria document: the same declarative
// check types as every review, plus manual statements that a person must confirm. Editing a template in the UI
// produces a new criteria document; the template itself is never executed.
import { validateCriteria } from "./criteria.js";

const T = (id, name, purpose, criteria) => Object.freeze({
  id, name, purpose,
  criteria: validateCriteria({ criteria_version: `template-${id}-v1`, items: criteria.items, manual_criteria: criteria.manual_criteria ?? [] }),
});

export const TEMPLATES = Object.freeze([
  T("bounty", "Bounty review", "A bounty owner checks that a submitted fix is complete and built at a known commit.", {
    items: [
      { id: "B1-readme", title: "README exists at the pinned commit", check: { type: "file_exists", path: "README.md" } },
      { id: "B2-install", title: "README explains how to install or run the project", check: { type: "file_contains", path: "README.md", pattern: "install" } },
      { id: "B3-ci", title: "CI check named 'test' concluded success (edit the name to match your CI job)", check: { type: "check_status_success", name: "test" } },
      { id: "B4-pinned", title: "Evidence was collected for the pinned commit", check: { type: "commit_pinned" } },
    ],
    manual_criteria: [
      "The bounty's stated requirements are met (compare with the bounty text)",
      "The fix behaves as described when run (not verified automatically)",
    ],
  }),
  T("grant-milestone", "Grant milestone review", "A grant administrator checks a milestone's deliverables against the agreed scope.", {
    items: [
      { id: "G1-readme", title: "README exists at the pinned commit", check: { type: "file_exists", path: "README.md" } },
      { id: "G2-changelog", title: "CHANGELOG exists at the pinned commit", check: { type: "file_exists", path: "CHANGELOG.md" } },
      { id: "G3-ci", title: "CI check named 'test' concluded success (edit the name to match your CI job)", check: { type: "check_status_success", name: "test" } },
      { id: "G4-pinned", title: "Evidence was collected for the pinned commit", check: { type: "commit_pinned" } },
    ],
    manual_criteria: [
      "Every deliverable listed in the milestone agreement is present",
      "The milestone report matches what was delivered",
    ],
  }),
  T("zcash-integration", "Zcash integration review", "A reviewer checks a project's Zcash integration for scope and test-network use.", {
    items: [
      { id: "Z1-readme-zcash", title: "README mentions Zcash", check: { type: "file_contains", path: "README.md", pattern: "Zcash" } },
      { id: "Z2-license", title: "LICENSE file exists at the pinned commit", check: { type: "file_exists", path: "LICENSE" } },
      { id: "Z3-ci", title: "CI check named 'test' concluded success (edit the name to match your CI job)", check: { type: "check_status_success", name: "test" } },
      { id: "Z4-pinned", title: "Evidence was collected for the pinned commit", check: { type: "commit_pinned" } },
    ],
    manual_criteria: [
      "Wallet or node interaction is tested on Testnet only (not Mainnet)",
      "No private keys, seeds or viewing keys appear in the repository (confirm by review)",
    ],
  }),
  T("custom", "Custom review", "Start from one example criterion and write your own.", {
    items: [
      { id: "C1-readme", title: "README exists at the pinned commit (example: replace with your own criterion)", check: { type: "file_exists", path: "README.md" } },
    ],
    manual_criteria: [],
  }),
]);

export function templateById(id) {
  return TEMPLATES.find((t) => t.id === id) ?? null;
}
