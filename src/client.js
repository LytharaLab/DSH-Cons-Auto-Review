/* DSH Web/Desktop lazy client module. React is provided by the host. */
window.__ModuleLoader__.load({
  id: "@lytharalab/dsh-cons-auto-review",
  factory(require) {
    const { createElement: h, useState } = require("react");
    const questionId = "dcar.approval.v1";

    function ApprovalForm({ pending }) {
      const question = pending.questions[0];
      const [note, setNote] = useState("");
      const [sending, setSending] = useState(false);
      const [error, setError] = useState(false);
      const scope = question.options.find(({ description }) => description)?.description;
      async function submit(label) {
        setSending(true);
        setError(false);
        try {
          const custom = note.trim();
          await pending.answer({
            answers: [{ id: questionId, selected: [label], ...(custom ? { custom } : {}) }],
          });
        } catch {
          setSending(false);
          setError(true);
        }
      }
      return h("section", {
        "aria-label": "DCAR 工具审批",
        style: {
          padding: "12px", borderRadius: "12px",
          border: "1px solid var(--dsw-alias-border-default, #778091)",
          background: "var(--dsw-alias-bg-base, Canvas)", color: "inherit",
        },
      },
      h("div", { style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "32vh", overflow: "auto" } }, question.question),
      scope && h("div", { style: { marginTop: "6px", fontSize: "0.85em" } }, scope),
      h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "end", gap: "8px", marginTop: "10px" } },
        h("textarea", {
          "aria-label": "给 DSH 留言",
          placeholder: "给 DSH 留言（可选）",
          maxLength: 2000,
          rows: 2,
          disabled: sending,
          value: note,
          onChange: (event) => setNote(event.target.value),
          style: {
            flex: "1 1 180px", minWidth: 0, resize: "vertical", color: "inherit",
            background: "transparent", border: "1px solid var(--dsw-alias-border-default, #778091)",
            borderRadius: "6px", padding: "6px 8px", font: "inherit",
          },
        }),
        ...question.options.toReversed().map(({ label }) => h("button", {
          key: label,
          type: "button",
          disabled: sending,
          onClick: () => submit(label),
          style: {
            font: "inherit", padding: "6px 10px", cursor: sending ? "wait" : "pointer", borderRadius: "6px",
            color: label === "允许一次" ? "#fff" : "inherit",
            background: label === "允许一次" ? "var(--dsw-alias-text-link, #365bc4)" : "transparent",
            border: "1px solid var(--dsw-alias-border-default, #778091)",
          },
        }, label)),
      ),
      error && h("div", { role: "alert", style: { marginTop: "6px" } }, "提交失败，请重试。"));
    }

    function ApprovalPanel({ matched }) {
      return h(ApprovalForm, { key: matched.key, pending: matched });
    }

    return {
      inject: ["slots"],
      apply(ctx) {
        ctx.slots.inject("conversation.composer", () => ctx.slots.register({
          name: "conversation.composer",
          priority: -1,
          select: ({ pendingInteraction }) =>
            pendingInteraction?.kind === "question" &&
            pendingInteraction.questions?.length === 1 &&
            pendingInteraction.questions[0].id === questionId
              ? pendingInteraction : null,
        }, ApprovalPanel));
      },
    };
  },
});
