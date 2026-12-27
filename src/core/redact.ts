const REDACTED = "[redacted]";
/** A quoted or bare value. An opening quote that is never closed still counts. */
const VALUE = String.raw`(?:"(?:\\.|[^"\\\n])*"|'[^'\n]*'|["']?[^\s"',;&]+)`;
const SECRET_NAME = String.raw`(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)`;

const SECRETS: readonly [pattern: RegExp, replacement: string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  // `Authorization: <scheme> <credential>`, whatever the credential looks like.
  [
    /(\bauthorization["']?\s*[:=]\s*["']?(?:(?:bearer|basic|digest|token)\s+)?)[^\s"',;]+/gi,
    `$1${REDACTED}`,
  ],
  [/\b(bearer|basic)\s+[\w.~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  [
    /\b(?:gh[pousr]_|github_pat_|glpat-|xox[abeprs]-|sk-|[rs]k_(?:live|test)_|AKIA|ASIA|AIza)[\w-]{8,}/g,
    REDACTED,
  ],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, REDACTED],
  [/(:\/\/[^\s/:@]*:)[^\s/@]+(?=@)/g, `$1${REDACTED}`],
  // `curl -u name:password`
  [/(\s(?:-u|--user)[ =]?["']?[^\s:"']+:)[^\s"']+/g, `$1${REDACTED}`],
  // `SOME_TOKEN=…`, `"password": "…"` and `api-key: …`, also with a suffix such as `TOKEN_PROD`
  [new RegExp(`(${SECRET_NAME}(?:_\\w{1,40})?["']?\\s*[=:]\\s*)${VALUE}`, "gi"), `$1${REDACTED}`],
  // `--password …`
  [new RegExp(`(--?(?:[a-z]+-){0,4}${SECRET_NAME}\\s+)(?!-)${VALUE}`, "gi"), `$1${REDACTED}`],
  // Variables whose names only hint at a secret. In lower case, these are everyday words.
  [
    new RegExp(`(\\b[A-Z][A-Z0-9_]{0,60}_(?:KEY|PASS|PWD|AUTH|CREDENTIALS?)=)${VALUE}`, "g"),
    `$1${REDACTED}`,
  ],
];

/**
 * Hides what looks like a credential before text goes to a shared channel. This
 * catches common shapes only, so it is a safety net and no guarantee. Redact
 * before shortening: half a secret may no longer look like one.
 */
export const redactSecrets = (text: string): string =>
  SECRETS.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);
