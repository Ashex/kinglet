import { describe, expect, it } from "vitest";
import { redactSecrets } from "../../src/core/index.js";

describe("redactSecrets", () => {
  it.each([
    ['curl -H "Authorization: Bearer abc123" x', 'curl -H "Authorization: Bearer [redacted]" x'],
    ["Authorization: token abc123", "Authorization: token [redacted]"],
    ["use bearer abcdefgh1234", "use bearer [redacted]"],
    ["key sk-ant-api03-abcdef", "key [redacted]"],
    ["curl -u bot:hunter2 https://x.test", "curl -u bot:[redacted] https://x.test"],
    ["postgres://bot:hunter2@db/x", "postgres://bot:[redacted]@db/x"],
    ["redis://:hunter2@db", "redis://:[redacted]@db"],
    ["X-Api-Key: hunter2", "X-Api-Key: [redacted]"],
    ['{"password": "a\\"b", "port": 1}', '{"password": [redacted], "port": 1}'],
    ['password="hunter2 without an end', "password=[redacted] without an end"],
    ["AWS_ACCESS_KEY_ID=abc run", "AWS_ACCESS_KEY_ID=[redacted] run"],
    ["TOKEN_PROD='a b' run", "TOKEN_PROD=[redacted] run"],
    ["STRIPE_KEY=abc DB_PASS=def run", "STRIPE_KEY=[redacted] DB_PASS=[redacted] run"],
    ["login --token hunter2 --all", "login --token [redacted] --all"],
    ["-----BEGIN PRIVATE KEY-----\nabc", "[redacted]"],
  ])("hides the secret in %j", (text, expected) => {
    expect(redactSecrets(text)).toBe(expected);
    expect(redactSecrets(expected)).toBe(expected);
  });

  it.each([
    "npm test -- --token-file ./x",
    "git push -u origin main",
    "Fixed the token refresh and the password form",
    "sort --key=2 file; HOME=/x KEYBOARD=us run",
  ])("leaves %j alone", (text) => {
    expect(redactSecrets(text)).toBe(text);
  });

  it("stays fast on long input", () => {
    const started = performance.now();
    for (const piece of ["token_", "-u ", "a-", "A_", "eyJ", "://", '"', "secret "]) {
      redactSecrets(piece.repeat(20_000));
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
