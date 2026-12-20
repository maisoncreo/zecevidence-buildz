// FIXTURE address provider. Addresses are clearly synthetic ("fixture-addr-…") and must never be paid to.
// Random suffixes keep addresses unique across process restarts (the database UNIQUE constraint is the guard).
import { randomBytes } from "node:crypto";

export class FixtureAddressProvider {
  constructor(prefix = "fixture-addr") {
    this.prefix = prefix;
  }
  allocate() {
    return `${this.prefix}-${randomBytes(8).toString("hex")}`;
  }
}
