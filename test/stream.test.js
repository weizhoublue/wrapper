const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const log = require("../src/log");
const { createStream } = require("../src/stream");

describe("live stream", () => {
  let originalWrite;
  let output;

  beforeEach(() => {
    output = "";
    originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => { output += chunk; return true; };
  });

  afterEach(() => {
    process.stderr.write = originalWrite;
  });

  it("separates sections and keeps streamed chunks together", () => {
    const live = createStream("a");
    live.emit({ type: "session", text: "s1" });
    live.emit({ type: "session", text: "s1" });
    live.emit({ type: "thinking", text: "Let me ", id: "t1" });
    live.emit({ type: "thinking", text: "look.", id: "t1" });
    live.emit({ type: "tool", text: "bash: ls\n  -l" });
    live.emit({ type: "message", text: "first", id: "m1" });
    live.emit({ type: "message", text: "second", id: "m2" });
    live.close();

    assert.strictEqual(output, "[a] session: s1\n[a] thinking:\nLet me look.\n"
      + "[a] tool: bash: ls -l\n[a] message:\nfirst\nsecond\n");
  });

  it("ends a partial chunk before a debug log line", () => {
    const originalWriteSync = fs.writeSync;
    fs.writeSync = (fd, chunk) => { output += chunk; };
    log.setDebug(true);
    const live = createStream("a");
    try {
      live.emit({ type: "stderr", text: "partial" });
      log.debug("next");
    } finally {
      live.close();
      log.setDebug(false);
      fs.writeSync = originalWriteSync;
    }

    assert.match(output, /^\[a\] stderr:\npartial\n\[wrapper\]/);
  });

  it("survives debug logging while a slow reader blocks stderr", async () => {
    const script = `
      const log = require("./src/log");
      const { createStream } = require("./src/stream");
      log.setDebug(true);
      const live = createStream("a");
      live.emit({ type: "stderr", text: "x".repeat(300000) });
      log.debug("after");
      live.close();
    `;
    const child = spawn(process.execPath, ["-e", script], {
      cwd: path.join(__dirname, ".."), stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    await new Promise((resolve) => setTimeout(resolve, 200));
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const code = await new Promise((resolve) => child.on("close", resolve));

    assert.strictEqual(code, 0);
    assert.match(stderr, /x\n\[wrapper\].* after\n$/);
  });

  for (const [name, body, expected] of [
    ["writes a long debug line in full to a slow reader", `
      log.debug("x".repeat(300000));
    `, /x{300000}\n$/],
    ["survives debug logging after the reader closes stderr", `
      setTimeout(() => { log.debug("a"); log.debug("b"); process.stdout.write("done"); }, 200);
    `, null],
  ]) {
    it(name, async () => {
      const script = `const log = require("./src/log"); require("./src/stream"); log.setDebug(true);${body}`;
      const child = spawn(process.execPath, ["-e", script], {
        cwd: path.join(__dirname, ".."), stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "", stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      const closed = new Promise((resolve) => child.on("close", resolve));
      if (expected) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        child.stderr.on("data", (chunk) => { stderr += chunk; });
      } else {
        child.stderr.destroy();
      }

      assert.strictEqual(await closed, 0);
      if (expected) assert.match(stderr, expected);
      else assert.strictEqual(stdout, "done");
    });
  }

  it("writes nothing after close", () => {
    const live = createStream("a");
    live.close();
    live.emit({ type: "stderr", text: "late" });

    assert.strictEqual(output, "");
    assert.strictEqual(live.hasContent(), false);
  });

  it("reports that a silent agent is still running until stopped", async () => {
    const live = createStream("a", { heartbeatMs: 20 });
    live.startHeartbeat();
    await new Promise((resolve) => setTimeout(resolve, 70));
    live.stopHeartbeat();
    const stopped = output;
    await new Promise((resolve) => setTimeout(resolve, 50));
    live.close();

    assert.match(stopped, /^\[a\] still running \(\d+s without output\)\n/);
    assert.strictEqual(output, stopped);
  });
});
