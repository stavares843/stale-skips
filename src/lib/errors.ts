/** A thrown value's message, whatever was thrown. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A thrown value's stack when it has one, else its message. */
export function errorStack(err: unknown): string {
  return err instanceof Error && err.stack ? err.stack : String(err);
}

/** A Node system error's code, such as 'ENOENT'. */
export function errorCode(err: unknown): string | undefined {
  return isObject(err) && typeof err.code === 'string' ? err.code : undefined;
}

/** A plain object, to read untyped JSON and errors safely. */
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
