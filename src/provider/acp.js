const { spawn } = require("child_process");
const { Writable, Readable } = require("stream");
const fs = require("fs");
const path = require("path");
const acp = require("@agentclientprotocol/sdk");
const log = require("../log");
const { LimitMsg } = require("../limit-msg");
const { splitCommand } = require("../command");

const CANCEL_GRACE_MS = 5000;

const AUTH_PATTERNS = [
  /unauthorized/i,
  /not authenticated/i,
  /authentication required/i,
  /auth_required/i,
  /login required/i,
  /please log in/i,
  /run\s+.*\s+login/i,
];

const AUTH_HINTS = {
  cursor: "Run: agent login\n  Or set: CURSOR_API_KEY",
  copilot: "Run: copilot (ensure GitHub Copilot CLI is authenticated)",
};

function isAuthError(err, childStderr = "") {
  const text = [err?.message, err?.code, String(childStderr)].filter(Boolean).join(" ");
  return AUTH_PATTERNS.some((re) => re.test(text));
}

function formatAuthHint(provider) {
  const hint = AUTH_HINTS[provider] || `Authenticate your ${provider} CLI`;
  return `Authentication required for ${provider}.\n  ${hint}`;
}

function wrapAcpError(provider, err, childStderr = "") {
  if (!isAuthError(err, childStderr)) return err;
  return new Error(formatAuthHint(provider));
}

class NonInteractiveClient {
  constructor() {
    this.notifications = [];
  }

  async requestPermission(params) {
    log.debug("acp: permission requested name=%s options=%d",
      params.toolCall?.title || "(none)", params.options?.length || 0);

    const allowOption = params.options?.find((o) =>
      o.kind === "allow" || o.kind === "always_allow"
    ) || params.options?.[0];

    if (allowOption) {
      this.notifications.push({ type: "permission", params, outcome: "allow" });
      return { outcome: { outcome: "selected", optionId: allowOption.optionId } };
    }
    this.notifications.push({ type: "permission", params, outcome: "cancelled" });
    return { outcome: { outcome: "cancelled" } };
  }

  async sessionUpdate(params) {
    this.notifications.push({ type: "session_update", params });
    if (this.onEvent) emitUpdate(params.update, this.onEvent, this.provider);
  }

  async readTextFile(params) {
    try {
      const content = fs.readFileSync(params.path, "utf8");
      return { content };
    } catch {
      throw new acp.RequestError.resourceNotFound(params.path);
    }
  }

  async writeTextFile(params) {
    fs.mkdirSync(path.dirname(params.path), { recursive: true });
    fs.writeFileSync(params.path, params.content, "utf8");
    return {};
  }
}

class CursorNonInteractiveClient extends NonInteractiveClient {
  async askQuestion(params) {
    log.debug("acp: cursor/ask_question title=%s questions=%d",
      params.title || "(none)", params.questions?.length || 0);
    const answers = (params.questions || []).map((q) => ({
      questionId: q.id,
      selectedOptionIds: q.options?.[0]?.id ? [q.options[0].id] : [],
    }));
    return { outcome: { outcome: "answered", answers } };
  }

  async createPlan(params) {
    log.debug("acp: cursor/create_plan name=%s", params.name || "(none)");
    return { outcome: { outcome: "accepted" } };
  }

  async updateTodos(params) {
    log.debug("acp: cursor/update_todos count=%d merge=%s",
      params.todos?.length || 0, params.merge);
  }

  async task(params) {
    log.debug("acp: cursor/task description=%s", params.description || "(none)");
  }

  async generateImage(params) {
    log.debug("acp: cursor/generate_image desc=%s",
      (params.description || "(none)").slice(0, 60));
  }
}

