import { describe, expect, it } from "vitest";
import {
  type RichMessage,
  chunkMarkdownMessages,
  compileRichMessage,
  formatMarkdownWithTokens,
  slugifyProjectChannel,
  truncateUtf8,
} from "../../src/core/index.js";

const alice = { kind: "mention", did: "did:plc:alice", label: "@alice_dev" } as const;
const bob = { kind: "mention", did: "did:plc:bob", label: "@bob_ops" } as const;

/** Reads each facet back out of the UTF-8 bytes, the way a client renders it. */
function rendered(message: RichMessage): Record<string, string[]> {
  const encoded = Buffer.from(message.text, "utf8");
  const found: Record<string, string[]> = {};
  for (const { index, features } of message.facets) {
    for (const feature of features) {
      const kind = String(feature.$type).split("#")[1] ?? "";
      const covered = encoded.subarray(index.byteStart, index.byteEnd).toString("utf8");
      (found[kind] ??= []).push(covered);
    }
  }
  return found;
}

const features = (message: RichMessage) => message.facets.flatMap((facet) => facet.features);
const size = (text: string) => Buffer.byteLength(text, "utf8");

describe("truncateUtf8", () => {
  it("never splits a code point", () => {
    expect(truncateUtf8("ab🚨cd", 5)).toBe("ab");
    expect(truncateUtf8("ab🚨cd", 6)).toBe("ab🚨");
    expect(truncateUtf8("éé", 3)).toBe("é");
    expect(truncateUtf8("short", 100)).toBe("short");
  });
});

describe("slugifyProjectChannel", () => {
  it("makes a kebab-case name", () => {
    expect(slugifyProjectChannel("Café  Relay_v2!")).toBe("proj-cafe-relay-v2");
  });

  it("keeps long names with a shared prefix apart", () => {
    const names = ["ingester", "indexer"].map((tail) =>
      slugifyProjectChannel(`atproto permissioned spaces ${tail}`),
    );
    expect(new Set(names).size).toBe(2);
    for (const name of names) {
      expect(size(name)).toBeLessThanOrEqual(32);
      expect(name).toMatch(/^proj-[a-z0-9-]+[a-z0-9]-[0-9a-f]{4}$/);
    }
    expect(slugifyProjectChannel("atproto permissioned spaces indexer")).toBe(names[1]);
  });

  it("uses all 32 bytes before it truncates", () => {
    expect(slugifyProjectChannel("a".repeat(27))).toBe(`proj-${"a".repeat(27)}`);
    expect(slugifyProjectChannel("a".repeat(28))).toMatch(/^proj-a{22}-[0-9a-f]{4}$/);
  });

  it("keeps names without Latin letters apart", () => {
    expect(slugifyProjectChannel("日本語")).toMatch(/^proj-[0-9a-f]{4}$/);
    expect(slugifyProjectChannel("日本語")).not.toBe(slugifyProjectChannel("中文"));
  });
});

