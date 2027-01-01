const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  createSession,
  closeSession,
  extractText,
  extractThinking,
  inferAcpExitCode,
  splitCommand,
  send,
  terminateChild,
} = require("../../src/provider/acp");

describe("ACP - extractText", () => {
  it("extracts text from agent_message_chunk notifications", () => {
    const notifications = [
      {
        type: "session_update",
        params: {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Hello " },
          },
        },
      },
      {
        type: "session_update",
        params: {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "World" },
          },
        },
      },
    ];
    assert.strictEqual(extractText(notifications, null), "Hello World");
  });

  it("extracts text from response content blocks", () => {
    const response = {
      stopReason: "end_turn",
      content: [
        { type: "text", text: "Hello " },
        { type: "text", text: "World" },
      ],
    };
    assert.strictEqual(extractText([], response), "Hello World");
  });

  it("combines notification and response text", () => {
    const notifications = [
      {
        type: "session_update",
        params: {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "streaming " },
          },
        },
      },
    ];
    const response = {
      stopReason: "end_turn",
      content: [{ type: "text", text: "final" }],
    };
    assert.strictEqual(extractText(notifications, response), "streaming final");
  });

  it("ignores non-text notification types", () => {
    const notifications = [
      {
        type: "session_update",
        params: {
          update: {
            sessionUpdate: "tool_call",
            title: "reading file",
            status: "completed",
          },
        },
      },
      {
        type: "session_update",
        params: {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "answer" },
          },
        },
      },
    ];
    assert.strictEqual(extractText(notifications, null), "answer");
  });

  it("returns empty string for empty input", () => {
    assert.strictEqual(extractText([], null), "");
    assert.strictEqual(extractText([], {}), "");
    assert.strictEqual(extractText([], { content: [] }), "");
  });

  it("ignores non-text content blocks in response", () => {
    const response = {
      stopReason: "end_turn",
      content: [
        { type: "text", text: "a" },
        { type: "tool_call", name: "read", input: {} },
        { type: "text", text: "b" },
      ],
    };
    assert.strictEqual(extractText([], response), "ab");
  });
});

describe("ACP - extractThinking", () => {
  it("extracts thinking from agent_thought_chunk notifications", () => {
    const notifications = [
      {
        type: "session_update",
        params: {
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { thought: "Let me analyze..." },
          },
        },
      },
    ];
    assert.strictEqual(extractThinking(notifications, null), "Let me analyze...");
  });

  it("joins streamed text chunks and separates messages", () => {
    const chunk = (messageId, text) => ({
      type: "session_update",
      params: { update: {
        sessionUpdate: "agent_thought_chunk", messageId, content: { type: "text", text },
      } },
    });
    assert.strictEqual(
      extractThinking([chunk("a", "I've"), chunk("a", " got it"), chunk("b", "Next")], null),
      "I've got it\nNext",
    );
  });

  it("extracts thinking from response reasoning blocks", () => {
    const response = {
      stopReason: "end_turn",
      content: [
        { type: "reasoning", reasoning: "step 1" },
        { type: "reasoning", reasoning: "step 2" },
      ],
    };
    assert.strictEqual(extractThinking([], response), "step 1step 2");
  });

  it("extracts thinking from response thinking blocks", () => {
    const response = {
      stopReason: "end_turn",
      content: [{ type: "thinking", thinking: "thought" }],
    };
    assert.strictEqual(extractThinking([], response), "thought");
  });

  it("returns empty when no thinking content", () => {
    const notifications = [
      {
        type: "session_update",
        params: {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "plain text" },
          },
        },
      },
    ];
    assert.strictEqual(extractThinking(notifications, null), "");
  });
});

