// FileViewer.js
export default async function FileViewer(root, options = {}) {
    // 1. kernel/Explorer から渡される options (または直接の node) を安全に解決
    const node = options.node || options;
    const path = options.path || "";

    // 2. パスからファイル名を抽出する（なければ node.name やデフォルト名）
    const fileName = path ? path.split("/").pop() : (node.name || "無題のファイル");
    const rawContent = options.content !== undefined ? options.content : (node.content ?? "");

    let displayText = "";
    if (rawContent instanceof Blob) {
        if (rawContent.type && /^(text\/|application\/(json|javascript|xml))/.test(rawContent.type)) {
            displayText = await rawContent.text();
        } else {
            displayText = `[Binary File] Type: ${rawContent.type || "unknown"} / Size: ${rawContent.size.toLocaleString()} bytes`;
        }
    } else if (rawContent instanceof ArrayBuffer || ArrayBuffer.isView(rawContent)) {
        const byteLen = rawContent.byteLength || 0;
        displayText = `[Binary Data] Size: ${byteLen.toLocaleString()} bytes`;
    } else {
        displayText = String(rawContent ?? "");
    }

    root.innerHTML = "";
    const wrapper = document.createElement("div");
    wrapper.style.cssText = "display: flex; flex-direction: column; height: 100%; box-sizing: border-box; padding: 8px;";

    const heading = document.createElement("h3");
    heading.style.cssText = "margin: 0 0 8px 0; font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;";
    heading.textContent = fileName;

    const pre = document.createElement("pre");
    pre.className = "file-content";
    pre.style.cssText = "flex: 1; overflow: auto; margin: 0; background: #fff; border: 1px solid #ccc; padding: 8px; font-family: Consolas, monospace; font-size: 12px; white-space: pre-wrap; word-break: break-word;";
    pre.textContent = displayText;

    wrapper.append(heading, pre);
    root.appendChild(wrapper);
}