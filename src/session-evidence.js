/** Recover compact file and tool facts from the durable session log. */
import { isAbsolute, normalize, resolve } from "node:path";
import { literalArgv } from "./shell.js";

const shellTools = new Set(["bash", "pwsh"]);
const fileTools = new Set(["write", "edit", "apply_patch"]);

function pathKey(path) {
  const normalized = normalize(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function absolutePath(path, cwd) {
  if (typeof path !== "string" || !path || /[\r\n\0]/.test(path)) return;
  if (isAbsolute(path)) return normalize(path);
  if (typeof cwd === "string" && isAbsolute(cwd)) return resolve(cwd, path);
}

function argumentsOf(value) {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function fileChanges(name, result, cwd, args) {
  const text = result.content?.find((block) => block.type === "text")?.text;
  if (typeof text !== "string") return [];
  if (name === "apply_patch") {
    const lines = text.split(/\r?\n/);
    const firstChange = lines[0] === "Success. Updated the following files:" ? 1 :
      /^Patch stopped after \d+ of \d+ operations\.$/.test(lines[0]) && lines[1] === "Completed:" ? 2 : 0;
    if (firstChange === 0) return [];
    const moves = new Map();
    if (typeof args?.input === "string") {
      for (const match of args.input.matchAll(/^\*\*\* Update File: (.+)\r?\n\*\*\* Move to: (.+)$/gm)) {
        const from = absolutePath(match[1], cwd);
        const to = absolutePath(match[2], cwd);
        if (from && to && pathKey(from) !== pathKey(to)) moves.set(pathKey(to), from);
      }
    }
    const changes = [];
    for (const line of lines.slice(firstChange)) {
      const match = /^([AMD]) (.+)$/.exec(line);
      if (!match) break;
      const path = absolutePath(match?.[2], cwd);
      if (!path) continue;
      const movedFrom = match[1] === "M" ? moves.get(pathKey(path)) : undefined;
      changes.push({ path, operation: { A: "create", M: "update", D: "delete" }[match[1]], movedFrom });
      if (movedFrom) changes.push({ path: movedFrom, operation: "delete" });
    }
    return changes;
  }
  const path = absolutePath(result.meta?.path, undefined) ??
    absolutePath(/^<path>([^\r\n]+)<\/path>\r?\n<type>file<\/type>/.exec(text)?.[1], cwd);
  if (!path) return [];
  const created = name === "write" && (
    result.meta?.operation === "create" ||
    (result.meta?.operation === undefined && /^<path>[^\r\n]+<\/path>\r?\n<type>file<\/type>\r?\n<content>\r?\nCreated file\r?\n<\/content>\s*$/.test(text))
  );
  return [{ path, operation: created ? "create" : "update" }];
}

function shellStatus(result) {
  if (result.isError) return "error";
  const text = result.content?.find((block) => block.type === "text")?.text;
  if (text === undefined) return "returned";
  const tail = text.slice(-1024);
  if (/\[(?:timed out after|stopped:|killed by signal:|still running after)[^\]\r\n]*\]/.test(tail)) {
    return "interrupted-or-background";
  }
  const exitCode = /\[exit code: (-?\d+)\]\s*$/.exec(tail)?.[1];
  return exitCode === undefined ? "returned" : "exit " + exitCode;
}

function recordShell(name, args, result, callCwd, seq, wanted) {
  if (typeof args?.command !== "string") return;
  const cwd = absolutePath(result.meta?.cwd, undefined) ??
    (args.workdir === undefined ? callCwd : absolutePath(args.workdir, callCwd));
  const relevant = commandOperands(args.command).some((word) => {
    const path = absolutePath(word, cwd);
    return path !== undefined && wanted.has(pathKey(path));
  });
  return {
    kind: "tool-outcome", role: "fact", seq, name, cwd,
    command: args.command.length <= 1500 ? args.command : undefined,
    outcome: shellStatus(result),
    relevant: relevant || undefined,
  };
}

function commandOperands(command) {
  if (typeof command !== "string") return [];
  return literalArgv(command)?.slice(1) ??
    (command.match(/"[^"\r\n]*"|'[^'\r\n]*'|[^\s"';&|()<>]+/g) ?? [])
      .map((word) => word.replace(/^(['"])(.*)\1$/, "$2"));
}

export function sessionEvidence(session, events, action, currentCwd) {
  const native = new Map();
  const inner = new Map();
  const remoteCalls = new Set();
  const files = new Map();
  const shells = [];
  let cwd = session.header.cwd;
  let step;
  let latestHuman;
  let latestPermission;
  const wanted = new Set();
  const pending = action.arguments;
  const actionCwd = absolutePath(pending?.workdir, currentCwd) ?? currentCwd;
  // Paths from the action are only used to prioritize evidence in the budget.
  const operands = commandOperands(pending?.command);
  for (const value of [pending?.file_path, pending?.path, pending?.target, ...operands]) {
    if (typeof value !== "string" || value.startsWith("-")) continue;
    const path = absolutePath(value, actionCwd);
    if (path) wanted.add(pathKey(path));
  }
  for (const event of events) {
    if (event.type === "working-directory/change") cwd = event.data.cwd;
    if (!session.isOwnSeq(event.seq)) continue;
    const data = event.data;
    if (event.type === "user/message" && data.source.kind === "user" &&
        typeof data.source.rpcId === "string") latestHuman = data.source.rpcId;
    if (event.type === "permission/preset" || event.type === "approval/policy" ||
        event.type === "working-directory/change") latestPermission = event.seq;
    if (event.type === "step/start") {
      step = data;
      native.clear();
      inner.clear();
      remoteCalls.clear();
    } else if (event.type === "step/end" || event.type === "turn/end") {
      step = undefined;
    }
    if (!step) continue;
    if (event.type === "approval/asked" && data.reason?.endsWith("\n[DCAR_REMOTE_EXECUTION]")) {
      remoteCalls.add(data.callId);
      continue;
    }
    if (event.type === "tool/call" && data.turn === step.turn && data.step === step.step) {
      native.set(data.callId, { data, cwd });
      continue;
    }
    if (event.type === "tool/ptc-dispatch-start") {
      inner.set(data.subCallId, { data, cwd });
      continue;
    }
    let call, result;
    if (event.type === "tool/result" && event.surfaceOp === "append" &&
        data.turn === step.turn && data.step === step.step) {
      const id = data.message.toolCallId ?? data.message.source?.callId;
      call = native.get(id);
      native.delete(id);
      result = { ...data.message, meta: data.meta, isError: data.message.isError ?? data.isError };
    } else if (event.type === "tool/ptc-dispatch") {
      call = inner.get(data.subCallId);
      inner.delete(data.subCallId);
      if (call?.data.name !== data.name || call?.data.parentCallId !== data.parentCallId ||
          call?.data.rootCallId !== data.rootCallId) continue;
      result = data;
    }
    if (!call || remoteCalls.has(call.data.callId ?? call.data.subCallId)) continue;
    const { name } = call.data;
    if (shellTools.has(name)) {
      const summary = recordShell(name, argumentsOf(call.data.arguments), result, call.cwd, event.seq, wanted);
      if (summary) shells.push(summary);
    }
    if (result.isError !== false || !fileTools.has(name)) continue;
    const args = name === "apply_patch" ? argumentsOf(call.data.arguments) : undefined;
    for (const change of fileChanges(name, result, call.cwd, args)) {
      const key = pathKey(change.path);
      const previous = files.get(change.movedFrom ? pathKey(change.movedFrom) : key);
      files.set(key, {
        kind: "file-outcome", role: "fact", seq: event.seq, name, ...change,
        createdInSessionAt: change.operation === "create" ? event.seq :
          change.operation === "update" ? previous?.createdInSessionAt : undefined,
        relevant: wanted.has(key) || undefined,
      });
    }
  }
  return { entries: [...files.values(), ...shells], latestHuman, latestPermission };
}
