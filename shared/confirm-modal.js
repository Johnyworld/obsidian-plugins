// opts: { title, text, ok(버튼 글자), onOk }. obsidian 의 Modal 을 씀
class ConfirmModal extends Modal {
  constructor(app, opts) {
    super(app);
    this.opts = opts;
  }
  onOpen() {
    const { title, text, ok, onOk } = this.opts;
    this.titleEl.setText(title);
    this.contentEl.createEl("p", { text });
    const btns = this.contentEl.createDiv({ cls: "modal-button-container" });
    btns.createEl("button", { cls: "mod-warning", text: ok }).addEventListener("click", () => {
      this.close();
      onOk();
    });
    const cancel = btns.createEl("button", { text: "취소" });
    cancel.addEventListener("click", () => this.close());
    setTimeout(() => cancel.focus(), 0);
  }
  onClose() {
    this.contentEl.empty();
  }
}
