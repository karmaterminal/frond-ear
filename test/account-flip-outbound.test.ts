// 🌫 on #182: a stored account's credentials file is frond-ear's own state. A reply's `files`
// must never carry it, even when an ear's sendFileRoots overlap it, the flip is off, or the
// account was only added by a reload. The seat's live .credentials.json and .claude.json too.
// Every credentials file here is a fake in a temp dir.
import assert from "node:assert/strict";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { OutboundFile } from "../src/outbound-files.ts";
import { CHANNEL, harness, ROOM, testConfig, type Harness } from "./helpers.ts";

const ACCESS = "sk-ant-oat01-OUTBOUND-ACCESS-NEVER-SENT";
const REFRESH = "sk-ant-ort01-OUTBOUND-REFRESH-NEVER-SENT";

function credentials(file: string): string {
  writeFileSync(
    file,
    JSON.stringify({
      claudeAiOauth: { accessToken: ACCESS, refreshToken: REFRESH },
    }),
    { mode: 0o600 },
  );
  chmodSync(file, 0o600);
  return file;
}

/** A send root holding a stored account file, a public file, and a seat dir. */
function box() {
  const root = mkdtempSync(join(tmpdir(), "account-flip-outbound-"));
  const seat = join(root, "seat");
  mkdirSync(seat);
  credentials(join(seat, ".credentials.json"));
  writeFileSync(join(seat, ".claude.json"), JSON.stringify({ x: ACCESS }));
  const stored = credentials(join(root, "spare.json"));
  const later = credentials(join(root, "later.json"));
  const pub = join(root, "notes.txt");
  writeFileSync(pub, "nothing secret here\n");
  return { root, seat, stored, later, pub };
}

function ear(
  b: ReturnType<typeof box>,
  options: { accounts?: string[]; flip?: boolean } = {},
) {
  const files = options.accounts ?? [b.stored];
  return testConfig({
    ears: {
      scribe: {
        target: "claude-channel",
        dms: true,
        attachCanary: false,
        channels: { [CHANNEL]: { mode: "mentions" } },
        sendFileRoots: [b.root],
        // The quota alert and the flip both off: the files are still the account's.
        quotaAlert: { enabled: false, claudeConfigDir: b.seat },
        accounts: files.map((file, n) => ({
          label: `acct${n}`,
          credentialsFile: file,
        })),
        ...(options.flip ? { accountFlip: { enabled: false } } : {}),
      },
    },
  });
}

/** Every byte any send carried, as the REST client saw it. */
function capture(h: Harness): { bytes: string[] } {
  const seen = { bytes: [] as string[] };
  const original = h.rest.sendMessage.bind(h.rest);
  h.rest.sendMessage = async (
    channelId: string,
    content: string,
    replyTo?: string,
    nonce?: string,
    files?: readonly OutboundFile[],
  ) => {
    seen.bytes.push(content);
    for (const file of files ?? []) {
      seen.bytes.push(Buffer.from(file.bytes).toString("utf8"));
    }
    return original(channelId, content, replyTo, nonce, files);
  };
  return seen;
}

