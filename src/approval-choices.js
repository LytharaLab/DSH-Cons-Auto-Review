/** Enrich DCAR's native approvals using DSH's structured question answerer. */
import { randomUUID } from "node:crypto";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { hash } from "./audit.js";

const QUESTION = "dcar.approval.v1";
const ONCE = "允许一次";
const REMEMBER = "记住并允许";
const REJECT = "拒绝";
const MAX_GRANTS = 64;

export class ApprovalChoices {
  pending = new WeakMap();
  grants = new WeakMap();

  constructor(ctx, signal) {
    this.ctx = ctx;
    this.signal = signal;
  }

  hasGrant(session, repeat) {
    return this.grants.get(session)?.has(hash(repeat)) ?? false;
  }

  clear(session) {
    this.grants.delete(session);
  }

  prepare(exec, decision) {
    if (!this.ctx.get("userQuestions")) return;
    const { session } = exec.agent;
    const calls = this.pending.get(session) ?? new Map();
    const signal = AbortSignal.any([exec.signal, this.signal]);
    if (signal.aborted) return;
    const entry = { decision, name: exec.name, signal, remove };
    function remove() {
      if (calls.get(exec.callId) === entry) calls.delete(exec.callId);
      signal.removeEventListener("abort", remove);
    }
    calls.get(exec.callId)?.remove();
    calls.set(exec.callId, entry);
    this.pending.set(session, calls);
    signal.addEventListener("abort", remove, { once: true });
  }

  async answer(request, next) {
    const { agent, callId, reason, toolName } = request;
    const session = agent.session;
    const entry = this.pending.get(session)?.get(callId);
    if (!entry || entry.decision.reason !== reason || entry.name !== toolName) return next();
    entry.remove();
    const service = this.ctx.get("userQuestions");
    if (!service) return next();
    const signal = request.signal
      ? AbortSignal.any([entry.signal, request.signal])
      : entry.signal;
    const repeat = entry.decision.repeat;
    const options = [{ label: ONCE }, { label: REJECT }];
    if (repeat !== undefined) options.splice(1, 0, {
      label: REMEMBER,
      description: "本会话内相同工具、参数和目录再次需要确认时沿用。收到新指令后重新询问。",
    });
    let answer;
    try {
      answer = await service.ask({
        agent, signal,
        questions: [{ id: QUESTION, question: reason, multiSelect: true, options }],
      });
    } catch (error) {
      if (signal.aborted) return "cancelled";
      if (error.code === "NO_PROVIDER" || error.code === "CALLER_NOT_LIVE") return next();
      return "unavailable";
    }
    if (signal.aborted) return "cancelled";
    if (this.ctx.approval.overrideOf(session) === "never") return "rejected";
    const choice = answer?.answers?.[0];
    if (answer?.answers?.length !== 1 || choice?.id !== QUESTION ||
        !Array.isArray(choice.selected) || choice.selected.length !== 1) return "rejected";
    const [selected] = choice.selected;
    if (!options.some(({ label }) => label === selected)) return "rejected";
    const note = typeof choice.custom === "string" ? choice.custom.trim().slice(0, 2000) : "";
    let latestHuman = repeat?.latestHuman;
    if (note) {
      latestHuman = "dcar-approval:" + randomUUID();
      agent.inject(createUserMessage({
        source: { kind: "user", rpcId: latestHuman },
        content: [{ type: "text", text: note }],
      }));
      // The note may change the task or withdraw a previous permission.
      this.clear(session);
    }
    if (selected === REMEMBER) {
      const grants = this.grants.get(session) ?? new Set();
      grants.add(hash({ ...repeat, latestHuman }));
      if (grants.size > MAX_GRANTS) grants.delete(grants.values().next().value);
      this.grants.set(session, grants);
    }
    return selected === REJECT ? "rejected" : "allowed-once";
  }
}
