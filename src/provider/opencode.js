const { spawn } = require("child_process");
const crypto = require("crypto");
const readline = require("readline");
const log = require("../log");
const { splitCommand } = require("../command");

function which(cmd) {
  const { spawnSync } = require("child_process");
  const result = spawnSync("which", [cmd], { stdio: "pipe" });
  return result.status === 0 ? result.stdout.toString().trim() : null;
}

function extractText(events) {
  const parts = [];
  for (const e of events) {
    if (e.type === "text" && e.part?.text) {
      parts.push(e.part.text);
    }
  }
  return parts.join("");
}

function extractErrors(events) {
  const parts = [];
  for (const e of events) {
    if (e.type === "error") {
      // v2 error shape: { type: "provider.quota", message, status?, response? }
      const { type, message } = e.error || {};
      const msg = message ? (type ? `${type}: ${message}` : message) : JSON.stringify(e.error);
      if (msg) parts.push(msg);
    }
  }
  return parts.join("\n");
}

function extractThinking(events) {
  const parts = [];
  for (const e of events) {
    if (e.type === "reasoning" && e.part?.text) {
      parts.push(e.part.text);
    }
  }
  return parts.join("\n");
}

// Pass an opencode event on to the live output.
function emitEvent(e, onEvent) {
  const part = e.part;
  if (e.sessionID) onEvent({ type: "session", text: e.sessionID });
  if (e.type === "reasoning") {
    onEvent({ type: "thinking", text: part?.text, id: part?.id });
  } else if (e.type === "text") {
    onEvent({ type: "message", text: part?.text, id: part?.id });
  } else if (e.type === "tool_use") {
    const input = part?.state?.input;
    const title = part?.state?.title;
    const detail = input?.command || input?.filePath || input?.path || (title !== part?.tool && title);
    onEvent({ type: "tool", text: [part?.tool || "tool", detail].filter(Boolean).join(": ") });
  } else if (e.type === "error") {
    onEvent({ type: "stderr", text: `${extractErrors([e])}\n` });
  }
}

function extractSessionId(events) {
  for (const e of events) {
    if (e.sessionID) return e.sessionID;
  }
  return null;
}

function inferExitCode(events, exitCode, timedOut) {
  if (timedOut) return 1;
  if (events.some((e) => e.type === "error")) return exitCode || 1;
  return exitCode || 0;
}

const REQUIRED_FLAGS = ["--auto"];

// opencode v2 rejects repeated flags, so match both "--flag value" and "--flag=value".
function findFlag(args, ...names) {
  return args.findIndex((a) => names.some((n) => a === n || a.startsWith(`${n}=`)));
}

function ensureFlags(args, resume) {
  const out = [...args];

  if (!out.includes("run")) {
    out.unshift("run");
  }

  const fmtIdx = findFlag(out, "--format");
  if (fmtIdx === -1) {
    const runIdx = out.indexOf("run");
    out.splice(runIdx + 1, 0, "--format", "json");
  } else if (out[fmtIdx].includes("=")) {
    out[fmtIdx] = "--format=json";
  } else if (out[fmtIdx + 1] !== "json") {
    out[fmtIdx + 1] = "json";
  }

  for (const flag of REQUIRED_FLAGS) {
    if (findFlag(out, flag) === -1) {
      out.push(flag);
    }
  }

  // Without it, run --format json emits no reasoning events.
  if (findFlag(out, "--thinking", "--no-thinking") === -1) {
    out.push("--thinking");
  }

  // Use a private server instead of a running background service, so the
  // server reads our env/config, matches the client version and exits with the run.
  // opencode rejects --standalone combined with --server.
  if (findFlag(out, "--standalone", "--server") === -1) {
    out.push("--standalone");
  }

  if (resume && findFlag(out, "--session", "-s") === -1) {
    out.push("--session", resume);
  }

  return out;
}

async function createSession({ command, timeout, resume, onEvent }) {
  const { command: cmd, args: baseArgs } = splitCommand(command);

  const resolved = which(cmd);
  if (!resolved) {
    throw new Error(`command not found: ${cmd}`);
  }

  const safeArgs = ensureFlags(baseArgs, resume);
  log.debug("opencode: resolved=%s baseArgs=%j safeArgs=%j", resolved, baseArgs, safeArgs);

  // A run killed before its first event reports no session id, so choose one
  // up front to let -r retries continue the same session. It becomes sessionId
  // only on timeout, so a run that fails to start reports no session.
  let presetSessionId = null;
  if (!resume && findFlag(safeArgs, "--session", "-s", "--continue", "-c") === -1) {
    presetSessionId = `ses_${crypto.randomBytes(13).toString("hex")}`;
  }

  return {
    cmd,
    baseArgs: safeArgs,
    sessionId: resume || null,
    presetSessionId,
    onEvent,
    deadline: timeout > 0 ? Date.now() + timeout * 1000 : Infinity,
    closed: false,
  };
}

