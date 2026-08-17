import { describe, expect, it } from "vitest";
import {
  CodexAppServerClient,
  CodexProcessError,
  CodexProtocolError,
  CodexRequestTimeoutError,
  CodexRpcError,
  CodexTurnAbortedError,
  CodexTurnTimeoutError,
} from "../../src/codex/index.js";
import type { CodexDiagnostic } from "../../src/codex/client.js";
import {
  FakeAppServerProcess,
  fakeSpawner,
  installInitializeResponder,
  waitForMessage,
} from "./fake-app-server.js";

async function startedClient(
  process: FakeAppServerProcess,
  options: ConstructorParameters<typeof CodexAppServerClient>[0] = {},
): Promise<CodexAppServerClient> {
  installInitializeResponder(process);
  const client = new CodexAppServerClient({
    spawn: fakeSpawner(process),
    requestTimeoutMs: 100,
    closeTimeoutMs: 20,
    ...options,
  });
  await client.start();
  return client;
}

describe("CodexAppServerClient", () => {
  it("spawns stdio app-server and performs initialize/initialized in order", async () => {
    const process = new FakeAppServerProcess();
    const capture: {
      command?: string;
      args?: readonly string[];
      options?: unknown;
    } = {};
    installInitializeResponder(process);
    const client = new CodexAppServerClient({
      binary: "/opt/codex",
      args: ["app-server"],
      clientInfo: {
        name: "test_bridge",
        title: "Test Bridge",
        version: "1.2.3",
      },
      capabilities: { optOutNotificationMethods: ["warning"] },
      spawn: fakeSpawner(process, capture),
    });

    const initialized = await client.start();

    expect(initialized.platformOs).toBe("macos");
    expect(capture.command).toBe("/opt/codex");
    expect(capture.args).toEqual(["app-server"]);
    expect(process.messages).toEqual([
      {
        id: 0,
        method: "initialize",
        params: {
          clientInfo: {
            name: "test_bridge",
            title: "Test Bridge",
            version: "1.2.3",
          },
          capabilities: { optOutNotificationMethods: ["warning"] },
        },
      },
      { method: "initialized", params: {} },
    ]);
    expect(process.messages[0]).not.toHaveProperty("jsonrpc");
    await client.close();
  });

  it("correlates out-of-order responses and exposes thread lifecycle methods", async () => {
    const process = new FakeAppServerProcess();
    const client = await startedClient(process);
    const requests: Array<{ id: string | number; method: string }> = [];
    process.onMessage = (message) => {
      if (message.id === undefined || message.method === undefined) return;
      requests.push({ id: message.id, method: message.method });
      if (requests.length === 2) {
        process.respond(requests[1]!.id, {
          thread: { id: "thr_resumed", cwd: "/project" },
        });
        process.respond(requests[0]!.id, {
          thread: { id: "thr_new", cwd: "/project" },
        });
      }
    };

    const [created, resumed] = await Promise.all([
      client.startThread({
        cwd: "/project",
        sandbox: "workspaceWrite",
        approvalPolicy: "onRequest",
        skipGitRepoCheck: true,
      }),
      client.resumeThread({ threadId: "thr_old", cwd: "/project" }),
    ]);

    expect(created.id).toBe("thr_new");
    expect(resumed.id).toBe("thr_resumed");
    const startRequest = process.messages.find(
      (message) => message.method === "thread/start",
    );
    expect(startRequest?.params).toEqual({
      cwd: "/project",
      sandbox: "workspace-write",
      approvalPolicy: "on-request",
      config: { skip_git_repo_check: true },
    });

    process.onMessage = (message) => {
      if (message.id === undefined) return;
      switch (message.method) {
        case "thread/list":
          process.respond(message.id, {
            data: [{ id: "thr_new", name: "Project" }],
            nextCursor: null,
            backwardsCursor: null,
          });
          break;
        case "thread/read":
          process.respond(message.id, { thread: { id: "thr_new", turns: [] } });
          break;
        case "thread/name/set":
        case "thread/archive":
          process.respond(message.id, {});
          break;
        case "thread/unarchive":
          process.respond(message.id, {
            thread: { id: "thr_new", name: "Project" },
          });
          break;
      }
    };

    expect((await client.listThreads({ cwd: "/project" })).data[0]?.id).toBe(
      "thr_new",
    );
    expect((await client.readThread("thr_new", true)).turns).toEqual([]);
    await client.setThreadName("thr_new", "Project");
    await client.archiveThread("thr_new");
    expect((await client.unarchiveThread("thr_new")).name).toBe("Project");
    await client.close();
  });

  it("collects deltas but treats completed final-answer item as authoritative", async () => {
    const process = new FakeAppServerProcess();
    const client = await startedClient(process);
    const deltas: string[] = [];
    client.on("agentMessageDelta", (event: { delta: string }) =>
      deltas.push(event.delta),
    );
    process.onMessage = (message) => {
      if (message.method !== "turn/start" || message.id === undefined) return;
      process.respond(message.id, {
        turn: { id: "turn_1", status: "inProgress", items: [], error: null },
      });
      process.serverSend({
        method: "item/agentMessage/delta",
        params: {
          threadId: "thr_1",
          turnId: "turn_1",
          itemId: "item_commentary",
          delta: "Working…",
        },
      });
      process.serverSend({
        method: "item/agentMessage/delta",
        params: {
          threadId: "thr_1",
          turnId: "turn_1",
          itemId: "item_final",
          delta: "Draft",
        },
      });
      process.serverSend({
        method: "item/completed",
        params: {
          threadId: "thr_1",
          turnId: "turn_1",
          completedAtMs: 123,
          item: {
            type: "agentMessage",
            id: "item_final",
            text: "Final answer",
            phase: "final_answer",
          },
        },
      });
      process.serverSend({
        method: "turn/completed",
        params: {
          threadId: "thr_1",
          turn: { id: "turn_1", status: "completed", items: [], error: null },
        },
      });
    };

    const result = await client.runTurn({
      threadId: "thr_1",
      input: [{ type: "text", text: "Do it" }],
    });

    expect(deltas).toEqual(["Working…", "Draft"]);
    expect(result).toMatchObject({
      threadId: "thr_1",
      turnId: "turn_1",
      status: "completed",
      finalResponse: "Final answer",
    });
    await client.close();
  });

  it("routes protocol error notifications without emitting Node's special error event", async () => {
    const process = new FakeAppServerProcess();
    const client = await startedClient(process);
    const errors: unknown[] = [];
    client.on("serverError", (error: unknown) => errors.push(error));

    process.serverSend({
      method: "error",
      params: { error: { message: "sampling failed" }, willRetry: false },
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(errors).toEqual([
      { error: { message: "sampling failed" }, willRetry: false },
    ]);
    await client.close();
  });

  it("supports steering and interrupting active turns", async () => {
    const process = new FakeAppServerProcess();
    const client = await startedClient(process);
    process.onMessage = (message) => {
      if (message.id === undefined) return;
      if (message.method === "turn/steer") {
        process.respond(message.id, { turnId: "turn_1" });
      } else if (message.method === "turn/interrupt") {
        process.respond(message.id, {});
      }
    };

    expect(
      await client.steerTurn("thr_1", "turn_1", [
        { type: "text", text: "Focus on tests" },
      ]),
    ).toBe("turn_1");
    await client.interruptTurn("thr_1", "turn_1");

    expect(process.messages.slice(-2).map((message) => message.method)).toEqual(
      ["turn/steer", "turn/interrupt"],
    );
    await client.close();
  });

  it("routes server approval requests to a handler and safely declines by default", async () => {
    const process = new FakeAppServerProcess();
    const approvals: string[] = [];
    const client = await startedClient(process, {
      serverRequestHandler: (request) => {
        approvals.push(request.method);
        return { decision: "accept" };
      },
    });

    process.serverSend({
      id: "approval_1",
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_1", turnId: "turn_1", itemId: "item_1" },
    });
    await waitForMessage(
      process,
      (message) => message.id === "approval_1" && "result" in message,
    );
    expect(approvals).toEqual(["item/commandExecution/requestApproval"]);
    expect(process.messages.at(-1)).toEqual({
      id: "approval_1",
      result: { decision: "accept" },
    });
    await client.close();

    const safeProcess = new FakeAppServerProcess();
    const safeClient = await startedClient(safeProcess);
    safeProcess.serverSend({
      id: 55,
      method: "item/fileChange/requestApproval",
      params: { threadId: "thr_2", turnId: "turn_2", itemId: "item_2" },
    });
    await waitForMessage(
      safeProcess,
      (message) => message.id === 55 && "result" in message,
    );
    expect(safeProcess.messages.at(-1)).toEqual({
      id: 55,
      result: { decision: "decline" },
    });
    await safeClient.close();
  });

  it("reports JSON-RPC failures, timeouts, malformed lines, and unexpected exit", async () => {
    const process = new FakeAppServerProcess();
    const client = await startedClient(process, { requestTimeoutMs: 20 });
    const errors: Error[] = [];
    client.on("clientError", (error: Error) => errors.push(error));

    process.onMessage = (message) => {
      if (message.method === "thread/read" && message.id !== undefined) {
        process.respondError(message.id, -32000, "missing thread");
      }
    };
    await expect(client.readThread("missing")).rejects.toBeInstanceOf(
      CodexRpcError,
    );

    process.onMessage = undefined;
    await expect(client.request("test/no-response", {})).rejects.toBeInstanceOf(
      CodexRequestTimeoutError,
    );

    process.serverSendRaw("{bad json");
    await new Promise((resolve) => setImmediate(resolve));
    expect(errors.some((error) => error instanceof CodexProtocolError)).toBe(
      true,
    );

    const pending = client.request("test/pending", {});
    process.exit(9, null);
    await expect(pending).rejects.toBeInstanceOf(CodexProcessError);
    expect(client.isReady).toBe(false);
  });

  it("interrupts a turn when its completion timeout expires", async () => {
    const process = new FakeAppServerProcess();
    const client = await startedClient(process, { turnTimeoutMs: 15 });
    process.onMessage = (message) => {
      if (message.method === "turn/start" && message.id !== undefined) {
        process.respond(message.id, {
          turn: {
            id: "turn_slow",
            status: "inProgress",
            items: [],
            error: null,
          },
        });
      } else if (
        message.method === "turn/interrupt" &&
        message.id !== undefined
      ) {
        process.respond(message.id, {});
      }
    };

    await expect(
      client.runTurn({
        threadId: "thr_1",
        input: [{ type: "text", text: "Wait" }],
      }),
    ).rejects.toBeInstanceOf(CodexTurnTimeoutError);

    await waitForMessage(
      process,
      (message) => message.method === "turn/interrupt",
    );
    await client.close();
  });

  it("uses a thread-scoped request handler and interrupts on AbortSignal", async () => {
    const process = new FakeAppServerProcess();
    const client = await startedClient(process, { turnTimeoutMs: 1_000 });
    const controller = new AbortController();
    process.onMessage = (message) => {
      if (message.method === "turn/start" && message.id !== undefined) {
        process.respond(message.id, {
          turn: {
            id: "turn_abort",
            status: "inProgress",
            items: [],
            error: null,
          },
        });
        process.serverSend({
          id: "turn_approval",
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: "thr_abort",
            turnId: "turn_abort",
            itemId: "item_1",
          },
        });
      } else if (
        message.id === "turn_approval" &&
        message.result !== undefined
      ) {
        controller.abort("user stopped the job");
      } else if (
        message.method === "turn/interrupt" &&
        message.id !== undefined
      ) {
        process.respond(message.id, {});
      }
    };

    await expect(
      client.runTurn(
        {
          threadId: "thr_abort",
          input: [{ type: "text", text: "Do it" }],
        },
        {
          signal: controller.signal,
          serverRequestHandler: () => ({ decision: "accept" }),
        },
      ),
    ).rejects.toBeInstanceOf(CodexTurnAbortedError);

    expect(
      process.messages.find((message) => message.id === "turn_approval"),
    ).toEqual({ id: "turn_approval", result: { decision: "accept" } });
    await waitForMessage(
      process,
      (message) => message.method === "turn/interrupt",
    );
    await client.close();
  });

  it("closes stdin first and escalates to SIGTERM after the grace period", async () => {
    const process = new FakeAppServerProcess();
    process.exitOnStdinEnd = false;
    const client = await startedClient(process, { closeTimeoutMs: 5 });
    await client.close();
    expect(process.killed).toBe(true);
    expect(client.isReady).toBe(false);
  });

  it("drains stderr and emits bounded redacted diagnostics", async () => {
    const process = new FakeAppServerProcess();
    const client = await startedClient(process, {
      maxDiagnosticLineLength: 32,
    });
    const diagnostics: Array<{
      source: string;
      message: string;
      truncated: boolean;
    }> = [];
    client.on("diagnostic", (diagnostic: CodexDiagnostic) =>
      diagnostics.push(diagnostic),
    );

    process.stderr.write("authorization: Bearer secret-value\n");
    process.stderr.write(`app_${"secret"}=placeholder ${"x".repeat(100)}\n`);
    await new Promise((resolve) => setImmediate(resolve));

    expect(diagnostics).toEqual([
      {
        source: "stderr",
        message: "authorization: [REDACTED]",
        truncated: true,
      },
      {
        source: "stderr",
        message: "app_secret=[REDACTED] xxxxxxxxx",
        truncated: true,
      },
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain("very-secret");
    expect(JSON.stringify(diagnostics)).not.toContain("secret-value");
    await client.close();
  });
});
