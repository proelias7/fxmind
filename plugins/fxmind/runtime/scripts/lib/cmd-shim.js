"use strict";

/**
 * Runs a Windows `.cmd`/`.bat` shim through cmd.exe without letting an argument become a command.
 * Node only quotes arguments with spaces, and its `\"` escape closes the quotes for cmd.exe, so `x&calc`
 * or `" & calc & "` would run. Here every argument is quoted, and what could end the quotes is replaced:
 * `"` becomes `'` and `%` cannot expand a variable (`%cd:~,%` is an empty string for cmd.exe).
 * Use with `windowsVerbatimArguments: true`.
 */
function quoteForCmd(value) {
  const text = String(value).replace(/\0/g, "").replace(/"/g, "'").replace(/%/g, "%%cd:~,%");
  // A backslash before the closing quote would escape it for the program that reads the arguments.
  return `"${text.replace(/\\+$/, "$&$&")}"`;
}

function cmdShimArgs(bin, args = []) {
  return ["/d", "/s", "/c", `"${[bin, ...args].map(quoteForCmd).join(" ")}"`];
}

module.exports = { cmdShimArgs, quoteForCmd };