// Pass a session update on to the live output.
function emitUpdate(update, onEvent, provider) {
  const id = update?.messageId;
  const content = update?.content;
  if (update?.sessionUpdate === "agent_thought_chunk") {
    onEvent({ type: "thinking", text: content?.text || content?.thought, id });
  } else if (update?.sessionUpdate === "agent_message_chunk" && content?.type === "text") {
    let { text } = content;
    // Copilot sends each notice whole and without a messageId: one per line.
    if (provider === "copilot" && !id && text && !text.endsWith("\n")) text += "\n";
    onEvent({ type: "message", text, id });
  } else if (update?.sessionUpdate === "tool_call") {
    const title = update.title || update.kind || "tool";
    const command = update.rawInput?.command;
    const text = typeof command === "string" && !title.includes(command) ? `${title}: ${command}` : title;
    onEvent({ type: "tool", text });
  }
}

function which(cmd) {
  const { spawnSync } = require("child_process");
  const result = spawnSync("which", [cmd], { stdio: "pipe" });
  return result.status === 0 ? result.stdout.toString().trim() : null;
}

function extractText(notifications, response) {
  const parts = [];

  for (const n of notifications) {
    if (n.type !== "session_update") continue;
    const update = n.params?.update;
    if (!update) continue;

    if (update.sessionUpdate === "agent_message_chunk") {
      const c = update.content;
      if (c?.type === "text" && c.text) parts.push(c.text);
    }
  }

  for (const block of response?.content || []) {
    if (block.type === "text" && block.text) parts.push(block.text);
  }

  return parts.join("");
}

/**
 * Pick the message chunks that can report a failure. Model replies may contain
 * "Error:" lines too, and each agent marks its own failures differently.
 */
