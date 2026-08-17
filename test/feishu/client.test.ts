import type {
  CliRunner,
  CliRunOptions,
  CliRunResult,
} from "../../src/feishu/process.js";
import { FeishuCliClient } from "../../src/feishu/client.js";
import { describe, expect, it } from "vitest";

interface Invocation {
  binary: string;
  args: readonly string[];
  options?: CliRunOptions;
}

function recordingRunner(outputs: CliRunResult[]) {
  const invocations: Invocation[] = [];
  const runner: CliRunner = async (binary, args, options) => {
    invocations.push({
      binary,
      args: [...args],
      ...(options === undefined ? {} : { options }),
    });
    const result = outputs.shift();
    if (result === undefined) throw new Error("missing test output");
    return await Promise.resolve(result);
  };
  return { runner, invocations };
}

describe("FeishuCliClient", () => {
  it("adds and removes a Typing reaction as a bot", async () => {
    const capture = recordingRunner([
      {
        exitCode: 0,
        stdout: JSON.stringify({ data: { reaction_id: "reaction_1" } }),
        stderr: "",
      },
      {
        exitCode: 0,
        stdout: JSON.stringify({ data: { reaction_id: "reaction_1" } }),
        stderr: "",
      },
    ]);
    const client = new FeishuCliClient({
      profile: "main",
      runner: capture.runner,
    });

    await expect(client.addReaction("om_source", "Typing")).resolves.toBe(
      "reaction_1",
    );
    await client.removeReaction("om_source", "reaction_1");

    expect(capture.invocations[0]?.args).toContain("create");
    expect(capture.invocations[0]?.args).toContain(
      JSON.stringify({ reaction_type: { emoji_type: "Typing" } }),
    );
    expect(capture.invocations[1]?.args).toContain("delete");
    expect(capture.invocations[1]?.args).toContain(
      JSON.stringify({
        message_id: "om_source",
        reaction_id: "reaction_1",
      }),
    );
  });

  it("replies with text as a bot and an idempotency key", async () => {
    const capture = recordingRunner([
      {
        exitCode: 0,
        stdout: JSON.stringify({
          message_id: "om_reply",
          chat_id: "oc_1",
          create_time: "1",
        }),
        stderr: "",
      },
    ]);
    const client = new FeishuCliClient({
      profile: "main",
      binary: "/bin/lark-cli",
      runner: capture.runner,
    });

    await expect(
      client.reply({
        messageId: "om_source",
        content: "done",
        idempotencyKey: "evt_1:0",
      }),
    ).resolves.toEqual({
      messageId: "om_reply",
      chatId: "oc_1",
      createTime: "1",
    });
    expect(capture.invocations[0]).toEqual({
      binary: "/bin/lark-cli",
      args: [
        "--profile",
        "main",
        "im",
        "+messages-reply",
        "--message-id",
        "om_source",
        "--text",
        "done",
        "--idempotency-key",
        "evt_1:0",
        "--as",
        "bot",
      ],
    });
  });

  it("supports markdown and thread reply flags without shell interpolation", async () => {
    const capture = recordingRunner([
      {
        exitCode: 0,
        stdout: '{"message_id":"om_reply"}',
        stderr: "",
      },
    ]);
    const client = new FeishuCliClient({
      profile: "main",
      runner: capture.runner,
    });
    const hostile = "`touch /tmp/nope` $(also-nope)";
    await client.reply({
      messageId: "om_source",
      content: hostile,
      format: "markdown",
      idempotencyKey: "key",
      replyInThread: true,
    });

    expect(capture.invocations[0]?.args).toContain(hostile);
    expect(capture.invocations[0]?.args).toContain("--markdown");
    expect(capture.invocations[0]?.args.at(-1)).toBe("--reply-in-thread");
  });

  it("sends exact post JSON without injecting a title", async () => {
    const capture = recordingRunner([
      {
        exitCode: 0,
        stdout: '{"message_id":"om_post"}',
        stderr: "",
      },
    ]);
    const client = new FeishuCliClient({
      profile: "main",
      runner: capture.runner,
    });

    await client.reply({
      messageId: "om_source",
      content: "**结论**\n\n- 第一项",
      format: "post",
      idempotencyKey: "post-key",
    });

    const args = capture.invocations[0]?.args ?? [];
    expect(args).toContain("--msg-type");
    expect(args).toContain("post");
    expect(args).not.toContain("--markdown");
    const contentIndex = args.indexOf("--content");
    expect(JSON.parse(args[contentIndex + 1] ?? "null")).toEqual({
      zh_cn: {
        content: [[{ tag: "md", text: "**结论**\n\n- 第一项" }]],
      },
    });
  });

  it("searches, lists, and gets chats using the selected profile", async () => {
    const capture = recordingRunner([
      {
        exitCode: 0,
        stdout: JSON.stringify({
          data: { chats: [{ chat_id: "oc_search", name: "Project" }] },
        }),
        stderr: "",
      },
      {
        exitCode: 0,
        stdout: JSON.stringify({
          data: { items: [{ chat_id: "oc_list", name: "Listed" }] },
        }),
        stderr: "",
      },
      {
        exitCode: 0,
        stdout: JSON.stringify({
          data: { name: "Details", external: false },
        }),
        stderr: "",
      },
    ]);
    const client = new FeishuCliClient({
      profile: "main",
      runner: capture.runner,
    });

    await expect(
      client.searchChats({ query: "Project", pageSize: 10 }),
    ).resolves.toMatchObject([{ chatId: "oc_search", name: "Project" }]);
    await expect(client.listChats({ pageAll: true })).resolves.toMatchObject([
      { chatId: "oc_list", name: "Listed" },
    ]);
    await expect(client.getChat("oc_get")).resolves.toMatchObject({
      chatId: "oc_get",
      name: "Details",
      external: false,
    });

    expect(capture.invocations[0]?.args).toEqual([
      "--profile",
      "main",
      "im",
      "+chat-search",
      "--query",
      "Project",
      "--page-size",
      "10",
      "--as",
      "bot",
      "--format",
      "json",
    ]);
    expect(capture.invocations[1]?.args).toContain("--page-all");
    expect(capture.invocations[2]?.args).toContain(
      JSON.stringify({ chat_id: "oc_get", user_id_type: "open_id" }),
    );
  });

  it("downloads resources only to safe relative paths", async () => {
    const capture = recordingRunner([{ exitCode: 0, stdout: "", stderr: "" }]);
    const client = new FeishuCliClient({
      profile: "main",
      runner: capture.runner,
    });

    await client.downloadResource({
      messageId: "om_1",
      fileKey: "img_1",
      type: "image",
      output: "attachments/photo.png",
      cwd: "/tmp/bridge-downloads",
    });
    expect(capture.invocations[0]).toMatchObject({
      options: { cwd: "/tmp/bridge-downloads" },
    });
    expect(capture.invocations[0]?.args).toEqual([
      "--profile",
      "main",
      "im",
      "+messages-resources-download",
      "--message-id",
      "om_1",
      "--file-key",
      "img_1",
      "--type",
      "image",
      "--output",
      "attachments/photo.png",
      "--as",
      "bot",
    ]);

    await expect(
      client.downloadResource({
        messageId: "om_1",
        fileKey: "img_1",
        type: "image",
        output: "../escape.png",
      }),
    ).rejects.toThrow(/safe relative path/u);
  });

  it("fetches full message metadata for attachment discovery", async () => {
    const capture = recordingRunner([
      {
        exitCode: 0,
        stdout: JSON.stringify({
          data: {
            messages: [
              {
                message_id: "om_image",
                msg_type: "image",
                content: "[Image: img_v3_key]",
              },
            ],
          },
        }),
        stderr: "",
      },
    ]);
    const client = new FeishuCliClient({
      profile: "main",
      runner: capture.runner,
    });

    await expect(client.getMessages(["om_image"])).resolves.toMatchObject([
      {
        messageId: "om_image",
        messageType: "image",
        content: "[Image: img_v3_key]",
      },
    ]);
    expect(capture.invocations[0]?.args).toContain("+messages-mget");
    expect(capture.invocations[0]?.args).toContain("om_image");
  });

  it("rejects malformed command responses and failed commands", async () => {
    const capture = recordingRunner([
      { exitCode: 0, stdout: "not-json", stderr: "" },
      {
        exitCode: 2,
        stdout: "",
        stderr: `permission denied access_${"token"}=sample-value\nsecret detail`,
      },
    ]);
    const client = new FeishuCliClient({
      profile: "main",
      runner: capture.runner,
    });

    await expect(client.getChat("oc_1")).rejects.toThrow(/invalid JSON/u);
    const failure = await client.listChats().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toContain("permission denied");
    expect(String(failure)).not.toContain("sample-value");
  });
});
