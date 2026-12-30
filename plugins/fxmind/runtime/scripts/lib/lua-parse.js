"use strict";
/** Just enough Lua (CfxLua) to find functions, calls and their arguments: tokens with lines, and matching ends. */

const KEYWORDS = new Set(["function", "if", "do", "repeat", "end", "until", "then", "else", "elseif", "while", "for", "in", "local", "return", "and", "or", "not", "nil", "true", "false", "break", "goto"]);

/** Tokens { t: id | key | str | num | op, v, line, at }. Comments are dropped, strings keep their value. */
function tokenize(source) {
  const s = String(source), out = [];
  let i = 0, line = 1;
  const push = (t, v, at, l) => out.push({ t, v, line: l, at });
  const skipTo = (end) => { for (; i < end; i += 1) if (s.charCodeAt(i) === 10) line += 1; };
  const longBracket = (from) => {
    const open = /^\[(=*)\[/.exec(s.slice(from, from + 40));
    if (!open) return null;
    const close = s.indexOf(`]${open[1]}]`, from + open[0].length);
    return { from: from + open[0].length, to: close < 0 ? s.length : close, end: close < 0 ? s.length : close + open[0].length };
  };
  while (i < s.length) {
    const c = s[i];
    if (c === "\n") { line += 1; i += 1; continue; }
    if (c <= " " || c === "\uFEFF") { i += 1; continue; }
    const at = i, l = line;
    if (c === "-" && s[i + 1] === "-") {
      const long = longBracket(i + 2);
      if (long) skipTo(long.end); else { const nl = s.indexOf("\n", i); i = nl < 0 ? s.length : nl; }
      continue;
    }
    if (c === "/" && s[i + 1] === "*") { const end = s.indexOf("*/", i + 2); skipTo(end < 0 ? s.length : end + 2); continue; }
    if (c === "[") { const long = longBracket(i); if (long) { push("str", s.slice(long.from, long.to), at, l); skipTo(long.end); continue; } }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < s.length && s[j] !== c && (s[j] !== "\n" || s[j - 1] === "\\")) j += s[j] === "\\" ? 2 : 1;
      push("str", s.slice(i + 1, j), at, l);
      skipTo(Math.min(j + 1, s.length));
      continue;
    }
    let m = /^[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*/.exec(s.slice(i, i + 200));
    if (m) { push(KEYWORDS.has(m[0]) ? "key" : "id", m[0], at, l); i += m[0].length; continue; }
    m = /^(0[xX][0-9a-fA-F.]+|\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+)/.exec(s.slice(i, i + 60));
    if (m) { push("num", m[0], at, l); i += m[0].length; continue; }
    const op = ["...", "..", "==", "~=", "<=", ">=", "::"].find((o) => s.startsWith(o, i)) || c;
    push("op", op, at, l);
    i += op.length;
  }
  return out;
}

const OPEN = { "(": ")", "{": "}", "[": "]" };
/** Index of the token closing the bracket at `i`. */
function closeBracket(tokens, i) {
  const open = tokens[i].v, close = OPEN[open];
  let depth = 0;
  for (let j = i; j < tokens.length; j += 1) {
    if (tokens[j].t !== "op") continue;
    if (tokens[j].v === open) depth += 1;
    else if (tokens[j].v === close && (depth -= 1) === 0) return j;
  }
  return tokens.length - 1;
}

/** Index of the `end` (or `until`) closing the block opened by the keyword at `i`. */
function closeBlock(tokens, i) {
  let depth = 0;
  for (let j = i; j < tokens.length; j += 1) {
    if (tokens[j].t !== "key") continue;
    const v = tokens[j].v;
    if (v === "function" || v === "if" || v === "do" || v === "repeat") depth += 1;
    else if ((v === "end" || v === "until") && (depth -= 1) === 0) return j;
  }
  return tokens.length - 1;
}

/** Dotted name ending at token `i` (`a.b:c`), as { name, start }. */
function nameEndingAt(tokens, i) {
  let start = i, name = tokens[i].v;
  for (;;) {
    const sep = tokens[start - 1];
    if (!sep || sep.t !== "op" || (sep.v !== "." && sep.v !== ":")) break;
    const left = tokens[start - 2];
    if (left?.t === "id") { name = `${left.v}${sep.v}${name}`; start -= 2; continue; }
    // exports["name"]:call
    if (left?.v === "]" && tokens[start - 3]?.t === "str" && tokens[start - 4]?.v === "[" && tokens[start - 5]?.t === "id") {
      name = `${tokens[start - 5].v}.${tokens[start - 3].v}${sep.v}${name}`; start -= 5; continue;
    }
    break;
  }
  return { name, start };
}

/** Splits the arguments of the call whose "(" is at `open`: [{ from, to }] token ranges, `to` exclusive. */
function callArgs(tokens, open) {
  const close = closeBracket(tokens, open), args = [];
  let from = open + 1, j = from;
  while (j < close) {
    const { t, v } = tokens[j];
    if (t === "op" && OPEN[v]) j = closeBracket(tokens, j);
    else if (t === "key" && v === "function") j = closeBlock(tokens, j);
    else if (t === "op" && v === ",") { args.push({ from, to: j }); from = j + 1; }
    j += 1;
  }
  if (from < close) args.push({ from, to: close });
  return args;
}

/** Every call: { name, line, at, start, open, args }. `f "x"` and `f{...}` count too (args as one range). */
function calls(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].t !== "id") continue;
    const next = tokens[i + 1];
    if (!next || tokens[i - 1]?.v === "function") continue;
    const paren = next.t === "op" && next.v === "(";
    if (!paren && next.t !== "str" && !(next.t === "op" && next.v === "{")) continue;
    const { name, start } = nameEndingAt(tokens, i);
    if (tokens[start - 1]?.v === "function") continue;
    out.push({ name, line: tokens[i].line, at: i, start, open: i + 1, args: paren ? callArgs(tokens, i + 1) : [{ from: i + 1, to: next.t === "str" ? i + 2 : closeBracket(tokens, i + 1) + 1 }] });
  }
  return out;
}

/** Every function: { name, params, line, from, to }, `from`/`to` the body's token range. Anonymous ones have name "". */
function functions(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].t !== "key" || tokens[i].v !== "function") continue;
    let j = i + 1, name = "";
    while (tokens[j] && tokens[j].v !== "(") { name += tokens[j].v; j += 1; }
    if (!tokens[j]) break;
    if (!name && tokens[i - 1]?.v === "=" && tokens[i - 2]?.t === "id") name = nameEndingAt(tokens, i - 2).name;
    const close = closeBracket(tokens, j);
    out.push({ name, params: tokens.slice(j + 1, close).filter((t) => t.t === "id").map((t) => t.v), line: tokens[i].line, at: i, from: close + 1, to: closeBlock(tokens, i) });
  }
  return out;
}

module.exports = { tokenize, closeBracket, closeBlock, callArgs, calls, functions };
