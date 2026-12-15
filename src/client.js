/* Extend an existing DSH approval card in its original composer slot. */
window.__ModuleLoader__.load({
  id: "@lytharalab/dsh-cons-auto-review",
  factory(require) {
    const { createElement: h } = require("react");
    const { createRoot } = require("react-dom/client");
    const { createPortal } = require("react-dom");
    const { Button, Input } = require("@deepseek-ai/dsh-client-ui-primitives");
    const metadataKey = "x-dcar-approval";

    function addControls(card, pending, rpc) {
      const actions = card.querySelector("[data-approval-scroll]")?.nextElementSibling;
      // 0.3 places both native actions in a button group within the footer.
      const buttonGroup = actions?.querySelector(":scope > div:has(> button)") ?? actions;
      const buttons = buttonGroup?.querySelectorAll(":scope > button");
      if (buttons?.length !== 2) return;
      const [, allow] = buttons;
      const key = pending.displayReason[metadataKey];
      const note = { current: null };
      const noteSeat = document.createElement("div");
      noteSeat.dataset.dcarApprovalNote = "";
      Object.assign(noteSeat.style, {
        display: "grid",
        gridTemplateColumns: "minmax(0, 1fr)",
        flex: "1 1 11rem",
        minWidth: "0",
        maxWidth: "18rem",
        marginInlineEnd: "auto",
      });
      const { flexWrap } = actions.style;
      actions.style.flexWrap = "wrap";
      actions.prepend(noteSeat);
      const error = document.createElement("span");
      error.setAttribute("role", "alert");
      error.hidden = true;
      const rememberSeat = key.endsWith(":repeat") ? document.createElement("div") : null;
      let rememberClick = false;
      let feedbackAttempted = false;
      const originalAnswer = pending.answer;
      const ownAnswer = Object.getOwnPropertyDescriptor(pending, "answer");
      async function answer(outcome) {
        const text = note.current?.value.trim() ?? "";
        if (text || rememberClick || feedbackAttempted) {
          feedbackAttempted = true;
          error.hidden = true;
          try {
            const result = await rpc.call("/api", "dcar/approval-feedback", {
              key, outcome, note: text, remember: rememberClick,
            }, AbortSignal.timeout(4000));
            if (!result.ok) throw new Error(result.error.message);
          } catch (failure) {
            error.textContent = "留言或记住的许可未提交，请重试。";
            error.hidden = false;
            throw failure;
          }
        }
        return originalAnswer.call(pending, outcome);
      }
      // Send feedback before the original buttons settle the native request.
      pending.answer = answer;
      if (rememberSeat) actions.append(rememberSeat);
      const controls = createRoot(noteSeat);
      controls.render([
        h(Input, {
          key: "note",
          ref: note,
          "aria-label": "给 DSH 留言",
          placeholder: "给 DSH 留言（可选）",
          maxLength: 2000,
        }),
        rememberSeat && createPortal(h(Button, {
          variant: "outline",
          title: "仅用于本会话内相同工具、完整参数和工作目录",
          onClick() {
            if (allow.disabled || !pending.answerable) return;
            rememberClick = true;
            try {
              allow.click();
            } finally {
              rememberClick = false;
            }
          },
        }, "记住并允许"), rememberSeat, "remember"),
      ]);
      noteSeat.after(error);

      return () => {
        if (pending.answer === answer) {
          if (ownAnswer) Object.defineProperty(pending, "answer", ownAnswer);
          else delete pending.answer;
        }
        controls.unmount();
        noteSeat.remove();
        rememberSeat?.remove();
        error.remove();
        actions.style.flexWrap = flexWrap;
      };
    }

    function observeApprovals(status, getPending, rpc) {
      const mounted = new Map();
      let active = true;
      let scheduled = false;
      const observer = new MutationObserver(schedule);

      function schedule() {
        if (!active || scheduled) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          if (active) reconcile();
        });
      }

      function reconcile() {
        const approvals = new Map();
        for (const entry of status.getSnapshot().values()) {
          const pending = getPending(entry);
          if (pending?.kind === "approval" &&
              typeof pending.displayReason?.[metadataKey] === "string") {
            approvals.set(pending.key, pending);
          }
        }
        for (const [key, { card, dispose }] of mounted) {
          if (!approvals.has(key) || !card.isConnected) {
            dispose();
            mounted.delete(key);
          }
        }
        if (approvals.size === 0) {
          observer.disconnect();
          return;
        }
        observer.observe(document.documentElement, { childList: true, subtree: true });
        for (const [key, pending] of approvals) {
          if (mounted.has(key)) continue;
          const card = document.querySelector('[data-approval-key="' + CSS.escape(key) + '"]');
          const dispose = card && addControls(card, pending, rpc);
          if (dispose) mounted.set(key, { card, dispose });
        }
      }

      const unsubscribe = status.subscribe(schedule);
      schedule();
      return () => {
        active = false;
        unsubscribe();
        observer.disconnect();
        for (const { dispose } of mounted.values()) dispose();
      };
    }

    return {
      inject: ["uiSession", "connection"],
      apply(ctx) {
        const { pendingInteractions, sessionStatus } = ctx.uiSession;
        const status = pendingInteractions ?? sessionStatus;
        const rpc = ctx.connection.rpc;
        if (!status || typeof rpc?.call !== "function") return;
        const getPending = pendingInteractions ? (entry) => entry : (entry) => entry.pendingInteraction;
        ctx.effect(() => observeApprovals(status, getPending, rpc));
      },
    };
  },
});
