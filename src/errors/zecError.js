// Stable, machine-readable error codes (see API_CONTRACT.md section 5).
export class ZecError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = "ZecError";
    this.code = code;
  }
}