describe("compileRichMessage", () => {
  it("keeps underscores in labels and shifts later facets by bytes", () => {
    const message = compileRichMessage([
      "🚨 **Déploiement** ",
      alice,
      " and ",
      bob,
      " see _this_ `héllo` https://example.com/é",
    ]);

    expect(message.text).toBe(
      "🚨 Déploiement @alice_dev and @bob_ops see this héllo https://example.com/é",
    );
    expect(rendered(message)).toEqual({
      bold: ["Déploiement"],
      mention: ["@alice_dev", "@bob_ops"],
      italic: ["this"],
      code: ["héllo"],
      link: ["https://example.com/é"],
    });
    expect(message.facets[0]?.index).toMatchObject({ byteStart: 5, byteEnd: 17 });
  });

  it("resizes formatting around a label", () => {
    const message = compileRichMessage(["**ask ", alice, " now** then *stop*"]);
    expect(rendered(message)).toEqual({
      bold: ["ask @alice_dev now"],
      mention: ["@alice_dev"],
      italic: ["stop"],
    });
  });

  it("builds every kind of chip", () => {
    const message = compileRichMessage([
      alice,
      { kind: "role", role: "r1", label: "@On_Call_Team" },
      { kind: "channel", channel: "skey1", label: "#proj_foo_bar" },
      { kind: "time", datetime: "2026-01-01T00:00:00Z", style: "relative", label: "just_now_ish" },
    ]);
    expect(rendered(message)).toEqual({
      mention: ["@alice_dev"],
      role: ["@On_Call_Team"],
      channel: ["#proj_foo_bar"],
      time: ["just_now_ish"],
    });
    expect(features(message)).toEqual([
      expect.objectContaining({ did: "did:plc:alice" }),
      expect.objectContaining({ role: "r1" }),
      expect.objectContaining({ channel: "skey1" }),
      expect.objectContaining({ datetime: "2026-01-01T00:00:00Z", style: "relative" }),
    ]);
  });

  it("isn't confused by text that looks like a placeholder", () => {
    const message = compileRichMessage(["COLIBRITOKEN0X ", alice]);
    expect(message.text).toBe("COLIBRITOKEN0X @alice_dev");
    expect(rendered(message)).toEqual({ mention: ["@alice_dev"] });
  });

  it.each([
    ["formatting", "COLIBRI**TOKEN0X** "],
    ["a link", "[COLIBRI](https://example.com)TOKEN0X "],
  ])("isn't confused by a placeholder that %s keeps apart", (_what, source) => {
    const message = compileRichMessage([source, alice]);
    expect(message.text).toBe("COLIBRITOKEN0X @alice_dev");
    expect(rendered(message).mention).toEqual(["@alice_dev"]);
  });

  it("tells more than ten tokens apart", () => {
    const labels = Array.from({ length: 12 }, (_, i) => `@user_${i}_x`);
    const message = compileRichMessage(
      labels.flatMap((label, i) => [{ kind: "mention", did: `did:plc:u${i}`, label } as const, " "]),
    );
    expect(rendered(message).mention).toEqual(labels);
  });

  it("leaves relative links as text, because link facets need absolute URIs", () => {
    const message = compileRichMessage(["see [server](src/server.ts) and [docs](https://x.test/d)"]);
    expect(message.text).toBe("see [server](src/server.ts) and docs");
    expect(rendered(message)).toEqual({ link: ["docs"] });
  });
});

describe("formatMarkdownWithTokens", () => {
  it("replaces every key and prefers the longest", () => {
    const message = formatMarkdownWithTokens("$me $me2 *$me*", { $me: alice, $me2: bob });
    expect(message.text).toBe("@alice_dev @bob_ops @alice_dev");
    expect(rendered(message)).toEqual({
      mention: ["@alice_dev", "@bob_ops", "@alice_dev"],
      italic: ["@alice_dev"],
    });
  });
});