function extractErrorText(provider, notifications) {
  const chunks = notifications
    .map((n) => n.params?.update)
    .filter((u) => u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text");

  // Copilot: model replies carry a messageId, failures do not.
  if (provider === "copilot") {
    return chunks.filter((u) => !u.messageId).map((u) => u.content.text).join("\n");
  }
  // Cursor: a failed prompt ends with a separate chunk indented by two spaces.
  if (provider === "cursor") {
    const last = chunks.at(-1)?.content.text || "";
    return last.startsWith("  Error: ") ? last : "";
  }
  return "";
}

/** Map ACP prompt result to a process exit code for wrapper / CI. */
function inferAcpExitCode(provider, response, stdout, childStderr, errorText = stdout) {
  const stopReason = response?.stopReason;
  if (stopReason && stopReason !== "end_turn") {
    return 1;
  }

  const out = (stdout || "").trim();
  const errOut = (childStderr || "").trim();

  if (/^Error:/m.test((errorText || "").trim()) || /^Error:/m.test(errOut)) {
    return 1;
  }

  const pattern = LimitMsg[provider];
  if (pattern) {
    const re = new RegExp(`^(?:${pattern})`, "i");
    // Copilot's error text holds one notice per line and no model reply.
    const isCopilot = provider === "copilot";
    const replyRe = new RegExp(`^(?:Error:\\s*)?(?:${pattern})`, isCopilot ? "im" : "i");
    if (replyRe.test(isCopilot ? (errorText || "").trim() : out)) return 1;
    if (errOut && re.test(errOut)) return 1;
  }

  return 0;
}

function extractThinking(notifications, response) {
  const parts = [];
  let lastMessageId;

  for (const n of notifications) {
    if (n.type !== "session_update") continue;
    const update = n.params?.update;
    if (!update) continue;

    if (update.sessionUpdate === "agent_thought_chunk") {
      const text = update.content?.text || update.content?.thought;
      if (!text) continue;
      if (parts.length && update.messageId !== lastMessageId) parts.push("\n");
      parts.push(text);
      lastMessageId = update.messageId;
    }
  }

  for (const block of response?.content || []) {
    if (block.type === "reasoning" || block.type === "thinking") {
      const text = block.reasoning || block.thinking || block.text || "";
      if (text) parts.push(text);
    }
  }

  return parts.join("");
}

async function createSession({ command, timeout, resume, provider = "copilot", onEvent }) {
  const { command: cmd, args } = splitCommand(command);

  const resolved = which(cmd);
  if (!resolved) {
    throw new Error(`command not found: ${cmd}`);
  }
  log.debug("acp: resolved command=%s args=%j provider=%s", resolved, args, provider);

  const child = spawn(cmd, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env },
  });

  let childStderr = "";
  child.stderr.on("data", (chunk) => {
    childStderr += chunk.toString();
    onEvent?.({ type: "stderr", text: chunk.toString() });
  });

  let childExitCode = null;
  child.on("exit", (code) => {
    if (code !== null) childExitCode = code;
  });

  let childError = null;
  child.on("error", (err) => { childError = err; });

  const ClientClass = provider === "cursor" ? CursorNonInteractiveClient : NonInteractiveClient;
  const client = new ClientClass();
  client.provider = provider;
  const stream = acp.ndJsonStream(
    Writable.toWeb(child.stdin),
    Readable.toWeb(child.stdout),
  );
  const connection = new acp.ClientSideConnection((_agent) => client, stream);

  const deadline = timeout > 0 ? Date.now() + timeout * 1000 : Infinity;

  try {
    if (childError) {
      throw childError;
    }

    const initResult = await withDeadline(
      connection.initialize({
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
        },
      }),
      deadline,
    );
    log.debug("acp: initialized v%d agent=%s", initResult.protocolVersion,
      JSON.stringify(initResult.agentInfo));

    if (provider === "cursor") {
      await withDeadline(
        connection.authenticate({ methodId: "cursor_login" }),
        deadline,
      );
      log.debug("acp: cursor authenticate ok");
    }

    let sessionId;
    if (resume) {
      await withDeadline(
        connection.loadSession({ sessionId: resume, cwd: process.cwd(), mcpServers: [] }),
        deadline,
      );
      sessionId = resume;
      log.debug("acp: loaded session id=%s", sessionId);
    } else {
      const sessionResult = await withDeadline(
        connection.newSession({ cwd: process.cwd(), mcpServers: [] }),
        deadline,
      );
      sessionId = sessionResult.sessionId;
      log.debug("acp: new session id=%s", sessionId);
    }
    onEvent?.({ type: "session", text: sessionId });

    return {
      child,
      connection,
      client,
      sessionId,
      onEvent,
      provider,
      command,
      cmd,
      args,
      childStderr: () => childStderr,
      childExitCode: () => childExitCode,
      childError: () => childError,
      deadline,
      closed: false,
    };
  } catch (err) {
    terminateChild(child);
    const wrapped = wrapAcpError(provider, err, childStderr);
    if (childStderr.trim()) {
      try {
        wrapped.message = `${wrapped.message}. Stderr:\n${childStderr.trim()}`;
      } catch {
        const newErr = new Error(`${wrapped.message}. Stderr:\n${childStderr.trim()}`);
        newErr.code = wrapped.code;
        throw newErr;
      }
    }
    throw wrapped;
  }
}

function collectOutput(session, response) {
  const stdout = extractText(session.client.notifications, response);
  const thinking = extractThinking(session.client.notifications, response);
  return { stdout, thinking, stderr: session.childStderr() };
}

// Replace a killed agent process with a new one that loads the same session.
async function reconnect(session) {
  const { command, provider, sessionId, deadline } = session;
  const timeout = deadline === Infinity ? 0 : Math.max(0.001, (deadline - Date.now()) / 1000);
  log.debug("acp: reconnecting session id=%s", sessionId);
  const fresh = await createSession({
    command, provider, timeout, resume: sessionId, onEvent: session.onEvent,
  });
  Object.assign(session, fresh, { deadline, broken: false });
}

/**
 * Cancel the in-flight turn so the next attempt can reuse the connection.
 * An agent that does not respond is killed and replaced on the next send.
 */
