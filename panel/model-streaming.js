(() => {
  const model = document.getElementById("model");
  const add = document.getElementById("add-rule");
  const list = document.getElementById("rules");
  const save = document.getElementById("save");
  const status = document.getElementById("status");
  const entries = value => value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : [];
  let rules = new Map();
  const edits = new Map();
  let saving = false;

  function render(focusId, control) {
    const displayed = new Map(rules);
    for (const [id, value] of edits) {
      if (value === null) displayed.delete(id);
      else displayed.set(id, value);
    }
    list.replaceChildren();
    for (const [id, value] of [...displayed].sort(([a], [b]) => a.localeCompare(b))) {
      const row = document.createElement("li");
      const name = document.createElement("code");
      name.textContent = id;
      const actions = document.createElement("div");
      actions.className = "actions";
      const label = document.createElement("label");
      const toggle = document.createElement("input");
      toggle.type = "checkbox";
      toggle.checked = value;
      toggle.disabled = saving;
      toggle.setAttribute("aria-label", `${id} 让服务商流式返回回复`);
      toggle.addEventListener("change", () => edit(id, toggle.checked, "toggle"));
      label.append(toggle, " 让服务商流式返回回复");
      const reset = document.createElement("button");
      reset.type = "button";
      reset.textContent = "恢复默认";
      reset.setAttribute("aria-label", `${id} 恢复默认`);
      reset.disabled = saving;
      reset.addEventListener("click", () => { edit(id, null); model.focus(); });
      actions.append(label, reset);
      row.append(name, actions);
      list.append(row);
      if (focusId === id && control === "toggle") toggle.focus();
    }
    model.disabled = add.disabled = saving;
    save.disabled = saving || edits.size === 0;
  }

  function edit(id, value, control) {
    if ((rules.get(id) ?? null) === value) edits.delete(id);
    else edits.set(id, value);
    status.textContent = edits.size ? "有未保存的更改" : "";
    render(id, control);
  }

  function addRule() {
    const id = model.value.trim();
    if (!id) {
      status.textContent = "请输入有效的模型 ID。";
      return;
    }
    model.value = "";
    const value = edits.has(id) ? edits.get(id) : rules.get(id);
    if (typeof value !== "boolean") edit(id, false, "toggle");
    else render(id, "toggle");
  }

  // Magpie's panel sandbox allows scripts without form submission.
  add.addEventListener("click", addRule);
  model.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) addRule();
  });

  save.addEventListener("click", async () => {
    saving = true;
    status.textContent = "正在保存…";
    render();
    try {
      const latest = await magpie.options.get();
      const merged = new Map(entries(latest?.modelStreaming));
      for (const [id, value] of edits) {
        if (value === null) merged.delete(id);
        else merged.set(id, value);
      }
      const options = { ...latest, modelStreaming: Object.fromEntries(merged) };
      if (!merged.size) delete options.modelStreaming;
      const saved = await magpie.options.set(options);
      rules = new Map(entries(saved?.modelStreaming).filter(([, value]) => typeof value === "boolean"));
      edits.clear();
      status.textContent = "已保存";
    } catch {
      status.textContent = "保存失败，请稍后重试。";
    } finally {
      saving = false;
      render();
    }
  });

  (async () => {
    await magpie.ready;
    const options = await magpie.options.get();
    rules = new Map(entries(options?.modelStreaming).filter(([, value]) => typeof value === "boolean"));
    render();
  })().catch(() => { status.textContent = "读取流式设置失败，请重新打开供应商编辑器。"; });
})();
