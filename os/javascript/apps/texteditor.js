// TextEditor.js
import { resolveFS } from "../fs-utils.js";
import { centerWindowOptions } from "../window.js";
import { setupRibbon } from "../ribbon.js";

function showWarning(root, message) {
    const win = root.closest(".window");
    window.nexser?.windowAPI.alertWindow(message, { title: "texteditor", parentWin: win });
}

function showConfirm(root, message, onYes, onNo) {
    const win = root.closest(".window");
    window.nexser?.windowAPI.showModalWindow("texteditor", message, {
        parentWin: win,
        iconClass: "warning_icon",
        buttons: [
            { label: "はい", onClick: onYes },
            { label: "いいえ", onClick: onNo }
        ]
    });
}

/* =========================
   TextEditor
========================= */
export default async function TextEditor(root, options = {}) {
    const { path, syscall } = options;
    const win = root.closest(".window");
    const ribbon = win?._ribbon;
    const titleEl = win?.querySelector(".title-text");

    let isDisposed = false;
    let activeSearchWin = null;
    let closeActiveSearch = null;

    let filePath = path || null;
    let fileNode = filePath ? resolveFS(filePath) : null;
    const isAppLaunch = !filePath || filePath.toLowerCase().endsWith("texteditor.app") || fileNode?.type === "app";

    // syscall.readFile 経由で透過的にテキストを取得（FSノードへ書き戻さない）
    let initialContent = "";
    if (!isAppLaunch && filePath) {
        if (syscall?.readFile) {
            try {
                const rawData = await syscall.readFile(filePath);
                if (rawData instanceof Blob) {
                    initialContent = await rawData.text();
                } else if (rawData instanceof ArrayBuffer || ArrayBuffer.isView(rawData)) {
                    initialContent = new TextDecoder().decode(rawData);
                } else if (rawData !== null && rawData !== undefined) {
                    initialContent = String(rawData);
                }
            } catch (e) {
                console.error("[TextEditor] Failed to load file content:", e);
                initialContent = "Error: データの読み込みに失敗しました。";
            }
        } else if (fileNode && typeof fileNode.content === "string" && fileNode.content !== "__EXTERNAL_DATA__") {
            initialContent = fileNode.content;
        }
    }

    const untitledId = Date.now().toString(36);
    let baseTitle = (!isAppLaunch && filePath)
        ? filePath.split("/").pop().trim()
        : `Untitled-${untitledId}.txt`;

    let dirty = false;

    const styleState = Object.assign({
        fontSize: 16,
        fontFamily: "monospace",
        fontWeight: "normal",
        fontStyle: "normal",
        textDecoration: "none",
        color: "black",
        backgroundColor: "white"
    }, (!isAppLaunch && fileNode?.style) ? fileNode.style : {});

    /* =========================
       UI
    ========================== */
    root.innerHTML = `
        <textarea class="texteditor" wrap="off" style="
            width:100%;
            height:100%;
            resize:none;
            box-sizing:border-box;
            border:none;
            outline:none;
            padding:8px;
            background:white;
            color:black;
            overflow:auto;
            white-space:pre;
            word-break:normal;
            overflow-wrap:normal;
        "></textarea>
    `;

    const textarea = root.querySelector(".texteditor");
    textarea.value = initialContent;

    const contentEl = win?.querySelector(".content");
    if (contentEl) contentEl.style.overflow = "hidden";

    function applyStyle() {
        Object.assign(textarea.style, {
            fontSize: styleState.fontSize + "px",
            fontFamily: styleState.fontFamily,
            fontWeight: styleState.fontWeight,
            fontStyle: styleState.fontStyle,
            textDecoration: styleState.textDecoration || "none",
            color: styleState.color || "black",
            backgroundColor: styleState.backgroundColor || "white"
        });
    }
    applyStyle();

    function updateTitle() {
        window.nexser?.windowAPI.updateWindowTitle(win, baseTitle, dirty);
    }
    updateTitle();

    async function save() {
        if (!syscall?.writeFile) {
            showWarning(root, "システムコール (syscall.writeFile) が利用できません");
            return false;
        }

        const desktop = resolveFS("C:/Desktop");
        if (!desktop) {
            showWarning(root, "C:/Desktop が見つかりません");
            return false;
        }

        const treatAsNew = !filePath || filePath.toLowerCase().endsWith("texteditor.app") || fileNode?.type === "app";

        /* 上書き保存 */
        if (!treatAsNew) {
            try {
                // 先にスタイルメタデータを反映し、writeFile 時の差分保存1回に統合してコミットする
                const targetNode = resolveFS(filePath);
                if (targetNode && targetNode.type === "file") {
                    targetNode.style = { ...styleState };
                }

                await syscall.writeFile(filePath, textarea.value);
                fileNode = resolveFS(filePath);
                dirty = false;
                updateTitle();
                return true;
            } catch (err) {
                console.error("[TextEditor] Save failed:", err);
                showWarning(root, `保存に失敗しました: ${err.message}`);
                return false;
            }
        }

        /* 新規保存 */
        let finalName = baseTitle;
        async function askFileName(defaultName) {
            return new Promise(resolve => {
                const content = window.nexser?.windowAPI.showModalWindow("新規保存", "ファイル名を入力してください", {
                    parentWin: win,
                    silent: true,
                    buttons: [
                        {
                            label: "OK", onClick: () => {
                                const currentInput = content.querySelector(".modal-prompt-input");
                                resolve(currentInput ? currentInput.value : defaultName);
                            }
                        },
                        { label: "キャンセル", onClick: () => resolve(null) }
                    ]
                });

                if (!content) {
                    console.error("showModalWindow が要素を返しませんでした。");
                    resolve(null);
                    return;
                }

                let promptInput = content.querySelector(".modal-prompt-input");
                if (!promptInput) {
                    promptInput = document.createElement("input");
                    promptInput.className = "modal-prompt-input";
                    promptInput.type = "text";
                    promptInput.value = defaultName;
                    promptInput.style.width = "100%";
                    promptInput.style.boxSizing = "border-box";
                    promptInput.style.padding = "4px";
                    promptInput.style.marginTop = "10px";

                    const btnContainer = content.querySelector(".button-container") || content.querySelector(".modal-button-container") || content.lastElementChild;
                    if (btnContainer) {
                        content.insertBefore(promptInput, btnContainer);
                    } else {
                        content.appendChild(promptInput);
                    }
                } else {
                    promptInput.value = defaultName;
                }

                setTimeout(() => promptInput.focus(), 10);
            });
        }

        let idx = 1;
        while (desktop[finalName]) {
            finalName = baseTitle.replace(/\.txt$/i, "") + ` (${idx++}).txt`;
        }

        const name = await askFileName(finalName);
        if (!name || !name.trim()) return false;
        finalName = name.trim();

        if (desktop[finalName]) {
            showWarning(root, "同名のファイルが存在します");
            return false;
        }

        const newFilePath = `C:/Desktop/${finalName}`;
        try {
            await syscall.writeFile(newFilePath, textarea.value);
            const createdNode = resolveFS(newFilePath);
            if (createdNode) {
                createdNode.style = { ...styleState };
            }

            // DOMやウィンドウの差し替えは行わず、内部状態をその場で更新
            fileNode = createdNode;
            filePath = newFilePath;
            baseTitle = finalName;
            dirty = false;

            updateTitle();
            return true;
        } catch (err) {
            console.error("[TextEditor] Save as new failed:", err);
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
                    { label: "検索", action: searchText }
                ]
            },
            {
                title: "Font",
                items: [
                    { label: "Monospace", action: () => { styleState.fontFamily = "monospace"; dirty = true; applyStyle(); updateTitle(); } },
                    { label: "Sans", action: () => { styleState.fontFamily = "sans-serif"; dirty = true; applyStyle(); updateTitle(); } },
                    { label: "Serif", action: () => { styleState.fontFamily = "serif"; dirty = true; applyStyle(); updateTitle(); } }
                ]
            },
            {
                title: "Size",
                items: [8, 12, 16, 20, 24, 32, 48, 64, 128].map(sz => ({
                    label: sz + "px",
                    action: () => { styleState.fontSize = sz; dirty = true; applyStyle(); updateTitle(); }
                }))
            },
            {
                title: "Style",
                items: [
                    {
                        label: "B", action: () => {
                            styleState.fontWeight = styleState.fontWeight === "bold" ? "normal" : "bold";
                            dirty = true; applyStyle(); updateTitle();
                        }
                    },
                    {
                        label: "I", action: () => {
                            styleState.fontStyle = styleState.fontStyle === "italic" ? "normal" : "italic";
                            dirty = true; applyStyle(); updateTitle();
                        }
                    },
                    {
                        label: "U", action: () => {
                            styleState.textDecoration = styleState.textDecoration === "underline" ? "none" : "underline";
                            dirty = true; applyStyle(); updateTitle();
                        }
                    },
                    {
                        label: "S", action: () => {
                            styleState.textDecoration = styleState.textDecoration === "line-through" ? "none" : "line-through";
                            dirty = true; applyStyle(); updateTitle();
                        }
                    },
                    {
                        label: "Color", action: () => showColorPicker("文字色", styleState.color || "#000000", val => {
                            styleState.color = val; dirty = true; applyStyle(); updateTitle();
                        }, win)
                    },
                    {
                        label: "BG", action: () => showColorPicker("背景色", styleState.backgroundColor || "#ffffff", val => {
                            styleState.backgroundColor = val; dirty = true; applyStyle(); updateTitle();
                        }, win)
                    }
                ]
            },
            {
                title: "File",
                items: [
                    { label: "Save", action: save },
                    {
                        label: "Reset", action: () => {
                            Object.assign(styleState, {
                                fontSize: 16,
                                fontFamily: "monospace",
                                fontWeight: "normal",
                                fontStyle: "normal",
                                textDecoration: "none",
                                color: "black",
                                backgroundColor: "white"
                            });
                            dirty = true; applyStyle(); updateTitle();
                        }
                    }
                ]
            }
        ];

        setupRibbon(win, () => filePath, null, ribbonMenus);
    }

    // ステータスバー更新関数を追加
    function updateStatusBar() {
        if (!win?._statusBar) return;

        const text = textarea.value;
        const cursorPos = textarea.selectionStart;

        const totalChars = text.length;

        // splitによる配列生成を避け、正規表現のカウントと lastIndexOf のみにする
        const row = (text.substring(0, cursorPos).match(/\n/g) || []).length + 1;
        const totalLines = (text.match(/\n/g) || []).length + 1;

        // カーソル直前の改行位置を探して引き算するだけで列数を算出（O(1)のメモリ消費）
        const lastNewlineIdx = text.lastIndexOf("\n", cursorPos - 1);
        const col = cursorPos - lastNewlineIdx;

        win._statusBar.textContent = `行: ${row}/${totalLines} 列: ${col} 文字: ${totalChars}`;
    }

    // 初期ステータスバー更新
    updateStatusBar();

    // 文字入力時、カーソル移動時にタイトルとステータスバーを更新
    let statusBarTimeout;

    // デバウンス処理を関数化してまとめる
    function debouncedUpdateStatusBar() {
        clearTimeout(statusBarTimeout);
        statusBarTimeout = setTimeout(() => {
            updateStatusBar();
        }, 150);
    }

    textarea.addEventListener("input", () => {
        dirty = true;
        updateTitle();
        debouncedUpdateStatusBar();
    });

    // 入力だけでなく、カーソル移動や選択時も遅延実行させる
    textarea.addEventListener("click", debouncedUpdateStatusBar);
    textarea.addEventListener("keyup", debouncedUpdateStatusBar);
    textarea.addEventListener("mouseup", debouncedUpdateStatusBar);


    function handleKeyDown(e) {
        if (e.ctrlKey && e.key.toLowerCase() === "s") {
            e.preventDefault();
            save();
        } else if (e.ctrlKey && e.key.toLowerCase() === "f") {
            e.preventDefault();
            searchText();
        } else if (e.altKey && e.key === "F4") {
            e.preventDefault();
            requestClose();
        }
    }
    win?.addEventListener("keydown", handleKeyDown);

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
        showConfirm(root, "編集中の内容があります。\n保存しますか？",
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

    closeBtn?.addEventListener("click", e => {
        if (!dirty) return;
        e.preventDefault(); e.stopImmediatePropagation();
        requestClose();
    }, true);

    function searchText() {
        if (!win) return;

        // 1. 既存の検索ウィンドウがあれば最前面に持ってきて終了
        if (activeSearchWin && document.body.contains(activeSearchWin)) {
            window.nexser?.windowAPI.bringToFront(activeSearchWin);
            const existingInput = activeSearchWin.querySelector("input[type='text']");
            if (existingInput) existingInput.focus();
            return;
        }

        let lastSearchIndex = 0;

        // 2. 検索ウィンドウの作成
        const content = window.nexser?.windowAPI.showModalWindow("検索", "検索文字列を入力してください", {
            parentWin: null, // モードレス
            buttons: [
                { label: "検索", onClick: () => { lastSearchIndex = 0; performSearch(input.value); } },
                { label: "次へ", onClick: () => performSearch(input.value) }, // ★追加: 次を検索
                { label: "閉じる", onClick: () => closeSearch() }
            ],
            silent: true
        });

        const searchWin = content.parentElement;
        activeSearchWin = searchWin;

        // --- 中央配置のロジック ---
        const searchWidth = 320;
        const searchHeight = 165;

        // ウィンドウの初期サイズを固定
        searchWin.style.width = searchWidth + "px";
        searchWin.style.height = searchHeight + "px";

        // centerWindowOptions を使用して座標を取得
        const opts = centerWindowOptions(searchWidth, searchHeight, win);

        // 重要: modal-dialog 等の CSS で transform: translate(-50%, -50%) が
        // かかっている場合、座標がズレるためリセットする
        searchWin.style.transform = "none";
        searchWin.style.left = opts.left;
        searchWin.style.top = opts.top;
        searchWin.style.margin = "0"; // 余計なマージンを排除

        // input要素の作成
        const input = document.createElement("input");
        input.type = "text";
        input.style.width = "100%";
        input.style.marginTop = "0px";
        input.style.boxSizing = "border-box";
        input.style.padding = "4px";

        const btnContainer = content.querySelector(".modal-button-container") || content.lastElementChild;
        if (btnContainer) {
            content.insertBefore(input, btnContainer);
        } else {
            content.appendChild(input);
        }

        input.addEventListener("keydown", e => {
            if (e.key === "Enter") performSearch(input.value);
        });

        setTimeout(() => input.focus(), 10);

        // 親ウィンドウ破棄イベント監視（document.body の MutationObserver を撤廃）
        let unsubParentDestroyed = null;
        if (typeof window.nexser?.windowAPI?.on === "function") {
            unsubParentDestroyed = window.nexser.windowAPI.on("windowDestroyed", (detail) => {
                if (detail?.element === win || !win.isConnected) {
                    closeSearch();
                }
            });
        }

        function closeSearch() {
            if (unsubParentDestroyed) {
                unsubParentDestroyed();
                unsubParentDestroyed = null;
            }
            if (searchWin && searchWin.isConnected) {
                if (typeof window.nexser?.windowAPI?.destroyWindow === "function") {
                    window.nexser.windowAPI.destroyWindow(searchWin);
                } else {
                    searchWin.remove();
                }
            }
            if (activeSearchWin === searchWin) activeSearchWin = null;
            if (closeActiveSearch === closeSearch) closeActiveSearch = null;
        }
        closeActiveSearch = closeSearch;

        const searchCloseBtn = searchWin.querySelector(".close-btn");
        if (searchCloseBtn) searchCloseBtn.addEventListener("click", closeSearch);

        function performSearch(query) {
            if (!query) return;
            const val = textarea.value;

            // ★変更: 前回見つけた位置（lastSearchIndex）の次から検索する
            let index = val.indexOf(query, lastSearchIndex);

            // 最後まで検索して見つからなかった場合は先頭に戻って再検索
            if (index === -1) {
                if (lastSearchIndex === 0) return; // そもそも存在しない場合
                index = val.indexOf(query, 0);
                if (index === -1) return;
            }

            // ★追加: 次回検索時のために位置を更新
            lastSearchIndex = index + query.length;

            textarea.focus();
            textarea.setSelectionRange(index, index + query.length);

            // 改善：配列を作らず、正規表現で改行数（＝行番号）を直接取得
            const matches = val.substring(0, index).match(/\n/g);
            const lineIndex = matches ? matches.length : 0;

            const lineHeight = parseInt(getComputedStyle(textarea).lineHeight) || 20;
            textarea.scrollTop = lineIndex * lineHeight;
        }
    }
    return {
        dispose: () => {
            isDisposed = true;

            // デバウンスタイマーの解放
            clearTimeout(statusBarTimeout);

            // キーリスナーを破棄
            win?.removeEventListener("keydown", handleKeyDown);

            // 検索ウィンドウと MutationObserver を確実に破棄
            if (closeActiveSearch) {
                closeActiveSearch();
            } else if (activeSearchWin && document.body.contains(activeSearchWin)) {
                activeSearchWin.remove();
                activeSearchWin = null;
            }
        }
    };
}

