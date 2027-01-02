// taskbar.js
import {
    resetAllTitleBars,
    taskbarButtons,
    updateAllTaskbarButtonModes,
    cascadeWindows,
    tileWindowsHorizontal,
    tileWindowsVertical,
    minimizeAllWindows,
    restoreMinimizedAllWindows,
    canRestoreMinimizedAll,
    getArrangeableWindowCount
} from "./window.js";
import { hideContextMenu, attachContextMenu } from "./context-menu.js";
import { clockDate } from "./apps/clock.js";
import { saveSetting, loadSetting } from "./apps/settings.js";

export let ENABLE_TASKBAR_PREVIEW = true;
export function setTaskbarPreviewEnabled(v) {
    ENABLE_TASKBAR_PREVIEW = v;
}
if (typeof window !== "undefined") {
    window.setTaskbarPreviewEnabled = setTaskbarPreviewEnabled;
}

/* ============================
   Taskbar Layout Containers
============================ */
function ensureTaskbarAreas(taskbar, signal) {
    let startArea = taskbar.querySelector(".taskbar-start");
    let buttonArea = taskbar.querySelector(".taskbar-buttons");
    let trayArea = taskbar.querySelector(".taskbar-tray");

    if (!startArea) {
        startArea = document.createElement("div");
        startArea.className = "taskbar-start";
        taskbar.appendChild(startArea);
    }

    if (!buttonArea) {
        buttonArea = document.createElement("div");
        buttonArea.className = "taskbar-buttons";
        taskbar.appendChild(buttonArea);
    }

    // ===== スクロールボタンと連動ロジックの追加 =====
    let scrollPrevBtn = taskbar.querySelector(".taskbar-scroll-prev");
    let scrollNextBtn = taskbar.querySelector(".taskbar-scroll-next");

    if (!scrollPrevBtn) {
        scrollPrevBtn = document.createElement("button");
        scrollPrevBtn.className = "taskbar-scroll-btn taskbar-scroll-prev";
        scrollPrevBtn.innerHTML = "◄";
        taskbar.insertBefore(scrollPrevBtn, buttonArea);
    }
    if (!scrollNextBtn) {
        scrollNextBtn = document.createElement("button");
        scrollNextBtn.className = "taskbar-scroll-btn taskbar-scroll-next";
        scrollNextBtn.innerHTML = "►";
        taskbar.insertBefore(scrollNextBtn, buttonArea.nextSibling);
    }

    // スクロール状態（表示・非表示）の更新関数
    function updateScrollButtonStates() {
        const isVert = taskbar.classList.contains("vertical");
        let hasOverflow = false;

        if (isVert) {
            hasOverflow = buttonArea.scrollHeight > buttonArea.clientHeight;
            scrollPrevBtn.innerHTML = "▲";
            scrollNextBtn.innerHTML = "▼";
        } else {
            hasOverflow = buttonArea.scrollWidth > buttonArea.clientWidth;
            scrollPrevBtn.innerHTML = "◄";
            scrollNextBtn.innerHTML = "►"
        }

        if (hasOverflow) {
            scrollPrevBtn.classList.add("active");
            scrollNextBtn.classList.add("active");
        } else {
            scrollPrevBtn.classList.remove("active");
            scrollNextBtn.classList.remove("active");
        }
    }

    // 1. ウィンドウのリサイズ時にスクロールボタンの状態を更新
    window.addEventListener("resize", updateScrollButtonStates, { signal });

    // 2. ボタンの追加・削除・タイトル文字の変更を検知して状態を更新
    const mutationObserver = new MutationObserver(() => {
        updateScrollButtonStates();
    });
    mutationObserver.observe(buttonArea, {
        childList: true,
        subtree: true,
        characterData: true
    });

    // ★3. タスクバー自体の向き（verticalクラスの付与/削除）の変更を検知して更新
    const taskbarClassObserver = new MutationObserver(() => {
        updateScrollButtonStates();
    });
    taskbarClassObserver.observe(taskbar, { attributes: true, attributeFilter: ["class"] });

    if (signal) {
        signal.addEventListener("abort", () => {
            mutationObserver.disconnect();
            taskbarClassObserver.disconnect();
            stopScrolling();
        }, { once: true });
    }

    // 初期化時にも一度状態を反映
    updateScrollButtonStates();

    // 長押しによる連続スクロールの処理
    let scrollInterval = null;

    function stopScrolling() {
        if (scrollInterval !== null) {
            clearInterval(scrollInterval);
            scrollInterval = null;
        }
        scrollPrevBtn.classList.remove("pressed");
        scrollNextBtn.classList.remove("pressed");
    }

    function startScrolling(direction) {
        stopScrolling();
        const isVert = taskbar.classList.contains("vertical");
        const scrollAmount = 40; // 1回あたりのスクロールピクセル数

        const doScroll = () => {
            if (isVert) {
                buttonArea.scrollTop += direction * scrollAmount;
            } else {
                buttonArea.scrollLeft += direction * scrollAmount;
            }
        };

        doScroll();
        scrollInterval = setInterval(doScroll, 80); // 80ms間隔で連続スクロール
    }

    // スクロールボタンへのイベントリスナー登録（マウス＆タッチ対応・signal一括管理）
    [
        { btn: scrollPrevBtn, dir: -1 },
        { btn: scrollNextBtn, dir: 1 }
    ].forEach(({ btn, dir }) => {
        const handleStart = (e) => {
            e.preventDefault();
            startScrolling(dir);
            btn.classList.add("pressed");
        };
        const handleEnd = () => {
            stopScrolling();
        };

        btn.addEventListener("mousedown", handleStart, { signal });
        btn.addEventListener("mouseup", handleEnd, { signal });
        btn.addEventListener("mouseleave", handleEnd, { signal });
        btn.addEventListener("touchstart", handleStart, { passive: false, signal });
        btn.addEventListener("touchend", handleEnd, { signal });
        btn.addEventListener("touchcancel", handleEnd, { signal });
    });

    window.addEventListener("mouseup", stopScrolling, { signal });
    window.addEventListener("blur", stopScrolling, { signal });

    if (!trayArea) {
        trayArea = document.createElement("div");
        trayArea.className = "taskbar-tray";
        taskbar.appendChild(trayArea);
    }

    return { startArea, buttonArea, trayArea };
}

