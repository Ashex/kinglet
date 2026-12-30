import { describe, expect, it } from "vitest";
import { parseProjectChannels } from "../../src/core/index.js";
import { ESCALATIONS, PROJECT } from "./fake-client.js";

const parse = (value: unknown) => {
  const parsed = parseProjectChannels(value);
  return parsed && Object.fromEntries(parsed);
};

describe("parseProjectChannels", () => {
  it.each<[string, unknown, unknown]>([
    ["nothing", " \n ", {}],
    ["one channel", "Foo = #kobol", { Foo: { updateChannel: "kobol" } }],
    [
      "two channels",
      "Foo = kobol, #kobol-escalations",
      { Foo: { updateChannel: "kobol", escalateChannel: "kobol-escalations" } },
    ],
    [
      "references",
      `Foo: ${PROJECT}, ${ESCALATIONS}`,
      { Foo: { updateChannel: PROJECT, escalateChannel: ESCALATIONS } },
    ],
    [
      "keys",
      `My app: update=kobol, escalate=${ESCALATIONS}\r\n\nBar = Escalations: #help updates: news`,
      {
        "My app": { updateChannel: "kobol", escalateChannel: ESCALATIONS },
        Bar: { updateChannel: "news", escalateChannel: "help" },
      },
    ],
    ["only a channel for escalations", "Foo: escalate=help", { Foo: { escalateChannel: "help" } }],
    [
      "a Windows path with backslashes",
      "C:\\work\\api = proj-api, api-escalations",
      { "C:\\work\\api": { updateChannel: "proj-api", escalateChannel: "api-escalations" } },
    ],
    [
      "a Windows path with slashes",
      "C:/work/api: update=proj-api",
      { "C:/work/api": { updateChannel: "proj-api" } },
    ],
    [
      "JSON",
      JSON.stringify({
        a: "#x",
        b: { channel: "x", escalationUsers: [] },
        c: { updatesChannel: "x", escalationsChannel: "y" },
        d: { escalationRoles: ["Ops"] },
      }),
      {
        a: { updateChannel: "x" },
        b: { updateChannel: "x", escalationUsers: [] },
        c: { updateChannel: "x", escalateChannel: "y" },
        d: { escalationRoles: ["Ops"] },
      },
    ],
    ["an object", { a: { updateChannel: "x" } }, { a: { updateChannel: "x" } }],
  ])("reads %s", (_what, value, expected) => {
    expect(parse(value)).toEqual(expected);
  });

  it.each<[string, unknown]>([
    ["a list of channels", "bb-agent, #thing"],
    ["a list with a line per channel", "bb-agent\nthing"],
    ["a single channel", "bb-agent"],
    ["a single reference", PROJECT],
    ["a JSON array", '["bb-agent"]'],
    ["a JSON array of references", JSON.stringify([PROJECT])],
    ["an array", ["bb-agent"]],
    ["a list after a valid line", "Foo = a\nthing"],
    ["broken JSON", "{"],
    ["no channel", "Foo:"],
    ["a drive letter alone", "C:"],
    ["a Windows path with no channel", "C:\\work\\api"],
    ["no project", "=bar"],
    ["an empty name", "Foo = #"],
    ["an empty name between commas", "Foo = a,"],
    ["three channels", "Foo = a, b, c"],
    ["two pairs on one line", "Foo = a, Bar = b"],
    ["an unknown key", "Foo: update=a, chanel=b"],
    ["a repeated key", "Foo: update=a updates=b"],
    ["a key without a value", "Foo: update= escalate=b"],
    ["words after a key's value", "Foo: update=a b"],
    ["an unknown JSON key", '{"Foo":{"chanel":"x"}}'],
    ["an empty JSON entry", '{"Foo":{}}'],
    ["an empty JSON channel", '{"Foo":""}'],
    ["two names for updates", '{"Foo":{"channel":"a","updateChannel":"b"}}'],
    ["two names for escalations", '{"Foo":{"escalateChannel":"a","escalationsChannel":"b"}}'],
    ["people that aren't a list", '{"Foo":{"escalationUsers":"alice"}}'],
  ])("refuses %s", (_what, value) => {
    expect(parse(value)).toBeNull();
  });
});