describe("chunkMarkdownMessages", () => {
  it("returns a short message whole", () => {
    const [only, ...rest] = chunkMarkdownMessages("one\n\ntwo");
    expect(rest).toEqual([]);
    expect(only?.text).toBe("one\n\ntwo");
  });

  it("has nothing to send for blank markdown", () => {
    expect(chunkMarkdownMessages(" \n\n ")).toEqual([]);
  });

  it("splits between paragraphs and loses nothing", () => {
    const paragraphs = Array.from({ length: 12 }, (_, i) => `${i} ${"é🚨x ".repeat(60)}`.trim());
    const messages = chunkMarkdownMessages(paragraphs.join("\n\n"));

    expect(messages.length).toBeGreaterThan(1);
    for (const { text } of messages) expect(size(text)).toBeLessThanOrEqual(2048);
    expect(messages.flatMap(({ text }) => text.split("\n\n"))).toEqual(paragraphs);
  });

  it("closes and reopens a code block across messages", () => {
    const code = Array.from({ length: 200 }, (_, i) => `const value_${i} = "é_${i}_*";`);
    const messages = chunkMarkdownMessages(
      `Before\n\n\`\`\`ts\n${code.join("\n")}\n\`\`\`\n\nAfter _it_`,
    );

    expect(messages.length).toBeGreaterThan(2);
    for (const message of messages) {
      expect(size(message.text)).toBeLessThanOrEqual(2048);
      expect(message.text).not.toContain("```");
      const blocks = features(message).filter((f) => String(f.$type).endsWith("#codeblock"));
      expect(blocks).toEqual([expect.objectContaining({ lang: "ts" })]);
    }
    const lines = messages.flatMap((message) => rendered(message).codeblock ?? []).join("\n");
    expect(lines).toBe(code.join("\n"));
    expect(rendered(messages.at(-1) as RichMessage).italic).toEqual(["it"]);
  });

  it("keeps the last line of a code block nobody closed", () => {
    const [message] = chunkMarkdownMessages("```\nfirst\nlast");
    expect(message && rendered(message).codeblock).toEqual(["first\nlast"]);
  });

  it("handles code blocks in quotes and lists", () => {
    const line = "word_".repeat(20);
    const quoted = Array.from({ length: 40 }, () => `> ${line}`).join("\n");
    const listed = Array.from({ length: 40 }, () => `  ${line}`).join("\n");
    for (const markdown of [
      `> \`\`\`js\n${quoted}\n> \`\`\`\nafter *x*`,
      `- item\n  \`\`\`js\n${listed}\n  \`\`\`\n\nafter *x*`,
    ]) {
      const messages = chunkMarkdownMessages(markdown);
      expect(messages.length).toBeGreaterThan(1);
      const code = messages.flatMap((message) => rendered(message).codeblock ?? []).join("\n");
      expect(code.match(/(?:word_){20}/g)).toHaveLength(40);
      expect(messages.map(({ text }) => text).join("\n")).not.toContain("```");
      expect(rendered(messages.at(-1) as RichMessage).italic).toEqual(["x"]);
    }
  });

  it("splits a line that is longer than a message", () => {
    const words = Array.from({ length: 900 }, (_, i) => `w${i}`);
    const byWord = chunkMarkdownMessages(words.join(" "));
    expect(byWord.flatMap(({ text }) => text.split(" "))).toEqual(words);

    const solid = "🚨".repeat(1500);
    const byCodePoint = chunkMarkdownMessages(solid);
    expect(byCodePoint.map(({ text }) => text).join("")).toBe(solid);

    const blob = "x".repeat(5000);
    const inCode = chunkMarkdownMessages(`\`\`\`\n${blob}\n\`\`\``);
    expect(inCode.flatMap((message) => rendered(message).codeblock ?? []).join("")).toBe(blob);
    for (const { text } of [...byWord, ...byCodePoint, ...inCode]) {
      expect(size(text)).toBeLessThanOrEqual(2048);
    }
  });

  it("stays fast on long runs of spaces and markers", () => {
    const started = performance.now();
    for (const run of [" ", "> ", "- "]) chunkMarkdownMessages(`-${run.repeat(100_000)}x`);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("lists a suppressed preview only in the message with its link", () => {
    const filler = "x ".repeat(1010).trim();
    const messages = chunkMarkdownMessages(
      `<https://one.test/a>\n\n${filler}\n\n<https://two.test/b>\n\n${filler}\n\nhttps://three.test`,
    );
    expect(messages.map(({ suppressedEmbeds }) => suppressedEmbeds)).toEqual([
      ["https://one.test/a"],
      ["https://two.test/b"],
      [],
    ]);
  });

  it("puts the header in the first message and counts its real size", () => {
    const longLabel = { ...alice, label: `@${"a_".repeat(200)}` };
    const messages = chunkMarkdownMessages("word ".repeat(800), 2048, { header: ["🚨 ", longLabel] });

    expect(messages[0]?.text.startsWith(`🚨 ${longLabel.label}\n\nword`)).toBe(true);
    expect(messages.map((message) => rendered(message).mention?.length ?? 0)).toEqual([1, 0, 0]);
    for (const { text } of messages) expect(size(text)).toBeLessThanOrEqual(2048);
  });

  it("sends a header alone when it leaves no room, and refuses one that can't fit", () => {
    const messages = chunkMarkdownMessages("body", 100, { header: ["h".repeat(90)] });
    expect(messages.map(({ text }) => text)).toEqual(["h".repeat(90), "body"]);
    expect(() => chunkMarkdownMessages("body", 100, { header: ["h".repeat(101)] })).toThrow(RangeError);
  });
});