// taskbar.js のコンテキストメニュー部分を共通関数化して使い回す（Windows 95 標準項目）
function setupTaskbarContextMenu(targetElement) {
    attachContextMenu(targetElement, () => {
        const hasVisibleWindows = getArrangeableWindowCount() > 0;
        const canUndoMinimizeAll = canRestoreMinimizedAll();

        return [
            {
                label: "重ねて表示",
                disabled: !hasVisibleWindows,
                action: () => cascadeWindows()
            },
            {
                label: "上下に並べて表示",
                disabled: !hasVisibleWindows,
                action: () => tileWindowsHorizontal()
            },
            {
                label: "左右に並べて表示",
                disabled: !hasVisibleWindows,
                action: () => tileWindowsVertical()
            },
            { label: "---" },
            {
                label: "すべてのウィンドウを最小化",
                disabled: !hasVisibleWindows,
                action: () => minimizeAllWindows()
            },
            {
                label: "最小化を元に戻す",
                disabled: !canUndoMinimizeAll,
                action: () => restoreMinimizedAllWindows()
            },
            { label: "---" },
            {
                label: "タスク マネージャー",
                action: () => {
                    window.nexser?.kernelAPI.launch("C:/Programs/Applications/TaskManager.app", {
                        path: "C:/Programs/Applications/TaskManager.app",
                        uniqueKey: "C:/Programs/Applications/TaskManager.app"
                    });
                }
            },
            {
                label: "タスクバーのプロパティ",
                action: () => {
                    // エクスプローラーやデスクトップと同じ launch を使用する
                    window.nexser?.kernelAPI.launch("C:/Programs/Applications/TaskbarProperties.app", {
                        path: "C:/Programs/Applications/TaskbarProperties.app",
                        uniqueKey: "C:/Programs/Applications/TaskbarProperties.app"
                    });
                }
            }
        ];
    });
}

let taskbarAbortController = null;

