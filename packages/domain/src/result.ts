/**
 * A value that is either a success or a known failure.
 * Domain functions return this instead of throwing, so every caller must handle the failure case.
 */
export type Result<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });

export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

/** Returns the value, or throws if the result is a failure. For tests and for places where failure is a bug. */
export function unwrap<T, E>(result: Result<T, E>): T {
  if (result.ok) return result.value;
  throw new Error(`unwrap called on a failure: ${JSON.stringify(result.error)}`);
}
