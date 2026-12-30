"use strict";
/**
 * Just enough JavaScript to find functions, calls and their arguments, in the shape lua-parse gives.
 * Tokens use the Lua spelling where the meaning is the same (=== is ==, != is ~=, null is nil, const is local, and text
 * joined with + or ${} is ..), so one reader understands both languages.
 */

const KEYWORDS = new Set(["function", "if", "else", "for", "while", "do", "switch", "case", "default", "break", "continue", "return", "new", "delete", "typeof", "instanceof", "in", "void", "try", "catch",
  "finally", "throw", "class", "extends", "yield", "await", "import", "export", "with", "debugger", "true", "false"]);
const SAME = { const: "local", let: "local", var: "local", null: "nil", undefined: "nil" };
const OPS = [">>>=", "...", "===", "!==", "**=", "<<=", ">>=", ">>>", "&&=", "||=", "??=", "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "**", "<<", ">>"];
const CONTROL = new Set(["if", "while", "for", "with"]);
const OPEN = { "(": ")", "{": "}", "[": "]" }, CLOSE = new Set([")", "}", "]"]);

/** Tokens { t: id | key | str | num | re | op, v, line, at }, with `close` (open bracket -> its end) and `broken` (brackets that do not match). */
function tokenize(source) {
  const s = String(source), out = [], stack = [], templates = [];
  const close = new Map(), before = new Map();
  let i = 0, line = 1, broken = 0;
  const push = (t, v, at, l) => out.push({ t, v, line: l, at });
  const op = (v, at, l) => {
    if (OPEN[v]) stack.push(out.length);
    else if (CLOSE.has(v)) { const from = stack.pop(); if (from === undefined || OPEN[out[from].v] !== v) broken += 1; else { close.set(from, out.length); before.set(out.length, from); } }
    push("op", v, at, l);
  };
  const skipTo = (end) => { for (; i < end; i += 1) if (s.charCodeAt(i) === 10) line += 1; };
  // Reads a template from `i` to its end or to the next ${, whose expression is read as ordinary code.
  const template = () => {
    const at = i, l = line;
    let j = i;
    while (j < s.length && s[j] !== "`" && !(s[j] === "$" && s[j + 1] === "{")) j += s[j] === "\\" ? 2 : 1;
    push("str", s.slice(i, j), at, l);
    skipTo(Math.min(j, s.length));
    if (s[i] === "$") { op("..", i, line); op("(", i, line); templates.push(stack.length); i += 2; } else i += 1;
  };
  const regexAllowed = () => {
    const last = out[out.length - 1];
    if (!last) return true;
    if (last.t === "key") return !["true", "false", "nil"].includes(last.v);
    if (last.t !== "op") return false;
    if (last.v === ")") return CONTROL.has(out[before.get(out.length - 1) - 1]?.v);
    return last.v !== "]" && last.v !== "++" && last.v !== "--";
  };
  if (s.startsWith("#!")) skipTo(s.indexOf("\n") < 0 ? s.length : s.indexOf("\n"));
  while (i < s.length) {
    const c = s[i];
    if (c === "\n") { line += 1; i += 1; continue; }
    if (c <= " " || c === "\uFEFF" || c === "\u00A0") { i += 1; continue; }
    const at = i, l = line;
    if (c === "/" && s[i + 1] === "/") { const nl = s.indexOf("\n", i); i = nl < 0 ? s.length : nl; continue; }
    if (c === "/" && s[i + 1] === "*") { const end = s.indexOf("*/", i + 2); skipTo(end < 0 ? s.length : end + 2); continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < s.length && s[j] !== c && s[j] !== "\n") j += s[j] === "\\" ? 2 : 1;
      push("str", s.slice(i + 1, j), at, l);
      skipTo(Math.min(j + 1, s.length));
      continue;
    }
    if (c === "`") { i += 1; template(); continue; }
    if (c === "}" && templates.length && templates[templates.length - 1] === stack.length) { templates.pop(); op(")", at, l); op("..", at, l); i += 1; template(); continue; }
    let m = /^[A-Za-z_$\u0080-\uFFFF][\w$\u0080-\uFFFF]*/.exec(s.slice(i, i + 200));
    if (m || (c === "#" && (m = /^#[A-Za-z_$][\w$]*/.exec(s.slice(i, i + 200))))) {
      const word = m[0].replace("#", ""), name = out[out.length - 1]?.v === ".";
      push(!name && (KEYWORDS.has(word) || Object.hasOwn(SAME, word)) ? "key" : "id", !name && Object.hasOwn(SAME, word) ? SAME[word] : word, at, l);
      i += m[0].length;
      continue;
    }
    m = /^(0[xX][\da-fA-F_]+|0[bBoO][\d_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?)n?/.exec(s.slice(i, i + 80));
    if (m) { push("num", m[0], at, l); i += m[0].length; continue; }
    if (c === "/" && regexAllowed()) {
      let j = i + 1, set = false;
      while (j < s.length && s[j] !== "\n" && (set || s[j] !== "/")) { if (s[j] === "[") set = true; else if (s[j] === "]") set = false; j += s[j] === "\\" ? 2 : 1; }
      if (s[j] === "/") { j += 1; while (/[a-z]/.test(s[j] || "")) j += 1; push("re", s.slice(i, j), at, l); i = j; continue; }
    }
    const found = OPS.find((o) => s.startsWith(o, i)) || c;
    i += found.length;
    if (found === "?." && /\d/.test(s[i] || "")) { op("?", at, l); i -= 1; continue; }
    if (found === "?.") { if (s[i] !== "(" && s[i] !== "[") op(".", at, l); continue; }
    op(found === "===" ? "==" : found === "!==" || found === "!=" ? "~=" : found, at, l);
  }
  for (let k = 0; k < out.length; k += 1) if (out[k].t === "op" && out[k].v === "+" && (out[k - 1]?.t === "str" || out[k + 1]?.t === "str")) out[k].v = "..";
  out.close = close; out.before = before; out.broken = broken + stack.length;
  return out;
}

const closeOf = (tokens, i) => tokens.close.get(i) ?? tokens.length - 1;

/** Name ending at token `i` (`a.b["c"].d`), as { name, start }. A name hanging from an expression (`f().on`) starts with a dot. */
function nameEndingAt(tokens, i) {
  let start = i, name = tokens[i].v;
  while (tokens[start - 1]?.t === "op" && tokens[start - 1].v === ".") {
    const left = tokens[start - 2];
    if (left?.t === "id") { name = `${left.v}.${name}`; start -= 2; continue; }
    if (left?.v === "]" && tokens[start - 3]?.t === "str" && tokens[start - 4]?.v === "[" && tokens[start - 5]?.t === "id") { name = `${tokens[start - 5].v}.${tokens[start - 3].v}.${name}`; start -= 5; continue; }
    name = `.${name}`;
    break;
  }
  return { name: name.replace(/^(global|globalThis|window)\./, ""), start };
}

function callArgs(tokens, open) {
  const end = closeOf(tokens, open), args = [];
  let from = open + 1;
  for (let j = from; j < end; j += 1) {
    if (tokens[j].t !== "op") continue;
    if (OPEN[tokens[j].v]) j = closeOf(tokens, j);
    else if (tokens[j].v === ",") { args.push({ from, to: j }); from = j + 1; }
  }
  if (from < end) args.push({ from, to: end });
  return args;
}

/** `name(...) {` is a method being defined, and `async (...) =>` a function: neither is a call. */
const defines = (tokens, i) => { const next = tokens[closeOf(tokens, i + 1) + 1]; return next?.v === "{" && next.t === "op" || (tokens[i].v === "async" && next?.v === "=>"); };

/** Every call: { name, line, at, start, open, args }. */
function calls(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const next = tokens[i + 1];
    if (tokens[i].t !== "id" || !next || tokens[i - 1]?.v === "function") continue;
    const paren = next.t === "op" && next.v === "(";
    if (paren ? defines(tokens, i) : next.t !== "str" || /^(from|of|as|async|get|set|static)$/.test(tokens[i].v)) continue;
    const { name, start } = nameEndingAt(tokens, i);
    out.push({ name, line: tokens[i].line, at: i, start, open: i + 1, args: paren ? callArgs(tokens, i + 1) : [{ from: i + 1, to: i + 2 }] });
  }
  return out;
}

/** The names a parameter list declares: one per position, then the rest of what a destructured one takes apart. */
function paramNames(tokens, open) {
  const names = [], more = [];
  for (const { from, to } of callArgs(tokens, open)) {
    const found = [];
    for (let i = from; i < to; i += 1) {
      if (tokens[i].v === "=" && tokens[i].t === "op") { while (i < to && tokens[i].v !== ",") i = OPEN[tokens[i].v] && tokens[i].t === "op" ? closeOf(tokens, i) + 1 : i + 1; continue; }
      if (tokens[i].t === "id" && tokens[i + 1]?.v !== ":") found.push(tokens[i].v);
    }
    names.push(found[0] || ""); more.push(...found.slice(1));
  }
  return [...names, ...more];
}

const STATEMENT = new Set(["local", "if", "for", "while", "do", "switch", "return", "try", "throw", "class", "break", "continue", "import", "export", "case", "default"]);
/** Where the expression starting at `from` ends: at a separator, or at a new line that starts another statement. */
function expressionEnd(tokens, from) {
  for (let i = from; i < tokens.length; i += 1) {
    const { t, v, line } = tokens[i], last = tokens[i - 1];
    if (t === "op" && OPEN[v]) { i = closeOf(tokens, i); continue; }
    if (t === "op" && (v === "," || v === ";" || CLOSE.has(v))) return i;
    if (i > from && line > last.line && (last.t !== "op" || CLOSE.has(last.v)) && t !== "op") return i;
    if (i > from && t === "key" && STATEMENT.has(v)) return i;
  }
  return tokens.length;
}

/** Every function: { name, params, line, at, from, to }, `from`/`to` the body's token range. Anonymous ones have name "". */
function functions(tokens) {
  const out = [];
  const nameBefore = (i) => {
    const sign = tokens[i - 1]?.v, left = tokens[i - 2];
    if (sign === "=" && left?.t === "id") return nameEndingAt(tokens, i - 2).name;
    return sign === ":" && (left?.t === "id" || left?.t === "str") ? left.v : "";
  };
  const add = (name, params, at, body) => {
    const block = tokens[body]?.v === "{" && tokens[body].t === "op";
    out.push({ name, params, line: tokens[at].line, at, from: block ? body + 1 : body, to: block ? closeOf(tokens, body) : expressionEnd(tokens, body) });
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const { t, v } = tokens[i];
    if (t === "key" && v === "function") {
      let open = i + 1;
      while (tokens[open] && tokens[open].v !== "(") open += 1;
      if (!tokens[open]) break;
      const at = tokens[i - 1]?.v === "async" ? i - 1 : i;
      add(tokens[open - 1].t === "id" ? tokens[open - 1].v : nameBefore(at), paramNames(tokens, open), at, closeOf(tokens, open) + 1);
    } else if (t === "op" && v === "=>") {
      const open = tokens[i - 1]?.v === ")" ? tokens.before.get(i - 1) : undefined;
      let at = open ?? i - 1;
      if (at < 0) continue;
      const params = open === undefined ? [tokens[at].v] : paramNames(tokens, open);
      if (tokens[at - 1]?.v === "async") at -= 1;
      add(nameBefore(at), params, at, i + 1);
    } else if (t === "id" && tokens[i + 1]?.v === "(" && tokens[i + 1].t === "op" && v !== "async" && tokens[i - 1]?.v !== "function" && tokens[i - 1]?.v !== "." && defines(tokens, i)) {
      add(v, paramNames(tokens, i + 1), i, closeOf(tokens, i + 1) + 1);
    }
  }
  return out;
}

module.exports = { tokenize, calls, functions, closeOf };
