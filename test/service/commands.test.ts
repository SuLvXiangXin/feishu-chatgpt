import { describe, expect, it } from "vitest";

import { parseChatCommand } from "../../src/service/commands.js";

describe("parseChatCommand", () => {
  it("ignores ordinary prompts", () => {
    expect(parseChatCommand("please run tests")).toBeUndefined();
  });

  it("parses commands and arguments", () => {
    expect(parseChatCommand(" /new release work ")).toEqual({
      type: "new",
      name: "release work",
    });
    expect(parseChatCommand("/resume thr_123")).toEqual({
      type: "resume",
      thread: "thr_123",
    });
  });

  it("returns a safe unknown command for missing arguments", () => {
    expect(parseChatCommand("/approve")).toEqual({
      type: "unknown",
      name: "approve requires a request id",
    });
  });
});