/* =========================
   ユーティリティ
========================= */
function button(label) { const b = document.createElement("button"); b.textContent = label; b.style.marginRight = "4px"; b.style.height = "20px"; return b; }
function label(text) { const s = document.createElement("span"); s.textContent = text + ":"; s.style.margin = "0 4px"; s.style.fontSize = "12px"; return s; }
function number(value, min, max, width) { const i = document.createElement("input"); i.type = "number"; i.value = value; i.min = min; i.max = max; i.style.width = width + "px"; return i; }
function select(map, value) { const s = document.createElement("select"); for (const k in map) { const o = document.createElement("option"); o.value = k; o.textContent = map[k]; if (k === value) o.selected = true; s.appendChild(o); } return s; }

let activeColorPicker = null;

export function showColorPicker(title, initialColor = "#ffffff", onSelect, parentWin) {
    // 1. 既存チェック（変数名を整理）
    if (activeColorPicker && document.body.contains(activeColorPicker)) {
        window.nexser?.windowAPI.bringToFront(activeColorPicker);
        return activeColorPicker.querySelector(".content");
    }

    let win = null;
    let unsubParentDestroyed = null;

    function closePicker() {
        if (unsubParentDestroyed) {
            unsubParentDestroyed();
            unsubParentDestroyed = null;
        }
        const target = win || activeColorPicker;
        if (activeColorPicker === target) {
            activeColorPicker = null;
        }
        if (target && target.isConnected) {
            if (typeof window.nexser?.windowAPI?.destroyWindow === "function") {
                window.nexser.windowAPI.destroyWindow(target);
            } else {
                target.remove();
            }
        }
    }

    const content = window.nexser?.windowAPI.showModalWindow(title || "Color Picker", "色を選択してください", {
        parentWin: null,
        width: 320,
        height: 200,
        silent: true,
        disableMinimize: true,
        disableMaximize: true,
        buttons: [],
        onClose: closePicker
    });

    win = content.parentElement;
    win.classList.add("modal-dialog", "color-picker");
    win.style.position = "absolute";

    const opts = centerWindowOptions(320, 200, parentWin instanceof HTMLElement ? parentWin : null);
    win.style.transform = "none";
    win.style.left = opts.left;
    win.style.top = opts.top;

    // コンテンツ（プリセット色エリアとOK/キャンセルボタン領域を明確に分離）
    content.innerHTML = `
        <div style="padding:12px;text-align:center;">
            <input type="color" value="${initialColor}" style="width:80px;height:50px;margin-bottom:12px;">
            <div style="margin-bottom:12px;" class="color-buttons"></div>
            <div style="margin-top:8px;" class="color-actions"></div>
        </div>
    `;

    const colorInput = content.querySelector("input[type=color]");
    colorInput.className = "button";
    const buttonContainer = content.querySelector(".color-buttons");
    const actionContainer = content.querySelector(".color-actions");

    // プリセット色ボタン
    const presetColors = ["#ff0000", "#00ff00", "#0000ff", "#ffff00", "#ff00ff", "#00ffff", "#ffffff", "#000000"];
    presetColors.forEach(c => {
        const btn = document.createElement("button");
        btn.style.background = c;
        btn.style.width = "24px";
        btn.style.height = "24px";
        btn.style.margin = "0 2px";
        btn.addEventListener("click", () => colorInput.value = c);
        buttonContainer.appendChild(btn);
    });

    // OKボタン
    const okBtn = document.createElement("button");
    okBtn.textContent = "OK";
    okBtn.style.margin = "0 4px";
    okBtn.addEventListener("click", () => {
        onSelect?.(colorInput.value);
        closePicker();
    });
    actionContainer.appendChild(okBtn);

    // キャンセルボタン
    const cancelBtn = document.createElement("button");
    cancelBtn.textContent = "キャンセル";
    cancelBtn.style.margin = "0 4px";
    cancelBtn.addEventListener("click", closePicker);
    actionContainer.appendChild(cancelBtn);

    activeColorPicker = win;
    window.nexser?.windowAPI.bringToFront(win);

    // 親ウィンドウが閉じられたらカラーピッカーも確実に閉じる（windowDestroyedイベント購読）
    if (parentWin instanceof HTMLElement && typeof window.nexser?.windowAPI?.on === "function") {
        unsubParentDestroyed = window.nexser.windowAPI.on("windowDestroyed", (detail) => {
            if (detail?.element === parentWin || !parentWin.isConnected) {
                closePicker();
            }
        });
    }

    return content;
}