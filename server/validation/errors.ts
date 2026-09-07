export type ValidationErrorCode =
  | "invalid_manifest"
  | "manifest_changed"
  | "unsafe_command"
  | "path_escape"
  | "sandbox_unavailable";

export class ValidationError extends Error {
  readonly code: ValidationErrorCode;

  constructor(code: ValidationErrorCode, message: string) {
    super(message);
    this.name = "ValidationError";
    this.code = code;
  }
}