describe("ACP - inferAcpExitCode", () => {
  it("returns 0 for successful end_turn with normal output", () => {
    assert.strictEqual(
      inferAcpExitCode("copilot", { stopReason: "end_turn" }, "hello", ""),
      0,
    );
  });

  it("returns 1 for non-end_turn stopReason", () => {
    assert.strictEqual(
      inferAcpExitCode("copilot", { stopReason: "refusal" }, "no", ""),
      1,
    );
  });

  it("returns 1 when stdout starts with Error:", () => {
    assert.strictEqual(
      inferAcpExitCode(
        "copilot",
        { stopReason: "end_turn" },
        "Error: You have exceeded your monthly quota (Request ID: x)",
        "",
      ),
      1,
    );
  });

  it("returns 1 when stdout starts with provider limit message", () => {
    assert.strictEqual(
      inferAcpExitCode(
        "copilot",
        { stopReason: "end_turn" },
        "You have exceeded your monthly quota (Request ID: x)",
        "",
      ),
      1,
    );
  });

  it("returns 1 for a current Copilot AI credits message", () => {
    assert.strictEqual(
      inferAcpExitCode(
        "copilot",
        { stopReason: "end_turn" },
        "You've run out of your included AI credits for the month.",
        "",
      ),
      1,
    );
  });

  it("returns 0 when limit phrase appears only mid-output", () => {
    assert.strictEqual(
      inferAcpExitCode(
        "copilot",
        { stopReason: "end_turn" },
        "Docs mention You have exceeded your monthly quota in billing FAQ.",
        "",
      ),
      0,
    );
  });
});

describe("ACP - Error: detection", () => {
  async function runTurn(provider, ...messages) {
    const client = { notifications: [] };
    const push = (sessionUpdate, text, messageId) => client.notifications.push({
      type: "session_update",
      params: { update: { sessionUpdate, messageId, content: { type: "text", text } } },
    });
    return send({
      closed: false,
      client,
      deadline: Infinity,
      childStderr: () => "",
      sessionId: "session-1",
      provider,
      childExitCode: () => null,
      connection: {
        prompt: async () => {
          push("agent_thought_chunk", "Error: only a thought", "t1");
          for (const [text, messageId] of messages) push("agent_message_chunk", text, messageId);
          return { stopReason: "end_turn" };
        },
      },
    }, "hello");
  }

  it("ignores Error: lines in Copilot replies and thinking", async () => {
    const result = await runTurn("copilot", ["The log shows:\nError: disk full", "m1"]);
    assert.strictEqual(result.exitCode, 0);
    assert.strictEqual(result.thinking, "Error: only a thought");
    assert.strictEqual(result.stderr, "");
  });

  it("detects a Copilot error chunk that follows a notice chunk", async () => {
    const result = await runTurn("copilot", ["Warning: notice"], ["Error: 400 bad request"]);
    assert.strictEqual(result.exitCode, 1);
  });

  it("ignores a Copilot reply that starts with quota text", async () => {
    const result = await runTurn("copilot", ["You've reached your weekly rate limit means...", "m1"]);
    assert.strictEqual(result.exitCode, 0);
  });

  it("detects a Copilot quota notice without the Error: prefix", async () => {
    const result = await runTurn("copilot", ["Info: notice"], ["You've reached your weekly rate limit."]);
    assert.strictEqual(result.exitCode, 1);
  });

  it("detects only the trailing indented error chunk from Cursor", async () => {
    const reply = await runTurn("cursor", ["The log shows:\n"], ["Error: disk full"]);
    assert.strictEqual(reply.exitCode, 0);
    const failed = await runTurn("cursor", ["partial answer"], ["  Error: ConnectError: reset"]);
    assert.strictEqual(failed.exitCode, 1);
  });
});

