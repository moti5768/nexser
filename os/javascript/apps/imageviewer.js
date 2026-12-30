// ImageViewer.js
import { resolveFS } from "../fs-utils.js";
import { setupRibbon } from "../ribbon.js";

function showWarning(root, message) {
    const win = root.closest(".window");
    window.nexser?.windowAPI.alertWindow(message, { title: "imageviewer", parentWin: win });
}

function showConfirm(root, message, onYes, onNo) {
    const win = root.closest(".window");
    window.nexser?.windowAPI.showModalWindow("imageviewer", message, {
        parentWin: win,
        iconClass: "warning_icon",
        buttons: [
            { label: "はい", onClick: onYes },
            { label: "いいえ", onClick: onNo }
        ]
    });
}

/* =========================
   ImageViewer
========================= */
export default function ImageViewer(root, options = {}) {
    const { path, syscall } = options;
    const win = root.closest(".window");
    const titleEl = win?.querySelector(".title-text");

    let isDisposed = false;
    let filePath = path || null;
    let fileNode = filePath ? resolveFS(filePath) : null;

    let baseTitle;

    if (filePath) {
        // 保存済みファイルならファイル名を使う
        baseTitle = filePath.split("/").pop().trim();
    } else if (options.fileObject instanceof File) {
        // 新規でFileオブジェクトを開いた場合、元の名前を使う
        baseTitle = options.fileObject.name;
    } else {
        // 完全新規作成の場合
        const untitledId = Date.now().toString(36);
        baseTitle = `Untitled-${untitledId}.png`;
    }

    let dirty = false;
    let draftImage = options.fileObject || null;
    let loadedContent = null;

    /* =========================
       UI
    ========================== */
    root.innerHTML = `
    <div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:#222;overflow:hidden;">
        <img style="max-width:100%;max-height:100%;object-fit:contain;transition: transform 0.2s;" />
    </div>
`;

    const img = root.querySelector("img");

    /* =========================
    回転機能 (Canvasを使用してピクセルを操作)
========================== */
    function rotateImage(direction = 90) {
        if (!img.src) return;

        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d");

        const source = draftImage instanceof Blob ? URL.createObjectURL(draftImage) : img.src;
        const tempImg = new Image();

        tempImg.onload = () => {
            // 90/270度回転なら縦横入れ替え
            if (Math.abs(direction) % 180 === 90) {
                canvas.width = tempImg.height;
                canvas.height = tempImg.width;
            } else {
                canvas.width = tempImg.width;
                canvas.height = tempImg.height;
            }

            ctx.translate(canvas.width / 2, canvas.height / 2);
            ctx.rotate((direction * Math.PI) / 180);
            ctx.drawImage(tempImg, -tempImg.width / 2, -tempImg.height / 2);

            canvas.toBlob(blob => {
                const newURL = URL.createObjectURL(blob);
                draftImage = blob;
                dirty = true;

                // 古い URL を revoke は img.onload 後に
                const oldSrc = img.src;
                img.onload = () => {
                    if (draftImage instanceof Blob && oldSrc.startsWith("blob:")) {
                        URL.revokeObjectURL(oldSrc);
                    }
                };
                img.src = newURL;

                updateTitle();
            }, "image/png");

            if (source.startsWith("blob:")) URL.revokeObjectURL(source); // tempImg 用
        };
        tempImg.src = source;
    }

    /* =========================
        表示更新（多形式対応）
     ========================== */
    function refresh() {
        // 前回のBlob URLがあれば解放してメモリリークを防ぐ
        if (img.src.startsWith("blob:")) {
            URL.revokeObjectURL(img.src);
        }

        const content = (dirty && draftImage) ? draftImage : loadedContent;

        if (!content || content === "__EXTERNAL_DATA__") {
            img.removeAttribute("src");
            return;
        }

        if (content instanceof File || content instanceof Blob) {
            img.src = URL.createObjectURL(content);
        } else if (typeof content === "string") {
            if (content.startsWith("data:") || /^(https?|file):\/\//i.test(content)) {
                img.src = content;
            } else {
                const blob = new Blob([content], { type: "image/png" });
                img.src = URL.createObjectURL(blob);
            }
        } else if (content instanceof Uint8Array || content instanceof ArrayBuffer) {
            const blob = new Blob([content], { type: "image/png" });
            img.src = URL.createObjectURL(blob);
        } else {
            img.removeAttribute("src");
        }
    }
    refresh();

    function updateTitle() {
        window.nexser?.windowAPI.updateWindowTitle(win, baseTitle, dirty);
    }
    updateTitle();

    /* =========================
       画像読み込み（Fileオブジェクト直接対応）
    ========================== */
    function openImageFile() {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = "image/*";

        input.onchange = e => {
            const file = e.target.files[0];
            if (!file) return;

            draftImage = file; // Fileオブジェクト直接保持
            dirty = true;

            // 新規ファイルの場合は baseTitle を更新
            baseTitle = file.name;

            refresh();
            updateTitle();
        };
        input.click();
    }

    /* =========================
   ドラッグ＆ドロップで画像を開く
========================= */
    root.addEventListener("dragover", e => {
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        root.style.outline = "2px dashed #aaa"; // 視覚的にドロップ領域を表示
    });

    root.addEventListener("dragleave", e => {
        e.preventDefault();
        root.style.outline = "none";
    });

    root.addEventListener("drop", e => {
        e.preventDefault();
        root.style.outline = "none";

        const file = e.dataTransfer.files[0];
        if (!file) return;
        if (!file.type.startsWith("image/")) {
            showWarning(root, "画像ファイルをドロップしてください");
            return;
        }

        draftImage = file; // Fileオブジェクトとして保持
        dirty = true;
        baseTitle = file.name;

        refresh();
        updateTitle();
    });


    /* =========================
          保存処理 (syscall経由・Blob直接保存対応)
       ========================== */
    async function save() {
        if (!syscall?.writeFile) {
            showWarning(root, "システムコール (syscall.writeFile) が利用できません");
            return false;
        }

        const targetDir = resolveFS("C:/Programs/Picture");
        if (!targetDir) {
            showWarning(root, "C:/Programs/Picture が見つかりません");
            return false;
        }

        const treatAsNew = !filePath || filePath.toLowerCase().endsWith("imageviewer.app");

        /* 上書き保存 */
        if (!treatAsNew) {
            if (!dirty) return true;
            const dataToSave = draftImage || loadedContent;
            if (!dataToSave) return false;

            try {
                await syscall.writeFile(filePath, dataToSave);
                loadedContent = dataToSave;
                dirty = false;
                draftImage = null;

                refresh();
                updateTitle();
                return true;
            } catch (err) {
                console.error("[ImageViewer] Save failed:", err);
                showWarning(root, `保存に失敗しました: ${err.message}`);
                return false;
            }
        }

        /* 新規保存 */
        const dataToSave = draftImage || loadedContent;
        if (!dataToSave) {
            showWarning(root, "保存する画像データがありません");
            return false;
        }

        let finalName = baseTitle;

        async function askFileName(defaultName) {
            return new Promise(resolve => {
                const content = window.nexser?.windowAPI.showModalWindow("新規保存", "ファイル名を入力してください", {
                    parentWin: win,
                    silent: true,
                    buttons: [
                        {
                            label: "OK",
                            onClick: () => {
                                const currentInput = content.querySelector(".modal-prompt-input");
                                resolve(currentInput ? currentInput.value : defaultName);
                            }
                        },
                        { label: "キャンセル", onClick: () => resolve(null) }
                    ]
                });

                let promptInput = content.querySelector(".modal-prompt-input");
                if (!promptInput) {
                    promptInput = document.createElement("input");
                    promptInput.className = "modal-prompt-input";
                    promptInput.type = "text";
                    promptInput.style.width = "100%";
                    promptInput.style.marginTop = "10px";
                    promptInput.style.boxSizing = "border-box";
                    promptInput.style.padding = "4px";

                    const btnContainer = content.querySelector(".modal-button-container") || content.lastElementChild;
                    if (btnContainer) {
                        content.insertBefore(promptInput, btnContainer);
                    } else {
                        content.appendChild(promptInput);
                    }
                }

                promptInput.value = defaultName;
                setTimeout(() => promptInput.focus(), 10);
            });
        }

        let idx = 1;
        while (targetDir[finalName]) {
            finalName = baseTitle.replace(/\.(png|jpg|jpeg|webp|gif)$/i, "") + ` (${idx++}).png`;
        }

        const name = await askFileName(finalName);
        if (!name || !name.trim()) return false;
        finalName = name.trim();

        if (targetDir[finalName]) {
            showWarning(root, "同名のファイルが存在します");
            return false;
        }

        const newFilePath = `C:/Programs/Picture/${finalName}`;

        try {
            await syscall.writeFile(newFilePath, dataToSave);

            /* 内部状態の更新（既存ウィンドウとカーネルプロセス管理を維持） */
            filePath = newFilePath;
            fileNode = resolveFS(newFilePath);
            loadedContent = dataToSave;
            baseTitle = finalName;
            dirty = false;
            draftImage = null;

            refresh();
            updateTitle();
            return true;
        } catch (err) {
            console.error("[ImageViewer] Save as new failed:", err);
            showWarning(root, `保存に失敗しました: ${err.message}`);
            return false;
        }
    }

    /* =========================
       リボンUI
    ========================== */
    if (win) {
        const ribbonMenus = [
            {
                title: "Edit",
                items: [
                    { label: "右に90度回転", action: () => rotateImage(90) },
                    { label: "左に90度回転", action: () => rotateImage(-90) }
                ]
            },
            {
                title: "File",
                items: [
                    { label: "画像を開く...", action: openImageFile },
                    { label: "保存", action: save }
                ]
            }
        ];
        setupRibbon(win, () => filePath, null, ribbonMenus);
    }

    /* =========================
         未保存クローズ確認
      ========================== */
    const closeBtn = win?.querySelector(".close-btn");

    function closeWindow() {
        if (!win) return;
        if (typeof window.nexser?.windowAPI?.destroyWindow === "function") {
            window.nexser.windowAPI.destroyWindow(win);
        } else {
            closeBtn?.click();
        }
    }

    function requestClose() {
        if (!dirty) {
            closeWindow();
            return;
        }

        showConfirm(
            root,
            "変更された画像が保存されていません。\n保存しますか？",
            async () => {
                const saved = await save();
                if (saved) closeWindow();
            },
            () => {
                dirty = false;
                updateTitle();
                closeWindow();
            }
        );
    }

    closeBtn?.addEventListener(
        "click",
        e => {
            if (!dirty) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            requestClose();
        },
        true
    );

    // ウィンドウ内スコープに限定して他アプリへの Ctrl+S / Alt+F4 誤爆を防止
    function handleKeyDown(e) {
        if (e.ctrlKey && e.key.toLowerCase() === "s") {
            e.preventDefault();
            save();
        }
        if (e.altKey && e.key === "F4") {
            e.preventDefault();
            requestClose();
        }
    }
    win?.addEventListener("keydown", handleKeyDown);

    /* =========================
        初期化 (syscall.readFile経由)
     ========================== */
    async function init() {
        if (!filePath || filePath.toLowerCase().endsWith("imageviewer.app")) return;
        if (!syscall?.readFile) return;

        try {
            const content = await syscall.readFile(filePath);
            if (isDisposed) return;

            loadedContent = content;
            refresh();
        } catch (err) {
            console.error("[ImageViewer] Read failed:", err);
            showWarning(root, `画像の読み込みに失敗しました: ${err.message}`);
        }
    }
    init();

    // ★ kernelの killProcess から連携される dispose とハンドルを返す
    return {
        dispose: () => {
            isDisposed = true;

            // 1. ウィンドウリスナーの削除
            win?.removeEventListener("keydown", handleKeyDown);

            // 2. 表示中のBlob URLがあれば解放
            if (img.src && img.src.startsWith("blob:")) {
                URL.revokeObjectURL(img.src);
            }
        }
    };
}