async function send(session, prompt) {
  if (session.closed) throw new Error("session closed");

  const args = [...session.baseArgs];
  const targetId = session.sessionId || session.presetSessionId;
  if (targetId && findFlag(args, "--session", "-s") === -1) {
    args.push("--session", targetId);
  }
  args.push(prompt);

  log.debug("opencode: spawning %s %j", session.cmd, args);

  return new Promise((resolve, reject) => {
    const child = spawn(session.cmd, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env },
    });

    const events = [];
    let childStderr = "";
    let timedOut = false;
    let timer = null;
    let settled = false;

    function settle(result) {
      if (settled) return;
      settled = true;
      resolve(result);
    }

    function killChild() {
      try { child.kill("SIGTERM"); } catch {}
      setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 2000).unref();
    }

    // Destroy stdio pipes so that descendant processes that inherited the pipe
    // fd do not keep the Node.js event loop alive after we settle.
    function drainAndUnref() {
      try { rl.close(); } catch {}
      try { child.stdout.destroy(); } catch {}
      try { child.stderr.destroy(); } catch {}
      try { child.unref(); } catch {}
    }

    if (session.deadline !== Infinity) {
      const remaining = session.deadline - Date.now();
      if (remaining <= 0) {
        // Child already spawned; kill it and resolve without waiting for close.
        timedOut = true;
        killChild();
        child.on("error", () => {});
        try { child.stdout.destroy(); } catch {}
        try { child.stderr.destroy(); } catch {}
        try { child.unref(); } catch {}
        session.sessionId = targetId;
        settle({ stdout: "", stderr: "", sessionId: targetId, exitCode: 1, timedOut: true });
        return;
      }
      timer = setTimeout(() => {
        timedOut = true;
        killChild();
        // Resolve immediately. Do NOT wait for child.on("close"): if opencode's
        // tool subprocesses inherited the pipe fd they will keep it open even
        // after opencode is SIGKILL'd, so "close" may never fire.
        const stdout = extractText(events);
        const thinking = extractThinking(events);
        const stderr = extractErrors(events) || childStderr.trim();
        const sessionId = extractSessionId(events) || targetId;
        session.sessionId = sessionId;
        log.debug("opencode: timeout sessionId=%s stdoutLen=%d stderrLen=%d",
          sessionId, stdout.length, stderr.length);
        drainAndUnref();
        settle({ stdout, thinking, stderr: stderr || undefined, sessionId, exitCode: 1, timedOut: true });
      }, remaining);
    }

    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      try {
        const event = JSON.parse(line);
        events.push(event);
        if (session.onEvent) emitEvent(event, session.onEvent);
      } catch {
        log.debug("opencode: non-JSON line: %s", line.slice(0, 80));
      }
    });

    child.stderr.on("data", (chunk) => {
      childStderr += chunk.toString();
      session.onEvent?.({ type: "stderr", text: chunk.toString() });
    });

    child.on("close", (exitCode) => {
      if (timer) clearTimeout(timer);

      const stdout = extractText(events);
      const thinking = extractThinking(events);
      const stderr = extractErrors(events) || childStderr.trim();
      const sessionId = extractSessionId(events) || session.sessionId;
      session.sessionId = sessionId;

      log.debug("opencode: exitCode=%d sessionId=%s stdoutLen=%d stderrLen=%d timedOut=%s",
        exitCode, sessionId, stdout.length, stderr.length, timedOut);

      settle({
        stdout,
        thinking,
        stderr: stderr || undefined,
        sessionId,
        exitCode: inferExitCode(events, exitCode, timedOut),
        timedOut,
      });
    });

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      if (!settled) reject(err);
    });
  });
}

async function closeSession(session) {
  if (session.closed) return;
  session.closed = true;
  log.debug("opencode: session closed");
}

async function run(opts) {
  const session = await createSession(opts);
  try {
    return await send(session, opts.prompt);
  } finally {
    await closeSession(session);
  }
}

module.exports = {
  createSession,
  send,
  closeSession,
  run,
  ensureFlags,
  extractText,
  extractErrors,
  extractThinking,
  extractSessionId,
  inferExitCode,
  splitCommand,
};
