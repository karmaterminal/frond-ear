/**
 * readPaneIdentity (#241). For a target that names no pane, `tmux display-message -p -t %5`
 * prints nothing and exits 0: a stale %pane_id after the seat's tmux was recreated. That
 * answer says the target names no pane, and names the target; any other shape stays generic.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { readPaneIdentity, type TmuxRunner } from "../src/elective.ts";

const argv = (...rest: string[]) => rest;
const answering =
  (code: number, stdout: string): TmuxRunner =>
  async () => ({ code, stdout });

test("pane identity: an empty answer with exit 0 says the target names no pane, and names it (#241)", async () => {
  for (const stdout of ["", "\n", "  \n"]) {
    const read = await readPaneIdentity(answering(0, stdout), argv, "%5");
    assert.equal(read.kind, "unreadable");
    assert.equal(
      (read as { why: string }).why,
      "tmux has no pane for target %5 (a %pane_id goes stale when the seat's tmux is recreated)",
    );
  }
});

test("pane identity: other shapes keep their reasons; a well-formed answer reads (#241)", async () => {
  assert.deepEqual(await readPaneIdentity(answering(1, ""), argv, "%5"), {
    kind: "unreadable",
    why: "exit 1",
  });
  assert.deepEqual(
    await readPaneIdentity(answering(0, "garbage\n"), argv, "frond-gloss"),
    { kind: "unreadable", why: "no pane id and pid in its answer" },
  );
  assert.deepEqual(
    await readPaneIdentity(answering(0, "%24 2960623\n"), argv, "frond-gloss"),
    { kind: "pane", paneId: "%24", panePid: 2960623 },
  );
});
