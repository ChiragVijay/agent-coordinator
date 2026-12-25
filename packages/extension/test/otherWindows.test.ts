import * as assert from "node:assert/strict";
import type { ThreadService } from "@agent-coordinator/core/node";
import type { Host } from "../src/host";
import { OtherWindows } from "../src/otherWindows";

describe("Following other windows", () => {
  it("looks again at a turn whose window let go of it in the middle of a look", async () => {
    let looks = 0;
    const thread = { id: "t", status: "running" };
    // The other window still held the thread when orphans were settled, and no longer does after.
    const threads = {
      list: () => [thread],
      sync: async () => {
        looks++;
        return [];
      },
      syncNew: async () => [],
      settleOrphans: async () => [],
      runningElsewhere: async () => false,
      leases: { holds: () => false },
    } as unknown as ThreadService;
    const host = { log: { warn: assert.fail }, threads: () => threads, runner: () => null, post: () => {}, schedulePush: () => {} };
    const others = new OtherWindows(host as unknown as Host, async () => {}, () => {});
    try {
      others.schedule(0);
      // No file watcher is set up here: only its own clock can bring it back.
      for (let i = 0; i < 80 && looks < 2; i++) await new Promise((r) => setTimeout(r, 100));
      assert.equal(looks, 2);
      // Once the turn is over there is nothing left to look for.
      thread.status = "idle";
      others.schedule(0);
      await new Promise((r) => setTimeout(r, 6000));
      assert.equal(looks, 3);
    } finally {
      others.dispose();
    }
  });
});