let nextCall = 50_000;
async function reply(
  shim: ReturnType<Harness["attach"]>,
  files: string[],
): Promise<{ ok: boolean; text: string }> {
  const id = ++nextCall;
  await shim.send({
    type: "call",
    id,
    tool: "reply",
    args: { chat_id: CHANNEL, text: "here", files },
  });
  for (let waited = 0; waited < 5_000; waited += 5) {
    const result = shim.connection.results().find((item) => item.id === id);
    if (result) return result as { ok: boolean; text: string };
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("no result for reply");
}

function noTokenSent(seen: { bytes: string[] }, h: Harness, what: string) {
  const all = seen.bytes.join("\n");
  assert.ok(
    !all.includes(ACCESS),
    `${what}: the access token reached the send`,
  );
  assert.ok(
    !all.includes(REFRESH),
    `${what}: the refresh token reached the send`,
  );
  assert.ok(
    !h.rest.calls.some((call) => (call.files ?? []).length > 0),
    `${what}: a file reached the send`,
  );
}

test("a stored account's file under an allowed root is refused before any byte is sent; a public file still sends", async () => {
  const b = box();
  const h = harness(ear(b));
  const seen = capture(h);
  try {
    const shim = h.attach("scribe");
    const refused = await reply(shim, [b.stored]);
    assert.equal(refused.ok, false, refused.text);
    assert.match(refused.text, /frond-ear's own state; never sent/u);
    noTokenSent(seen, h, "the stored file");
    // A stored file in a set with a public one: the whole reply is refused.
    const mixed = await reply(shim, [b.pub, b.stored]);
    assert.equal(mixed.ok, false, mixed.text);
    noTokenSent(seen, h, "a mixed set");
    // Control: the ordinary file under the same root sends.
    const ok = await reply(shim, [b.pub]);
    assert.equal(ok.ok, true, ok.text);
    assert.equal(h.rest.calls.at(-1)?.files?.[0]?.name, "notes.txt");
    assert.ok(seen.bytes.includes("nothing secret here\n"));
  } finally {
    h.dispose();
  }
});

test("an alias of a stored account's file, or of the seat's live files, is refused too", async () => {
  // Each alias in its own box: a hard link elsewhere would make every alias of the same file
  // refused for its link count alone, and hide whether the account's own protection holds.
  const cases: Array<[string, (b: ReturnType<typeof box>) => string]> = [
    [
      "symlink to a stored account",
      (b) => {
        symlinkSync(b.stored, join(b.root, "alias.json"));
        return join(b.root, "alias.json");
      },
    ],
    [
      "hard link to a stored account",
      (b) => {
        linkSync(b.stored, join(b.root, "alias.json"));
        return join(b.root, "alias.json");
      },
    ],
    [
      "hard link to the live .credentials.json",
      (b) => {
        linkSync(join(b.seat, ".credentials.json"), join(b.root, "alias.json"));
        return join(b.root, "alias.json");
      },
    ],
    [
      "symlink to the live .claude.json",
      (b) => {
        symlinkSync(join(b.seat, ".claude.json"), join(b.root, "alias.json"));
        return join(b.root, "alias.json");
      },
    ],
  ];
  for (const [name, make] of cases) {
    const b = box();
    const alias = make(b);
    // The flip explicitly off: the account files are protected all the same.
    const h = harness(ear(b, { flip: true }));
    const seen = capture(h);
    try {
      const shim = h.attach("scribe");
      const result = await reply(shim, [alias]);
      assert.equal(result.ok, false, `${name}: ${result.text}`);
      noTokenSent(seen, h, name);
      assert.equal(
        h.rest.calls.filter((call) => call.method === "send").length,
        0,
        name,
      );
    } finally {
      h.dispose();
    }
  }
});

test("protected paths come from every ear's accounts and seat files, whatever the flip says", async () => {
  const b = box();
  const h = harness(
    testConfig({
      ears: {
        scribe: {
          target: "claude-channel",
          attachCanary: false,
          channels: { [CHANNEL]: { mode: "mentions" } },
          sendFileRoots: [b.root],
        },
        // Another ear's account, with nothing else turned on.
        other: {
          channels: { [ROOM]: "mentions" },
          accounts: [{ label: "theirs", credentialsFile: b.stored }],
        },
      },
    }),
  );
  const seen = capture(h);
  try {
    const shim = h.attach("scribe");
    const result = await reply(shim, [b.stored]);
    assert.equal(result.ok, false, result.text);
    assert.match(result.text, /frond-ear's own state; never sent/u);
    noTokenSent(seen, h, "another ear's account");
  } finally {
    h.dispose();
  }
});

test("an account added by a reload is protected from then on", async () => {
  const b = box();
  const h = harness(ear(b));
  const seen = capture(h);
  try {
    const shim = h.attach("scribe");
    h.daemon.reloadConfig(ear(b, { accounts: [b.stored, b.later] }));
    const result = await reply(shim, [b.later]);
    assert.equal(result.ok, false, result.text);
    assert.match(result.text, /frond-ear's own state; never sent/u);
    noTokenSent(seen, h, "the reloaded account");
  } finally {
    h.dispose();
  }
});
