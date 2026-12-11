/** Supplemental feedback for DSH's own approval requests and outcomes. */
import { randomUUID } from "node:crypto";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { hash } from "./audit.js";

const feedbackMethod = "dcar/approval-feedback";
const metadataKey = "x-dcar-approval";
const MAX_GRANTS = 64;

export class ApprovalChoices {
  pending = new Map();
  grants = new WeakMap();
  connected = false;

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

  connect(routes) {
    if (typeof routes?.register !== "function") return;
    // Connection admits only authenticated owner peers to exact API routes.
    const dispose = routes.register({
      path: "/api/" + feedbackMethod,
      methods: ["POST"],
      requestBody: "buffered",
      fetch: async (request) => {
        let envelope;
        try {
          envelope = await request.json();
        } catch {
          return new Response(null, { status: 400 });
        }
        if (envelope?.type !== "client-request" || envelope.method !== feedbackMethod ||
            typeof envelope.rpcId !== "string") return new Response(null, { status: 400 });
        const result = !request.signal.aborted && this.stage(envelope.payload)
          ? { ok: true, value: true }
          : { ok: false, error: { code: "dcar/feedback-unavailable", message: "审批留言未送达。", details: {} } };
        return Response.json({ type: "server-response", rpcId: envelope.rpcId, result });
      },
    });
    this.connected = true;
    return () => {
      this.connected = false;
      return dispose();
    };
  }

  prepare(exec, decision) {
    if (!this.connected) return;
    const signal = AbortSignal.any([exec.signal, this.signal]);
    if (signal.aborted) return;
    const key = randomUUID() + (decision.repeat ? ":repeat" : ":once");
    const remove = () => {
      this.pending.delete(key);
      signal.removeEventListener("abort", remove);
    };
    this.pending.set(key, { exec, decision, signal, remove, requested: false });
    decision.displayReason = { ...decision.displayReason, [metadataKey]: key };
    signal.addEventListener("abort", remove, { once: true });
  }

  stage(payload) {
    const entry = this.pending.get(payload?.key);
    if (!entry?.requested || entry.signal.aborted ||
        (payload.outcome !== "allowed-once" && payload.outcome !== "rejected") ||
        typeof payload.note !== "string" || payload.note.length > 2000 ||
        typeof payload.remember !== "boolean" ||
        (payload.remember && (!entry.decision.repeat || payload.outcome !== "allowed-once"))) {
      return false;
    }
    entry.feedback = { outcome: payload.outcome, note: payload.note.trim(), remember: payload.remember };
    return true;
  }

  async answer(request, next) {
    const { agent, callId, reason, toolName } = request;
    const session = agent.session;
    const entry = this.pending.get(request.displayReason?.[metadataKey]);
    if (!entry || entry.exec.agent !== agent || entry.exec.callId !== callId ||
        entry.exec.name !== toolName || entry.decision.reason !== reason) return next();
    entry.requested = true;
    try {
      const outcome = await next();
      if (entry.signal.aborted || request.signal?.aborted) return "cancelled";
      if (this.ctx.approval.overrideOf(session) === "never") return "rejected";
      if (entry.feedback?.outcome === outcome) {
        this.recordFeedback(agent, entry.decision.repeat, entry.feedback);
      }
      return outcome;
    } finally {
      entry.remove();
    }
  }

  recordFeedback(agent, repeat, { note, remember }) {
    const { session } = agent;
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
    if (remember) {
      const grants = this.grants.get(session) ?? new Set();
      grants.add(hash({ ...repeat, latestHuman }));
      if (grants.size > MAX_GRANTS) grants.delete(grants.values().next().value);
      this.grants.set(session, grants);
    }
  }
}
