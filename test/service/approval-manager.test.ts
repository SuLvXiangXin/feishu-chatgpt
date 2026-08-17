import { describe, expect, it, vi } from "vitest";

import { ApprovalManager } from "../../src/service/approval-manager.js";

describe("ApprovalManager", () => {
  it("only accepts a decision from the original requester", async () => {
    const manager = new ApprovalManager();
    const pending = manager.request(
      "project",
      "ou_owner",
      {
        requestId: 1,
        method: "item/commandExecution/requestApproval",
        params: {},
      },
      1000,
    );
    expect(() =>
      manager.decide(pending.publicId, "project", "ou_other", "approved"),
    ).toThrow(/original authorized requester/);
    manager.decide(pending.publicId, "project", "ou_owner", "approved");
    await expect(pending.decision).resolves.toBe("approved");
  });

  it("denies expired approvals", async () => {
    vi.useFakeTimers();
    const manager = new ApprovalManager();
    const pending = manager.request(
      "project",
      "ou_owner",
      { requestId: 1, method: "approval", params: {} },
      100,
    );
    await vi.advanceTimersByTimeAsync(101);
    await expect(pending.decision).resolves.toBe("denied");
    vi.useRealTimers();
  });
});
