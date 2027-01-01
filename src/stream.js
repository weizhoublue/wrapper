const log = require("./log");

const HEARTBEAT_MS = 60000;
const TOOL_SUMMARY_MAX = 200;

// A consumer that stops reading stderr must not crash the agent run.
process.stderr.on("error", () => {});

/** Writes the progress of one agent to stderr while it runs. */
function createStream(name, { heartbeatMs = HEARTBEAT_MS } = {}) {
  let open = true;
  let atLineStart = true;
  let section = null;
  let sectionId;
  let sessionId;
  let hasContent = false;
  let lastEventAt = Date.now();
  let lastWriteAt = lastEventAt;
  let timer = null;

  function write(text) {
    process.stderr.write(text);
    atLineStart = text.endsWith("\n");
    lastWriteAt = Date.now();
  }

  function endLine() {
    if (!atLineStart) write("\n");
  }

  function line(text) {
    endLine();
    write(`[${name}] ${text}\n`);
    section = null;
  }

  function emit({ type, text, id }) {
    if (!open || !text) return;
    lastEventAt = Date.now();
    hasContent = true;
    if (type === "session") {
      if (text !== sessionId) line(`session: ${text}`);
      sessionId = text;
    } else if (type === "tool") {
      line(`tool: ${text.replace(/\s+/g, " ").trim().slice(0, TOOL_SUMMARY_MAX)}`);
    } else {
      if (section !== type) {
        line(`${type}:`);
        section = type;
      } else if (id !== sectionId) {
        endLine();
      }
      sectionId = id;
      write(text);
    }
  }

  function stopHeartbeat() {
    clearInterval(timer);
  }

  function startHeartbeat() {
    stopHeartbeat();
    lastEventAt = lastWriteAt = Date.now();
    timer = setInterval(() => {
      if (Date.now() - lastWriteAt < heartbeatMs) return;
      line(`still running (${Math.round((Date.now() - lastEventAt) / 1000)}s without output)`);
    }, Math.min(heartbeatMs, 1000));
    timer.unref();
  }

  // Anything emitted later would land after the [agent session] trailer.
  function close() {
    stopHeartbeat();
    endLine();
    open = false;
    log.setBeforeWrite(null);
  }

  // Keep debug log lines from being appended to a partial chunk.
  log.setBeforeWrite(endLine);

  return { emit, line, startHeartbeat, stopHeartbeat, close, hasContent: () => hasContent };
}

module.exports = { createStream };
