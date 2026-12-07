/** Variables whose values are secrets: every `*_API_KEY` and `*_TOKEN`. */
const SECRET_NAME = /(_API_KEY|_TOKEN)$/i;

/** Values shorter than this are not masked (they would mask ordinary words). */
const MIN_SECRET_LENGTH = 8;

const MASK = "***";

/** `scheme://user:password@host`: the credentials part of a URL. */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi;

function base64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

/** The secret values in an environment, with the base64 forms a header would carry. */
export function secretNeedles(env: Record<string, string | undefined>): string[] {
  const needles = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!SECRET_NAME.test(name) || value === undefined) continue;
    const secret = value.trim();
    if (secret.length < MIN_SECRET_LENGTH) continue;
    needles.add(secret);
    needles.add(base64(secret));
    // The form git sends for a token in an HTTP Basic header.
    needles.add(base64(`x-access-token:${secret}`));
  }
  // Longest first, so a value that contains another is masked whole.
  return [...needles].sort((a, b) => b.length - a.length);
}

/**
 * Masks the values of every `*_API_KEY` and `*_TOKEN` variable of `env` (and their base64
 * forms) and the credentials of `user:pass@` URLs (design section 12). Defense in depth for log
 * writers: the factory does not log these values in the first place.
 */
export function makeScrubber(env: Record<string, string | undefined>): (text: string) => string {
  const needles = secretNeedles(env);
  return (text) => {
    let out = text;
    for (const needle of needles) {
      if (out.includes(needle)) out = out.split(needle).join(MASK);
    }
    return out.replace(URL_CREDENTIALS, `$1${MASK}@`);
  };
}

/** One-off form of `makeScrubber`. */
export function scrub(text: string, env: Record<string, string | undefined>): string {
  return makeScrubber(env)(text);
}