async function cancelPrompt(session, responsePromise) {
  try {
    await withDeadline(
      Promise.all([
        session.connection.cancel({ sessionId: session.sessionId }),
        responsePromise,
      ]),
      Date.now() + CANCEL_GRACE_MS,
    );
    log.debug("acp: prompt cancelled");
  } catch (err) {
    log.debug("acp: cancel failed (%s) - killing child process", err.message);
    session.broken = true;
    terminateChild(session.child);
    const { child } = session;
    setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 2000).unref();
  }
}

async function send(session, prompt) {
  if (session.closed) throw new Error("session closed");

  if (session.broken) {
    try {
      await reconnect(session);
    } catch (err) {
      if (!/^(acp request timed out|deadline exceeded)/.test(err.message)) throw err;
      return { stdout: "", stderr: session.childStderr(), sessionId: session.sessionId, exitCode: 1, timedOut: true };
    }
  }

  session.client.notifications.length = 0;

  log.debug("acp: command=%s args=%j sending prompt=%s", session.cmd, session.args, prompt.slice(0, 80));

  const timeoutMs = session.deadline === Infinity
    ? null
    : session.deadline - Date.now();

  if (timeoutMs !== null && timeoutMs <= 0) {
    return { stdout: "", stderr: session.childStderr(), sessionId: session.sessionId, exitCode: 1, timedOut: true };
  }

  let responsePromise;
  try {
    // Set only while prompting: session/load replays the earlier turns.
    session.client.onEvent = session.onEvent;
    responsePromise = session.connection.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: prompt }],
    });

    let response;
    if (timeoutMs !== null) {
      let timer;
      try {
        response = await Promise.race([
          responsePromise,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    } else {
      response = await responsePromise;
    }

    session.client.onEvent = null;
    const { stdout, thinking, stderr } = collectOutput(session, response);

    let exitCode = inferAcpExitCode(
      session.provider, response, stdout, session.childStderr(),
      extractErrorText(session.provider, session.client.notifications),
    );
    const childCode = session.childExitCode?.();
    if (childCode !== null && childCode !== 0) {
      exitCode = childCode;
    }

    log.debug("acp: stopReason=%s exitCode=%d stdoutLen=%d",
      response.stopReason, exitCode, stdout.length);

    return { stdout, thinking, stderr, sessionId: session.sessionId, exitCode };
  } catch (err) {
    session.client.onEvent = null;
    if (err.message === "timeout") {
      log.debug("acp: timeout - cancelling prompt");
      // Snapshot first: agents may emit a "cancelled" notice while cancelling.
      const partial = collectOutput(session);
      await cancelPrompt(session, responsePromise);
      return { ...partial, sessionId: session.sessionId, exitCode: 1, timedOut: true };
    }
    throw wrapAcpError(session.provider, err, session.childStderr());
  }
}

async function closeSession(session) {
  if (session.closed) return;
  session.closed = true;
  log.debug("acp: closing");
  terminateChild(session.child);
  setTimeout(() => {
    try { session.child.kill("SIGKILL"); } catch {}
  }, 2000).unref();
}

function terminateChild(child) {
  try { child.kill("SIGTERM"); } catch {}
}

async function run(opts) {
  const session = await createSession(opts);
  try {
    return await send(session, opts.prompt);
  } finally {
    await closeSession(session);
  }
}

async function withDeadline(promise, deadline) {
  if (deadline === Infinity) return promise;
  const timeoutMs = Math.max(0, deadline - Date.now());
  if (timeoutMs <= 0) throw new Error("deadline exceeded before request");
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("acp request timed out")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  createSession,
  send,
  closeSession,
  run,
  extractText,
  extractThinking,
  inferAcpExitCode,
  splitCommand,
  isAuthError,
  formatAuthHint,
  wrapAcpError,
  terminateChild,
  NonInteractiveClient,
  CursorNonInteractiveClient,
};