export async function initTaskbar() {
    const taskbar = document.getElementById("taskbar");
    if (!taskbar) return;

    // 再初期化（ログオフ後の再起動等）時に前回のグローバルリスナーを一括解除して多重発火・複製を防止
    if (taskbarAbortController) {
        taskbarAbortController.abort();
    }
    taskbarAbortController = new AbortController();
    const { signal } = taskbarAbortController;

    const abortTaskbarListeners = () => {
        if (taskbarAbortController) {
            taskbarAbortController.abort();
            taskbarAbortController = null;
        }
    };
    window.addEventListener("nexser-logoff", abortTaskbarListeners, { signal, once: true });
    window.addEventListener("nexser-bsod", abortTaskbarListeners, { signal, once: true });

    taskbar.style.visibility = "hidden";
    const startBtn = document.getElementById("start-btn");
    const startMenu = document.getElementById("start-menu");

    const { startArea, buttonArea, trayArea } = ensureTaskbarAreas(taskbar, signal);

    // 内部状態管理
    let isAutoHide = false;
    let isTaskbarHidden = false;
    let isTaskbarWindowMode = false;
    let taskbarFloatingWindow = null;
    let isApplyingWindowMode = false;
    let pendingWindowModeSync = false;

    function destroyTaskbarFloatingWindow(win) {
        if (!win) return;

        // タスクバー本体が中に入ったままなら破棄前に安全な親へ退避する
        if (win.contains(taskbar)) {
            const desktop = document.getElementById("os-root") || document.body;
            desktop.appendChild(taskbar);
        }

        // disableClose: true のままでは window.js の _destroy() が即 return されるため、先に close を許可する
        if (typeof window.nexser?.windowAPI?.setWindowControls === "function") {
            window.nexser.windowAPI.setWindowControls(win, { close: true });
        } else if (win._controlState) {
            win._controlState.close = true;
        }

        const closeBtn = win.querySelector(".close-btn");
        if (closeBtn) {
            closeBtn.classList.remove("pointer_none");
        }

        if (typeof win._destroy === "function") {
            win._destroy();
        }
        if (win.isConnected) {
            win.remove();
        }
    }

    function cleanupOrphanTaskbarWindows(keepWin = null) {
        document.querySelectorAll('.window[data-title="Taskbar"]').forEach(win => {
            if (win !== keepWin) {
                destroyTaskbarFloatingWindow(win);
            }
        });
    }

    async function applyTaskbarWindowMode() {
        if (isApplyingWindowMode) {
            // 処理中に切替要求が来た場合は握りつぶさず、完了後に最新状態へ再同期する
            pendingWindowModeSync = true;
            return;
        }
        isApplyingWindowMode = true;

        try {
            do {
                pendingWindowModeSync = false;

                if (isTaskbarWindowMode) {
                    // 既存の Taskbar ウィンドウがあれば再利用し、余分な複製をすべて掃除する
                    const existingWin = (taskbarFloatingWindow && document.body.contains(taskbarFloatingWindow))
                        ? taskbarFloatingWindow
                        : document.querySelector('.window[data-title="Taskbar"]');

                    if (existingWin) {
                        taskbarFloatingWindow = existingWin;
                        cleanupOrphanTaskbarWindows(existingWin);
                        const existingContent = existingWin.querySelector(".content");
                        if (existingContent && taskbar.parentElement !== existingContent) {
                            existingContent.appendChild(taskbar);
                        }
                        continue;
                    }
                    taskbarFloatingWindow = null;

                    // 事前に保存されたタスクバーの高さ（または現在の高さ）を確実に取得する
                    const savedHeight = await loadSetting("taskbarSize");

                    // await の待機中に Window モードが OFF に戻されていた場合は作成を中止して解除処理へ回す
                    if (!isTaskbarWindowMode) {
                        pendingWindowModeSync = true;
                        continue;
                    }

                    const heightVal = savedHeight || taskbar.offsetHeight || 40;
                    const targetHeight = `${heightVal}px`;
                    const targetTop = `calc(100vh - ${targetHeight})`;

                    // 1. window.js の機能を使って本物のウィンドウを作成
                    const content = window.nexser?.windowAPI.createWindow("Taskbar", {
                        width: "100%",
                        height: targetHeight,
                        left: "0px",
                        top: targetTop,
                        taskbar: false,    // タスクバー自身のボタンがタスクバーに登録されるのを防ぐ
                        hideRibbon: true,   // リボンメニューを非表示
                        hideStatus: true,
                        disableMinimize: true,
                        disableClose: true
                    });

                    taskbarFloatingWindow = content.parentElement;
                    cleanupOrphanTaskbarWindows(taskbarFloatingWindow);

                    // ウィンドウ要素を一番下に固定する
                    if (taskbarFloatingWindow) {
                        taskbarFloatingWindow.style.top = "auto";
                        taskbarFloatingWindow.style.bottom = "0px";
                        taskbarFloatingWindow.style.height = targetHeight; // ウィンドウ枠の高さを確実に指定
                    }

                    // 2. ウィンドウ側のコンテンツエリア（content）のレイアウトを整え、高さを追随させる
                    content.style.position = "relative";
                    content.style.width = "100%";
                    content.style.height = "100%";
                    content.style.display = "flex";
                    content.style.flexDirection = "column";

                    // 縦配置から切り替えた場合でもウィンドウ内で横レイアウトになるよう整える
                    taskbar.classList.remove("vertical");
                    startArea.style.flexDirection = "row";
                    buttonArea.style.flexDirection = "row";
                    trayArea.style.flexDirection = "row";
                    trayArea.style.marginLeft = "10px";
                    trayArea.style.marginTop = "0px";

                    // 3. タスクバーを生成したウィンドウの content 内に移動
                    content.appendChild(taskbar);

                    // 4. タスクバー自体の固定スタイルを解除し、ウィンドウ枠内にフィットさせる
                    Object.assign(taskbar.style, {
                        position: "relative",
                        width: "100%",
                        height: "100%",
                        left: "0",
                        right: "auto",
                        top: "auto",
                        bottom: "0",
                        alignItems: "center",
                        borderRadius: "0",
                        border: "none",
                        boxShadow: "none"
                    });

                } else {
                    // ウィンドウモード解除時の処理（参照が切れた残骸ウィンドウも確実に回収）
                    const targetWin = taskbarFloatingWindow || document.querySelector('.window[data-title="Taskbar"]');
                    if (targetWin || taskbar.closest(".window")) {
                        // 1. タスクバーを元のos-root(またはbody)に戻す
                        const desktop = document.getElementById("os-root") || document.body;
                        desktop.appendChild(taskbar);

                        // 2. ウィンドウモードで上書きされたスタイルをクリア（CSS本来の fixed へ復元）
                        taskbar.style.position = "fixed";
                        taskbar.style.borderRadius = "";
                        taskbar.style.border = "";
                        taskbar.style.boxShadow = "";

                        // 3. ウィンドウ本体および余分な Taskbar ウィンドウを確実に破棄
                        destroyTaskbarFloatingWindow(targetWin);
                        cleanupOrphanTaskbarWindows(null);
                        taskbarFloatingWindow = null;

                        // 4. 保存されていた配置（上下左右）とサイズへ完全に復元
                        await applyTaskbarLayout(currentPosition, taskbarSize);
                        updateVersionPosition();
                    }
                }
                window.dispatchEvent(new Event("desktop-resize"));
            } while (pendingWindowModeSync);
        } finally {
            isApplyingWindowMode = false; // 処理完了後にフラグを解放
        }
    }

    // タスクバー基本スタイル
    Object.assign(taskbar.style, {
        display: "flex",
        alignItems: "center",
        transition: "none"
    });

    // 各エリアのスタイル（中央揃えにし、縦横切り替えに対応）
    Object.assign(startArea.style, {
        display: "flex",
        alignItems: "center",
        gap: "4px"
    });

    Object.assign(buttonArea.style, {
        flex: "1 1 auto",
        minWidth: "0",
        display: "flex",
        alignItems: "center",
        overflowX: "hidden",
        overflowY: "hidden"
    });

    Object.assign(trayArea.style, {
        display: "flex",
        alignItems: "center",
        gap: "4px",
        flexShrink: "0",
        border: "1.5px solid",
        borderColor: "#7a7a7a #fff #fff #7a7a7a",
        boxShadow: "0.5px 0.5px 0 #000 inset",
        padding: "2px"
    });

    // Startボタン配置
    if (startBtn) {
        if (startBtn.parentElement !== startArea) startArea.appendChild(startBtn);
        startBtn.style.fontWeight = "bold";
    }

    // バージョン表示
    let versionLabel = taskbar.querySelector(".os-version-label");
    if (!versionLabel) {
        versionLabel = document.createElement("div");
        versionLabel.className = "os-version-label";
        versionLabel.textContent = document.title;
        Object.assign(versionLabel.style, {
            position: "absolute",
            fontSize: "11px",
            color: "white",
            right: "25px",
            pointerEvents: "none",
            whiteSpace: "nowrap",
            userSelect: "none"
        });
        taskbar.appendChild(versionLabel);
    }

    function updateVersionPosition() {
        const h = taskbar.offsetHeight;
        versionLabel.style.bottom = `${h}px`;
    }
    updateVersionPosition();

    // ============================
    // Auto-hide ロジック（上下左右4方向対応）
    // ============================
    function updateAutoHideEffect() {
        if (!isAutoHide || isTaskbarWindowMode) {
            taskbar.style.transform = "translate(0, 0)";
            return;
        }

        if (!isTaskbarHidden) {
            taskbar.style.transform = "translate(0, 0)";
        } else if (currentPosition === "bottom") {
            taskbar.style.transform = `translateY(${taskbar.offsetHeight - 2}px)`;
        } else if (currentPosition === "top") {
            taskbar.style.transform = `translateY(-${taskbar.offsetHeight - 2}px)`;
        } else if (currentPosition === "left") {
            taskbar.style.transform = `translateX(-${taskbar.offsetWidth - 2}px)`;
        } else if (currentPosition === "right") {
            taskbar.style.transform = `translateX(${taskbar.offsetWidth - 2}px)`;
        }

        const isVert = currentPosition === "left" || currentPosition === "right";
        const visibleSize = isTaskbarHidden ? 2 : (isVert ? taskbar.offsetWidth : taskbar.offsetHeight);

        document.querySelectorAll(".window.maximized").forEach(win => {
            if (currentPosition === "bottom") {
                Object.assign(win.style, { top: "0px", left: "0px", width: "100%", height: `calc(100% - ${visibleSize}px)` });
            } else if (currentPosition === "top") {
                Object.assign(win.style, { top: `${visibleSize}px`, left: "0px", width: "100%", height: `calc(100% - ${visibleSize}px)` });
            } else if (currentPosition === "left") {
                Object.assign(win.style, { top: "0px", left: `${visibleSize}px`, width: `calc(100% - ${visibleSize}px)`, height: "100%" });
            } else if (currentPosition === "right") {
                Object.assign(win.style, { top: "0px", left: "0px", width: `calc(100% - ${visibleSize}px)`, height: "100%" });
            }
        });
    }

    // マウス位置による出し入れ判定（上下左右4方向対応・軽量化版）
    let isAutoHidingTicking = false;
    document.addEventListener("mousemove", (e) => {
        if (!isAutoHide || isTaskbarWindowMode || isAutoHidingTicking) return;
        isAutoHidingTicking = true;

        requestAnimationFrame(() => {
            const EDGE = 10;
            let atEdge = false;
            let outsideBar = false;

            if (currentPosition === "bottom") {
                atEdge = e.clientY >= window.innerHeight - EDGE;
                outsideBar = e.clientY < window.innerHeight - taskbar.offsetHeight;
            } else if (currentPosition === "top") {
                atEdge = e.clientY <= EDGE;
                outsideBar = e.clientY > taskbar.offsetHeight;
            } else if (currentPosition === "left") {
                atEdge = e.clientX <= EDGE;
                outsideBar = e.clientX > taskbar.offsetWidth;
            } else if (currentPosition === "right") {
                atEdge = e.clientX >= window.innerWidth - EDGE;
                outsideBar = e.clientX < window.innerWidth - taskbar.offsetWidth;
            }

            if (atEdge && isTaskbarHidden) {
                isTaskbarHidden = false;
                updateAutoHideEffect();
            } else if (outsideBar && !isTaskbarHidden) {
                isTaskbarHidden = true;
                updateAutoHideEffect();
            }
            isAutoHidingTicking = false;
        });
    }, { signal });

    // ============================
    // 時計表示（トレイエリア）
    // ============================
    let clockLabel = trayArea.querySelector(".taskbar-clock");
    if (!clockLabel) {
        clockLabel = document.createElement("div");
        clockLabel.className = "taskbar-clock";
        Object.assign(clockLabel.style, {
            fontSize: "medium",
            padding: "1.5px",
            whiteSpace: "nowrap",
            color: "black",
            userSelect: "none",
            cursor: "pointer"
        });
        trayArea.appendChild(clockLabel);
    }

    clockLabel.addEventListener("dblclick", () => {
        window.nexser?.kernelAPI.launch("C:/Programs/Applications/Clock.app", {
            path: "C:/Programs/Applications/Clock.app",
            uniqueKey: "C:/Programs/Applications/Clock.app"
        });
    });

    function updateClockLabel(date) {
        let hours = date.getHours();
        const minutes = date.getMinutes().toString().padStart(2, "0");
        const ampm = hours >= 12 ? "PM" : "AM";
        hours = hours % 12;
        if (hours === 0) hours = 12;
        const hoursStr = hours.toString().padStart(2, "0");
        clockLabel.textContent = `${hoursStr}:${minutes} ${ampm}`;
    }

    // ⭕ タスクバーの配置状態とレイアウト適用関数を【初期化より上】に定義する
    let currentPosition = "bottom"; // "bottom" | "top" | "left" | "right"
    let taskbarSize = 40; // 横配置時は height、縦配置時は width
    let currentHandle = null;
    let resizing = false;
    let startX = 0, startY = 0, startSize = 0;
    let resizePreview = null, resizeShield = null;
    const MIN_SIZE = 40, MAX_SIZE = 320;

    // リサイズハンドルの更新・生成
    function setupResizeHandle() {
        if (currentHandle) currentHandle.remove();

        const handle = document.createElement("div");
        const isVert = currentPosition === "left" || currentPosition === "right";

        const handleStyle = {
            position: "absolute",
            zIndex: "1001",
            background: "transparent",
            cursor: isVert ? "ew-resize" : "ns-resize"
        };

        if (currentPosition === "bottom") Object.assign(handleStyle, { top: "0", left: "0", right: "0", height: "6px" });
        if (currentPosition === "top") Object.assign(handleStyle, { bottom: "0", left: "0", right: "0", height: "6px" });
        if (currentPosition === "left") Object.assign(handleStyle, { right: "0", top: "0", bottom: "0", width: "6px" });
        if (currentPosition === "right") Object.assign(handleStyle, { left: "0", top: "0", bottom: "0", width: "6px" });

        Object.assign(handle.style, handleStyle);
        taskbar.appendChild(handle);
        currentHandle = handle;

        // ハンドルを押したときの開始処理のみを登録
        handle.addEventListener("mousedown", e => {
            if (isTaskbarWindowMode) return;
            e.preventDefault();
            e.stopPropagation();

            const startMenu = document.getElementById("start-menu");
            if (startMenu) {
                startMenu.style.display = "none";
            }
            if (startBtn) {
                startBtn.classList.remove("pressed");
            }

            resizing = true;
            startX = e.clientX;
            startY = e.clientY;
            startSize = taskbarSize;

            resizeShield = document.createElement("div");
            Object.assign(resizeShield.style, {
                position: "fixed", top: 0, left: 0, width: "100vw", height: "100vh",
                zIndex: 9998, background: "transparent",
                cursor: (currentPosition === "left" || currentPosition === "right") ? "ew-resize" : "ns-resize"
            });
            document.body.appendChild(resizeShield);

            if (ENABLE_TASKBAR_PREVIEW) {
                resizePreview = document.createElement("div");
                const rect = taskbar.getBoundingClientRect();
                Object.assign(resizePreview.style, {
                    position: "fixed",
                    left: `${rect.left}px`,
                    top: `${rect.top}px`,
                    width: `${rect.width}px`,
                    height: `${rect.height}px`,
                    border: "2px solid white",
                    background: "transparent",
                    pointerEvents: "none",
                    zIndex: 9999,
                    mixBlendMode: "difference"
                });
                document.body.appendChild(resizePreview);
            }
        });
    }

    async function applyTaskbarLayout(pos, size) {
        currentPosition = pos || await loadSetting("taskbarPosition") || "bottom";
        taskbarSize = size || await loadSetting("taskbarSize") || 40;

        const isVert = currentPosition === "left" || currentPosition === "right";

        // クラス設定と内部コンテナの向き・マージンの動的切り替え
        if (isVert) {
            taskbar.classList.add("vertical");
            startArea.style.flexDirection = "column";
            buttonArea.style.flexDirection = "column";
            trayArea.style.flexDirection = "column";
            trayArea.style.marginLeft = "0px";
            trayArea.style.marginTop = "2px";
        } else {
            taskbar.classList.remove("vertical");
            startArea.style.flexDirection = "row";
            buttonArea.style.flexDirection = "row";
            trayArea.style.flexDirection = "row";
            trayArea.style.marginLeft = "10px";
            trayArea.style.marginTop = "0px";
        }

        // 位置とサイズの適用
        Object.assign(taskbar.style, {
            top: (currentPosition === "bottom") ? "auto" : "0px",
            bottom: (currentPosition === "top") ? "auto" : "0px",
            left: (currentPosition === "right") ? "auto" : "0px",
            right: (currentPosition === "left") ? "auto" : "0px",
            width: isVert ? `${taskbarSize}px` : "100%",
            height: isVert ? "100%" : `${taskbarSize}px`,
            alignItems: isVert ? "stretch" : "flex-start"
        });

        // タスクバーの配置・サイズ変更に連動して最大化ウィンドウの大きさと位置を更新
        document.querySelectorAll(".window.maximized").forEach(win => {
            if (currentPosition === "bottom") {
                Object.assign(win.style, { top: "0px", left: "0px", width: "100%", height: `calc(100% - ${taskbarSize}px)` });
            } else if (currentPosition === "top") {
                Object.assign(win.style, { top: `${taskbarSize}px`, left: "0px", width: "100%", height: `calc(100% - ${taskbarSize}px)` });
            } else if (currentPosition === "left") {
                Object.assign(win.style, { top: "0px", left: `${taskbarSize}px`, width: `calc(100% - ${taskbarSize}px)`, height: "100%" });
            } else if (currentPosition === "right") {
                Object.assign(win.style, { top: "0px", left: "0px", width: `calc(100% - ${taskbarSize}px)`, height: "100%" });
            }
        });

        if (!resizing || !currentHandle || currentHandle.dataset.position !== currentPosition) {
            setupResizeHandle();
            if (currentHandle) currentHandle.dataset.position = currentPosition;
        }
        updateAutoHideEffect();
        updateAllTaskbarButtonModes();
        window.dispatchEvent(new Event("desktop-resize"));
    }

    // 初期化: 設定の読み込みと時計の同期
    try {
        const showClock = await loadSetting("showClock");
        if (showClock === false) {
            trayArea.style.display = "none";
        }
        const savedSmallIcons = await loadSetting("smallIcons");
        if (savedSmallIcons) {
            window.smallIcons = true;
            const startMenu = document.getElementById("start-menu");
            if (startMenu) {
                startMenu.classList.add("small-icons");
            }
        }

        // 🔍 デバッグ用ログ：実際にどんな値が保存されているか確認
        const rawPos = await loadSetting("taskbarPosition");
        const rawSize = await loadSetting("taskbarSize");
        console.log("[Taskbar Debug] Loaded settings -> position:", rawPos, "size:", rawSize);

        // ウィンドウモードの設定を先に読み込む
        isTaskbarWindowMode = await loadSetting("taskbarWindowMode") || false;

        if (!isTaskbarWindowMode) {
            // ウィンドウモードが無効な場合のみ、保存されたタスクバーの配置とサイズを適用
            const savedPos = rawPos || "bottom";
            const savedSize = rawSize || 40;
            await applyTaskbarLayout(savedPos, savedSize);
        } else {
            // ウィンドウモード有効時はウィンドウモード側を適用
            await applyTaskbarWindowMode();
        }

        // Auto-hide 初期状態
        isAutoHide = await loadSetting("autoHide") || false;
        isTaskbarHidden = isAutoHide;
        updateAutoHideEffect();

        // 時刻オフセットの読み込み
        const savedOffset = await loadSetting("ClockAppOffset");
        if (savedOffset !== null && savedOffset !== undefined) {
            const offset = parseInt(savedOffset, 10);
            updateClockLabel(new Date(Date.now() + offset));
        } else {
            updateClockLabel(clockDate);
        }
    } catch (err) {
        console.error("[Taskbar] Initialization error:", err);
        updateClockLabel(new Date());
    } finally {
        if (window.nexser?.isBooting) {
            taskbar.style.visibility = "hidden";
            taskbar.style.pointerEvents = "none";
            if (taskbarFloatingWindow) {
                taskbarFloatingWindow.style.visibility = "hidden";
                taskbarFloatingWindow.style.pointerEvents = "none";
            }
        } else {
            taskbar.style.visibility = "visible";
            taskbar.style.pointerEvents = "auto";
        }
    }

    // ClockApp からの即時更新イベント
    window.addEventListener("ClockAppTimeChange", e => {
        updateClockLabel(new Date(e.detail));
    }, { signal });

    function closeAllRibbonsGlobal() {
        document.querySelectorAll(".ribbon-dropdown").forEach(dd => dd.style.display = "none");
        document.querySelectorAll(".ribbon-menu").forEach(m => m.classList.remove("selected"));
    }
    // ============================
    // Startボタン & グローバルクリック制御
    // ============================
    if (startBtn) {
        startBtn.addEventListener("mousedown", e => {
            e.stopPropagation();

            // スタートメニューが存在しない（終了している）場合は、勝手に再生成せず、見た目も変えない
            const startMenu = document.getElementById("start-menu");
            if (!startMenu) {
                return;
            }

            hideContextMenu();
            closeAllRibbonsGlobal();
            document.querySelectorAll(".tree-panel").forEach(tp => tp.style.display = "none");

            const open = startMenu.style.display === "block";
            startMenu.style.display = open ? "none" : "block";

            // ✨ メニューが存在する場合のみ、開閉状態に応じて pressed クラスをトグルする
            startBtn.classList.toggle("pressed", !open);

            if (!open) {
                // イベント経由でスタートメニュー側に位置更新を通知する
                window.dispatchEvent(new CustomEvent("request-start-menu-position-update"));
            }

            resetAllTitleBars();
            taskbarButtons.forEach(btn => btn.classList.remove("selected"));
        });

        document.addEventListener("mousedown", e => {
            const startMenu = document.getElementById("start-menu");
            // 外部クリック、またはスタートボタン再クリック等でメニューが閉じる（存在しない）場合に pressed を解除
            if (!e.target.closest("#start-btn") && (!startMenu || !e.target.closest("#start-menu"))) {
                startBtn.classList.remove("pressed");
                if (startMenu) startMenu.style.display = "none";
            }
            if (!e.target.closest(".ribbon-menu") && !e.target.closest(".ribbon-dropdown")) {
                closeAllRibbonsGlobal();
            }
        }, { signal });
    }

    // ============================
    // リサイズ関連の状態とグローバルリスナー（1度だけ登録）
    // ============================

    // リサイズ中のマウス移動イベント
    document.addEventListener("mousemove", e => {
        if (!resizing) return;

        let delta = 0;
        if (currentPosition === "bottom") delta = startY - e.clientY;
        if (currentPosition === "top") delta = e.clientY - startY;
        if (currentPosition === "left") delta = e.clientX - startX;
        if (currentPosition === "right") delta = startX - e.clientX;

        let newSize = Math.round((startSize + delta) / 40) * 40;
        newSize = Math.min(MAX_SIZE, Math.max(MIN_SIZE, newSize));

        if (resizePreview) {
            const rect = taskbar.getBoundingClientRect();
            if (currentPosition === "bottom") Object.assign(resizePreview.style, { left: `${rect.left}px`, top: `${rect.bottom - newSize}px`, width: `${rect.width}px`, height: `${newSize}px` });
            if (currentPosition === "top") Object.assign(resizePreview.style, { left: `${rect.left}px`, top: "0px", width: `${rect.width}px`, height: `${newSize}px` });
            if (currentPosition === "left") Object.assign(resizePreview.style, { left: "0px", top: `${rect.top}px`, width: `${newSize}px`, height: `${rect.height}px` });
            if (currentPosition === "right") Object.assign(resizePreview.style, { left: `${rect.right - newSize}px`, top: `${rect.top}px`, width: `${newSize}px`, height: `${rect.height}px` });
        } else {
            applyTaskbarLayout(currentPosition, newSize);
        }
    }, { signal });

    // リサイズの終了イベント（mouseup / blur 共通でシールド残留を防止）
    const finishTaskbarResize = async () => {
        if (!resizing) return;
        resizing = false;

        if (resizeShield) { resizeShield.remove(); resizeShield = null; }

        let finalSize = taskbarSize;
        if (resizePreview) {
            const isVert = currentPosition === "left" || currentPosition === "right";
            finalSize = parseInt(isVert ? resizePreview.style.width : resizePreview.style.height, 10) || taskbarSize;
            resizePreview.remove();
            resizePreview = null;
        }

        await saveSetting("taskbarSize", finalSize);
        applyTaskbarLayout(currentPosition, finalSize);
    };
    document.addEventListener("mouseup", finishTaskbarResize, { signal });
    window.addEventListener("blur", finishTaskbarResize, { signal });

    // ドラッグによる上下左右配置移動（ドッキング）
    (function enableTaskbarDragPosition() {
        let isDragging = false;
        let dragPreview = null;
        let dragShield = null;
        let targetPos = currentPosition;

        const finishTaskbarDrag = async () => {
            if (!isDragging) return;
            isDragging = false;

            if (dragShield) {
                dragShield.remove();
                dragShield = null;
            }
            if (dragPreview) {
                dragPreview.remove();
                dragPreview = null;
            }
            document.body.style.userSelect = "";

            if (targetPos !== currentPosition) {
                await saveSetting("taskbarPosition", targetPos);
                applyTaskbarLayout(targetPos, taskbarSize);
            }
        };

        taskbar.addEventListener("mousedown", e => {
            if (e.button !== 0) return;
            if (
                e.target.closest("#start-btn") ||
                e.target.closest(".taskbar-window-btn") ||
                e.target.closest(".taskbar-ime-toolbar") ||
                e.target.closest(".taskbar-tray") ||
                e.target.closest(".taskbar-scroll-btn") ||
                e.target === currentHandle ||
                isTaskbarWindowMode
            ) return;
            isDragging = true;
            targetPos = currentPosition;
            document.body.style.userSelect = "none";

            // iframe 上を通過してもマウスイベントを奪われないよう全画面シールドを張る
            dragShield = document.createElement("div");
            Object.assign(dragShield.style, {
                position: "fixed",
                inset: "0",
                zIndex: 9998,
                background: "transparent",
                cursor: "move"
            });
            document.body.appendChild(dragShield);

            if (ENABLE_TASKBAR_PREVIEW) {
                dragPreview = document.createElement("div");
                Object.assign(dragPreview.style, {
                    position: "fixed",
                    border: "2px solid white",
                    background: "transparent",
                    pointerEvents: "none",
                    zIndex: 9999,
                    mixBlendMode: "difference",
                    transition: "none"
                });
                document.body.appendChild(dragPreview);
            }
        }, { signal });

        document.addEventListener("mousemove", e => {
            if (!isDragging) return;

            const w = window.innerWidth;
            const h = window.innerHeight;
            const x = e.clientX;
            const y = e.clientY;

            // マウスの位置から上下左右どの画面端に近いか計算
            const dists = {
                top: y,
                bottom: h - y,
                left: x,
                right: w - x
            };
            const newTargetPos = Object.keys(dists).reduce((a, b) => dists[a] < dists[b] ? a : b);

            if (ENABLE_TASKBAR_PREVIEW && dragPreview) {
                targetPos = newTargetPos;
                const previewRect = {
                    top: { top: 0, left: 0, width: "100%", height: `${taskbarSize}px` },
                    bottom: { top: `${h - taskbarSize}px`, left: 0, width: "100%", height: `${taskbarSize}px` },
                    left: { top: 0, left: 0, width: `${taskbarSize}px`, height: "100%" },
                    right: { top: 0, left: `${w - taskbarSize}px`, width: `${taskbarSize}px`, height: "100%" }
                };
                Object.assign(dragPreview.style, previewRect[targetPos]);
            } else {
                if (newTargetPos !== targetPos) {
                    targetPos = newTargetPos;
                    const isVert = targetPos === "left" || targetPos === "right";
                    Object.assign(taskbar.style, {
                        top: (targetPos === "bottom") ? "auto" : "0px",
                        bottom: (targetPos === "top") ? "auto" : "0px",
                        left: (targetPos === "right") ? "auto" : "0px",
                        right: (targetPos === "left") ? "auto" : "0px",
                        width: isVert ? `${taskbarSize}px` : "100%",
                        height: isVert ? "100%" : `${taskbarSize}px`
                    });
                }
            }
        }, { signal });

        document.addEventListener("mouseup", finishTaskbarDrag, { signal });
        window.addEventListener("blur", finishTaskbarDrag, { signal });
        signal.addEventListener("abort", () => {
            if (dragShield) { dragShield.remove(); dragShield = null; }
            if (dragPreview) { dragPreview.remove(); dragPreview = null; }
            document.body.style.userSelect = "";
        }, { once: true });
    })();

    // ウィンドウリサイズ時の各種位置補正（複数あった処理を統合＆軽量化）
    let resizeTicking = false;
    window.addEventListener("resize", () => {
        updateAllTaskbarButtonModes();
        if (!resizeTicking) {
            requestAnimationFrame(() => {
                updateVersionPosition();
                // ✨ イベント経由で位置更新を指示
                window.dispatchEvent(new CustomEvent("request-start-menu-position-update"));
                resizeTicking = false;
            });
            resizeTicking = true;
        }
    }, { signal });

    // ============================
    // 設定変更イベントのハンドリング
    // ============================
    window.addEventListener("taskbar-style-changed", async (e) => {
        const {
            showClock,
            taskbarSize: nextTaskbarSize,
            taskbarPosition,
            autoHide,
            smallIcons,
            taskbarWindowMode
        } = e.detail || {};

        let needsLayoutUpdate = false;

        if (taskbarPosition !== undefined && taskbarPosition !== currentPosition) {
            currentPosition = taskbarPosition;
            needsLayoutUpdate = true;
        }

        if (nextTaskbarSize !== undefined && nextTaskbarSize !== taskbarSize) {
            taskbarSize = nextTaskbarSize;
            needsLayoutUpdate = true;
        }

        // Auto-hide 設定の反映
        if (autoHide !== undefined) {
            isAutoHide = autoHide;
            isTaskbarHidden = autoHide; // 有効化した瞬間に隠す
            updateAutoHideEffect();
        }

        // 時計の表示/非表示切り替え
        if (showClock !== undefined) {
            const tray = taskbar.querySelector(".taskbar-tray");
            if (tray) tray.style.display = showClock ? "flex" : "none";
        }

        // Window モード切替（状態が変わったとき、またはDOM状態と食い違っているときのみ実行）
        if (taskbarWindowMode !== undefined) {
            const nextMode = Boolean(taskbarWindowMode);
            const hasFloatingWin = Boolean(taskbarFloatingWindow && document.body.contains(taskbarFloatingWindow));
            if (nextMode !== isTaskbarWindowMode || nextMode !== hasFloatingWin) {
                isTaskbarWindowMode = nextMode;
                await applyTaskbarWindowMode();
                // 解除時は applyTaskbarWindowMode() 側でレイアウト復元済みのため二重適用しない
                needsLayoutUpdate = false;
            }
        }

        // 通常ドッキングモード時のみ位置・サイズレイアウトを適用（Windowモード中のスタイル破壊を防止）
        if (needsLayoutUpdate && !isTaskbarWindowMode) {
            await applyTaskbarLayout(currentPosition, taskbarSize);
        }

        // スモールアイコン設定 (startmenu.jsへの伝達)
        if (smallIcons !== undefined) {
            window.smallIcons = Boolean(smallIcons);

            const startMenu = document.getElementById("start-menu");
            if (startMenu) {
                startMenu.classList.toggle("small-icons", window.smallIcons);
            }

            // ✨ 直接関数を呼ばず、イベント経由でスタートメニュー側に再構築を指示する
            window.dispatchEvent(new CustomEvent("request-refresh-start-menu"));
        }
    }, { signal });

    setupTaskbarContextMenu(taskbar);

}