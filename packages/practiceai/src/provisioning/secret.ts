import { inspect } from 'node:util';

const REDACTED = '[redacted one-time secret]';

/**
 * Wraps a secret so it cannot leak through logging or serialization:
 * JSON.stringify, String(), template literals and util.inspect/console.log all
 * print a redaction marker. Call reveal() exactly where the value is needed.
 */
export class OneTimeSecret {
  readonly #value: string;

  constructor(value: string) {
    if (!value) throw new Error('empty secret');
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toJSON(): string {
    return REDACTED;
  }

  toString(): string {
    return REDACTED;
  }

  [inspect.custom](): string {
    return REDACTED;
  }
}

/** A secret the caller supplies: its value, or any wrapper that gives it up only on request (the billing app's SecretValue). */
export type SecretInput = string | { reveal(): string };

const MIN_SECRET_LENGTH = 32;

/** The supplied value, or an error that never repeats it. */
export function suppliedSecret(input: SecretInput): string {
  const value = typeof input === 'string' ? input : input.reveal();
  // At least 32 URL-safe characters (the billing app sends 32 random bytes as base64url, 43 characters).
  if (typeof value !== 'string' || value.length < MIN_SECRET_LENGTH || !/^[A-Za-z0-9._~-]+$/.test(value)) {
    throw new Error(`a supplied client secret needs at least ${MIN_SECRET_LENGTH} characters, letters, digits and . _ ~ - only`);
  }
  return value;
}

/** Runs a call that carries secrets; an error that repeats one of them is replaced by one that does not. */
export async function withoutSecrets<T>(secrets: (string | undefined)[], op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (err) {
    const text = `${String(err)} ${inspect(err, { depth: 10, showHidden: true })}`;
    if (secrets.some((s) => s && text.includes(s))) throw new Error('the Medplum server refused the client secret (details withheld: they repeat it)');
    throw err;
  }
}
