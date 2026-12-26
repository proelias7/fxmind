"use strict";
/** Minimal MCP clients: a local server over stdio (newline-delimited JSON-RPC) and a remote one over Streamable HTTP. */
const { spawn } = require("node:child_process");

const HELLO = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fxmind", version: "1" } };

/** What both transports share: the handshake, tools/list and tools/call on top of request() and notify(). */
class BaseClient {
  constructor(options) {
    this.options = options;
    this.label = options.label || "MCP server";
    this.nextId = 1;
    this.ready = null;
    this.closed = null;
  }

  start() {
    this.ready = this.ready || this.request("initialize", HELLO, this.options.startMs || 30000).then(async (result) => {
      await this.notify("notifications/initialized");
      return result;
    });
    return this.ready;
  }

  async call(name, args) {
    await this.start();
    return this.request("tools/call", { name, arguments: args || {} });
  }

  async listTools() {
    await this.start();
    const tools = [];
    let cursor;
    do {
      const page = await this.request("tools/list", cursor ? { cursor } : {});
      tools.push(...(page.tools || []));
      cursor = page.nextCursor;
    } while (cursor && tools.length < 500);
    return tools;
  }
}

class McpClient extends BaseClient {
  constructor(command, args, options = {}) {
    super(options);
    this.command = command;
    this.args = args;
    this.pending = new Map();
    this.stderr = "";
    this.child = null;
  }

  start() {
    if (this.child) return super.start();
    // npx, uvx and other .cmd shims need a shell on Windows; an .exe path never does.
    const shell = process.platform === "win32" && !/\.exe$/i.test(this.command);
    const quote = (text) => (/^[\w./:=@\\-]+$/.test(text) ? text : `"${text.replace(/"/g, '\\"')}"`);
    const child = spawn(shell ? quote(this.command) : this.command, shell ? this.args.map(quote) : this.args, {
      cwd: this.options.cwd,
      env: this.options.env || process.env,
      windowsHide: true,
      shell,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) this.onLine(line);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-4000);
    });
    child.stdin.on("error", () => { /* reported by close */ });
    const fail = (message) => {
      const error = new Error(message + (this.stderr.trim() ? `: ${this.stderr.trim()}` : ""));
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(error);
      }
      this.pending.clear();
      this.closed = error;
    };
    child.on("error", (error) => fail(`${this.label} failed to start (${error.message})`));
    child.on("close", (code) => fail(`${this.label} exited (code ${code})`));
    return super.start();
  }

  onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    // A request from the server (sampling, roots…): none is supported, and an unanswered one would hang it.
    if (message.method && message.id !== undefined) {
      this.send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    if (message.id === undefined || !this.pending.has(message.id)) return;
    const { resolve, reject, timer } = this.pending.get(message.id);
    this.pending.delete(message.id);
    clearTimeout(timer);
    if (message.error) reject(new Error(message.error.message || `${this.label} error`));
    else resolve(message.result);
  }

  send(message) {
    if (this.child && this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  notify(method) {
    this.send({ jsonrpc: "2.0", method });
  }

  request(method, params, timeoutMs = this.options.timeoutMs || 300000) {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.label} did not answer ${method} within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  stop() {
    if (this.child && !this.child.killed) this.child.kill();
  }
}

class HttpMcpClient extends BaseClient {
  constructor(url, headers, options = {}) {
    super(options);
    this.url = url;
    this.headers = headers || {};
    this.session = null;
  }

  async post(message, timeoutMs) {
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        ...this.headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        ...(this.session ? { "Mcp-Session-Id": this.session } : {}),
        ...(message.method === "initialize" ? {} : { "MCP-Protocol-Version": HELLO.protocolVersion }),
      },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error", // a redirect would carry the person's key to another host
    });
    this.session = res.headers.get("mcp-session-id") || this.session;
    if (!res.ok) {
      if (res.status === 404 && this.session) this.closed = new Error(`${this.label}: session expired`);
      throw new Error(`${this.label} answered HTTP ${res.status}`);
    }
    return res;
  }

  async notify(method) {
    const res = await this.post({ jsonrpc: "2.0", method }, 15000);
    await res.body?.cancel();
  }

  async request(method, params, timeoutMs = this.options.timeoutMs || 300000) {
    const id = this.nextId++;
    const res = await this.post({ jsonrpc: "2.0", id, method, params }, timeoutMs);
    const answer = /event-stream/.test(res.headers.get("content-type") || "") ? await this.fromStream(res, id) : await res.json();
    if (!answer) throw new Error(`${this.label} closed the stream without answering ${method}`);
    if (answer.error) throw new Error(answer.error.message || `${this.label} error`);
    return answer.result;
  }

  async fromStream(res, id) {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, "\n");
      let end;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const data = buffer.slice(0, end).split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
        buffer = buffer.slice(end + 2);
        try {
          const message = JSON.parse(data);
          if (message.id === id && !message.method) return message;
        } catch { /* keep-alive or partial */ }
      }
    }
    return null;
  }

  stop() { /* nothing runs here */ }
}

module.exports = { McpClient, HttpMcpClient };