describe("ACP - timeout recovery", () => {
  it("cancels the turn, keeps the process and returns partial output", async () => {
    const client = { notifications: [] };
    const signals = [];
    let finishPrompt;
    const session = {
      closed: false,
      client,
      deadline: Date.now() + 50,
      childStderr: () => "",
      sessionId: "session-1",
      provider: "copilot",
      childExitCode: () => null,
      child: { kill: (sig) => signals.push(sig) },
      connection: {
        prompt: () => new Promise((resolve) => {
          client.notifications.push({ type: "session_update", params: { update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "partial" },
            messageId: "m1",
          } } });
          finishPrompt = resolve;
        }),
        cancel: async () => {
          client.notifications.push({ type: "session_update", params: { update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Info: Operation cancelled by user" },
          } } });
          finishPrompt({ stopReason: "cancelled" });
        },
      },
    };

    const result = await send(session, "hello");

    assert.strictEqual(result.timedOut, true);
    assert.strictEqual(result.stdout, "partial");
    assert.deepStrictEqual(signals, []);
    assert.ok(!session.broken);
  });

  it("restarts the agent and loads the same session when cancel fails", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wrapper-acp-"));
    const agent = path.join(dir, "agent.js");
    // First process hangs and dies on cancel; a process that loaded the session answers.
    fs.writeFileSync(agent, `
      let loaded = "";
      const write = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
      require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        if (method === "initialize") write({ id, result: { protocolVersion: 1 } });
        if (method === "session/new") write({ id, result: { sessionId: "s1" } });
        if (method === "session/load") { loaded = params.sessionId; write({ id, result: {} }); }
        if (method === "session/cancel") process.exit(0);
        if (method === "session/prompt" && loaded) {
          write({ method: "session/update", params: { sessionId: loaded, update: {
            sessionUpdate: "agent_message_chunk", messageId: "m1",
            content: { type: "text", text: "resumed " + loaded } } } });
          write({ id, result: { stopReason: "end_turn" } });
        }
      });
    `);

    const session = await createSession({ command: `node ${agent}`, timeout: 10 });
    try {
      session.deadline = Date.now() + 200;
      const first = await send(session, "hello");
      assert.strictEqual(first.timedOut, true);

      session.deadline = Date.now() + 10_000;
      const second = await send(session, "hello");
      assert.strictEqual(second.stdout, "resumed s1");
      assert.strictEqual(second.exitCode, 0);
    } finally {
      await closeSession(session);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a timeout when reloading the session exceeds the deadline", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wrapper-acp-"));
    const agent = path.join(dir, "agent.js");
    // Answers initialize only, so session/load never returns.
    fs.writeFileSync(agent, `
      require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        if (method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } }) + "\\n");
        }
      });
    `);

    try {
      const result = await send({
        closed: false,
        broken: true,
        command: `node ${agent}`,
        provider: "copilot",
        sessionId: "s1",
        deadline: Date.now() + 500,
        childStderr: () => "",
      }, "hello");
      assert.strictEqual(result.timedOut, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ACP - splitCommand", () => {
  it("splits command without args", () => {
    const result = splitCommand("codex");
    assert.deepStrictEqual(result, { command: "codex", args: [] });
  });

  it("splits command with args", () => {
    const result = splitCommand("copilot --acp --verbose");
    assert.deepStrictEqual(result, {
      command: "copilot",
      args: ["--acp", "--verbose"],
    });
  });

  it("trims whitespace", () => {
    const result = splitCommand("  codex --model gpt-5  ");
    assert.deepStrictEqual(result, {
      command: "codex",
      args: ["--model", "gpt-5"],
    });
  });
});

