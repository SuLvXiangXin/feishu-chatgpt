import { describe, expect, it } from "vitest";
import {
  normalizeApprovalPolicy,
  normalizeSandboxMode,
  parseWireMessage,
} from "../../src/codex/protocol.js";

describe("Codex app-server protocol", () => {
  it("parses response, server request, and notification envelopes", () => {
    expect(parseWireMessage({ id: 1, result: {} })).toEqual({
      id: 1,
      result: {},
    });
    expect(
      parseWireMessage({
        id: "approve",
        method: "approval",
        params: { value: 1 },
      }),
    ).toEqual({ id: "approve", method: "approval", params: { value: 1 } });
    expect(
      parseWireMessage({
        method: "turn/started",
        params: { turn: { id: "t" } },
      }),
    ).toEqual({ method: "turn/started", params: { turn: { id: "t" } } });
  });

  it("normalizes repository-friendly policy aliases to app-server wire values", () => {
    expect(normalizeApprovalPolicy("onRequest")).toBe("on-request");
    expect(normalizeApprovalPolicy("unlessTrusted")).toBe("untrusted");
    expect(normalizeSandboxMode("readOnly")).toBe("read-only");
    expect(normalizeSandboxMode("workspaceWrite")).toBe("workspace-write");
  });

  it("rejects malformed envelopes", () => {
    expect(parseWireMessage(null)).toBeUndefined();
    expect(parseWireMessage([])).toBeUndefined();
    expect(parseWireMessage({ id: 1 })).toBeUndefined();
    expect(parseWireMessage({ method: 42, params: {} })).toBeUndefined();
  });
});
