// Paint.js
import { resolveFS } from "../fs-utils.js";
import { setupRibbon } from "../ribbon.js";
import { showColorPicker } from "./texteditor.js";

export default async function Paint(root, options = {}) {
    const { path, syscall } = options;
    const win = root.closest(".window");

    let isDisposed = false;
    let filePath = path || null;
    let fileNode = filePath ? resolveFS(filePath) : null;
    let dirty = false;

    // 描画状態
    let currentColor = "#000000";
    let bgColor = "#ffffff";
    let isDrawing = false;
    let lastX = 0;
    let lastY = 0;
    let startX = 0;
    let startY = 0;
    let tool = "pencil"; // pencil, eraser, bucket, rect, line, circle, text
    let brushSize = 2;

    // Undo/Redo用スタック
    let undoStack = [];
    let redoStack = []; // 追加
    const MAX_UNDO = 20; // 少し増加
    let previewData = null;

    const baseName = filePath?.split("/").pop() || "Untitled.png";

    /* =========================
       ユーティリティ
    ========================== */
    function updateTitle() {
        window.nexser?.windowAPI.updateWindowTitle(win, filePath?.split("/").pop() || "Untitled.png", dirty);
    }

    function showWarning(message) {
        window.nexser?.windowAPI.alertWindow(message, { title: "paint", parentWin: win });
    }

    function updateStatus(x, y) {
        if (!win?._statusBar) return;
        const coord = (x !== undefined && y !== undefined) ? `${Math.round(x)}, ${Math.round(y)}px` : "";
        const size = `${canvas.width}x${canvas.height}px`;
        win._statusBar.textContent = coord ? `${coord}  |  ${size}` : size;
    }

    function saveUndoState() {
        undoStack.push(ctx.getImageData(0, 0, canvas.width, canvas.height));
        if (undoStack.length > MAX_UNDO) undoStack.shift();
        redoStack = []; // 新しく描画したらRedoスタックをクリア
    }

    function undo() {
        if (undoStack.length === 0) return;
        redoStack.push(ctx.getImageData(0, 0, canvas.width, canvas.height));
        const previousState = undoStack.pop();
        ctx.putImageData(previousState, 0, 0);
        dirty = true;
        updateTitle();
    }

    function redo() {
        if (redoStack.length === 0) return;
        undoStack.push(ctx.getImageData(0, 0, canvas.width, canvas.height));
        const nextState = redoStack.pop();
        ctx.putImageData(nextState, 0, 0);
        dirty = true;
        updateTitle();
    }

    /* =========================
       アルゴリズム: 塗りつぶし (Scanline Flood Fill)
    ========================== */
    function floodFill(startX, startY, fillRGB) {
        saveUndoState();
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const data = imageData.data;
        const width = canvas.width;
        const height = canvas.height;
        const targetPos = (startY * width + startX) * 4;

        const targetR = data[targetPos];
        const targetG = data[targetPos + 1];
        const targetB = data[targetPos + 2];
        const targetA = data[targetPos + 3];

        if (targetR === fillRGB[0] && targetG === fillRGB[1] && targetB === fillRGB[2] && targetA === 255) return;

        // ★ pop() を使うことで O(1) になり、一瞬で塗りつぶしが完了する
        const queue = [[startX, startY]];
        while (queue.length > 0) {
            const [x, y] = queue.pop();
            const pos = (y * width + x) * 4;

            if (data[pos] === targetR && data[pos + 1] === targetG && data[pos + 2] === targetB && data[pos + 3] === targetA) {
                data[pos] = fillRGB[0];
                data[pos + 1] = fillRGB[1];
                data[pos + 2] = fillRGB[2];
                data[pos + 3] = 255;

                if (x > 0) queue.push([x - 1, y]);
                if (x < width - 1) queue.push([x + 1, y]);
                if (y > 0) queue.push([x, y - 1]);
                if (y < height - 1) queue.push([x, y + 1]);
            }
        }
        ctx.putImageData(imageData, 0, 0);
    }

    function hexToRgb(hex) {
        const bigint = parseInt(hex.replace('#', ''), 16);
        return [(bigint >> 16) & 255, (bigint >> 8) & 255, bigint & 255];
    }

    /* =========================
       UI構築
    ========================== */
    root.innerHTML = `
        <div class="paint-container" style="display:flex; flex-direction:column; height:100%; background:#c0c0c0; user-select:none;">
            <div style="display:flex; flex:1; overflow:hidden;">
                <div class="paint-toolbar" style="width:34px; background:#c0c0c0; border:2px solid #dfdfdf; display:flex; flex-direction:column; align-items:center; padding:2px; gap:2px; border-right-color:#808080; border-bottom-color:#808080;">
                    <button class="tool-btn pressed" data-tool="pencil" title="鉛筆">✎</button>
                    <button class="tool-btn" data-tool="eraser" title="消しゴム">□</button>
                    <button class="tool-btn" data-tool="bucket" title="塗りつぶし">🪣</button>
                    <button class="tool-btn" data-tool="line" title="直線">／</button>
                    <button class="tool-btn" data-tool="rect" title="矩形">▭</button>
                    <button class="tool-btn" data-tool="circle" title="円">○</button>
                    <button class="tool-btn" data-tool="text" title="テキスト">A</button>
                    <div style="width:100%; height:2px; background:#808080; margin:4px 0;"></div>
                    <div class="size-btn" data-size="2" title="細" style="border:1px solid #000;"><div style="width:2px; height:2px; background:black;"></div></div>
                    <div class="size-btn" data-size="5" title="中"><div style="width:5px; height:5px; background:black;"></div></div>
                    <div class="size-btn" data-size="10" title="太"><div style="width:10px; height:10px; background:black;"></div></div>
                </div>
                <div class="canvas-viewport" style="flex:1; overflow:auto; padding:16px; background:#808080; display:flex; justify-content:center; align-items:flex-start;">
                    <div style="position:relative; flex-shrink:0;">
                        <canvas class="paint-canvas" style="background:white; box-shadow: 2px 2px 5px rgba(0,0,0,0.5); cursor:crosshair; display:block;"></canvas>
                    </div>
                </div>
            </div>
            <div class="paint-palette" style="height:40px; background:#c0c0c0; border-top:2px solid #dfdfdf; display:flex; align-items:center; padding:0 4px; gap:8px;">
                <div style="position:relative; width:30px; height:30px; border:2px inset #fff; flex-shrink:0;">
                    <div class="bg-color-preview" style="position:absolute; bottom:2px; right:2px; width:18px; height:18px; border:1px solid #808080; background:${bgColor}; z-index:1;"></div>
                    <div class="current-color-preview" style="position:absolute; top:2px; left:2px; width:18px; height:18px; border:1px solid #808080; background:${currentColor}; z-index:2;"></div>
                </div>
                <div class="color-grid" style="display:flex; flex-wrap:wrap; gap:1px; width:260px;">
                    ${["#000000", "#808080", "#800000", "#808000", "#008000", "#008080", "#000080", "#800080", "#808040", "#004040", "#0080ff", "#004080", "#4000ff", "#804000",
            "#ffffff", "#c0c0c0", "#ff0000", "#ffff00", "#00ff00", "#00ffff", "#0000ff", "#ff00ff", "#ffff80", "#00ff80", "#80ffff", "#8080ff", "#ff0080", "#ff8040"].map(c =>
                `<div class="palette-color color-grid border" data-color="${c}" style="width:14px; height:14px; background:${c}; cursor:pointer;"></div>`
            ).join('')}
                </div>
            </div>
        </div>
        <style>
            .tool-btn { width:26px; height:24px; padding:0; cursor:pointer; font-size:12px; }
            .size-btn { width:24px; height:24px; display:flex; align-items:center; justify-content:center; cursor:pointer; border:1px solid transparent; }
        </style>
    `;

    const canvas = root.querySelector(".paint-canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const preview = root.querySelector(".current-color-preview");
    const bgPreview = root.querySelector(".bg-color-preview");

    canvas.width = 640;
    canvas.height = 480;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    if (filePath && !filePath.toLowerCase().endsWith(".app") && syscall?.readFile) {
        try {
            const loadedData = await syscall.readFile(filePath);
            if (!isDisposed && loadedData) {
                let objectUrl = null;
                let imgSrc = "";

                if (loadedData instanceof Blob || loadedData instanceof File) {
                    objectUrl = URL.createObjectURL(loadedData);
                    imgSrc = objectUrl;
                } else if (loadedData instanceof ArrayBuffer || ArrayBuffer.isView(loadedData)) {
                    objectUrl = URL.createObjectURL(new Blob([loadedData], { type: "image/png" }));
                    imgSrc = objectUrl;
                } else if (typeof loadedData === "string") {
                    imgSrc = loadedData;
                }

                if (imgSrc) {
                    const img = new Image();
                    img.onload = () => {
                        if (!isDisposed) {
                            canvas.width = img.width;
                            canvas.height = img.height;
                            ctx.drawImage(img, 0, 0);
                            updateStatus();
                        }
                        if (objectUrl) URL.revokeObjectURL(objectUrl);
                    };
                    img.onerror = () => {
                        if (objectUrl) URL.revokeObjectURL(objectUrl);
                    };
                    img.src = imgSrc;
                }
            }
        } catch (e) {
            console.error("[Paint] Read failed:", e);
            showWarning(`画像の読み込みに失敗しました: ${e.message}`);
        }
    }

    updateTitle();
    updateStatus();

    /* =========================
       描画ロジック
    ========================== */
    function getPos(e) {
        const rect = canvas.getBoundingClientRect();
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        const clientY = e.touches ? e.touches[0].clientY : e.clientY;

        // ★ Canvasのピクセル解像度との比率を掛け合わせる
        const scaleX = canvas.width / rect.width;
        const scaleY = canvas.height / rect.height;

        return {
            x: (clientX - rect.left) * scaleX,
            y: (clientY - rect.top) * scaleY
        };
    }

    function startDrawing(e) {
        if (e.touches && e.touches.length > 1) return;
        const pos = getPos(e);

        if (tool === "bucket") {
            const fillCol = (e.button === 2) ? bgColor : currentColor;
            floodFill(Math.floor(pos.x), Math.floor(pos.y), hexToRgb(fillCol));
            dirty = true; updateTitle(); return;
        }

        if (tool === "text") {
            const modalContent = window.nexser?.windowAPI?.showModalWindow(
                "テキストの挿入",
                "描画するテキストを入力してください:",
                {
                    parentWin: win,
                    silent: true,
                    buttons: [
                        {
                            label: "OK",
                            onClick: () => {
                                const text = modalContent?.querySelector(".modal-prompt-input")?.value;
                                if (text && !isDisposed) {
                                    saveUndoState();
                                    ctx.fillStyle = currentColor;
                                    ctx.font = `${brushSize * 5}px sans-serif`;
                                    ctx.fillText(text, pos.x, pos.y);
                                    dirty = true;
                                    updateTitle();
                                }
                            }
                        },
                        { label: "キャンセル", onClick: null }
                    ]
                }
            );
            if (modalContent) {
                const promptInput = document.createElement("input");
                promptInput.className = "modal-prompt-input";
                promptInput.type = "text";
                promptInput.style.cssText = "width:100%; margin-top:10px; padding:4px; box-sizing:border-box;";
                modalContent.insertBefore(promptInput, modalContent.querySelector(".button-container") || modalContent.lastElementChild);
                promptInput.addEventListener("keydown", (ev) => {
                    if (ev.key === "Enter") {
                        ev.preventDefault();
                        modalContent.querySelector(".button-container button")?.click();
                    }
                });
                setTimeout(() => promptInput.focus(), 10);
            }
            return;
        }

        saveUndoState();
        isDrawing = true;
        [lastX, lastY] = [pos.x, pos.y];
        [startX, startY] = [pos.x, pos.y];

        if (["rect", "line", "circle"].includes(tool)) {
            previewData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        }
    }

    function draw(e) {
        const pos = getPos(e);
        updateStatus(pos.x, pos.y);
        if (!isDrawing) return;

        const activeStroke = (e.buttons === 2 || e.button === 2) ? bgColor : (tool === "eraser" ? bgColor : currentColor);
        ctx.strokeStyle = activeStroke;
        ctx.lineWidth = tool === "eraser" ? brushSize * 5 : brushSize;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";

        if (["rect", "line", "circle"].includes(tool)) {
            ctx.putImageData(previewData, 0, 0);
            ctx.beginPath();
            if (tool === "rect") {
                ctx.rect(startX, startY, pos.x - startX, pos.y - startY);
            } else if (tool === "line") {
                ctx.moveTo(startX, startY);
                ctx.lineTo(pos.x, pos.y);
            } else if (tool === "circle") {
                const radius = Math.sqrt(Math.pow(pos.x - startX, 2) + Math.pow(pos.y - startY, 2));
                ctx.arc(startX, startY, radius, 0, Math.PI * 2);
            }
            ctx.stroke();
        } else {
            ctx.beginPath();
            ctx.moveTo(lastX, lastY);
            ctx.lineTo(pos.x, pos.y);
            ctx.stroke();
            [lastX, lastY] = [pos.x, pos.y];
        }

        if (!dirty) { dirty = true; updateTitle(); }
    }

    function stopDrawing() {
        isDrawing = false;
        previewData = null;
    }

    const handleMouseUp = stopDrawing;
    const handleTouchEnd = stopDrawing;

    // マウス/タッチイベントを登録
    canvas.addEventListener("mousedown", startDrawing);
    canvas.addEventListener("mousemove", draw);
    window.addEventListener("mouseup", handleMouseUp); // ★ 変数化
    canvas.addEventListener("contextmenu", e => e.preventDefault());

    canvas.addEventListener("touchstart", (e) => {
        if (e.touches.length === 1) { e.preventDefault(); startDrawing(e); }
    }, { passive: false });
    canvas.addEventListener("touchmove", (e) => {
        if (e.touches.length === 1) { e.preventDefault(); draw(e); }
    }, { passive: false });
    window.addEventListener("touchend", handleTouchEnd); // ★ 変数化

    /* =========================
       ドラッグ＆ドロップ (オリジナル維持)
    ========================= */
    root.addEventListener("dragover", e => {
        e.preventDefault(); e.dataTransfer.dropEffect = "copy";
        canvas.style.outline = "2px dashed #000";
    });
    root.addEventListener("dragleave", e => { e.preventDefault(); canvas.style.outline = "none"; });
    root.addEventListener("drop", async e => {
        e.preventDefault(); canvas.style.outline = "none";
        const file = e.dataTransfer.files[0];
        if (!file || !file.type.startsWith("image/")) return;
        const img = new Image();
        const url = URL.createObjectURL(file);
        img.onload = () => {
            saveUndoState();
            canvas.width = img.width; canvas.height = img.height;
            ctx.drawImage(img, 0, 0);
            URL.revokeObjectURL(url);
            dirty = true; updateTitle(); updateStatus();
        };
        img.src = url;
    });

    /* =========================
       保存ロジック (syscall経由・Blob直接保存)
    ========================== */
    function canvasToBlobAsync(targetCanvas, type = "image/png") {
        return new Promise((resolve, reject) => {
            targetCanvas.toBlob(blob => {
                if (blob) resolve(blob);
                else reject(new Error("Canvas の画像変換に失敗しました"));
            }, type);
        });
    }

    async function save() {
        if (!syscall?.writeFile) {
            showWarning("システムコール (syscall.writeFile) が利用できません");
            return;
        }

        const desktop = resolveFS("C:/Desktop");
        if (!desktop) { showWarning("C:/Desktop が見つかりません"); return; }

        let imageBlob;
        try {
            imageBlob = await canvasToBlobAsync(canvas, "image/png");
        } catch (err) {
            showWarning(err.message);
            return;
        }

        const treatAsNew = !filePath || filePath.toLowerCase().endsWith(".app");

        if (!treatAsNew) {
            try {
                await syscall.writeFile(filePath, imageBlob);
                dirty = false;
                updateTitle();
            } catch (err) {
                console.error("[Paint] Save failed:", err);
                showWarning(`保存に失敗しました: ${err.message}`);
            }
            return;
        }

        const inputName = await new Promise(resolve => {
            const content = window.nexser?.windowAPI.showModalWindow("新規保存", "ファイル名を入力してください", {
                parentWin: win, silent: true,
                buttons: [
                    { label: "OK", onClick: () => resolve(content.querySelector(".modal-prompt-input")?.value) },
                    { label: "キャンセル", onClick: () => resolve(null) }
                ]
            });
            const promptInput = document.createElement("input");
            promptInput.className = "modal-prompt-input";
            promptInput.type = "text";
            promptInput.value = baseName;
            promptInput.style.cssText = "width:100%; margin-top:10px; padding:4px; box-sizing:border-box;";
            content.insertBefore(promptInput, content.querySelector(".button-container") || content.lastElementChild);
            setTimeout(() => promptInput.focus(), 10);
        });

        const finalName = inputName?.trim();
        if (!finalName) return;

        const newFilePath = `C:/Desktop/${finalName}`;
        try {
            await syscall.writeFile(newFilePath, imageBlob);
            filePath = newFilePath;
            fileNode = resolveFS(newFilePath);
            dirty = false;
            updateTitle();
        } catch (err) {
            console.error("[Paint] Save as new failed:", err);
            showWarning(`保存に失敗しました: ${err.message}`);
        }
    }

    /* =========================
       イベント・メニュー (Redo追加)
    ========================== */
    root.querySelectorAll(".tool-btn").forEach(btn => {
        btn.addEventListener("click", () => {
            root.querySelectorAll(".tool-btn").forEach(b => b.classList.remove("pressed"));
            btn.classList.add("pressed");
            tool = btn.dataset.tool;
        });
    });

    root.querySelectorAll(".size-btn").forEach(btn => {
        btn.addEventListener("click", () => {
            root.querySelectorAll(".size-btn").forEach(b => b.style.borderColor = "transparent");
            btn.style.borderColor = "black";
            brushSize = parseInt(btn.dataset.size);
        });
    });

    root.querySelectorAll(".palette-color").forEach(p => {
        p.addEventListener("mousedown", e => {
            if (e.button === 2) {
                bgColor = p.dataset.color; bgPreview.style.background = bgColor;
            } else {
                currentColor = p.dataset.color; preview.style.background = currentColor;
            }
        });
        p.addEventListener("contextmenu", e => e.preventDefault());
    });

    function handleKeyDown(e) {
        if (e.ctrlKey && e.key.toLowerCase() === "s") { e.preventDefault(); save(); }
        if (e.ctrlKey && e.key.toLowerCase() === "z") { e.preventDefault(); undo(); }
        if (e.ctrlKey && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); }
    }

    if (win) {
        setupRibbon(win, () => filePath, null, [
            {
                title: "File",
                items: [
                    { label: "Save", action: save },
                    { label: "Undo", action: undo },
                    { label: "Redo", action: redo }, // 追加
                    {
                        label: "Clear",
                        action: () => {
                            window.nexser?.windowAPI.showModalWindow("キャンバスのクリア", "白紙に戻しますか？", {
                                parentWin: win, iconClass: "warning_icon",
                                buttons: [
                                    {
                                        label: "はい", onClick: () => {
                                            saveUndoState();
                                            ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
                                            dirty = true; updateTitle();
                                        }
                                    },
                                    { label: "いいえ" }
                                ]
                            });
                        }
                    }
                ]
            },
            {
                title: "Colors",
                items: [
                    {
                        label: "Edit Colors...", action: () => showColorPicker("色の編集", currentColor, val => {
                            currentColor = val; preview.style.background = val;
                        }, win)
                    }
                ]
            }
        ]);

        win.addEventListener("keydown", handleKeyDown);

        const closeBtn = win.querySelector(".close-btn");
        if (closeBtn) {
            closeBtn.addEventListener("click", e => {
                if (!dirty) return;
                e.preventDefault(); e.stopImmediatePropagation();
                window.nexser?.windowAPI.showModalWindow("paint", "変更内容を保存しますか？", {
                    parentWin: win, iconClass: "warning_icon",
                    buttons: [
                        { label: "はい", onClick: async () => { await save(); dirty = false; closeBtn.click(); } },
                        { label: "いいえ", onClick: () => { dirty = false; closeBtn.click(); } },
                        { label: "キャンセル" }
                    ]
                });
            }, true);
        }
    }
    return {
        dispose: () => {
            isDisposed = true;
            win?.removeEventListener("keydown", handleKeyDown);
            window.removeEventListener("mouseup", handleMouseUp);
            window.removeEventListener("touchend", handleTouchEnd);
        }
    };
}