describe("ACP - live events", () => {
  it("reports progress of the prompt but not the replayed history", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wrapper-acp-"));
    const agent = path.join(dir, "agent.js");
    fs.writeFileSync(agent, `
      const write = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
      const update = (u) => write({ method: "session/update", params: { sessionId: "s1", update: u } });
      const chunk = (sessionUpdate, messageId, text) =>
        update({ sessionUpdate, messageId, content: { type: "text", text } });
      require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        if (method === "initialize") write({ id, result: { protocolVersion: 1 } });
        if (method === "session/load") { chunk("agent_message_chunk", "m0", "old"); write({ id, result: {} }); }
        if (method === "session/prompt") {
          process.stderr.write("warn\\n");
          chunk("agent_thought_chunk", "t1", "hmm");
          update({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Run tests",
            rawInput: { command: "npm test" } });
          chunk("agent_message_chunk", "m1", "done");
          chunk("agent_message_chunk", undefined, "Info: a");
          chunk("agent_message_chunk", undefined, "Warning: b\\n");
          setTimeout(() => write({ id, result: { stopReason: "end_turn" } }), 100);
        }
      });
    `);

    const events = [];
    const session = await createSession({
      command: `node ${agent}`, timeout: 10, resume: "s1", onEvent: (e) => events.push(e),
    });
    try {
      await send(session, "hello");
      assert.deepStrictEqual(events.filter((e) => e.type !== "stderr"), [
        { type: "session", text: "s1" },
        { type: "thinking", text: "hmm", id: "t1" },
        { type: "tool", text: "Run tests: npm test" },
        { type: "message", text: "done", id: "m1" },
        { type: "message", text: "Info: a\n", id: undefined },
        { type: "message", text: "Warning: b\n", id: undefined },
      ]);
      assert.deepStrictEqual(events.filter((e) => e.type === "stderr"), [{ type: "stderr", text: "warn\n" }]);
    } finally {
      await closeSession(session);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ACP - session lifecycle", () => {
  it("does not send a prompt after its deadline expires", async () => {
    let promptCalled = false;
    const result = await send({
      closed: false,
      client: { notifications: [] },
      deadline: Date.now() - 1,
      childStderr: () => "",
      sessionId: "session-1",
      provider: "copilot",
      childExitCode: () => null,
      connection: {
        prompt: async () => {
          promptCalled = true;
          return { stopReason: "end_turn", content: [] };
        },
      },
    }, "hello");

    assert.strictEqual(promptCalled, false);
    assert.strictEqual(result.timedOut, true);
  });

  it("clears its timeout after a prompt completes", async () => {
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    const timer = {};
    let clearedTimer;
    global.setTimeout = () => timer;
    global.clearTimeout = (value) => { clearedTimer = value; };

    try {
      await send({
        closed: false,
        client: { notifications: [] },
        deadline: Date.now() + 60_000,
        childStderr: () => "",
        sessionId: "session-1",
        provider: "copilot",
        childExitCode: () => null,
        connection: {
          prompt: async () => ({ stopReason: "end_turn", content: [] }),
        },
      }, "hello");
    } finally {
      global.setTimeout = originalSetTimeout;
      global.clearTimeout = originalClearTimeout;
    }

    assert.strictEqual(clearedTimer, timer);
  });

  it("terminates a child process with SIGTERM", () => {
    const signals = [];
    terminateChild({ kill: (signal) => signals.push(signal) });
    assert.deepStrictEqual(signals, ["SIGTERM"]);
  });

  it("kills child process immediately when timeout fires before prompt responds", async () => {
    // Verify the fix: when a prompt hangs past the deadline the child is
    // SIGTERM'd so that abandoned responsePromises don't leave a zombie process.
    const childKillSignals = [];
    const mockChild = { kill: (sig) => childKillSignals.push(sig || "SIGTERM") };

    const result = await send({
      closed: false,
      client: { notifications: [] },
      deadline: Date.now() + 150,
      childStderr: () => "",
      sessionId: "session-kill",
      provider: "copilot",
      childExitCode: () => null,
      child: mockChild,
      connection: {
        prompt: () => new Promise(() => {}), // hangs forever
      },
    }, "hello");

    assert.strictEqual(result.timedOut, true, "should report timedOut");
    assert.strictEqual(result.sessionId, "session-kill");
    assert.ok(childKillSignals.includes("SIGTERM"),
      `expected SIGTERM on child, got: ${JSON.stringify(childKillSignals)}`);
  });
});
