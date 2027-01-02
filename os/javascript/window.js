// window.js
import { saveWindowSize, loadWindowSize } from "./window-size-db.js";
import { themeColor, themeColor2, inactiveThemeColor, inactiveThemeColor2 } from "./apps/settings.js";
import { attachContextMenu, hideContextMenu } from "./context-menu.js";
import { setupRibbon } from "./ribbon.js";
import { killProcess } from "./kernel.js";
import { playSystemEventSound } from './sounds.js';
import { getIcon, applyIconToElement } from "./file-associations.js";

export const taskbarButtons = []; // 作られたボタンを全部保存
let resizeCursor = "";
const DEFAULT_COLOR = "gray";
export let TOP_COLOR = "darkblue";
let windowIdCounter = 0;
const windowSizeCache = new Map();
/* ===== ウィンドウの斜め配置（カスケード）設定 ===== */
let windowCascadeCount = 0;
const CASCADE_STEP = 30; // タイトルバー(24px)＋枠・影を含めて背面タイトルバーが綺麗に見える段差幅

function getWorkArea() {
    const desktop = document.getElementById("desktop");
    const desktopRect = desktop
        ? desktop.getBoundingClientRect()
        : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };

    let left = 0;
    let top = 0;
    let width = desktopRect.width;
    let height = desktopRect.height;

    const taskbar = document.getElementById("taskbar");
    if (taskbar) {
        const isWindowMode = taskbar.closest(".window") !== null || taskbar.dataset.windowMode === "true";
        if (!isWindowMode) {
            const tbRect = taskbar.getBoundingClientRect();
            const style = window.getComputedStyle(taskbar);
            const matrix = new WebKitCSSMatrix(style.transform);
            const translateY = matrix.m42;
            const translateX = matrix.m41;

            if (tbRect.top <= 0 && tbRect.height < tbRect.width) {
                const visibleH = Math.max(0, taskbar.offsetHeight - Math.abs(translateY));
                top = visibleH;
                height -= visibleH;
            } else if (tbRect.bottom >= window.innerHeight && tbRect.height < tbRect.width) {
                const visibleH = Math.max(0, taskbar.offsetHeight - Math.abs(translateY));
                height -= visibleH;
            } else if (tbRect.left <= 0 && tbRect.width < tbRect.height) {
                const visibleW = Math.max(0, taskbar.offsetWidth - Math.abs(translateX));
                left = visibleW;
                width -= visibleW;
            } else if (tbRect.right >= window.innerWidth && tbRect.width < tbRect.height) {
                const visibleW = Math.max(0, taskbar.offsetWidth - Math.abs(translateX));
                width -= visibleW;
            }
        }
    }

    width = Math.max(200, Math.round(width));
    height = Math.max(110, Math.round(height));
    return { left, top, width, height, right: left + width, bottom: top + height };
}

function getVisibleNormalWindows(excludeWin = null) {
    return Array.from(document.querySelectorAll(".window")).filter(el =>
        el !== excludeWin &&
        !el._modal &&
        !el.classList.contains("frameless-window") &&
        !el.classList.contains("ime-toolbar-window") &&
        el.dataset.title !== "Taskbar" &&
        el.dataset.minimized !== "true" &&
        el.style.visibility !== "hidden"
    );
}

function resolveWindowsCascadePosition(win, winW, winH, sizeKey, savedSize = null) {
    const work = getWorkArea();
    const maxX = Math.max(work.left, work.right - winW);
    const maxY = Math.max(work.top, work.bottom - winH);

    const visibleWins = getVisibleNormalWindows(win);
    const nonMaxWins = visibleWins.filter(el => !el.classList.contains("maximized"));

    // 通常ウィンドウがすべて閉じられていればカスケード位置を先頭へリセット
    if (visibleWins.length === 0) {
        windowCascadeCount = 0;
    }

    // 同じアプリ(sizeKey)の非最大化ウィンドウが開いている場合は、最前面の右下(+CASCADE_STEP)から連続カスケード
    const sameKeyWins = sizeKey
        ? nonMaxWins
            .filter(el => el.dataset.sizeKey === sizeKey)
            .sort((a, b) => (parseInt(b.style.zIndex, 10) || 0) - (parseInt(a.style.zIndex, 10) || 0))
        : [];

    let nextX;
    let nextY;

    if (sameKeyWins.length > 0) {
        const anchor = sameKeyWins[0];
        const anchorX = parseFloat(anchor.style.left) || work.left;
        const anchorY = parseFloat(anchor.style.top) || work.top;
        nextX = anchorX + CASCADE_STEP;
        nextY = anchorY + CASCADE_STEP;
    } else if (savedSize && savedSize.x !== undefined && savedSize.y !== undefined) {
        // 1つ目の起動時は保存座標をワークエリア内に収めて復元
        nextX = Math.max(work.left, Math.min(savedSize.x, maxX));
        nextY = Math.max(work.top, Math.min(savedSize.y, maxY));
    } else {
        // 初回起動はワークエリア左上基準で階段配置（ウィンドウ実サイズで折り返し計算）
        const originX = Math.min(work.left + CASCADE_STEP, maxX);
        const originY = Math.min(work.top + CASCADE_STEP, maxY);
        const maxSteps = Math.max(
            1,
            Math.floor(Math.min(maxX - originX, maxY - originY) / CASCADE_STEP) + 1
        );
        const idx = windowCascadeCount++;
        const stepInCol = idx % maxSteps;
        const colShift = (Math.floor(idx / maxSteps) % 4) * CASCADE_STEP;
        nextX = originX + colShift + stepInCol * CASCADE_STEP;
        nextY = originY + stepInCol * CASCADE_STEP;
    }

    // ワークエリアの下端・右端をはみ出す場合は上端・左端へ折り返す
    if (nextX > maxX) {
        nextX = work.left;
        nextY = work.top;
    } else if (nextY > maxY) {
        nextY = work.top;
    }

    // 他の可視ウィンドウと完全に重なる場合は斜め右下へずらし、端に達したら上端へ折り返して列をずらす
    let wrapCol = 1;
    for (let attempt = 0; attempt < 24; attempt++) {
        const overlaps = nonMaxWins.some(el => {
            const ex = parseFloat(el.style.left) || 0;
            const ey = parseFloat(el.style.top) || 0;
            return Math.abs(ex - nextX) < 10 && Math.abs(ey - nextY) < 10;
        });
        if (!overlaps) break;

        nextX += CASCADE_STEP;
        nextY += CASCADE_STEP;

        if (nextY > maxY || nextX > maxX) {
            nextY = work.top;
            nextX = work.left + (wrapCol * CASCADE_STEP);
            wrapCol++;
            if (nextX > maxX) {
                nextX = work.left;
                wrapCol = 1;
            }
        }
    }

    return {
        x: Math.round(Math.max(work.left, Math.min(nextX, maxX))),
        y: Math.round(Math.max(work.top, Math.min(nextY, maxY)))
    };
}
/* ===== Animation Settings ===== */
export const WINDOW_ANIMATION_DURATION = 250;
export let ENABLE_WINDOW_ANIMATION = true;
export let ENABLE_WINDOW_PREVIEW = true;

let refreshQueued = false;

/* =========================
   Global Event Guards
========================= */

let globalMouseInstalled = false;

function installGlobalMouseHandler() {
    if (globalMouseInstalled) return;
    globalMouseInstalled = true;

    document.addEventListener("mousedown", e => {
        const win = e.target.closest(".window");
        if (
            e.target.closest(".modal-overlay") ||
            (win && win._modal) ||
            e.target.closest(".context-menu") ||
            e.target.closest(".taskbar-window-btn")
        ) return;

        // ★ ウィンドウ外（デスクトップなど）をクリックしたときのみ非アクティブ化（ただし背景ブロック中のモーダルがあれば維持）
        if (!win) {
            const hasVisibleModal = Array.from(document.querySelectorAll(".window"))
                .some(w => w._modal && !w._allowBackgroundClick && w.style.visibility !== "hidden" && w.dataset.minimized !== "true");
            if (hasVisibleModal) {
                scheduleRefreshTopWindow();
            } else {
                resetAllTitleBars();
            }
        }
    });

    // ★ Windows標準挙動：iframe（クロスオリジン含む）1クリック目の前面化・メニュー閉鎖・iframe間直接切替対応
    let lastActiveIframe = null;
    let iframeSwitchWatcher = null;

    const closeFloatingMenusOnIframeActivate = () => {
        hideContextMenu();
        const startMenu = document.getElementById("start-menu");
        const startBtn = document.getElementById("start-btn");
        if (startMenu) startMenu.style.display = "none";
        if (startBtn) startBtn.classList.remove("pressed");
        document.querySelectorAll(".ribbon-dropdown").forEach(dd => { dd.style.display = "none"; });
        document.querySelectorAll(".ribbon-menu").forEach(m => m.classList.remove("selected"));
        document.querySelectorAll(".tree-panel").forEach(tp => { tp.style.display = "none"; });
    };

    const activateIframeOwnerWindow = (iframeEl) => {
        if (!iframeEl || iframeEl.tagName !== "IFRAME") return;
        closeFloatingMenusOnIframeActivate();

        const mdiChild = iframeEl.closest(".mdi-child-window");
        if (mdiChild && typeof mdiChild._mdiFocus === "function") {
            const parentWin = mdiChild._mdiParent;
            if (mdiChild.classList.contains("inactive-window") || parentWin?.classList.contains("inactive-window")) {
                mdiChild._mdiFocus();
                if (parentWin) refreshTopWindow(parentWin);
            }
            return;
        }

        const win = iframeEl.closest(".window");
        if (win && !win._modal && win.classList.contains("inactive-window")) {
            bringToFront(win, { skipFocus: true });
            refreshTopWindow(win);
        }
    };

    let iframeBlurTimer = null;

    const isSystemStoppedForWatcher = () => {
        const state = window.nexser?.kernelAPI?.getSystemState?.();
        return Boolean(state?.isSystemDead || state?.isLoggingOff || window.nexser?.isLoggingOff);
    };

    const stopIframeSwitchWatcher = () => {
        if (iframeBlurTimer !== null) {
            clearTimeout(iframeBlurTimer);
            iframeBlurTimer = null;
        }
        if (iframeSwitchWatcher !== null) {
            clearInterval(iframeSwitchWatcher);
            iframeSwitchWatcher = null;
        }
        lastActiveIframe = null;
    };

    window.addEventListener("focus", stopIframeSwitchWatcher);
    window.addEventListener("nexser-logoff", stopIframeSwitchWatcher);
    window.addEventListener("nexser-bsod", stopIframeSwitchWatcher);
    document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
            stopIframeSwitchWatcher();
        }
    });

    window.addEventListener("blur", () => {
        if (iframeBlurTimer !== null) {
            clearTimeout(iframeBlurTimer);
        }
        // フォーカスの切り替わりが完了するまでイベントループを1つ回す
        iframeBlurTimer = setTimeout(() => {
            iframeBlurTimer = null;
            if (document.hidden || isSystemStoppedForWatcher()) {
                stopIframeSwitchWatcher();
                return;
            }
            const active = document.activeElement;

            // 現在フォーカスされているのが iframe 要素だった場合
            if (active && active.isConnected && active.tagName === "IFRAME") {
                lastActiveIframe = active;
                activateIframeOwnerWindow(active);

                // iframe操作中のみ、別ウィンドウのiframeへ直接クリック移動したケースを軽量監視
                if (iframeSwitchWatcher === null) {
                    iframeSwitchWatcher = setInterval(() => {
                        if (document.hidden || isSystemStoppedForWatcher()) {
                            stopIframeSwitchWatcher();
                            return;
                        }
                        const cur = document.activeElement;
                        if (!cur || !cur.isConnected || cur.tagName !== "IFRAME") {
                            stopIframeSwitchWatcher();
                            return;
                        }
                        if (cur !== lastActiveIframe) {
                            lastActiveIframe = cur;
                            activateIframeOwnerWindow(cur);
                        }
                    }, 100);
                }
            }
        }, 0);
    });

    let resizeClampRaf = null;
    const clampOpenWindowsToWorkArea = () => {
        const work = getWorkArea();
        document.querySelectorAll(".window").forEach(win => {
            if (
                win.classList.contains("maximized") ||
                win.classList.contains("frameless-window") ||
                win.classList.contains("ime-toolbar-window") ||
                win.dataset.title === "Taskbar" ||
                win.dataset.minimized === "true" ||
                win.style.visibility === "hidden"
            ) return;

            const rect = win.getBoundingClientRect();
            const curW = rect.width || parseFloat(win.style.width) || 340;
            const curH = rect.height || parseFloat(win.style.height) || 160;
            const curLeft = parseFloat(win.style.left);
            const curTop = parseFloat(win.style.top);
            if (Number.isNaN(curLeft) || Number.isNaN(curTop)) return;

            // リサイズ可能かつ画面より大きいウィンドウはワークエリア内に収める
            const canResize = !win._controlState || win._controlState.resize !== false;
            if (!win._modal && canResize) {
                if (curW > work.width) win.style.width = `${Math.max(200, work.width)}px`;
                if (curH > work.height) win.style.height = `${Math.max(110, work.height)}px`;
            }

            // タイトルバーを必ず掴める位置へクランプ
            const maxLeft = Math.max(work.left, work.right - Math.min(curW, 120));
            const maxTop = Math.max(work.top, work.bottom - 40);
            const nextLeft = Math.round(Math.max(work.left, Math.min(curLeft, maxLeft)));
            const nextTop = Math.round(Math.max(work.top, Math.min(curTop, maxTop)));

            if (nextLeft !== Math.round(curLeft)) win.style.left = `${nextLeft}px`;
            if (nextTop !== Math.round(curTop)) win.style.top = `${nextTop}px`;
        });
    };

    window.addEventListener("resize", () => {
        refreshMaximizedWindows();
        if (resizeClampRaf !== null) return;
        resizeClampRaf = requestAnimationFrame(() => {
            resizeClampRaf = null;
            clampOpenWindowsToWorkArea();
        });
    });

    // ★ OS共通キーボードショートカット（Alt+Tab / Alt+Q スイッチャー, Alt+F4, Ctrl+Esc）
    let switcherOverlay = null;
    let switcherItems = [];
    let switcherIndex = 0;

    const closeTaskSwitcher = (commit = false) => {
        const selectedWin = commit ? switcherItems[switcherIndex] : null;
        if (switcherOverlay) {
            switcherOverlay.remove();
            switcherOverlay = null;
        }
        switcherItems = [];
        switcherIndex = 0;

        if (selectedWin && selectedWin.isConnected) {
            if (selectedWin.dataset.minimized === "true") {
                if (selectedWin._taskbarBtn && selectedWin._taskbarBtn.isConnected) {
                    selectedWin._taskbarBtn.click();
                } else {
                    selectedWin.style.visibility = "visible";
                    if (!selectedWin.classList.contains("frameless-window")) {
                        selectedWin.style.pointerEvents = "auto";
                    }
                    selectedWin.dataset.minimized = "false";
                    bringToFront(selectedWin);
                    refreshTopWindow(selectedWin);
                }
            } else {
                bringToFront(selectedWin);
                refreshTopWindow(selectedWin);
            }
        }
    };

    const renderTaskSwitcher = () => {
        if (!switcherOverlay || switcherItems.length === 0) return;
        const grid = switcherOverlay.querySelector(".nexser-switcher-grid");
        const label = switcherOverlay.querySelector(".nexser-switcher-label");
        if (!grid || !label) return;

        grid.querySelectorAll(".nexser-switcher-tile").forEach((tile, idx) => {
            const isSelected = idx === switcherIndex;
            tile.style.border = isSelected ? "2px solid #000080" : "2px solid transparent";
            tile.style.background = isSelected ? "rgba(0, 0, 128, 0.12)" : "transparent";
        });

        const cur = switcherItems[switcherIndex];
        const title = cur?.dataset?.title || "Untitled";
        label.textContent = cur?.dataset?.minimized === "true" ? `${title} [最小化]` : title;
    };

    const openOrStepTaskSwitcher = (delta = 1) => {
        if (switcherOverlay) {
            switcherIndex = (switcherIndex + delta + switcherItems.length) % switcherItems.length;
            renderTaskSwitcher();
            return;
        }

        const list = getTaskSwitcherWindows();
        if (list.length === 0) return;

        closeFloatingMenusOnIframeActivate();
        switcherItems = list;
        // 複数開いていて先頭が現在アクティブなら 2 番目（直前のウィンドウ）を初期選択
        const topIsActive = !list[0].classList.contains("inactive-window") && list[0].dataset.minimized !== "true";
        if (list.length > 1 && topIsActive) {
            switcherIndex = delta >= 0 ? 1 : list.length - 1;
        } else {
            switcherIndex = 0;
        }

        switcherOverlay = document.createElement("div");
        switcherOverlay.className = "nexser-task-switcher";
        Object.assign(switcherOverlay.style, {
            position: "fixed",
            left: "50%",
            top: "50%",
            transform: "translate(-50%, -50%)",
            zIndex: "25000",
            background: "#C3C7CB",
            border: "2px solid",
            borderColor: "#ffffff #404040 #404040 #ffffff",
            boxShadow: "2px 2px 0 #000",
            padding: "12px 14px 10px",
            minWidth: "240px",
            maxWidth: "min(560px, 90vw)",
            boxSizing: "border-box",
            userSelect: "none",
            fontFamily: "'MS PGothic', 'MS Gothic', sans-serif",
            color: "#000"
        });

        const grid = document.createElement("div");
        grid.className = "nexser-switcher-grid";
        Object.assign(grid.style, {
            display: "flex",
            flexWrap: "wrap",
            justifyContent: "center",
            gap: "6px",
            marginBottom: "10px"
        });

        switcherItems.forEach((winEl, idx) => {
            const tile = document.createElement("div");
            tile.className = "nexser-switcher-tile";
            Object.assign(tile.style, {
                width: "46px",
                height: "46px",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                boxSizing: "border-box",
                cursor: "pointer"
            });
            const iconWrap = document.createElement("span");
            iconWrap.style.cssText = "width:32px; height:32px; display:inline-flex; align-items:center; justify-content:center; font-size:24px; line-height:1;";
            applyIconToElement(iconWrap, winEl._currentIcon || "./icons/file_default.png", "32px");
            tile.appendChild(iconWrap);
            tile.addEventListener("mousedown", (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                switcherIndex = idx;
                closeTaskSwitcher(true);
            });
            grid.appendChild(tile);
        });

        const label = document.createElement("div");
        label.className = "nexser-switcher-label";
        Object.assign(label.style, {
            padding: "4px 8px",
            fontSize: "12px",
            fontWeight: "bold",
            background: "#C3C7CB",
            border: "1.5px solid",
            borderColor: "#7a7a7a #ffffff #ffffff #7a7a7a",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
            textAlign: "center"
        });

        switcherOverlay.appendChild(grid);
        switcherOverlay.appendChild(label);
        document.body.appendChild(switcherOverlay);
        renderTaskSwitcher();
    };

    const hasBlockingModalOpen = () =>
        Array.from(document.querySelectorAll(".window")).some(
            w => w._modal && !w._allowBackgroundClick && w.style.visibility !== "hidden" && w.dataset.minimized !== "true"
        );

    document.addEventListener("keydown", (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        const sysState = window.nexser?.kernelAPI?.getSystemState?.();
        if (isSystemStoppedForWatcher() || sysState?.isBooting || sysState?.isGuiActive === false) return;

        // スイッチャー表示中の Esc / 矢印操作
        if (switcherOverlay) {
            if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closeTaskSwitcher(false);
                return;
            }
            if (e.key === "ArrowRight") {
                e.preventDefault();
                openOrStepTaskSwitcher(1);
                return;
            }
            if (e.key === "ArrowLeft") {
                e.preventDefault();
                openOrStepTaskSwitcher(-1);
                return;
            }
        }

        // Alt+Tab（およびブラウザ環境向けフォールバック Alt+Q）でタスクスイッチャー操作
        if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "Tab" || e.code === "Tab" || e.key.toLowerCase() === "q")) {
            if (hasBlockingModalOpen()) return;
            e.preventDefault();
            e.stopPropagation();
            openOrStepTaskSwitcher(e.shiftKey ? -1 : 1);
            return;
        }

        // Alt+F4：最前面モーダルまたはアクティブウィンドウを閉じる（onBeforeClose 連動）
        if (e.altKey && !e.ctrlKey && !e.metaKey && e.key === "F4") {
            e.preventDefault();
            e.stopPropagation();
            closeTaskSwitcher(false);

            const visibleModals = Array.from(document.querySelectorAll(".window"))
                .filter(w => w._modal && w.style.visibility !== "hidden" && w.dataset.minimized !== "true")
                .sort((a, b) => (parseInt(b.style.zIndex, 10) || 0) - (parseInt(a.style.zIndex, 10) || 0));

            if (visibleModals.length > 0) {
                const topModal = visibleModals[0];
                const canClose = !topModal._controlState || topModal._controlState.close !== false;
                if (canClose) {
                    const closeBtn = topModal.querySelector(":scope > .title-bar .close-btn");
                    if (closeBtn) closeBtn.click();
                    else topModal._closeDialog?.();
                }
                return;
            }

            const activeWin = getVisibleNormalWindows()
                .filter(w => !w.classList.contains("inactive-window"))
                .sort((a, b) => (parseInt(b.style.zIndex, 10) || 0) - (parseInt(a.style.zIndex, 10) || 0))[0];

            if (activeWin && typeof activeWin._destroy === "function") {
                activeWin._destroy(false);
            }
            return;
        }

        // Ctrl+Esc：Windows標準のスタートメニュー開閉
        if (e.ctrlKey && !e.altKey && !e.metaKey && e.key === "Escape") {
            if (hasBlockingModalOpen()) return;
            const startBtn = document.getElementById("start-btn");
            if (startBtn) {
                e.preventDefault();
                e.stopPropagation();
                closeTaskSwitcher(false);
                startBtn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
            }
        }
    }, true);

    window.addEventListener("keyup", (e) => {
        if (switcherOverlay && (e.key === "Alt" || !e.altKey)) {
            closeTaskSwitcher(true);
        }
    });

    window.addEventListener("blur", () => closeTaskSwitcher(false));
    window.addEventListener("nexser-logoff", () => closeTaskSwitcher(false));
    window.addEventListener("nexser-bsod", () => closeTaskSwitcher(false));
}

let lastFocusedWindow = null;
const windowMruOrder = [];
let lastMinimizedAllWindows = [];

function isSwitchableNormalWindow(el) {
    return Boolean(
        el &&
        el.isConnected &&
        !el._modal &&
        !el.classList.contains("frameless-window") &&
        !el.classList.contains("ime-toolbar-window") &&
        el.dataset.title !== "Taskbar"
    );
}

function touchWindowMru(win) {
    if (!isSwitchableNormalWindow(win)) return;
    const idx = windowMruOrder.indexOf(win);
    if (idx !== -1) windowMruOrder.splice(idx, 1);
    windowMruOrder.unshift(win);
}

function removeWindowMru(win) {
    const idx = windowMruOrder.indexOf(win);
    if (idx !== -1) windowMruOrder.splice(idx, 1);
    const minIdx = lastMinimizedAllWindows.indexOf(win);
    if (minIdx !== -1) lastMinimizedAllWindows.splice(minIdx, 1);
}

function getTaskSwitcherWindows() {
    const domWins = Array.from(document.querySelectorAll(".window")).filter(isSwitchableNormalWindow);
    const domSet = new Set(domWins);

    // すでに削除済みの参照を掃除
    for (let i = windowMruOrder.length - 1; i >= 0; i--) {
        if (!domSet.has(windowMruOrder[i])) windowMruOrder.splice(i, 1);
    }

    // MRU 未登録のウィンドウがあれば zIndex 降順で末尾へ補完
    const inMru = new Set(windowMruOrder);
    const rest = domWins
        .filter(w => !inMru.has(w))
        .sort((a, b) => (parseInt(b.style.zIndex, 10) || 0) - (parseInt(a.style.zIndex, 10) || 0));

    return [...windowMruOrder, ...rest];
}

/* ===== 全ウィンドウ色リセット ===== */
export function resetAllTitleBars() {
    lastFocusedWindow = null;
    // デスクトップクリック後に同じ iframe を再クリックしても確実に blur が発火するようフォーカスを戻す
    if (document.activeElement && document.activeElement.tagName === "IFRAME") {
        document.activeElement.blur();
        window.focus();
    }
    const inactiveBg = inactiveThemeColor2
        ? `linear-gradient(90deg, ${inactiveThemeColor || DEFAULT_COLOR}, ${inactiveThemeColor2})`
        : (inactiveThemeColor || DEFAULT_COLOR);

    document.querySelectorAll(".window").forEach(win => {
        const tb = win.querySelector(":scope > .title-bar");
        if (tb) tb.style.background = inactiveBg;
        win.classList.add("inactive-window");
        if (win._mdiController) {
            win._mdiController.syncTitleBarStates(false);
        }
    });
    document.querySelectorAll(".mdi-child-window").forEach(child => {
        const tb = child.querySelector(":scope > .title-bar");
        if (tb) tb.style.background = inactiveBg;
        child.classList.add("inactive-window");
    });
    taskbarButtons.forEach(btn => btn.classList.remove("selected"));
}

export function scheduleRefreshTopWindow() {
    if (refreshQueued) return;
    refreshQueued = true;

    requestAnimationFrame(() => {
        refreshQueued = false;
        refreshTopWindow();
    });
}
export function createWindow(title, options = {}) {
    const abortController = new AbortController();
    const { signal } = abortController;
    const windowId = `win_${++windowIdCounter}`;
    // ★ グローバルイベントは1回だけ登録
    installGlobalMouseHandler();

    const startMenu = document.getElementById("start-menu");
    const startBtn = document.getElementById("start-btn");
    if (startMenu) startMenu.style.display = "none";
    if (startBtn) startBtn.classList.remove("pressed");

    const w = document.createElement("div");
    w.className = "window";
    w.dataset.windowId = windowId;
    w.dataset.title = title;
    w.dataset.baseTitle = title;
    w._modal = Boolean(options._modal);
    w.style.position = "absolute";

    const isFrameless = options.frameless === true;
    if (isFrameless) {
        w.classList.add("frameless-window");
        w.style.border = "none";
        w.style.background = "transparent";
        w.style.boxShadow = "none";
        // 💡 改善: 他の復元ロジック等で外枠が auto に書き換わるのを徹底防衛
        w.style.setProperty("pointer-events", "none", "important");
    }

    const sizeKey = options.sizeKey || options.processKey || title;
    w.dataset.sizeKey = sizeKey;
    const hasExplicitPosition = options.left !== undefined || options.top !== undefined;

    if (isFrameless) {
        w.style.width = options.width || "auto";
        w.style.height = options.height || "auto";
        w.style.left = options.left || "0px";
        w.style.top = options.top || "0px";
    } else {
        const work = getWorkArea();
        const initW = Math.min(parseInt(options.width, 10) || 650, work.width);
        const initH = Math.min(parseInt(options.height, 10) || 350, work.height);
        w.style.width = options.width || `${initW}px`;
        w.style.height = options.height || `${initH}px`;

        if (hasExplicitPosition || w._modal) {
            w.style.left = options.left || `${work.left + CASCADE_STEP}px`;
            w.style.top = options.top || `${work.top + CASCADE_STEP}px`;
        } else {
            const cachedSize = !options.skipSave ? windowSizeCache.get(sizeKey) : null;
            const targetW = cachedSize?.w ? Math.min(cachedSize.w, work.width) : initW;
            const targetH = cachedSize?.h ? Math.min(cachedSize.h, work.height) : initH;
            if (cachedSize?.w) w.style.width = `${targetW}px`;
            if (cachedSize?.h) w.style.height = `${targetH}px`;

            const pos = resolveWindowsCascadePosition(w, targetW, targetH, sizeKey, cachedSize);
            w.style.left = `${pos.x}px`;
            w.style.top = `${pos.y}px`;
        }
    }
    bringToFront(w);

    const initialIcon = "./icons/file_default.png";
    const finalIcon = getIcon(title, options.node || { type: "app" });
    if (isFrameless) {
        // 💡 改善: 内部コンテンツは pointer-events: auto を強固に保障
        w.innerHTML = `<div class="content" style="width:100%; height:100%; padding:0; border:none; background:transparent; position:relative; overflow:hidden; pointer-events: auto !important;"></div>`;
    } else {
        w.innerHTML = `
<div class="title-bar" style="display: flex; align-items: center; padding: 0 5px;">
    <span class="window-icon" style="margin-right: 6px; width: 16px; height: 16px; font-size: 14px; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; line-height: 1;"></span>
    <span class="title-text" style="flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;"></span>
    <div class="window-controls" style="display: flex; flex-shrink: 0;">
        <button class="min-btn" data-tooltip = "最小化"></button>
        <button class="max-btn" data-tooltip = "最大化 / 元のサイズに戻す"></button>
        <button class="close-btn" data-tooltip = "閉じる"></button>
    </div>
</div>

${!options.hideRibbon ? `
<div class="window-ribbon" style="
    height:26px;
    background:#C3C7CB;
    display:flex;
    align-items:center;
    font-size: 12px;
">
</div>` : ""}

<div class="content"></div>

${!options.hideStatus ? `
<div class="window-statusbar resize_icon">
    Ready
</div>` : ""}
`;
    }

    w._currentIcon = finalIcon || initialIcon;
    const iconEl = w.querySelector(".window-icon");
    if (iconEl) applyIconToElement(iconEl, w._currentIcon, "16px");

    const titleTextEl = w.querySelector(".title-text");
    if (titleTextEl) titleTextEl.textContent = title;

    w._applyRealIcon = (newTitle = null, newNode = null) => {
        if (!w.isConnected) return; // すでに閉じられていたら何もしない
        const resolvedIcon = (newTitle || newNode)
            ? getIcon(newTitle || w.dataset.title || title, newNode || options.node || { type: "file" })
            : finalIcon;
        w._currentIcon = resolvedIcon;
        const iconEl = w.querySelector(".window-icon");
        if (iconEl) applyIconToElement(iconEl, resolvedIcon, "16px");
        if (w._taskbarBtn && w._taskbarBtn.isConnected) {
            const tbIcon = w._taskbarBtn.querySelector(".taskbar-icon");
            if (tbIcon) applyIconToElement(tbIcon, resolvedIcon, "16px");
        }
    };

    // リボン要素を確実に取得
    const content = w.querySelector(".content");
    w._ribbon = w.querySelector(".window-ribbon");

    // ウィンドウ作成時にリボンを初期化する
    if (w._ribbon && !options.hideRibbon) {
        const appMenus = options.ribbonMenus || [];

        setupRibbon(
            w,
            options.getCurrentPath || (() => null),
            options.renderCallback || null,
            appMenus // そのまま渡す。Windowメニューはribbon.jsが勝手に足してくれる。
        );
    }

    const desktop = document.getElementById("desktop");
    if (desktop) {
        desktop.appendChild(w);
    } else {
        // desktopが見つからない場合はbodyに追加（これでエラーを回避）
        document.body.appendChild(w);
    }
    w._statusBar = w.querySelector(".window-statusbar");
    w._applyRealIcon();
    emit("windowCreated", { windowId, title, element: w, options });

    /* ===== サイズ復元（初回DBロード時のみ非同期適用・キャッシュ済みは生成時に適用済み） ===== */
    w._abortController = abortController;
    const cachedSize = !options.skipSave ? windowSizeCache.get(sizeKey) : null;

    if (!options.skipSave && !isFrameless && !w._modal && !hasExplicitPosition) {
        loadWindowSize(sizeKey).then(size => {
            if (!size) return;
            windowSizeCache.set(sizeKey, size);
            if (!cachedSize && w.isConnected && !w.classList.contains("maximized")) {
                const work = getWorkArea();
                const targetW = size.w ? Math.min(size.w, work.width) : (w.offsetWidth || 650);
                const targetH = size.h ? Math.min(size.h, work.height) : (w.offsetHeight || 350);
                w.style.width = `${targetW}px`;
                w.style.height = `${targetH}px`;

                const pos = resolveWindowsCascadePosition(w, targetW, targetH, sizeKey, size);
                w.style.left = `${pos.x}px`;
                w.style.top = `${pos.y}px`;
            }
        }).catch(err => {
            console.warn(`Failed to load window size for key "${sizeKey}":`, err);
        });
    }

    /* ===== フォーカス & 復元 ===== */

    const restoreWindow = () => {
        w.style.visibility = "visible";
        // 💡 改善: フレームレスウィンドウの場合は外枠の pointer-events を auto に戻さない
        if (!isFrameless) {
            w.style.pointerEvents = "auto";
        }
        w.dataset.minimized = "false";

        const input = w.querySelector("input, textarea");
        if (input) input.focus();

        const screen = w.querySelector(".terminal-screen");
        if (screen) screen.scrollTop = screen.scrollHeight;
    };

    const focus = (e) => {
        const wasInactive = w.classList.contains("inactive-window");
        const isClickingIframe = e?.target?.tagName === "IFRAME";
        bringToFront(w, { skipFocus: isClickingIframe });
        if (w._modal) {
            refreshTopWindow(w);
            return;
        }

        // 非アクティブ状態からのクリック時は rAF 待ちせず即座に inactive-window を外す
        if (wasInactive) {
            refreshTopWindow(w);
        }

        if (w.dataset.minimized === "true") restoreWindow();
    };

    w.addEventListener("mousedown", focus, { signal });

    /* ===== 操作有効/無効の初期状態 ===== */
    const controlState = {
        minimize: options.disableMinimize !== undefined
            ? !options.disableMinimize
            : (options.minimizable !== undefined ? Boolean(options.minimizable) : !options.disableControls),
        maximize: options.disableMaximize !== undefined
            ? !options.disableMaximize
            : (options.maximizable !== undefined ? Boolean(options.maximizable) : !options.disableControls),
        close: options.disableClose !== undefined
            ? !options.disableClose
            : (options.closable !== undefined ? Boolean(options.closable) : true),
        resize: options.disableResize !== undefined
            ? !options.disableResize
            : (options.resizable !== undefined ? Boolean(options.resizable) : true)
    };
    w._controlState = controlState;
    w._resizeHandles = [];

    /* ===== タスクバー ===== */

    const taskbar = document.getElementById("taskbar");
    let taskbarBtn = null; // 初期値は null
    const shouldCreateTaskbarBtn = options.taskbar !== false && !isFrameless;

    const bindTaskbarBtnEvents = (btn) => {
        btn.onclick = () => {
            if (w.dataset.minimized === "true") {
                if (w._animating) return;
                w._animating = true;
                playSystemEventSound('restore');
                const titleBar = w.querySelector(".title-bar");
                const titleText = titleBar?.querySelector(".title-text");
                if (!titleText) { w._animating = false; return; }

                const rect = btn.getBoundingClientRect();

                // 1. 【重要】チラつきを防ぐため、真っ先に本体を隠す
                w.style.visibility = "hidden";
                w.style.pointerEvents = "none";
                w.dataset.minimized = "false";

                if (w._modalOverlay) {
                    w._modalOverlay.style.display = "";
                }

                // 2. 本体をアクティブ状態（青色）にする
                bringToFront(w);
                refreshTopWindow(w);

                taskbarButtons.forEach(b => b.classList.remove("selected"));
                btn.classList.add("selected");

                // 3. アクティブ色になった状態でクローンを作る
                const clone = createTitleClone(w, titleBar, titleText);
                Object.assign(clone.style, {
                    left: rect.left + "px",
                    top: rect.top + "px",
                    width: rect.width + "px"
                });

                const winStyle = window.getComputedStyle(w);
                const borderLeft = parseFloat(winStyle.borderLeftWidth) || 0;
                const borderTop = parseFloat(winStyle.borderTopWidth) || 0;

                // 4. アニメーション実行
                animateTitleClone(clone,
                    {
                        left: w.offsetLeft + borderLeft,
                        top: w.offsetTop + borderTop,
                        width: w.offsetWidth - (borderLeft * 2)
                    },
                    undefined,
                    () => {
                        w.style.visibility = "visible";
                        if (!isFrameless) {
                            w.style.pointerEvents = "auto";
                        }
                        clone.remove();
                        w._animating = false;

                        // モーダル等で一時的に作成されたタスクバーボタンは復元後に整理
                        if (btn._isTemporaryForMinimize) {
                            btn._window = null;
                            if (btn.isConnected) btn.remove();
                            const idx = taskbarButtons.indexOf(btn);
                            if (idx !== -1) taskbarButtons.splice(idx, 1);
                            if (taskbarBtn === btn) taskbarBtn = null;
                            if (w._taskbarBtn === btn) w._taskbarBtn = null;
                        }

                        if (!w.contains(document.activeElement)) {
                            w.setAttribute("tabindex", "-1");
                            w.focus();
                        }

                        scheduleRefreshTopWindow();
                    }
                );
            } else {
                const isActive = !w.classList.contains("inactive-window");

                if (isActive) {
                    const minBtn = w.querySelector(".min-btn");
                    if (minBtn && !minBtn.classList.contains("pointer_none")) {
                        minBtn.click();
                    }
                } else {
                    bringToFront(w);
                    refreshTopWindow(w);
                }
            }
        };
    };

    const ensureTaskbarButton = (isTemporary = false) => {
        if (taskbarBtn && taskbarBtn.isConnected) return taskbarBtn;
        const tb = document.getElementById("taskbar");
        if (!tb || isFrameless) return null;

        const currentTitle = w.dataset.title || title;
        const currentIcon = w._currentIcon || w.querySelector(".window-icon")?.dataset?.iconValue || initialIcon;

        const btn = document.createElement("button");
        btn.className = "taskbar-window-btn button";
        btn.dataset.tooltip = currentTitle;
        btn.dataset.title = currentTitle;
        btn._isTemporaryForMinimize = isTemporary;

        const tbIconSpan = document.createElement("span");
        tbIconSpan.className = "taskbar-icon";
        tbIconSpan.style.cssText = "width: 16px; height: 16px; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; line-height: 1;";
        applyIconToElement(tbIconSpan, currentIcon, "16px");

        const tbTextSpan = document.createElement("span");
        tbTextSpan.className = "taskbar-text";
        tbTextSpan.textContent = currentTitle;

        btn.appendChild(tbIconSpan);
        btn.appendChild(tbTextSpan);

        btn._window = w;
        w._taskbarBtn = btn;
        taskbarBtn = btn;

        const buttonArea = tb.querySelector(".taskbar-buttons") || tb;
        buttonArea.appendChild(btn);
        taskbarButtons.push(btn);

        bindTaskbarBtnEvents(btn);
        if (!isTemporary) {
            installWindowContextMenu(w);
        }
        requestAnimationFrame(updateAllTaskbarButtonModes);
        return btn;
    };

    if (taskbar && shouldCreateTaskbarBtn) {
        w.dataset.taskbar = "true";
        ensureTaskbarButton(false);
    } else {
        w.dataset.taskbar = "false";
        taskbarBtn = null;
    }

    // モーダルウィンドウでは右クリックメニューを出さない
    if (!options._modal && !options.disableContextMenu) {
        installWindowContextMenu(w);
    } else if (options._modal) {
        w.addEventListener("contextmenu", (e) => {
            if (e.target.closest("input, textarea")) return;
            e.preventDefault();
            e.stopPropagation();
        }, { signal });
    }

    /* ===== ウィンドウボタン・破棄処理 ===== */

    const closeBtn = w.querySelector(".close-btn");
    const minBtn = w.querySelector(".min-btn");
    const maxBtn = w.querySelector(".max-btn");

    const applyControlStates = () => {
        if (minBtn) {
            minBtn.classList.toggle("pointer_none", !controlState.minimize);
            minBtn.setAttribute("aria-disabled", String(!controlState.minimize));
        }
        if (maxBtn) {
            maxBtn.classList.toggle("pointer_none", !controlState.maximize);
            maxBtn.setAttribute("aria-disabled", String(!controlState.maximize));
        }
        if (closeBtn) {
            closeBtn.classList.toggle("pointer_none", !controlState.close);
            closeBtn.setAttribute("aria-disabled", String(!controlState.close));
        }
        if (Array.isArray(w._resizeHandles)) {
            w._resizeHandles.forEach(h => {
                h.style.display = controlState.resize ? "" : "none";
                h.style.pointerEvents = controlState.resize ? "auto" : "none";
            });
        }
        if (w._statusBar) {
            w._statusBar.classList.toggle("resize_icon", Boolean(controlState.resize));
        }
    };

    w._setControls = (next = {}) => {
        if (typeof next.all === "boolean") {
            controlState.minimize = next.all;
            controlState.maximize = next.all;
            controlState.close = next.all;
            controlState.resize = next.all;
        }
        if (next.minimize !== undefined) controlState.minimize = Boolean(next.minimize);
        if (next.maximize !== undefined) controlState.maximize = Boolean(next.maximize);
        if (next.close !== undefined) controlState.close = Boolean(next.close);
        if (next.resize !== undefined) controlState.resize = Boolean(next.resize);
        applyControlStates();
        return { ...controlState };
    };

    w._getControls = () => ({ ...controlState });

    // 初期状態をDOMへ反映
    applyControlStates();

    if (typeof options.onBeforeClose === "function") {
        w._onBeforeClose = options.onBeforeClose;
    }

    const finalizeDestroy = () => {
        // 1. 共通の後始末（イベントリスナー全解除、サウンド、オーバーレイ削除など）
        abortController.abort(); // メモリリーク防止

        if (!options._modal && !options.silent) {
            playSystemEventSound('close');
        }

        if (w._modalOverlay) w._modalOverlay.remove();

        const activeTbBtn = taskbarBtn || w._taskbarBtn;
        if (activeTbBtn) {
            activeTbBtn._window = null;
            if (activeTbBtn.isConnected) activeTbBtn.remove();
            const idx = taskbarButtons.indexOf(activeTbBtn);
            if (idx !== -1) taskbarButtons.splice(idx, 1); // ゾンビボタンを完全に排除
            requestAnimationFrame(updateAllTaskbarButtonModes);
        }
        taskbarBtn = null;
        w._taskbarBtn = null;

        // 2. プロセス管理されている場合は対象ウィンドウ一致付きでカーネルへ委譲し、残留があれば必ず自身を削除
        if (w.dataset.processKey) {
            killProcess(w.dataset.processKey, w);
        }
        if (w.isConnected) {
            w.remove();
        }
        if (!w._destroyEventEmitted) {
            w._destroyEventEmitted = true;
            emit("windowDestroyed", { windowId: w.dataset.windowId, title: w.dataset.title, element: w });
        }
        scheduleRefreshTopWindow();
        return true;
    };

    // 【改善後】オブザーバーを廃止し、destroy に後始末と onBeforeClose 保護を集約
    const destroy = (force = false) => {
        const isForce = force === true;
        if (!isForce && !controlState.close) {
            return false;
        }
        if (w._isClosing) {
            return false;
        }
        w._isClosing = true;

        // ★ MDI親ウィンドウの場合、破棄前に全子ウィンドウのクローズ可否確認を実行
        if (!isForce && w._mdiController) {
            const canCloseAll = w._mdiController._handleParentClosing();
            if (!canCloseAll) {
                w._isClosing = false;
                return false;
            }
        }

        // ★ アプリ側の未保存確認フック（同期 boolean / 非同期 Promise<boolean> 両対応）
        if (!isForce && typeof w._onBeforeClose === "function") {
            try {
                const allow = w._onBeforeClose({ reason: "close", window: w, force: false });
                if (allow === false) {
                    w._isClosing = false;
                    return false;
                }
                if (allow && typeof allow.then === "function") {
                    return allow.then((resolved) => {
                        if (resolved === false) {
                            w._isClosing = false;
                            return false;
                        }
                        if (!w.isConnected) return true;
                        return finalizeDestroy();
                    }).catch((err) => {
                        console.warn("[Window] onBeforeClose error:", err);
                        w._isClosing = false;
                        return false;
                    });
                }
            } catch (err) {
                console.warn("[Window] onBeforeClose error:", err);
                w._isClosing = false;
                return false;
            }
        }

        return finalizeDestroy();
    };

    // 外部から呼べるように要素に参照を持たせる
    w._destroy = destroy;
    closeBtn?.addEventListener("click", () => destroy(false), { signal });

    /* ===== 最小化アニメーション ===== */

    w._animating = false; // 共通フラグ
    w._ensureTaskbarButton = ensureTaskbarButton;

    minBtn?.addEventListener("click", () => {
        if (!controlState.minimize) return;
        if (w.dataset.minimized === "true" || w._animating) return;
        w._animating = true;
        playSystemEventSound('minimize');
        const titleBar = w.querySelector(".title-bar");
        const titleText = titleBar?.querySelector(".title-text");
        if (!titleText) { w._animating = false; return; }

        // タスクバー非表示設定のモーダル等でも復元できるよう一時ボタンを確保
        const activeTbBtn = ensureTaskbarButton(true);
        const taskbarBtnRect = activeTbBtn?.getBoundingClientRect() ||
            { left: w.offsetLeft, top: w.offsetTop, width: 0 };

        w.style.pointerEvents = "none";

        const clone = createTitleClone(w, titleBar, titleText);

        animateTitleClone(clone,
            { left: taskbarBtnRect.left, top: taskbarBtnRect.top, width: taskbarBtnRect.width },
            undefined,
            () => {
                clone.remove();
                w.style.visibility = "hidden";
                w.dataset.minimized = "true";
                if (w._modalOverlay) {
                    w._modalOverlay.style.display = "none";
                }
                if (!isFrameless) {
                    w.style.pointerEvents = "auto";
                }
                w._animating = false;
                scheduleRefreshTopWindow();
            }
        );
    });

    /* ===== 最大化 ===== */

    let maximized = false;

    function toggleMaximize() {
        if (!controlState.maximize) return;
        if (w._animating) return;
        w._animating = true;

        const desktop = document.getElementById("desktop");
        const rect = desktop.getBoundingClientRect();

        const taskbar = document.getElementById("taskbar");

        // デフォルトの最大化領域（画面全体）
        let targetLeft = 0;
        let targetTop = 0;
        let targetWidth = rect.width;
        let targetHeight = rect.height;

        // タスクバーの位置とサイズを動的に取得して最大化領域を計算する
        if (taskbar) {
            const isWindowMode = taskbar.closest(".window") !== null;

            if (!isWindowMode) {
                const tbRect = taskbar.getBoundingClientRect();
                const style = window.getComputedStyle(taskbar);
                const matrix = new WebKitCSSMatrix(style.transform);
                const translateY = matrix.m42;
                const translateX = matrix.m41;

                // 上下左右のどこにタスクバーがあるかを判定して領域を調整
                if (tbRect.top <= 0 && tbRect.height < tbRect.width) {
                    // 上部配置 (Top)
                    const visibleH = Math.max(0, taskbar.offsetHeight - Math.abs(translateY));
                    targetTop = visibleH;
                    targetHeight -= visibleH;
                } else if (tbRect.bottom >= window.innerHeight && tbRect.height < tbRect.width) {
                    // 下部配置 (Bottom)
                    const visibleH = Math.max(0, taskbar.offsetHeight - Math.abs(translateY));
                    targetHeight -= visibleH;
                } else if (tbRect.left <= 0 && tbRect.width < tbRect.height) {
                    // 左側配置 (Left)
                    const visibleW = Math.max(0, taskbar.offsetWidth - Math.abs(translateX));
                    targetLeft = visibleW;
                    targetWidth -= visibleW;
                } else if (tbRect.right >= window.innerWidth && tbRect.width < tbRect.height) {
                    // 右側配置 (Right)
                    const visibleW = Math.max(0, taskbar.offsetWidth - Math.abs(translateX));
                    targetWidth -= visibleW;
                }
            }
        }

        const titleBar = w.querySelector(".title-bar");
        const titleText = titleBar?.querySelector(".title-text");
        if (!titleText) { w._animating = false; return; }

        w.style.pointerEvents = "none";

        const clone = createTitleClone(w, titleBar, titleText);
        let targetRect;

        if (!maximized) {
            playSystemEventSound('maximize');
            const currentRect = w.getBoundingClientRect();
            w.dataset.prevLeft = w.style.left || `${Math.round(currentRect.left)}px`;
            w.dataset.prevTop = w.style.top || `${Math.round(currentRect.top)}px`;
            w.dataset.prevWidth = (w.style.width && w.style.width !== "auto") ? w.style.width : `${Math.round(currentRect.width)}px`;
            w.dataset.prevHeight = (w.style.height && w.style.height !== "auto") ? w.style.height : `${Math.round(currentRect.height)}px`;
            w.dataset.prevMaxHeight = w.style.maxHeight || "";
            w.dataset.prevContentHeight = content ? (content.style.height || "") : "";

            targetRect = {
                left: targetLeft,
                top: targetTop,
                width: targetWidth,
                height: targetHeight
            };
        } else {
            playSystemEventSound('restore');
            targetRect = {
                left: parseInt(w.dataset.prevLeft) || 0,
                top: parseInt(w.dataset.prevTop) || 0,
                width: parseInt(w.dataset.prevWidth) || 340,
                height: parseInt(w.dataset.prevHeight) || 160
            };
        }

        animateTitleClone(clone, targetRect, undefined, () => {
            if (!maximized) {
                w.style.maxHeight = "none";
                w.style.left = `${targetRect.left}px`;
                w.style.top = `${targetRect.top}px`;
                w.style.width = `${targetRect.width}px`;
                w.style.height = `${targetRect.height}px`;
                if (w._modal && content) {
                    const tbH = titleBar ? titleBar.offsetHeight : 0;
                    content.style.height = `calc(100% - ${tbH}px)`;
                }
                w.classList.add("maximized");
            } else {
                w.style.left = w.dataset.prevLeft;
                w.style.top = w.dataset.prevTop;
                w.style.width = w.dataset.prevWidth;
                w.style.height = w.dataset.prevHeight;
                w.style.maxHeight = w.dataset.prevMaxHeight || "";
                if (w._modal && content) {
                    content.style.height = w.dataset.prevContentHeight || "auto";
                }
                w.classList.remove("maximized");
            }

            clone.remove();
            if (!isFrameless) {
                w.style.pointerEvents = "auto";
            }
            w._animating = false;
            maximized = !maximized;
            scheduleRefreshTopWindow();
        });
    }

    w._clearMaximizedState = () => {
        maximized = false;
        w.classList.remove("maximized");
        w.style.maxHeight = w.dataset.prevMaxHeight || "";
    };

    maxBtn?.addEventListener("click", toggleMaximize);

    /* ===== 共通プレビュー ===== */

    let preview = null;

    function createPreview() {
        if (!ENABLE_WINDOW_PREVIEW) return; // ★ 追加: 無効時はプレビューを作成しない
        if (preview) preview.remove();

        const winZ = parseInt(w.style.zIndex) || 1;
        let previewZ = winZ + 1;

        if (w._modal) {
            // モーダル自身のプレビューは他のモーダルおよびドラッグシールドより手前に配置する
            const allModals = Array.from(document.querySelectorAll(".window")).filter(winEl => winEl._modal);
            const maxModalZ = allModals.reduce((max, winEl) => Math.max(max, parseInt(winEl.style.zIndex) || 10000), 10000);
            previewZ = Math.max(winZ + 2, maxModalZ + 2, 10003);
        } else {
            // 通常ウィンドウのプレビューはタスクバーおよびモーダルより必ず後ろに制限する
            const taskbarEl = document.getElementById("taskbar");
            const isTaskbarDocked = taskbarEl && !taskbarEl.closest(".window");
            const taskbarZ = isTaskbarDocked ? parseInt(window.getComputedStyle(taskbarEl).zIndex, 10) : NaN;

            const maxAllowedZ = !Number.isNaN(taskbarZ)
                ? Math.min(taskbarZ - 1, 9997)
                : 9997;

            previewZ = Math.min(winZ + 1, Math.max(1, maxAllowedZ));
        }

        preview = document.createElement("div");
        preview.style.position = "fixed";
        preview.style.border = "2px solid white";
        preview.style.background = "transparent";
        preview.style.pointerEvents = "none";
        preview.style.zIndex = previewZ;
        preview.style.mixBlendMode = "difference";
        preview.style.boxSizing = "border-box";

        const rect = w.getBoundingClientRect();
        preview.style.left = rect.left + "px";
        preview.style.top = rect.top + "px";
        preview.style.width = rect.width + "px";
        preview.style.height = rect.height + "px";

        document.body.appendChild(preview);
    }

    /* ===== ドラッグ ===== */

    const titleBar = w.querySelector(".title-bar");
    let dragging = false, dragStarted = false;
    let didMove = false;
    let offsetX = 0, offsetY = 0, downX = 0, downY = 0;
    const DRAG_THRESHOLD = 3;
    let lastTap = 0;
    let rafId = null;
    let latestClientX = 0;
    let latestClientY = 0;

    if (titleBar) {
        titleBar.addEventListener("pointerdown", e => {
            // マウスの場合は左クリック(0)のみ反応させる。タッチは常に通す
            if (e.pointerType === "mouse" && e.button !== 0) return;

            // --- ダブルタップ / ダブルクリック 判定 ---
            const now = Date.now();
            const DOUBLE_TAP_DELAY = 300; // 300ms 以内ならダブルとみなす

            if (now - lastTap < DOUBLE_TAP_DELAY) {
                // ダブル操作確定時の処理
                if (e.target.closest(".window-controls")) return;
                e.stopPropagation();

                if (controlState.maximize) {
                    toggleMaximize();
                }

                // ダブルタップ成功時は lastTap をリセットして3連タップを防止
                lastTap = 0;
                return;
            }
            lastTap = now;

            if (e.target.closest(".window-controls") || e.target.closest(".resize-handle") || maximized) return;

            dragging = true;
            dragStarted = false;
            didMove = false;
            focus();

            const dragShield = document.createElement("div");
            const dragShieldZ = w._modal ? Math.max((parseInt(w.style.zIndex, 10) || 10000) + 1, 10002) : 9998;
            Object.assign(dragShield.style, {
                position: "fixed",
                top: 0, left: 0,
                width: "100vw", height: "100vh",
                zIndex: dragShieldZ,
                background: "transparent"
            });
            document.body.appendChild(dragShield);

            downX = e.clientX;
            downY = e.clientY;
            const rect = w.getBoundingClientRect();
            offsetX = e.clientX - rect.left;
            offsetY = e.clientY - rect.top;

            document.body.style.userSelect = "none";

            // 他のウィンドウを操作不能にする
            document.querySelectorAll(".window").forEach(win => {
                if (win !== w) win.style.pointerEvents = "none";
            });

            // ドラッグ中のみ動く関数 (pointermove) - rAFで最適化
            const onPointerMove = (moveEv) => {
                if (!dragging) return;

                latestClientX = moveEv.clientX;
                latestClientY = moveEv.clientY;

                // すでに次のフレーム描画が予約されている場合は重複して予約しない
                if (rafId) return;

                rafId = requestAnimationFrame(() => {
                    rafId = null;
                    if (!dragging) return;

                    let clientX = latestClientX;
                    let clientY = latestClientY;

                    // ★ タスクバー自身のウィンドウモードでなければ、マウスカーソルがタスクバーに乗ったときの制限をかける
                    if (w.dataset.title !== "Taskbar") {
                        const taskbar = document.getElementById("taskbar");
                        // タスクバーがウィンドウモードの場合は制限を無視する
                        const isTaskbarWindowMode = taskbar && taskbar.closest(".window") !== null;

                        if (taskbar && !isTaskbarWindowMode) {
                            const tbRect = taskbar.getBoundingClientRect();

                            // マウスカーソルが上下左右のタスクバー領域に入った場合の制限
                            if (tbRect.top <= 0 && tbRect.height < tbRect.width) {
                                // 上部タスクバー
                                if (clientY < tbRect.bottom) clientY = tbRect.bottom;
                            } else if (tbRect.bottom >= window.innerHeight && tbRect.height < tbRect.width) {
                                // 下部タスクバー
                                if (clientY > tbRect.top) clientY = tbRect.top;
                            }

                            if (tbRect.left <= 0 && tbRect.width < tbRect.height) {
                                // 左側タスクバー
                                if (clientX < tbRect.right) clientX = tbRect.right;
                            } else if (tbRect.right >= window.innerWidth && tbRect.width < tbRect.height) {
                                // 右側タスクバー
                                if (clientX > tbRect.left) clientX = tbRect.left;
                            }
                        }
                    }

                    const dx = clientX - downX;
                    const dy = clientY - downY;

                    // 閾値を超えたらプレビュー枠を作成
                    if (!dragStarted && (Math.abs(dx) > DRAG_THRESHOLD || Math.abs(dy) > DRAG_THRESHOLD)) {
                        dragStarted = true;
                        createPreview();
                    }

                    if (!dragStarted) return;

                    // 制限された clientX, clientY を基にウィンドウ（またはプレビュー）の座標を計算
                    let newLeft = clientX - offsetX;
                    let newTop = clientY - offsetY;

                    if (newTop < 0) {
                        newTop = 0;
                    }

                    // プレビューがあればプレビューを動かし、なければウィンドウを直接動かす
                    if (preview) {
                        preview.style.left = `${newLeft}px`;
                        preview.style.top = `${newTop}px`;
                    } else {
                        w.style.left = `${newLeft}px`;
                        w.style.top = `${newTop}px`;
                    }
                    didMove = true;
                });
            };

            // 解除処理 (pointerup / pointercancel)
            const endDrag = async () => {
                document.removeEventListener("pointermove", onPointerMove);
                window.removeEventListener("blur", endDrag);

                // 予約されていた rAF が残っていれば確実にキャンセルする
                if (rafId) {
                    cancelAnimationFrame(rafId);
                    rafId = null;
                }

                if (!dragging) return;

                // 操作制限の解除（ブロック中モーダルを持つ親ウィンドウは維持）
                document.querySelectorAll(".window").forEach(win => {
                    if (!win.classList.contains("frameless-window") && (!win._blockingDialogs || win._blockingDialogs.size === 0)) {
                        win.style.pointerEvents = "auto";
                    }
                });
                document.body.style.userSelect = "";

                if (preview) {
                    if (preview.parentElement) {
                        w.style.left = preview.style.left;
                        w.style.top = preview.style.top;
                    }
                    preview.remove();
                    preview = null;
                }
                dragShield.remove();
                dragging = false;
                dragStarted = false;

                // 位置保存
                if (didMove && !maximized && !w.classList.contains("maximized")) {
                    if (!options.skipSave) {
                        const data = {
                            w: w.offsetWidth,
                            h: w.offsetHeight,
                            x: Math.round(parseFloat(w.style.left) || 0),
                            y: Math.round(parseFloat(w.style.top) || 0)
                        };
                        // メモリキャッシュを即座に更新
                        windowSizeCache.set(sizeKey, data);
                        // バックグラウンドでDBにも保存
                        await saveWindowSize(sizeKey, data);
                    }
                }
                didMove = false;
                scheduleRefreshTopWindow();
            };

            // リスナーを pointer 系に変更
            document.addEventListener("pointermove", onPointerMove);
            document.addEventListener("pointerup", endDrag, { capture: true, once: true });
            document.addEventListener("pointercancel", endDrag, { capture: true, once: true }); // タッチ中断用
            window.addEventListener("blur", endDrag, { once: true });
        });
    }

    /* ===== リサイズ（後から有効化できるようハンドル自体は常に生成） ===== */
    if (!isFrameless) {
        const minWidth = 200, minHeight = 110;
        const directions = ["top", "bottom", "left", "right", "topLeft", "topRight", "bottomLeft", "bottomRight"];
        const handles = {};

        directions.forEach(dir => {
            const h = document.createElement("div");
            h.className = "resize-handle " + dir;
            h.style.position = "absolute";
            h.style.background = "transparent";
            w.appendChild(h);
            handles[dir] = h;
        });

        w._resizeHandles = Object.values(handles);
        applyControlStates();

        const setHandle = (h, pos) => Object.assign(h.style, pos);

        setHandle(handles.top, { top: "-6px", left: "0", right: "0", height: "10px", cursor: "ns-resize" });
        setHandle(handles.bottom, { bottom: "-6px", left: "0", right: "0", height: "10px", cursor: "ns-resize" });
        setHandle(handles.left, { left: "-6px", top: "0", bottom: "0", width: "10px", cursor: "ew-resize" });
        setHandle(handles.right, { right: "-6px", top: "0", bottom: "0", width: "10px", cursor: "ew-resize" });
        setHandle(handles.topLeft, { left: "-6px", top: "-6px", width: "14px", height: "14px", cursor: "nwse-resize" });
        setHandle(handles.topRight, { right: "-6px", top: "-6px", width: "14px", height: "14px", cursor: "nesw-resize" });
        setHandle(handles.bottomLeft, { left: "-6px", bottom: "-6px", width: "14px", height: "14px", cursor: "nesw-resize" });
        setHandle(handles.bottomRight, { right: "-6px", bottom: "-6px", width: "20px", height: "20px", cursor: "nwse-resize" });

        let resizing = false, currentHandle, startX, startY, startRect;
        let didResize = false;

        // ★追加: requestAnimationFrame とキャッシュ用の変数
        let resizeRafId = null;
        let latestClientX = 0;
        let latestClientY = 0;

        function startResize(e, handle) {
            if (maximized || !controlState.resize) return;

            // マウスの場合は左クリック(0)のみ反応させる。タッチ(pointerType === 'touch')は常に通す
            if (e.pointerType === "mouse" && e.button !== 0) return;

            e.stopPropagation();

            resizing = true;
            currentHandle = handle;
            focus();
            didResize = true;

            const rect = w.getBoundingClientRect();
            startRect = {
                left: Math.round(rect.left),
                top: Math.round(rect.top),
                width: Math.round(rect.width),
                height: Math.round(rect.height)
            };

            startX = e.clientX;
            startY = e.clientY;

            createPreview();
            document.body.style.userSelect = "none";

            const resizeShield = document.createElement("div");
            const resizeShieldZ = w._modal ? Math.max((parseInt(w.style.zIndex, 10) || 10000) + 1, 10002) : 9998;
            Object.assign(resizeShield.style, {
                position: "fixed",
                top: 0, left: 0,
                width: "100vw", height: "100vh",
                zIndex: resizeShieldZ,
                background: "transparent",
            });
            const cursors = {
                top: "ns-resize", bottom: "ns-resize",
                left: "ew-resize", right: "ew-resize",
                topLeft: "nwse-resize", bottomRight: "nwse-resize",
                topRight: "nesw-resize", bottomLeft: "nesw-resize"
            };
            resizeShield.style.cursor = cursors[handle] || "default";
            document.body.appendChild(resizeShield);
            resizeCursor = cursors[handle] || "default";
            document.body.style.cursor = resizeCursor;

            document.querySelectorAll(".window").forEach(win => {
                if (win !== w) win.style.pointerEvents = "none";
            });

            // ★追加: リサイズ開始時にタスクバーの情報を1度だけキャッシュ（毎フレームのDOM検索・再計算を排除）
            const taskbar = document.getElementById("taskbar");
            const isTaskbarWindowMode = taskbar ? taskbar.closest(".window") !== null : false;
            let tbRect = null, translateY = 0, translateX = 0, taskbarOffsetH = 0, taskbarOffsetW = 0;

            if (taskbar && !isTaskbarWindowMode) {
                tbRect = taskbar.getBoundingClientRect();
                const style = window.getComputedStyle(taskbar);
                const matrix = new WebKitCSSMatrix(style.transform);
                translateY = matrix.m42;
                translateX = matrix.m41;
                taskbarOffsetH = taskbar.offsetHeight;
                taskbarOffsetW = taskbar.offsetWidth;
            }

            const onResizeMove = (moveEv) => {
                if (!resizing) return;

                latestClientX = moveEv.clientX;
                latestClientY = moveEv.clientY;

                if (resizeRafId) return; // すでにフレーム描画が予約されていればスキップ

                resizeRafId = requestAnimationFrame(() => {
                    resizeRafId = null;
                    if (!resizing) return;

                    let dx = latestClientX - startX;
                    let dy = latestClientY - startY;

                    let newLeft = startRect.left;
                    let newTop = startRect.top;
                    let newWidth = startRect.width;
                    let newHeight = startRect.height;

                    switch (currentHandle) {
                        case "topLeft":
                            newWidth = Math.max(minWidth, startRect.width - dx);
                            newHeight = Math.max(minHeight, startRect.height - dy);
                            newLeft = startRect.left + (startRect.width - newWidth);
                            newTop = startRect.top + (startRect.height - newHeight);
                            break;
                        case "topRight":
                            newWidth = Math.max(minWidth, startRect.width + dx);
                            newHeight = Math.max(minHeight, startRect.height - dy);
                            newTop = startRect.top + (startRect.height - newHeight);
                            break;
                        case "bottomLeft":
                            newWidth = Math.max(minWidth, startRect.width - dx);
                            newHeight = Math.max(minHeight, startRect.height + dy);
                            newLeft = startRect.left + (startRect.width - newWidth);
                            break;
                        case "bottomRight":
                            newWidth = Math.max(minWidth, startRect.width + dx);
                            newHeight = Math.max(minHeight, startRect.height + dy);
                            break;
                        case "top":
                            newHeight = Math.max(minHeight, startRect.height - dy);
                            newTop = startRect.top + (startRect.height - newHeight);
                            break;
                        case "bottom":
                            newHeight = Math.max(minHeight, startRect.height + dy);
                            break;
                        case "left":
                            newWidth = Math.max(minWidth, startRect.width - dx);
                            newLeft = startRect.left + (startRect.width - newWidth);
                            break;
                        case "right":
                            newWidth = Math.max(minWidth, startRect.width + dx);
                            break;
                    }

                    if (w.dataset.title === "Taskbar" || isTaskbarWindowMode) {
                        if (newTop < 0) {
                            newTop = 0;
                        }
                    } else if (tbRect) {
                        // キャッシュされた変数を利用してタスクバー配置に応じたリサイズ制限を計算
                        if (tbRect.top <= 0 && tbRect.height < tbRect.width) {
                            // Top配置
                            const visibleH = Math.max(0, taskbarOffsetH - Math.abs(translateY));
                            if (newTop < visibleH) {
                                newHeight -= (visibleH - newTop);
                                newTop = visibleH;
                            }
                        } else if (tbRect.bottom >= window.innerHeight && tbRect.height < tbRect.width) {
                            // Bottom配置
                            const visibleH = Math.max(0, taskbarOffsetH - Math.abs(translateY));
                            const maxBottom = window.innerHeight - visibleH;
                            if (newTop + newHeight > maxBottom) {
                                newHeight = maxBottom - newTop;
                            }
                        }

                        if (tbRect.left <= 0 && tbRect.width < tbRect.height) {
                            // Left配置
                            const visibleW = Math.max(0, taskbarOffsetW - Math.abs(translateX));
                            if (newLeft < visibleW) {
                                newWidth -= (visibleW - newLeft);
                                newLeft = visibleW;
                            }
                        } else if (tbRect.right >= window.innerWidth && tbRect.width < tbRect.height) {
                            // Right配置
                            const visibleW = Math.max(0, taskbarOffsetW - Math.abs(translateX));
                            const maxRight = window.innerWidth - visibleW;
                            if (newLeft + newWidth > maxRight) {
                                newWidth = maxRight - newLeft;
                            }
                        }
                    }

                    if (newTop < 0) newTop = 0;
                    if (newLeft < 0) newLeft = 0;

                    // プレビューがあればプレビューを更新し、なければウィンドウを直接リサイズ
                    if (preview) {
                        preview.style.left = newLeft + "px";
                        preview.style.top = newTop + "px";
                        preview.style.width = newWidth + "px";
                        preview.style.height = newHeight + "px";
                    } else {
                        w.style.left = newLeft + "px";
                        w.style.top = newTop + "px";
                        w.style.width = newWidth + "px";
                        w.style.height = newHeight + "px";
                    }
                });
            };

            const endResize = async () => {
                // Pointerイベントの解除
                document.removeEventListener("pointermove", onResizeMove);
                document.removeEventListener("pointerup", endResize, { capture: true });
                document.removeEventListener("pointercancel", endResize, { capture: true });

                // 未処理の rAF があればクリア
                if (resizeRafId) {
                    cancelAnimationFrame(resizeRafId);
                    resizeRafId = null;
                }

                if (!resizing) return;

                document.querySelectorAll(".window").forEach(win => {
                    if (!win.classList.contains("frameless-window") && (!win._blockingDialogs || win._blockingDialogs.size === 0)) {
                        win.style.pointerEvents = "auto";
                    }
                });
                document.body.style.userSelect = "";
                document.body.style.cursor = "";
                resizeCursor = "";

                if (preview) {
                    if (preview.parentElement) {
                        w.style.left = preview.style.left;
                        w.style.top = preview.style.top;
                        w.style.width = preview.style.width;
                        w.style.height = preview.style.height;
                    }
                    preview.remove();
                    preview = null;
                }
                if (w._modal) {
                    w.style.maxHeight = "none";
                    if (content) {
                        const tbH = titleBar ? titleBar.offsetHeight : 0;
                        content.style.height = `calc(100% - ${tbH}px)`;
                    }
                }
                resizeShield.remove();
                resizing = false;
                currentHandle = null;

                if (didResize && !maximized && !w.classList.contains("maximized")) {
                    playSystemEventSound('resize');
                    if (!options.skipSave) {
                        const data = {
                            w: w.offsetWidth,
                            h: w.offsetHeight,
                            x: Math.round(parseFloat(w.style.left) || 0),
                            y: Math.round(parseFloat(w.style.top) || 0)
                        };
                        // メモリキャッシュを即座に更新
                        windowSizeCache.set(sizeKey, data);
                        // バックグラウンドでDBにも保存
                        await saveWindowSize(sizeKey, data);
                    }
                }
                didResize = false;
                scheduleRefreshTopWindow();
            };

            // 最新版：Pointer Events を使用
            document.addEventListener("pointermove", onResizeMove);
            document.addEventListener("pointerup", endResize, { capture: true, once: true });
            document.addEventListener("pointercancel", endResize, { capture: true, once: true });
            window.addEventListener("blur", endResize, { once: true });
        }

        directions.forEach(dir =>
            handles[dir].addEventListener("pointerdown", e => {
                // マウスの場合は左クリック(0)のみ反応させる。タッチは常に通す
                if (e.pointerType === "mouse" && e.button !== 0) return;
                startResize(e, dir);
            })
        );
    }

    // ★ options.mdi が指定された場合は生成と同時にMDI親フレームとして初期化
    if (options.mdi && !isFrameless && !options._modal) {
        enableMDI(w, typeof options.mdi === "object" ? options.mdi : {});
    }

    scheduleRefreshTopWindow();

    if (!options._modal && !options.silent) {
        playSystemEventSound('open');
    }

    // ★ リサイズの有無に関わらず、生成した content を確実に返却
    return content;
}

export function resetWindowIdCounter() {
    windowIdCounter = 0;
    windowCascadeCount = 0;
    windowMruOrder.length = 0;
    lastMinimizedAllWindows = [];
}

/* ===== ウィンドウ前面化 ===== */
export function bringToFront(win, options = {}) {
    if (!win || win.classList.contains("ime-toolbar-window")) return; // ⭐ ツールバーならスルー
    lastFocusedWindow = win;
    touchWindowMru(win);
    const wins = Array.from(document.querySelectorAll(".window:not(.ime-toolbar-window)")); // ⭐ ツールバーを除外

    if (win._modal) {
        // モーダルは常に 10000 以上の専用レイヤーで最前面へ配置
        const maxModalZ = wins
            .filter(w => w._modal && w !== win)
            .reduce((max, w) => Math.max(max, parseInt(w.style.zIndex) || 10000), 10000);
        win.style.zIndex = maxModalZ + 1;
        if (win._modalOverlay) {
            win._modalOverlay.style.zIndex = maxModalZ;
        }
    } else {
        // 通常ウィンドウはモーダル(10000以上)より下のレイヤーに制限
        const normalWins = wins.filter(w => !w._modal);
        let maxNormalZ = normalWins.reduce((max, w) => Math.max(max, parseInt(w.style.zIndex) || 0), 0);
        if (maxNormalZ >= 9900) {
            normalWins
                .sort((a, b) => (parseInt(a.style.zIndex) || 0) - (parseInt(b.style.zIndex) || 0))
                .forEach((w, idx) => { w.style.zIndex = idx + 1; });
            maxNormalZ = normalWins.length;
        }
        win.style.zIndex = maxNormalZ + 1;
    }

    scheduleRefreshTopWindow();
    emit("windowActivated", { windowId: win.dataset.windowId, title: win.dataset.title, element: win });
    if (win.dataset && win.dataset.processKey) {
        window.dispatchEvent(new CustomEvent("window-activated", {
            detail: { processKey: win.dataset.processKey }
        }));
    }

    // iframe フォーカス中や Pointer Lock 中は親ウィンドウへ focus() を奪わない
    const activeEl = document.activeElement;
    const hasPointerLock = Boolean(document.pointerLockElement);
    const isIframeActiveInWin = Boolean(activeEl && activeEl.tagName === "IFRAME" && win.contains(activeEl));
    if (
        !options.skipFocus &&
        !hasPointerLock &&
        !isIframeActiveInWin &&
        !win.contains(activeEl) &&
        win.style.visibility !== "hidden"
    ) {
        win.setAttribute("tabindex", "-1");
        win.focus();
    }
}

/* =========================
   Utilities
========================= */

function createTitleClone(w, titleBar, titleText) {
    const titleRect = titleBar.getBoundingClientRect(); // ★ タイトルバー自体の正確な座標を取得
    const clone = document.createElement("div");

    const titleBarStyles = getComputedStyle(titleBar);
    const titleTextStyles = getComputedStyle(titleText);

    Object.assign(clone.style, {
        position: "fixed",
        left: titleRect.left + "px",   // ★ タイトルバーの正確な左座標
        top: titleRect.top + "px",     // ★ タイトルバーの正確な上座標
        width: titleRect.width + "px", // ★ タイトルバーの正確な幅
        height: titleRect.height + "px",
        background: titleBarStyles.background,
        color: titleBarStyles.color,
        display: "flex",
        alignItems: "center",
        padding: titleBarStyles.padding,
        zIndex: Math.max(parseInt(w.style.zIndex) + 1, 10002),
        pointerEvents: "none",
        overflow: "hidden",
        boxSizing: "border-box"
    });

    // 2. 内容をコピー
    clone.innerHTML = titleBar.innerHTML;

    // 3. 複製されたテキスト要素に元のフォントを強制適用
    const clonedText = clone.querySelector(".title-text");
    if (clonedText) {
        Object.assign(clonedText.style, {
            font: titleTextStyles.font,
            letterSpacing: titleTextStyles.letterSpacing,
            lineHeight: titleTextStyles.lineHeight,
            flex: "1",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap"
        });
    }

    const controls = clone.querySelector(".window-controls");
    if (controls) {
        controls.style.display = "none";
    }

    document.body.appendChild(clone);
    return clone;
}

function animateTitleClone(clone, targetRect, duration = WINDOW_ANIMATION_DURATION, callback) {
    // ★追加：duration=0対応
    if (!ENABLE_WINDOW_ANIMATION || duration <= 0) {
        clone.style.left = targetRect.left + "px";
        clone.style.top = targetRect.top + "px";
        clone.style.width = targetRect.width + "px";
        callback?.();
        return;
    }

    const rect = clone.getBoundingClientRect(); // ←変更

    const startLeft = rect.left;
    const startTop = rect.top;
    const startWidth = rect.width;

    const deltaLeft = targetRect.left - startLeft;
    const deltaTop = targetRect.top - startTop;
    const deltaWidth = targetRect.width - startWidth;

    const startTime = performance.now();

    function step(time) {
        const t = Math.min((time - startTime) / duration, 1);

        clone.style.left = startLeft + t * deltaLeft + "px";
        clone.style.top = startTop + t * deltaTop + "px";
        clone.style.width = startWidth + t * deltaWidth + "px";

        if (t < 1) {
            requestAnimationFrame(step);
        } else {
            callback?.();
        }
    }

    requestAnimationFrame(step);
}

/* ===== 中央表示 & ダイアログ ===== */
export function centerWindowOptions(width = 300, height = 150, parentWin = null) {
    let rect;

    if (parentWin instanceof HTMLElement) {
        rect = parentWin.getBoundingClientRect();
    } else {
        const desktop = document.getElementById("desktop");
        if (desktop) {
            rect = desktop.getBoundingClientRect();
        } else {
            // ★ desktop要素が見つからない場合はブラウザの表示領域を基準にする
            rect = {
                left: 0,
                top: 0,
                width: window.innerWidth,
                height: window.innerHeight
            };
        }
    }

    return {
        width: width + "px",
        height: height + "px",
        // rect が取得できていれば、ここでの計算はエラーになりません
        left: rect.left + rect.width / 2 - width / 2 + "px",
        top: rect.top + rect.height / 2 - height / 2 + "px"
    };
}

/* ===== モーダル用ウィンドウ ===== */
export function showModalWindow(title, message, options = {}) {
    const modalTitle = options.title != null ? String(options.title) : title;
    const parentWin = options.parentWin;
    const previouslyFocusedEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    // --- 1. システム音の再生 ---
    // options.silent が true の場合は再生をスキップ
    if (typeof playSystemEventSound === "function" && options.silent !== true) {
        if (options.iconClass === "error_icon") {
            playSystemEventSound('error');
        } else {
            playSystemEventSound('notify');
        }
    }

    // --- 2. 重複表示の防止（タイトル + メッセージの完全一致のみ再利用） ---
    const msgKey = typeof message === "string" ? message : "";
    const dialogKey = `${modalTitle}\0${msgKey}`;

    if (options.allowDuplicate !== true) {
        const existing = Array.from(document.querySelectorAll(".window")).find(w =>
            w._modal &&
            w.dataset.title === modalTitle &&
            (w.dataset.modalMessage ?? "") === msgKey
        );
        if (existing) {
            bringToFront(existing);
            refreshTopWindow(existing);
            return existing.querySelector(".content");
        }
    }

    if (parentWin) {
        if (!parentWin._activeDialogs) parentWin._activeDialogs = new Set();
        parentWin._activeDialogs.add(dialogKey);
    }

    // すでに表示中のモーダルがある場合、完全に重ならないよう少しずつ右下にずらす
    const activeModalCount = Array.from(document.querySelectorAll(".window"))
        .filter(w => w._modal && w.style.visibility !== "hidden" && w.dataset.minimized !== "true")
        .length;
    const stackOffset = (activeModalCount % 6) * 24;

    let allowBackgroundClick = options.allowBackgroundClick === true || options.blockBackground === false;

    // --- 3. オーバーレイ作成 ---
    let overlay = null;
    if (options.overlay === true) {
        overlay = document.createElement("div");
        overlay.className = "modal-overlay";
        Object.assign(overlay.style, {
            position: "fixed",
            left: 0, top: 0,
            width: "100vw", height: "100vh",
            background: allowBackgroundClick ? "transparent" : "rgba(0,0,0,0.4)",
            pointerEvents: allowBackgroundClick ? "none" : "auto",
            zIndex: 9999
        });
        document.body.appendChild(overlay);
    }

    // --- 4. ウィンドウ本体の作成 ---
    const winWidth = options.width || 340;
    const winHeight = options.height || 160;

    // ★ 変更点: options.cascade が true の場合は通常ウィンドウ用カウンタと干渉させず、ワークエリア基準で階段配置する
    let positionOpts;
    if (options.cascade === true) {
        const work = getWorkArea();
        const maxLeft = Math.max(work.left, work.right - winWidth);
        const maxTop = Math.max(work.top, work.bottom - winHeight);
        const originX = Math.min(work.left + CASCADE_STEP, maxLeft);
        const originY = Math.min(work.top + CASCADE_STEP, maxTop);
        const maxSteps = Math.max(
            1,
            Math.floor(Math.min(maxLeft - originX, maxTop - originY) / CASCADE_STEP) + 1
        );
        const stepInCol = activeModalCount % maxSteps;
        const colShift = (Math.floor(activeModalCount / maxSteps) % 4) * CASCADE_STEP;
        positionOpts = {
            width: winWidth + "px",
            height: winHeight + "px",
            left: `${Math.round(Math.min(maxLeft, originX + colShift + stepInCol * CASCADE_STEP))}px`,
            top: `${Math.round(Math.min(maxTop, originY + stepInCol * CASCADE_STEP))}px`
        };
    } else {
        positionOpts = centerWindowOptions(winWidth, winHeight, parentWin);
    }

    if (options.cascade !== true && stackOffset > 0) {
        positionOpts.left = `${parseFloat(positionOpts.left) + stackOffset}px`;
        positionOpts.top = `${parseFloat(positionOpts.top) + stackOffset}px`;
    }

    const modalDisableResize = options.disableResize !== undefined
        ? options.disableResize
        : (options.resizable !== undefined ? !options.resizable : true);

    // カーネル登録済みの windowCreator を経由してモーダル生成もカーネル統制下へ統合
    const createModalWin = kernelWindowCreator || createWindow;
    const content = createModalWin(modalTitle, {
        ...positionOpts,
        taskbar: (options.taskbar !== undefined) ? options.taskbar : false,
        disableControls: options.disableControls !== undefined ? options.disableControls : false,
        disableMinimize: options.disableMinimize,
        disableMaximize: options.disableMaximize,
        disableClose: options.disableClose,
        minimizable: options.minimizable,
        maximizable: options.maximizable,
        closable: options.closable,
        hideRibbon: true,
        hideStatus: true,
        skipSave: true,
        _modal: true,
        disableResize: modalDisableResize
    });

    const win = content.parentElement;

    // ★ 高さの自動調整ロジック
    if (!options.height) {
        win.style.height = "auto";
        win.style.minHeight = "110px";
        win.style.maxHeight = "85vh"; // 画面を突き抜けないように制限
        content.style.height = "auto";
        content.style.overflowY = "auto"; // 内容が多すぎる場合はスクロール
    }

    win._modal = true;
    win._allowBackgroundClick = allowBackgroundClick;
    win.dataset.modalMessage = msgKey;
    win._modalOverlay = overlay;
    win.classList.add("modal-dialog");
    win.style.position = "absolute";
    document.body.appendChild(win);

    const syncParentLock = () => {
        if (!parentWin) return;
        if (!parentWin._blockingDialogs) parentWin._blockingDialogs = new Set();
        if (allowBackgroundClick) {
            parentWin._blockingDialogs.delete(win);
        } else {
            parentWin._blockingDialogs.add(win);
        }
        if (parentWin._blockingDialogs.size === 0) {
            if (!parentWin.classList.contains("frameless-window")) {
                parentWin.style.pointerEvents = "auto";
            }
        } else {
            parentWin.style.pointerEvents = "none";
        }
    };

    win._setBackgroundClickable = (clickable) => {
        allowBackgroundClick = Boolean(clickable);
        win._allowBackgroundClick = allowBackgroundClick;
        if (overlay) {
            overlay.style.pointerEvents = allowBackgroundClick ? "none" : "auto";
            overlay.style.background = allowBackgroundClick ? "transparent" : "rgba(0,0,0,0.4)";
        }
        syncParentLock();
        scheduleRefreshTopWindow();
        return allowBackgroundClick;
    };

    // モーダル専用レイヤーで最前面化し、即座にタイトルバーをアクティブ色にする
    bringToFront(win);
    refreshTopWindow(win);

    // --- 5. 配置（ポジショニング）の最適化 ---
    // ★ 変更点: cascade が true の場合は中央寄せの上書き処理をスキップ
    if (options.cascade === true) {
        // createWindow が計算したカスケード位置をそのまま維持
    } else if (parentWin) {
        syncParentLock(); // allowBackgroundClick が false の場合のみ親をロック

        const rect = parentWin.getBoundingClientRect();
        const left = rect.left + (rect.width - winWidth) / 2 + stackOffset;
        const top = rect.top + (rect.height / 2) + stackOffset;

        win.style.left = `${left}px`;
        win.style.top = `${top}px`;

        // 高さが auto の場合、描画後の実サイズを元に transform で中央補正し、その後に px 固定
        if (!options.height) {
            win.style.transform = "translateY(-50%)";
            requestAnimationFrame(() => {
                const finalRect = win.getBoundingClientRect();
                win.style.transform = "none";
                win.style.top = `${finalRect.top}px`;
            });
        }
    } else if (!options.height) {
        // 親がない場合、画面の中央に配置（複数時は stackOffset 分ずらす）
        win.style.left = `calc(50% + ${stackOffset}px)`;
        win.style.top = `calc(50% + ${stackOffset}px)`;
        win.style.transform = "translate(-50%, -50%)";
        requestAnimationFrame(() => {
            const finalRect = win.getBoundingClientRect();
            win.style.transform = "none";
            win.style.top = `${finalRect.top}px`;
            win.style.left = `${finalRect.left}px`;
        });
    }

    // --- 6. 終了処理の定義 ---
    const closeDialog = (callback) => {
        if (parentWin) {
            parentWin._activeDialogs?.delete(dialogKey);
            parentWin._blockingDialogs?.delete(win);
            if ((!parentWin._blockingDialogs || parentWin._blockingDialogs.size === 0) &&
                (!parentWin._activeDialogs || parentWin._activeDialogs.size === 0)) {
                if (!parentWin.classList.contains("frameless-window")) {
                    parentWin.style.pointerEvents = "auto"; // ロック中のモーダルがなくなった時のみロック解除
                }
            }
        }
        if (win._taskbarBtn) {
            const tbBtn = win._taskbarBtn;
            tbBtn._window = null;
            if (tbBtn.isConnected) tbBtn.remove();
            const idx = taskbarButtons.indexOf(tbBtn);
            if (idx !== -1) taskbarButtons.splice(idx, 1);
            win._taskbarBtn = null;
        }
        if (win._abortController) win._abortController.abort();
        if (win._observer) {
            win._observer.disconnect();
            win._observer = null;
        }
        if (typeof win._unsubParentDestroy === "function") {
            win._unsubParentDestroy();
            win._unsubParentDestroy = null;
        }
        win.remove();
        if (overlay) overlay.remove();
        scheduleRefreshTopWindow();
        if (typeof callback === "function") callback();

        // コールバックで別モーダル等にフォーカスが移っていなければ、元の要素へフォーカス復帰
        if (
            previouslyFocusedEl &&
            previouslyFocusedEl.isConnected &&
            (!document.activeElement || document.activeElement === document.body)
        ) {
            try { previouslyFocusedEl.focus({ preventScroll: true }); } catch (_) { }
        }
    };
    win._closeDialog = closeDialog;

    // 親ウィンドウ破棄イベントを購読してモーダルを道連れで閉じる（document.body監視を撤廃）
    if (parentWin) {
        win._unsubParentDestroy = on("windowDestroyed", (detail) => {
            if (detail?.element === parentWin || !parentWin.isConnected) {
                closeDialog();
            }
        });
    }

    // --- 7. UI構築 (アイコン・テキスト・ボタン) ---
    content.style.position = "relative";
    content.style.display = "flex";
    content.style.flexDirection = "column";
    content.style.minHeight = "100px";

    let iconHtml = "";
    if (options.iconClass) {
        let iconChar = "";
        if (options.iconClass === "warning_icon") iconChar = "!";
        else if (options.iconClass === "info_icon") iconChar = "i";
        else if (options.iconClass === "question_icon") iconChar = "?";

        iconHtml = `<div class="${options.iconClass}" style="top: 20px;">${iconChar}</div>`;
    }

    const textMargin = options.iconClass ? "margin-left: 45px;" : "";
    content.innerHTML = `
        <div style="flex: 1; padding: 20px 15px; display: flex; align-items: flex-start;">
            ${iconHtml}
            <div class="modal-message-container" style="${textMargin} line-height: 1.4; word-break: break-all;"></div>
        </div>
        <div class="button-container" style="text-align:center; padding-bottom:10px; padding-top:5px;"></div>
    `;

    const msgContainer = content.querySelector(".modal-message-container");
    if (msgContainer) {
        // ✅ options.isHtml が明示的に true の場合のみ innerHTML を許可
        if (typeof message === "string" && options.isHtml === true) {
            msgContainer.innerHTML = message; // プロパティ画面などのHTMLレイアウトを通す
        } else {
            msgContainer.textContent = message; // 通常のテキストは安全にテキストとして代入
        }
    }

    const container = content.querySelector(".button-container");
    (options.buttons || [{ label: "OK", onClick: null }]).forEach(btn => {
        const b = document.createElement("button");
        b.textContent = btn.label;
        b.onclick = () => closeDialog(btn.onClick || btn.action);
        b.style.margin = "0 6px";
        b.style.minWidth = "70px";
        b.style.padding = "4px 10px";
        container.appendChild(b);
    });

    // 生成直後にモーダル内のボタン（または本体）へ確実にフォーカスを当てる
    const firstBtn = container.querySelector("button");
    if (firstBtn) {
        firstBtn.focus();
    } else if (!win.contains(document.activeElement)) {
        win.setAttribute("tabindex", "-1");
        win.focus();
    }

    // 右上の [x] ボタン等がある場合のハンドリング（createWindow側のdestroyとの二重実行を防止）
    const closeBtn = win.querySelector(".close-btn");
    if (closeBtn) {
        closeBtn.addEventListener("click", (e) => {
            e.stopImmediatePropagation();
            const canClose = win._controlState ? win._controlState.close : !options.disableClose;
            // ⭐ ログオフ中、または閉じる操作が無効化されている場合は閉じさせない
            if (window.nexser?.isLoggingOff || !canClose) {
                return;
            }
            closeDialog(options.onClose);
        }, { capture: true });
    }

    // --- 8. フォーカストラップ & Enter / Esc 標準操作（win._abortController により閉鎖時に自動解除） ---
    const modalSignal = win._abortController?.signal;
    const FOCUSABLE_SELECTOR = [
        "button:not([disabled]):not(.pointer_none)",
        "[href]",
        "input:not([disabled]):not([type='hidden'])",
        "select:not([disabled])",
        "textarea:not([disabled])",
        "[tabindex]:not([tabindex='-1'])"
    ].join(", ");

    const getModalFocusables = () => {
        const scope = content.querySelectorAll(FOCUSABLE_SELECTOR);
        const rawList = scope.length > 0 ? Array.from(scope) : Array.from(win.querySelectorAll(FOCUSABLE_SELECTOR));
        return rawList.filter(el => el.offsetParent !== null || el.getClientRects().length > 0);
    };

    const isTopBlockingModal = () => {
        const blockingModals = Array.from(document.querySelectorAll(".window")).filter(
            w => w._modal && !w._allowBackgroundClick && w.style.visibility !== "hidden" && w.dataset.minimized !== "true"
        );
        if (blockingModals.length === 0) return false;
        const topModal = blockingModals.reduce((maxW, curW) =>
            (parseInt(curW.style.zIndex, 10) || 0) >= (parseInt(maxW.style.zIndex, 10) || 0) ? curW : maxW
        );
        return topModal === win;
    };

    win.addEventListener("keydown", (e) => {
        if (e.isComposing || e.keyCode === 229) return;

        // Tab / Shift+Tab フォーカストラップ
        if (e.key === "Tab") {
            const focusables = getModalFocusables();
            if (focusables.length === 0) {
                e.preventDefault();
                win.setAttribute("tabindex", "-1");
                win.focus();
                return;
            }
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            const active = document.activeElement;

            if (e.shiftKey) {
                if (active === first || !win.contains(active) || active === win) {
                    e.preventDefault();
                    last.focus();
                }
            } else {
                if (active === last || !win.contains(active)) {
                    e.preventDefault();
                    first.focus();
                }
            }
            return;
        }

        // Escape による標準キャンセル
        if (e.key === "Escape") {
            if (e.defaultPrevented || options.disableEscapeClose === true) return;
            const canClose = win._controlState ? win._controlState.close : !options.disableClose;
            if (window.nexser?.isLoggingOff || !canClose) return;

            e.preventDefault();
            e.stopPropagation();

            const btns = Array.from(win.querySelectorAll(".button-container button:not([disabled])"));
            const cancelBtn = btns.find(b => /^(キャンセル|いいえ|閉じる|cancel|no|close)$/i.test(b.textContent.trim()));
            if (cancelBtn) {
                cancelBtn.click();
            } else {
                closeDialog(options.onClose);
            }
            return;
        }

        // Enter による既定ボタン確定（textarea / ボタン上 / 独自処理済み入力欄では干渉しない）
        if (e.key === "Enter") {
            if (e.defaultPrevented || options.disableEnterConfirm === true) return;
            const tag = e.target?.tagName;
            if (tag === "TEXTAREA" || tag === "BUTTON" || tag === "A" || tag === "SELECT") return;

            const primaryBtn = win.querySelector(".button-container button:not([disabled])");
            if (primaryBtn) {
                e.preventDefault();
                e.stopPropagation();
                primaryBtn.click();
            }
        }
    }, { signal: modalSignal });

    // ブロック中モーダル表示時に外部へフォーカスが抜けた場合は即座にモーダル内へ戻す
    document.addEventListener("focusin", (e) => {
        if (!win.isConnected || win._allowBackgroundClick) return;
        if (win.contains(e.target)) return;
        if (!isTopBlockingModal()) return;

        const focusables = getModalFocusables();
        if (focusables.length > 0) {
            focusables[0].focus();
        } else {
            win.setAttribute("tabindex", "-1");
            win.focus();
        }
    }, { signal: modalSignal });

    return content;
}

/* ===== 便利ラッパーの更新 ===== */

export function alertWindow(message, options = {}) {
    // options.silent が true でない場合のみ音を鳴らす
    if (options.silent !== true) {
        playSystemEventSound('notify');
    }

    return showModalWindow(options.title ?? "Alert", message, {
        taskbar: false,
        disableMinimize: options.minimizable === undefined,
        disableMaximize: options.maximizable === undefined,
        ...options,
        iconClass: "warning_icon", // 黄色の警告アイコンを適用
        silent: true
    });
}

export function errorWindow(message, options = {}) {
    return showModalWindow(options.title ?? "Error", message, {
        ...options,
        iconClass: "error_icon", // 赤色のエラーアイコンを適用
        buttons: [{ label: "OK", onClick: null }]
    });
}

/* ===== 新規追加：情報ウィンドウ (iマーク) ===== */
export function infoWindow(message, options = {}) {
    if (options.silent !== true) {
        playSystemEventSound('notify');
    }

    return showModalWindow(options.title ?? "Information", message, {
        ...options,
        iconClass: "info_icon", // 青色の情報アイコンを適用
        silent: true
    });
}

/* ===== 新規追加：質問ウィンドウ (?マーク) ===== */
export function questionWindow(message, callback, options = {}) {
    if (options.silent !== true) {
        playSystemEventSound('notify');
    }

    return showModalWindow(options.title ?? "Question", message, {
        ...options,
        iconClass: "question_icon", // 緑色の質問アイコンを適用
        buttons: [
            { label: "はい", onClick: () => { if (typeof callback === "function") callback(true); } },
            { label: "いいえ", onClick: () => { if (typeof callback === "function") callback(false); } }
        ],
        silent: true
    });
}

export function confirmWindow(message, callback, options = {}) {
    return showModalWindow(options.title ?? "Confirm", message, {
        ...options,
        iconClass: "warning_icon", // 確認ダイアログも警告アイコンを使用
        buttons: [
            { label: "はい", onClick: () => { if (typeof callback === "function") callback(true); } },
            { label: "いいえ", onClick: () => { if (typeof callback === "function") callback(false); } }
        ]
    });
}

export function progressWindow(title, itemName, options = {}) {
    const winWidth = options.width || 420;
    const startTime = performance.now(); // 残り時間計算の開始点

    // height 未指定時は showModalWindow 側の自動高さ調整（height: auto）を有効にする
    const content = showModalWindow(title, "", {
        ...options,
        width: winWidth,
        height: options.height || undefined,
        silent: true,
        disableControls: options.disableControls !== undefined ? options.disableControls : false,
        disableMinimize: options.disableMinimize,
        disableMaximize: options.disableMaximize,
        disableClose: options.disableClose,
        buttons: options.allowCancel ? [{ label: "キャンセル", onClick: options.onCancel || null }] : (options.buttons || []),
    });

    const win = content.parentElement;

    content.innerHTML = `
        <div style="padding: 15px; font-size: 12px; font-family: 'MS Sans Serif', Tahoma, sans-serif; color: #000; user-select: none;">
            <div class="pg-item-name" style="margin-bottom: 10px; font-weight: bold; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;"></div>
            
            <div style="height: 24px; border: 1px solid #808080; background: #fff; box-shadow: inset 1px 1px #000; margin-bottom: 10px; position: relative;">
                <div class="pg-bar" style="height: 100%; width: 0%; background: #000080; transition: width 0.15s;"></div>
            </div>

            <div style="display: grid; grid-template-columns: 76px 1fr; gap: 6px 4px; color: #303030; line-height: 1.45; align-items: start;">
                <span>進捗率:</span>   <span class="pg-percent" style="font-weight: bold;">0%</span>
                <span>詳細:</span>     <span class="pg-detail" style="white-space: pre-line; word-break: break-word;">準備中...</span>
                <span>残り時間:</span> <span class="pg-time">計算中...</span>
            </div>
        </div>
    `;

    const itemNameEl = content.querySelector(".pg-item-name");
    if (itemNameEl) itemNameEl.textContent = itemName;

    const bar = content.querySelector(".pg-bar");
    const percentText = content.querySelector(".pg-percent");
    const detailText = content.querySelector(".pg-detail");
    const timeText = content.querySelector(".pg-time");

    // disableClose: true でも確実にイベント・オーバーレイ・DOMを破棄するクローズ処理
    const forceClose = () => {
        if (!win) return;
        if (win._controlState) win._controlState.close = true;
        const closeBtn = win.querySelector(".close-btn");
        if (closeBtn) closeBtn.classList.remove("pointer_none");

        if (typeof win._closeDialog === "function") {
            win._closeDialog();
        }
        if (typeof win._destroy === "function") {
            win._destroy();
        }
        if (win._modalOverlay && win._modalOverlay.isConnected) {
            win._modalOverlay.remove();
        }
        if (win.isConnected) {
            win.remove();
        }
        scheduleRefreshTopWindow();
    };

    return {
        win,
        setItemName: (text) => {
            if (itemNameEl && win?.isConnected) {
                itemNameEl.textContent = text;
            }
        },
        update: (current, total = 100, detail = "", newItemName = null) => {
            if (!win || !win.isConnected) return;

            if (newItemName && itemNameEl) {
                itemNameEl.textContent = newItemName;
            }

            const p = Math.max(0, Math.min(100, (current / total) * 100));
            bar.style.width = `${p}%`;
            percentText.textContent = `${Math.round(p)}%`;
            if (detail) detailText.textContent = detail;

            const elapsed = (performance.now() - startTime) / 1000;
            if (p > 5) {
                const remaining = (elapsed / (p / 100)) - elapsed;
                if (remaining > 60) {
                    timeText.textContent = `約 ${Math.floor(remaining / 60)}分 ${Math.round(remaining % 60)}秒`;
                } else {
                    timeText.textContent = `約 ${Math.max(1, Math.round(remaining))}秒`;
                }
            }

            if (p >= 100) {
                timeText.textContent = "完了しました";
                if (options.autoClose !== false) {
                    setTimeout(forceClose, 800);
                }
            }
        },
        close: forceClose
    };
}

/* ===== OS共通：ファイルを開く / 名前を付けて保存ダイアログ ===== */
async function showFileDialog(mode = "open", options = {}) {
    const isSaveMode = mode === "save";
    const [fsUtils, fsMod] = await Promise.all([
        import("./fs-utils.js"),
        import("./fs.js")
    ]);

    const { resolveFS, resolveFSWithPath, normalizePath, validateName, isSystemMetaKey, isChildNodeObject } = fsUtils;
    const isFSReadOnly = fsMod?.isFSReadOnly;

    const toCleanDir = (rawPath) => {
        const resolved = resolveFSWithPath(rawPath || "C:/Desktop");
        const base = resolved ? resolved.canonicalPath : normalizePath(rawPath || "C:/Desktop");
        const stripped = base.replace(/\/+$/, "");
        return stripped || "C:";
    };

    const resolveFolderNode = (dirPath) => {
        const node = resolveFS(dirPath) || (dirPath === "C:" ? resolveFS("C:/") : null);
        return node && node.type === "folder" ? node : null;
    };

    const joinPath = (dirPath, name) => (dirPath === "C:" ? `C:/${name}` : `${dirPath}/${name}`);

    const rawFilters = Array.isArray(options.filters) && options.filters.length > 0
        ? options.filters
        : [{ label: "すべてのファイル (*.*)", extensions: ["*"] }];

    const filters = rawFilters.map(f => {
        const exts = Array.isArray(f?.extensions) && f.extensions.length > 0
            ? f.extensions.map(ext => {
                const s = String(ext || "").trim().toLowerCase();
                if (!s || s === "*" || s === "*.*") return "*";
                return s.startsWith(".") ? s : `.${s}`;
            })
            : ["*"];
        return {
            label: String(f?.label || `ファイル (${exts.join(", ")})`),
            extensions: exts
        };
    });

    const matchesFilter = (fileName, filter) => {
        if (!filter || filter.extensions.includes("*")) return true;
        const lower = String(fileName || "").toLowerCase();
        return filter.extensions.some(ext => lower.endsWith(ext));
    };

    // 初期フォルダと初期ファイル名の解決
    let initialDir = "C:/Programs/Documents";
    let initialFileName = typeof options.defaultFileName === "string" ? options.defaultFileName : "";
    const rawInitial = options.initialPath || options.defaultPath;

    if (typeof rawInitial === "string" && rawInitial.trim()) {
        const cleaned = toCleanDir(rawInitial);
        const existingNode = resolveFS(cleaned);
        if (existingNode && existingNode.type === "folder") {
            initialDir = cleaned;
        } else {
            const lastSlash = cleaned.lastIndexOf("/");
            if (lastSlash > 0) {
                const candidateDir = cleaned.slice(0, lastSlash) || "C:";
                const candidateName = cleaned.slice(lastSlash + 1);
                if (resolveFolderNode(candidateDir)) {
                    initialDir = candidateDir;
                    if (!initialFileName && candidateName) {
                        initialFileName = candidateName;
                    }
                }
            }
        }
    }

    if (!resolveFolderNode(initialDir)) {
        initialDir = resolveFolderNode("C:/Programs/Documents")
            ? "C:/Programs/Documents"
            : (resolveFolderNode("C:/Desktop") ? "C:/Desktop" : "C:");
    }

    return new Promise((resolve) => {
        let settled = false;
        let currentDir = initialDir;
        let activeFilterIdx = 0;
        let selectedRow = null;
        let unsubDestroy = null;

        const finish = (value) => {
            if (settled) return;
            settled = true;
            if (typeof unsubDestroy === "function") {
                unsubDestroy();
                unsubDestroy = null;
            }
            resolve(value);
        };

        const dialogTitle = options.title || (isSaveMode ? "名前を付けて保存" : "ファイルを開く");
        const content = showModalWindow(dialogTitle, "", {
            parentWin: options.parentWin || null,
            width: options.width || 500,
            height: options.height || 390,
            overlay: options.overlay !== false,
            resizable: true,
            allowDuplicate: true,
            silent: true,
            buttons: [],
            disableEnterConfirm: true,
            onClose: () => finish(null)
        });

        const modalWin = content.closest(".window") || content.parentElement;

        // 親ウィンドウ破棄や強制終了時にも Promise が未解決のまま残らないよう監視
        unsubDestroy = on("windowDestroyed", (detail) => {
            if (
                detail?.element === modalWin ||
                (options.parentWin && detail?.element === options.parentWin) ||
                !modalWin?.isConnected
            ) {
                finish(null);
            }
        });

        content.style.cssText = "display:flex; flex-direction:column; height:100%; padding:10px; box-sizing:border-box; gap:8px; background:#C3C7CB; color:#000; font-size:12px; user-select:none;";
        content.innerHTML = `
            <div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">
                <span style="white-space:nowrap; min-width:68px;">${isSaveMode ? "保存する場所:" : "場所:"}</span>
                <select class="fd-dir-select" style="flex:1; height:24px; font-size:12px; padding:1px 4px; box-sizing:border-box;"></select>
                <button type="button" class="fd-up-btn button" data-tooltip="上の階層へ" style="width:26px; height:24px; padding:0; cursor:pointer;">↑</button>
            </div>
            <div class="fd-list border" tabindex="0" style="flex:1 1 auto; min-height:120px; background:#fff; overflow-y:auto; padding:2px; box-sizing:border-box; outline:none;"></div>
            <div style="display:grid; grid-template-columns:84px 1fr 84px; gap:6px 8px; align-items:center; flex-shrink:0;">
                <span class="fd-name-label" style="white-space:nowrap; cursor:default;">ファイル名(N):</span>
                <input type="text" class="fd-name-input" style="width:100%; height:24px; padding:2px 4px; box-sizing:border-box; font-size:12px; background:#fff; color:#000;">
                <button type="button" class="fd-submit-btn button" style="height:24px; cursor:pointer; font-weight:bold;">${isSaveMode ? "保存" : "開く"}</button>

                <span class="fd-filter-label" style="white-space:nowrap; cursor:default;">ファイルの種類:</span>
                <select class="fd-filter-select" style="width:100%; height:24px; padding:1px 4px; box-sizing:border-box; font-size:12px;"></select>
                <button type="button" class="fd-cancel-btn button" style="height:24px; cursor:pointer;">キャンセル</button>
            </div>
        `;

        const dirSelect = content.querySelector(".fd-dir-select");
        const upBtn = content.querySelector(".fd-up-btn");
        const listEl = content.querySelector(".fd-list");
        const nameInput = content.querySelector(".fd-name-input");
        const filterSelect = content.querySelector(".fd-filter-select");
        const submitBtn = content.querySelector(".fd-submit-btn");
        const cancelBtn = content.querySelector(".fd-cancel-btn");

        nameInput.value = initialFileName;

        filters.forEach((f, idx) => {
            const opt = document.createElement("option");
            opt.value = String(idx);
            opt.textContent = f.label;
            filterSelect.appendChild(opt);
        });

        const presetDirs = [
            { path: "C:", label: "PC (C:)" },
            { path: "C:/Desktop", label: "デスクトップ (C:/Desktop)" },
            { path: "C:/Programs/Documents", label: "ドキュメント (C:/Programs/Documents)" },
            { path: "C:/Programs/Picture", label: "ピクチャ (C:/Programs/Picture)" },
            { path: "C:/Programs/Music", label: "ミュージック (C:/Programs/Music)" },
            { path: "C:/Programs/Movie", label: "ムービー (C:/Programs/Movie)" }
        ];

        const syncDirSelect = () => {
            currentDir = toCleanDir(currentDir);
            dirSelect.innerHTML = "";
            let matchedOptionValue = null;
            presetDirs.forEach(({ path, label }) => {
                if (!resolveFolderNode(path)) return;
                const opt = document.createElement("option");
                opt.value = path;
                opt.textContent = label;
                if (path.toLowerCase() === currentDir.toLowerCase()) {
                    matchedOptionValue = path;
                }
                dirSelect.appendChild(opt);
            });
            if (!matchedOptionValue) {
                const curOpt = document.createElement("option");
                curOpt.value = currentDir;
                curOpt.textContent = currentDir;
                dirSelect.appendChild(curOpt);
                matchedOptionValue = currentDir;
            }
            dirSelect.value = matchedOptionValue;

            const isAtRoot = currentDir === "C:";
            upBtn.disabled = isAtRoot;
            upBtn.classList.toggle("pointer_none", isAtRoot);
        };

        const setSelectedRow = (row) => {
            if (selectedRow) {
                selectedRow.style.background = "";
                selectedRow.style.color = "";
            }
            selectedRow = row || null;
            if (selectedRow) {
                selectedRow.style.background = "#000080";
                selectedRow.style.color = "#fff";
                selectedRow.scrollIntoView({ block: "nearest" });
            }
        };

        const renderList = () => {
            syncDirSelect();
            listEl.innerHTML = "";
            selectedRow = null;

            const folderNode = resolveFolderNode(currentDir);
            if (!folderNode) return;

            const curFilter = filters[activeFilterIdx];
            const showHidden = Boolean(options.showHidden);
            const entries = [];

            for (const key of Object.keys(folderNode)) {
                if (isSystemMetaKey(key)) continue;
                const child = folderNode[key];
                if (!isChildNodeObject(child)) continue;
                if (!showHidden && child.hidden) continue;

                if (child.type === "folder") {
                    entries.push({ name: key, node: child, isFolder: true });
                } else if (child.type === "file" && matchesFilter(key, curFilter)) {
                    entries.push({ name: key, node: child, isFolder: false });
                }
            }

            entries.sort((a, b) => {
                if (a.isFolder !== b.isFolder) return a.isFolder ? -1 : 1;
                return a.name.localeCompare(b.name, "ja");
            });

            if (entries.length === 0) {
                const emptyMsg = document.createElement("div");
                emptyMsg.textContent = "(表示できる項目がありません)";
                emptyMsg.style.cssText = "padding:8px; color:#666; font-size:12px;";
                listEl.appendChild(emptyMsg);
                return;
            }

            const frag = document.createDocumentFragment();
            entries.forEach(({ name, node, isFolder }) => {
                const fullPath = joinPath(currentDir, name);
                const row = document.createElement("div");
                row.className = "fd-item";
                row.dataset.name = name;
                row.dataset.type = isFolder ? "folder" : "file";
                row.dataset.path = fullPath;
                row.style.cssText = "display:flex; align-items:center; gap:6px; padding:3px 6px; cursor:pointer; white-space:nowrap; overflow:hidden;";

                const iconSpan = document.createElement("span");
                iconSpan.style.cssText = "width:16px; height:16px; flex-shrink:0; display:inline-flex; align-items:center; justify-content:center; line-height:1;";
                applyIconToElement(iconSpan, getIcon(name, node, fullPath, currentDir), "16px");

                const nameSpan = document.createElement("span");
                nameSpan.textContent = name;
                nameSpan.style.cssText = "overflow:hidden; text-overflow:ellipsis; flex:1;";

                row.appendChild(iconSpan);
                row.appendChild(nameSpan);

                row.addEventListener("click", () => {
                    setSelectedRow(row);
                    if (!isFolder) {
                        nameInput.value = name;
                    }
                });

                row.addEventListener("dblclick", () => {
                    setSelectedRow(row);
                    if (isFolder) {
                        currentDir = fullPath;
                        renderList();
                    } else {
                        nameInput.value = name;
                        handleSubmit();
                    }
                });

                frag.appendChild(row);
            });

            listEl.appendChild(frag);
        };

        const goUpDirectory = () => {
            if (currentDir === "C:") return;
            const parts = currentDir.split("/");
            parts.pop();
            const nextDir = parts.join("/") || "C:";
            if (resolveFolderNode(nextDir)) {
                currentDir = nextDir;
                renderList();
            }
        };

        const closeWithResult = (result) => {
            if (typeof modalWin?._closeDialog === "function") {
                modalWin._closeDialog(() => finish(result));
            } else {
                finish(result);
            }
        };

        const buildReturnValue = (finalPath) => {
            if (options.returnDetails === true) {
                const lastSlash = finalPath.lastIndexOf("/");
                return {
                    path: finalPath,
                    dir: lastSlash > 0 ? finalPath.slice(0, lastSlash) : "C:",
                    name: lastSlash > 0 ? finalPath.slice(lastSlash + 1) : finalPath,
                    node: resolveFS(finalPath) || null
                };
            }
            return finalPath;
        };

        const handleSubmit = () => {
            const rawInput = nameInput.value.trim();

            // 入力欄が空でフォルダが選択されている場合はそのフォルダへ移動
            if (!rawInput) {
                if (selectedRow && selectedRow.dataset.type === "folder") {
                    currentDir = selectedRow.dataset.path;
                    renderList();
                } else {
                    alertWindow("ファイル名を入力または選択してください。", { title: dialogTitle, parentWin: modalWin });
                }
                return;
            }

            // パス区切りや相対指定（.. 等）を含む入力はパス解決として扱う
            const hasPathSep = rawInput.includes("/") || rawInput.includes("\\") || rawInput === ".." || /^c:/i.test(rawInput);
            let targetDir = currentDir;
            let fileName = rawInput;

            if (hasPathSep) {
                const resolvedFull = toCleanDir(normalizePath(rawInput, currentDir === "C:" ? "C:/" : currentDir));
                const asFolder = resolveFolderNode(resolvedFull);
                if (asFolder) {
                    currentDir = resolvedFull;
                    nameInput.value = "";
                    renderList();
                    return;
                }
                const lastSlash = resolvedFull.lastIndexOf("/");
                targetDir = lastSlash > 0 ? resolvedFull.slice(0, lastSlash) : "C:";
                fileName = lastSlash > 0 ? resolvedFull.slice(lastSlash + 1) : "";
            } else {
                // カレント内の既存フォルダ名と一致した場合はそのフォルダを開く（Windows標準挙動）
                const candidatePath = joinPath(currentDir, fileName);
                if (resolveFolderNode(candidatePath)) {
                    currentDir = candidatePath;
                    nameInput.value = "";
                    renderList();
                    return;
                }
            }

            if (!resolveFolderNode(targetDir)) {
                alertWindow(`フォルダ「${targetDir}」が見つかりません。`, { title: dialogTitle, parentWin: modalWin });
                return;
            }

            // 保存モード時は拡張子未入力なら現在のフィルタ拡張子を自動補完
            if (isSaveMode && fileName && !fileName.includes(".")) {
                const curFilter = filters[activeFilterIdx];
                const defaultExt = curFilter?.extensions?.find(ext => ext !== "*");
                if (defaultExt) {
                    fileName += defaultExt;
                }
            }

            const nameError = validateName(fileName);
            if (nameError) {
                alertWindow(nameError, { title: dialogTitle, parentWin: modalWin });
                return;
            }

            const finalPath = joinPath(targetDir, fileName);

            // パッケージアプリ等からのサンドボックスアクセス制御チェック
            if (typeof options.pathValidator === "function") {
                try {
                    options.pathValidator(finalPath, isSaveMode ? "write" : "read");
                } catch (secErr) {
                    alertWindow(secErr?.message || "この場所にはアクセスできません。", { title: "アクセス拒否", parentWin: modalWin });
                    return;
                }
            }

            const existingNode = resolveFS(finalPath);

            if (isSaveMode) {
                if (typeof isFSReadOnly === "function" && isFSReadOnly()) {
                    alertWindow("ファイルシステムは現在読み取り専用のため保存できません。", { title: "システム保護", parentWin: modalWin });
                    return;
                }
                if (existingNode && existingNode.type === "folder") {
                    currentDir = finalPath;
                    nameInput.value = "";
                    renderList();
                    return;
                }
                if (existingNode && existingNode.system === true) {
                    alertWindow(`「${fileName}」はシステム保護されているため上書きできません。`, { title: "システム保護", parentWin: modalWin });
                    return;
                }
                if (existingNode && options.confirmOverwrite !== false) {
                    confirmWindow(
                        `「${fileName}」は既に存在します。\n上書きしますか？`,
                        (ok) => {
                            if (ok) {
                                closeWithResult(buildReturnValue(finalPath));
                            }
                        },
                        { title: dialogTitle, parentWin: modalWin, overlay: true }
                    );
                    return;
                }
                closeWithResult(buildReturnValue(finalPath));
                return;
            }

            // 開くモード
            if (options.mustExist !== false) {
                if (!existingNode || existingNode.type === "folder") {
                    alertWindow(`ファイル「${fileName}」が見つかりません。`, { title: dialogTitle, parentWin: modalWin });
                    return;
                }
            }
            closeWithResult(buildReturnValue(finalPath));
        };

        dirSelect.addEventListener("change", () => {
            if (resolveFolderNode(dirSelect.value)) {
                currentDir = dirSelect.value;
                renderList();
            }
        });

        upBtn.addEventListener("click", goUpDirectory);

        filterSelect.addEventListener("change", () => {
            activeFilterIdx = Number(filterSelect.value) || 0;
            renderList();
        });

        submitBtn.addEventListener("click", handleSubmit);
        cancelBtn.addEventListener("click", () => closeWithResult(null));

        nameInput.addEventListener("keydown", (e) => {
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                handleSubmit();
            }
        });

        listEl.addEventListener("keydown", (e) => {
            const rows = Array.from(listEl.querySelectorAll(".fd-item"));
            if (e.key === "Backspace") {
                e.preventDefault();
                goUpDirectory();
                return;
            }
            if (rows.length === 0) return;

            const curIdx = rows.indexOf(selectedRow);
            if (e.key === "ArrowDown") {
                e.preventDefault();
                const next = rows[curIdx === -1 ? 0 : Math.min(rows.length - 1, curIdx + 1)];
                setSelectedRow(next);
                if (next?.dataset.type === "file") nameInput.value = next.dataset.name;
            } else if (e.key === "ArrowUp") {
                e.preventDefault();
                const prev = rows[curIdx === -1 ? rows.length - 1 : Math.max(0, curIdx - 1)];
                setSelectedRow(prev);
                if (prev?.dataset.type === "file") nameInput.value = prev.dataset.name;
            } else if (e.key === "Enter" && selectedRow) {
                e.preventDefault();
                e.stopPropagation();
                if (selectedRow.dataset.type === "folder") {
                    currentDir = selectedRow.dataset.path;
                    renderList();
                } else {
                    nameInput.value = selectedRow.dataset.name;
                    handleSubmit();
                }
            }
        });

        renderList();
        requestAnimationFrame(() => {
            nameInput.focus();
            if (initialFileName) {
                const dotIdx = initialFileName.lastIndexOf(".");
                if (isSaveMode && dotIdx > 0) {
                    nameInput.setSelectionRange(0, dotIdx);
                } else {
                    nameInput.select();
                }
            }
        });
    });
}

export function openFileDialog(options = {}) {
    return showFileDialog("open", options);
}

export function saveFileDialog(options = {}) {
    return showFileDialog("save", options);
}

export function updateAllTaskbarButtonModes() {
    if (taskbarButtons.length === 0) return;
    // 読み取り（clientWidth）と書き込み（classList）を分離してレイアウトスラッシングを防止
    const widths = taskbarButtons.map(btn => btn.clientWidth);
    for (let i = 0; i < taskbarButtons.length; i++) {
        taskbarButtons[i].classList.toggle("icon-only", widths[i] < 35);
    }
}

/* ===== refreshTopWindow 更新 (修正版) ===== */
export function refreshTopWindow(forcedTopWindow = null) {
    const allWindows = Array.from(document.querySelectorAll(".window:not(.ime-toolbar-window)"));

    // 表示されているウィンドウを抽出
    const visibleWindows = allWindows.filter(win =>
        (win === forcedTopWindow) || (
            win.style.visibility !== "hidden" &&
            win.dataset.minimized !== "true"
        ) || (
            // ★追加: 最小化が解除されている（復元アニメーション中）ならアニメーション中でも含める
            win.dataset.minimized === "false" && !win.hidden
        )
    );

    // 背景クリックをブロックしている表示中のモーダルがあれば、zIndex が最大のモーダルを最優先する
    const visibleModals = visibleWindows.filter(w => w._modal && !w._allowBackgroundClick);
    const topModal = visibleModals.length > 0
        ? visibleModals.reduce((maxWin, currentWin) =>
            (parseInt(currentWin.style.zIndex) || 0) >= (parseInt(maxWin.style.zIndex) || 0) ? currentWin : maxWin
        )
        : null;

    let topWindow = (forcedTopWindow && (!topModal || forcedTopWindow._modal))
        ? forcedTopWindow
        : topModal;

    if (!topWindow && lastFocusedWindow && visibleWindows.includes(lastFocusedWindow)) {
        topWindow = lastFocusedWindow;
    }

    if (!topWindow && visibleWindows.length > 0) {
        topWindow = visibleWindows.reduce((maxWin, currentWin) => {
            const maxZ = parseInt(maxWin.style.zIndex) || 0;
            const currentZ = parseInt(currentWin.style.zIndex) || 0;
            return currentZ > maxZ ? currentWin : maxWin;
        });
    }

    if (visibleWindows.length === 0 && !forcedTopWindow) {
        topWindow = undefined;
    }

    // タイトルバーの背景色とinactive状態を更新
    allWindows.forEach(win => {
        const tb = win.querySelector(":scope > .title-bar");
        const isTop = Boolean(topWindow && win === topWindow);

        if (tb) {
            // ★ アクティブ時と同様に、非アクティブ時もグラデーション（または非アクティブ用カラー）を適用する
            tb.style.background = isTop
                ? (themeColor2 ? `linear-gradient(90deg, ${themeColor || DEFAULT_COLOR}, ${themeColor2})` : (themeColor || DEFAULT_COLOR))
                : (inactiveThemeColor2
                    ? `linear-gradient(90deg, ${inactiveThemeColor || DEFAULT_COLOR}, ${inactiveThemeColor2})`
                    : (inactiveThemeColor || DEFAULT_COLOR));
        }

        win.classList.toggle("inactive-window", !isTop);

        // ★ MDI親ウィンドウの場合、配下の子ウィンドウのタイトルバー色もWin95仕様で同期
        if (win._mdiController) {
            win._mdiController.syncTitleBarStates(isTop);
        }
    });

    // タスクバーボタンの選択状態を同期（ボタン幅の再計測はリサイズ・ボタン増減時のみ実行）
    taskbarButtons.forEach(btn => {
        const isSelected = Boolean(topWindow && btn._window === topWindow);
        btn.classList.toggle("selected", isSelected);
    });
}

/* =========================
   Window Control API
========================= */
/**
 * ウィンドウとタスクバーのタイトルを同期して更新する
 */
export function updateWindowTitle(win, baseTitle, isDirty, newNode = null) {
    if (!win) return;

    const titleText = isDirty ? `${baseTitle} *` : baseTitle;

    // ★ MDI子ウィンドウの場合は子タイトルを更新し、最大化中なら親タイトル結合へも即時反映
    if (win.classList.contains("mdi-child-window")) {
        win.dataset.title = titleText;
        const titleEl = win.querySelector(":scope > .title-bar .title-text");
        if (titleEl) {
            titleEl.textContent = titleText;
        }
        if (newNode && typeof win._applyRealIcon === "function") {
            win._applyRealIcon(baseTitle, newNode);
        }
        if (win._mdiParent?._mdiController) {
            win._mdiParent._mdiController.syncParentTitle();
        }
        return;
    }

    // 親ウィンドウのベースタイトルを保持
    win.dataset.baseTitle = titleText;

    // MDI最大化中の子があれば「親タイトル - [子タイトル]」形式で合成
    let displayTitle = titleText;
    if (win._mdiController) {
        const maxChild = win._mdiController.getMaximizedChild();
        if (maxChild) {
            displayTitle = `${titleText} - [${maxChild.dataset.title || ""}]`;
        }
    }

    win.dataset.title = displayTitle;

    // 1. ウィンドウ本体のタイトルバーを更新
    const titleEl = win.querySelector(":scope > .title-bar .title-text");
    if (titleEl) {
        titleEl.textContent = displayTitle;
    }

    // 2. タスクバーのボタン（表示テキスト・ツールチップ・データ属性）を更新
    const btn = taskbarButtons.find(b => b._window === win) || win._taskbarBtn;
    if (btn) {
        btn.dataset.tooltip = displayTitle;
        btn.dataset.title = displayTitle;
        const textEl = btn.querySelector(".taskbar-text");
        if (textEl) {
            textEl.textContent = displayTitle;
        }
    }

    // 3. リネーム等でノード情報が渡された場合はアイコンも再評価して同期
    if (newNode && typeof win._applyRealIcon === "function") {
        win._applyRealIcon(baseTitle, newNode);
    }

    updateAllTaskbarButtonModes();
}

export function getWindows(includeMDIChildren = false) {
    const selector = includeMDIChildren ? ".window, .mdi-child-window" : ".window";
    return Array.from(document.querySelectorAll(selector)).map((w) => ({
        id: w.dataset.windowId, // ★ 一意のIDを使う
        title: w.dataset.title || "Untitled",
        minimized: w.dataset.minimized === "true",
        maximized: w.classList.contains("maximized") || w.classList.contains("mdi-maximized"),
        isMDIChild: w.classList.contains("mdi-child-window"),
        parentId: w.dataset.mdiParentId || null,
        zIndex: Number(w.style.zIndex || 0),
        el: w
    }));
}

/**
 * タスクバーのモード変更や位置変更に伴い、
 * 最大化中のウィンドウの位置とサイズを再計算して適用する
 */
export function refreshMaximizedWindows() {
    const maximizedWindows = document.querySelectorAll(".window.maximized");

    maximizedWindows.forEach(w => {
        const taskbar = document.getElementById("taskbar");
        if (!taskbar) {
            Object.assign(w.style, { top: "0px", left: "0px", width: "100%", height: "100%" });
            return;
        }

        const isWindowMode = taskbar.closest(".window") !== null || taskbar.dataset.windowMode === "true";
        if (isWindowMode) {
            Object.assign(w.style, { top: "0px", left: "0px", width: "100%", height: "100%" });
            return;
        }

        const tbRect = taskbar.getBoundingClientRect();
        const style = window.getComputedStyle(taskbar);
        const matrix = new WebKitCSSMatrix(style.transform);
        const translateY = matrix.m42;
        const translateX = matrix.m41;

        // タスクバーの上下左右の配置を判定して最大化領域を正しく再計算
        if (tbRect.top <= 0 && tbRect.height < tbRect.width) {
            // 上部配置 (Top)
            const visibleH = Math.max(0, taskbar.offsetHeight - Math.abs(translateY));
            Object.assign(w.style, { top: `${visibleH}px`, left: "0px", width: "100%", height: `calc(100% - ${visibleH}px)` });
        } else if (tbRect.bottom >= window.innerHeight && tbRect.height < tbRect.width) {
            // 下部配置 (Bottom)
            const visibleH = Math.max(0, taskbar.offsetHeight - Math.abs(translateY));
            Object.assign(w.style, { top: "0px", left: "0px", width: "100%", height: `calc(100% - ${visibleH}px)` });
        } else if (tbRect.left <= 0 && tbRect.width < tbRect.height) {
            // 左側配置 (Left)
            const visibleW = Math.max(0, taskbar.offsetWidth - Math.abs(translateX));
            Object.assign(w.style, { top: "0px", left: `${visibleW}px`, width: `calc(100% - ${visibleW}px)`, height: "100%" });
        } else if (tbRect.right >= window.innerWidth && tbRect.width < tbRect.height) {
            // 右側配置 (Right)
            const visibleW = Math.max(0, taskbar.offsetWidth - Math.abs(translateX));
            Object.assign(w.style, { top: "0px", left: "0px", width: `calc(100% - ${visibleW}px)`, height: "100%" });
        } else {
            // フォールバック（下部配置扱い）
            const visibleH = Math.max(0, taskbar.offsetHeight - Math.abs(translateY));
            Object.assign(w.style, { top: "0px", left: "0px", width: "100%", height: `calc(100% - ${visibleH}px)` });
        }
    });
}
/* =========================
   Desktop Window Arrange API（Windows 95 標準整列・すべて最小化）
========================= */
export function getArrangeableWindowCount() {
    return getVisibleNormalWindows().length;
}

export function canRestoreMinimizedAll() {
    lastMinimizedAllWindows = lastMinimizedAllWindows.filter(
        w => w && w.isConnected && w.dataset.minimized === "true"
    );
    return lastMinimizedAllWindows.length > 0;
}

export function cascadeWindows() {
    const visible = getVisibleNormalWindows();
    if (visible.length === 0) return false;

    const activeTop = visible.find(w => !w.classList.contains("inactive-window")) || lastFocusedWindow;
    const ordered = [...visible].sort((a, b) => {
        if (a === activeTop) return 1;
        if (b === activeTop) return -1;
        return (parseInt(a.style.zIndex, 10) || 0) - (parseInt(b.style.zIndex, 10) || 0);
    });

    const work = getWorkArea();
    const targetW = Math.max(240, Math.round(work.width * 0.72));
    const targetH = Math.max(160, Math.round(work.height * 0.72));
    const maxLeft = Math.max(work.left, work.right - targetW);
    const maxTop = Math.max(work.top, work.bottom - targetH);
    const maxSteps = Math.max(
        1,
        Math.floor(Math.min(maxLeft - work.left, maxTop - work.top) / CASCADE_STEP) + 1
    );

    ordered.forEach((w, idx) => {
        if (w.classList.contains("maximized")) {
            w._clearMaximizedState?.();
        }
        const canResize = !w._controlState || w._controlState.resize !== false;
        const step = idx % maxSteps;
        const colShift = (Math.floor(idx / maxSteps) % 4) * CASCADE_STEP;
        const left = Math.round(Math.min(maxLeft, work.left + colShift + step * CASCADE_STEP));
        const top = Math.round(Math.min(maxTop, work.top + step * CASCADE_STEP));

        w.style.left = `${left}px`;
        w.style.top = `${top}px`;
        if (canResize) {
            w.style.width = `${targetW}px`;
            w.style.height = `${targetH}px`;
        }
        bringToFront(w, { skipFocus: idx < ordered.length - 1 });
    });

    refreshTopWindow(ordered[ordered.length - 1]);
    return true;
}

export function tileWindowsHorizontal() {
    const visible = getVisibleNormalWindows();
    if (visible.length === 0) return false;

    const ordered = [...visible].sort(
        (a, b) => (parseInt(b.style.zIndex, 10) || 0) - (parseInt(a.style.zIndex, 10) || 0)
    );
    const work = getWorkArea();
    const eachH = Math.max(110, Math.floor(work.height / ordered.length));

    ordered.forEach((w, idx) => {
        if (w.classList.contains("maximized")) {
            w._clearMaximizedState?.();
        }
        const canResize = !w._controlState || w._controlState.resize !== false;
        const top = work.top + idx * eachH;
        const height = idx === ordered.length - 1
            ? Math.max(110, work.bottom - top)
            : eachH;

        w.style.left = `${work.left}px`;
        w.style.top = `${top}px`;
        if (canResize) {
            w.style.width = `${work.width}px`;
            w.style.height = `${height}px`;
        }
    });

    refreshTopWindow(ordered[0]);
    return true;
}

export function tileWindowsVertical() {
    const visible = getVisibleNormalWindows();
    if (visible.length === 0) return false;

    const ordered = [...visible].sort(
        (a, b) => (parseInt(b.style.zIndex, 10) || 0) - (parseInt(a.style.zIndex, 10) || 0)
    );
    const work = getWorkArea();
    const eachW = Math.max(200, Math.floor(work.width / ordered.length));

    ordered.forEach((w, idx) => {
        if (w.classList.contains("maximized")) {
            w._clearMaximizedState?.();
        }
        const canResize = !w._controlState || w._controlState.resize !== false;
        const left = work.left + idx * eachW;
        const width = idx === ordered.length - 1
            ? Math.max(200, work.right - left)
            : eachW;

        w.style.left = `${left}px`;
        w.style.top = `${work.top}px`;
        if (canResize) {
            w.style.width = `${width}px`;
            w.style.height = `${work.height}px`;
        }
    });

    refreshTopWindow(ordered[0]);
    return true;
}

export function minimizeAllWindows() {
    const targets = getVisibleNormalWindows()
        .filter(w => (!w._controlState || w._controlState.minimize !== false) && !w._animating)
        .sort((a, b) => (parseInt(a.style.zIndex, 10) || 0) - (parseInt(b.style.zIndex, 10) || 0));

    if (targets.length === 0) return false;

    playSystemEventSound("minimize");
    lastMinimizedAllWindows = targets;

    targets.forEach(w => {
        if (typeof w._ensureTaskbarButton === "function" && !w._taskbarBtn) {
            w._ensureTaskbarButton(true);
        }
        w.style.visibility = "hidden";
        w.dataset.minimized = "true";
        if (w._modalOverlay) {
            w._modalOverlay.style.display = "none";
        }
    });

    resetAllTitleBars();
    scheduleRefreshTopWindow();
    return true;
}

export function restoreMinimizedAllWindows() {
    const targets = lastMinimizedAllWindows.filter(
        w => w && w.isConnected && w.dataset.minimized === "true" && !w._animating
    );
    lastMinimizedAllWindows = [];
    if (targets.length === 0) return false;

    playSystemEventSound("restore");
    targets.forEach((w, idx) => {
        w.style.visibility = "visible";
        if (!w.classList.contains("frameless-window")) {
            w.style.pointerEvents = "auto";
        }
        w.dataset.minimized = "false";
        if (w._modalOverlay) {
            w._modalOverlay.style.display = "";
        }
        bringToFront(w, { skipFocus: idx < targets.length - 1 });
    });

    refreshTopWindow(targets[targets.length - 1]);
    return true;
}

export function toggleShowDesktop() {
    if (getArrangeableWindowCount() > 0) {
        return minimizeAllWindows();
    }
    return restoreMinimizedAllWindows();
}

export function removeAllTaskbarButtons() {
    taskbarButtons.forEach(btn => btn.remove());
    taskbarButtons.length = 0;
}

export function focusWindowById(id) {
    if (typeof id !== "string" && typeof id !== "number") return false;
    const list = getWindows(true);
    const win = list.find(w => w.id === String(id)); // ★ IDで正しく検索（MDI子含む）
    if (!win || !win.el) return false;
    if (win.isMDIChild && typeof win.el._mdiFocus === "function") {
        win.el._mdiFocus();
        return true;
    }
    win.el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    return true;
}

export async function minimizeWindowById(id) {
    const list = getWindows(true);
    const win = list.find(w => w.id === String(id)); // ★ IDで正しく検索（MDI子含む）
    if (!win) return false;

    const w = win.el;
    if (w._controlState && !w._controlState.minimize) return false;

    // ★ MDI子ウィンドウの場合はWin95式アイコンバー化を実行
    if (win.isMDIChild && typeof w._mdiMinimize === "function") {
        w._mdiMinimize();
        return true;
    }

    // ★ 修正1: すでに最小化中、またはアニメーション中であれば処理を中断
    if (w.dataset.minimized === "true" || w._animating) return true;
    w._animating = true; // ★ フラグを立てる

    playSystemEventSound('minimize');
    const taskbarBtn = w._ensureTaskbarButton ? w._ensureTaskbarButton(true) : w._taskbarBtn;

    if (!taskbarBtn) {
        // タスクバーがない場合は即時非表示
        w.style.visibility = "hidden";
        w.dataset.minimized = "true";
        w._animating = false; // ★ 忘れずにフラグを戻す
        scheduleRefreshTopWindow();
        return true;
    }

    const titleBar = w.querySelector(":scope > .title-bar");
    const titleText = titleBar?.querySelector(".title-text");
    if (!titleText) {
        w._animating = false; // ★ 途中で抜ける場合もフラグを戻す
        return false;
    }

    const rect = taskbarBtn.getBoundingClientRect();
    const clone = createTitleClone(w, titleBar, titleText);

    // 元ウィンドウはアニメ中非表示
    w.style.pointerEvents = "none";
    w.style.visibility = "hidden";

    animateTitleClone(clone, { left: rect.left, top: rect.top, width: rect.width }, undefined, () => {
        clone.remove();
        w.dataset.minimized = "true";
        if (w._modalOverlay) {
            w._modalOverlay.style.display = "none";
        }
        if (!w.classList.contains("frameless-window")) {
            w.style.pointerEvents = "auto";
        }
        w._animating = false; // ★ アニメーション終了後にフラグを解除
        scheduleRefreshTopWindow();
    });

    return true;
}

export function maximizeWindowById(id) {
    const list = getWindows(true);
    const win = list.find(w => w.id === String(id)); // ★ IDで正しく検索（MDI子含む）
    if (!win) return false;
    if (win.el._controlState && !win.el._controlState.maximize) return false;

    if (win.isMDIChild && typeof win.el._mdiToggleMaximize === "function") {
        win.el._mdiToggleMaximize();
        return true;
    }

    const btn = win.el.querySelector(":scope > .title-bar .max-btn");
    if (btn) btn.click();
    return true;
}

export function closeWindowById(id, force = false) {
    // ★ ID一致で確実に特定する（MDI子ウィンドウも含む）
    const target = document.querySelector(`.window[data-window-id="${id}"], .mdi-child-window[data-window-id="${id}"]`);
    if (!target) throw new Error(`Invalid window id: ${id}`);

    if (!force && target._controlState && !target._controlState.close) return false;

    if (typeof target._closeDialog === "function") {
        target._closeDialog();
        return true;
    } else if (typeof target._destroy === "function") {
        return target._destroy(force);
    } else {
        target.remove();
        return true;
    }
}

export function installWindowContextMenu(w) {
    if (w._modal || w.dataset.disableContextMenu === "true") return;
    const titleBar = w.querySelector(".title-bar");
    const taskbarBtn = w._taskbarBtn;

    const minBtn = w.querySelector(".min-btn");
    const maxBtn = w.querySelector(".max-btn");
    const closeBtn = w.querySelector(".close-btn");

    // タイトルバー右クリック（二重登録防止）
    if (titleBar && !titleBar._winCtxInstalled) {
        titleBar._winCtxInstalled = true;
        attachContextMenu(titleBar, () => {
            // ★ メニューが開かれるたびに最新の状態を再評価する
            const minDisabled = minBtn && minBtn.classList.contains("pointer_none");
            const maxDisabled = maxBtn && maxBtn.classList.contains("pointer_none");
            const closeDisabled = closeBtn && closeBtn.classList.contains("pointer_none");

            return [
                {
                    label: "最小化",
                    action: () => { if (!minDisabled) minBtn?.click(); },
                    disabled: minDisabled
                },
                {
                    label: "最大化 / 元のサイズに戻す",
                    action: () => { if (!maxDisabled) maxBtn?.click(); },
                    disabled: maxDisabled || w.dataset.minimized === "true"
                },
                {
                    label: "閉じる",
                    action: () => { if (!closeDisabled) closeBtn?.click(); },
                    disabled: closeDisabled
                }
            ];
        });
    }

    // タスクバー右クリック（二重登録防止）
    if (taskbarBtn && !taskbarBtn._winCtxInstalled) {
        taskbarBtn._winCtxInstalled = true;
        taskbarBtn.addEventListener("contextmenu", (e) => {
            e.stopPropagation();
        });
        attachContextMenu(taskbarBtn, () => {
            // ★ メニューが開かれるたびに最新の状態を再評価する
            const minDisabled = minBtn && minBtn.classList.contains("pointer_none");
            const maxDisabled = maxBtn && maxBtn.classList.contains("pointer_none");
            const closeDisabled = closeBtn && closeBtn.classList.contains("pointer_none");

            const minimized = w.dataset.minimized === "true";

            if (!minimized) {
                bringToFront(w);
                scheduleRefreshTopWindow();
            }

            return [
                {
                    label: "元の位置に戻す",
                    action: () => { if (!minDisabled && minimized) taskbarBtn.click(); },
                    disabled: minDisabled || !minimized
                },
                {
                    label: "最小化",
                    action: () => { if (!minDisabled && !minimized) minBtn?.click(); },
                    disabled: minDisabled || minimized
                },
                {
                    label: "最大化 / 元のサイズに戻す",
                    action: () => { if (!maxDisabled) maxBtn?.click(); },
                    disabled: maxDisabled || minimized
                },
                {
                    label: "閉じる",
                    action: () => { if (!closeDisabled) closeBtn?.click(); },
                    disabled: closeDisabled
                }
            ];
        });
    }
}

export function setWindowAnimationEnabled(v) {
    ENABLE_WINDOW_ANIMATION = v;
}

export function setWindowPreviewEnabled(v) {
    ENABLE_WINDOW_PREVIEW = v;
}

if (typeof window !== "undefined") {
    window.setWindowPreviewEnabled = setWindowPreviewEnabled;
    window.setWindowAnimationEnabled = setWindowAnimationEnabled; // 必要であればアニメーション設定も同様に
}

export function detachWindowResources(win) {
    if (!win) return;

    removeWindowMru(win);
    if (lastFocusedWindow === win) {
        lastFocusedWindow = null;
    }

    if (win._abortController) {
        try { win._abortController.abort(); } catch (_) { }
        win._abortController = null;
    }

    if (win._modalOverlay) {
        if (win._modalOverlay.isConnected) win._modalOverlay.remove();
        win._modalOverlay = null;
    }

    const tbBtn = win._taskbarBtn || taskbarButtons.find(b => b._window === win);
    if (tbBtn) {
        tbBtn._window = null;
        if (tbBtn.isConnected) tbBtn.remove();
        const idx = taskbarButtons.indexOf(tbBtn);
        if (idx !== -1) taskbarButtons.splice(idx, 1);
    }
    win._taskbarBtn = null;
    requestAnimationFrame(updateAllTaskbarButtonModes);

    // 強制終了(killProcess)経由でもモーダル・検索窓・カラーピッカー等へ確実に破棄を通知する
    if (!win._destroyEventEmitted) {
        win._destroyEventEmitted = true;
        emit("windowDestroyed", { windowId: win.dataset?.windowId, title: win.dataset?.title, element: win });
    }

    scheduleRefreshTopWindow();
}

export function destroyWindow(win, force = false) {
    if (!win) return false;

    if (typeof win._closeDialog === "function") {
        win._closeDialog();
        return true;
    }

    // createWindow で定義された共通破棄処理（リスナー解除・タスクバーボタン削除・プロセス終了）を実行
    if (typeof win._destroy === "function") {
        return win._destroy(force);
    }

    if (win.dataset && win.dataset.processKey) {
        killProcess(win.dataset.processKey);
        return;
    }

    if (win.isConnected) {
        win.remove();
    }
}

/* =========================
   Window Controls Toggle API
========================= */
function resolveTargetWindowElement(target) {
    if (!target) return null;
    if (target instanceof HTMLElement) {
        if (target.classList.contains("mdi-child-window")) return target;
        if (target._mdiChild instanceof HTMLElement) return target._mdiChild;
        const nearestMdiChild = target.closest(".mdi-child-window");
        if (nearestMdiChild) return nearestMdiChild;
        return target.classList.contains("window") ? target : target.closest(".window");
    }
    if (typeof target === "string" || typeof target === "number") {
        const idStr = String(target);
        return document.querySelector(`.window[data-window-id="${idStr}"], .mdi-child-window[data-window-id="${idStr}"]`)
            || document.querySelector(`.window[data-window-id="win_${idStr}"]`)
            || document.querySelector(`.mdi-child-window[data-window-id="mdi_${idStr}"]`);
    }
    return null;
}

/**
 * 任意のウィンドウ（アラート等のモーダル含む）の操作有効/無効を切り替える
 * @param {HTMLElement|string} target - .window要素 / .content要素 / windowId
 * @param {Object} controls - { resize, maximize, minimize, close, all }
 */
export function setWindowControls(target, controls = {}) {
    const win = resolveTargetWindowElement(target);
    if (!win || typeof win._setControls !== "function") return null;
    return win._setControls(controls);
}

/**
 * 現在の操作有効/無効状態を取得する
 */
export function getWindowControls(target) {
    const win = resolveTargetWindowElement(target);
    if (!win || typeof win._getControls !== "function") return null;
    return win._getControls();
}

/**
 * 指定した1項目（"resize" | "maximize" | "minimize" | "close"）の有効/無効を反転する
 */
export function toggleWindowControl(target, controlName, forceState = undefined) {
    const current = getWindowControls(target);
    if (!current || !(controlName in current)) return null;
    const nextValue = forceState !== undefined ? Boolean(forceState) : !current[controlName];
    return setWindowControls(target, { [controlName]: nextValue });
}

/**
 * モーダル表示中の背景クリック有効/無効を切り替える
 * @param {HTMLElement|string} target - .window要素 / .content要素 / windowId
 * @param {boolean} clickable - true で背景クリック許可、false でブロック
 */
export function setModalBackgroundClickable(target, clickable) {
    const win = resolveTargetWindowElement(target);
    if (!win || typeof win._setBackgroundClickable !== "function") return null;
    return win._setBackgroundClickable(clickable);
}

/**
 * モーダル表示中の背景クリック有効/無効を反転する
 */
export function toggleModalBackgroundClickable(target, forceState = undefined) {
    const win = resolveTargetWindowElement(target);
    if (!win || typeof win._setBackgroundClickable !== "function") return null;
    const nextValue = forceState !== undefined ? Boolean(forceState) : !win._allowBackgroundClick;
    return win._setBackgroundClickable(nextValue);
}

/* ==================================================
   Windows 95 MDI (Multiple Document Interface) Engine
================================================== */

function resolveMDIParentWindow(target) {
    if (!target) return null;
    if (target instanceof HTMLElement) {
        if (target.classList.contains("window")) return target;
        if (target._mdiParent instanceof HTMLElement) return target._mdiParent;
        return target.closest(".window");
    }
    if (typeof target === "string" || typeof target === "number") {
        const idStr = String(target);
        return document.querySelector(`.window[data-window-id="${idStr}"]`)
            || document.querySelector(`.window[data-window-id="win_${idStr}"]`);
    }
    return null;
}

/**
 * 既存の親ウィンドウを Windows 95 準拠の MDI フレームウィンドウ化する
 * @param {HTMLElement|string} parentTarget - 親の .window / .content / windowId
 * @param {Object} options - { clientContainer, backgroundColor, disableClientContextMenu, disableShortcuts }
 */
export function enableMDI(parentTarget, options = {}) {
    const parentWin = resolveMDIParentWindow(parentTarget);
    if (!parentWin) {
        throw new Error("enableMDI: 有効な親ウィンドウが見つかりません。");
    }
    if (parentWin._mdiController) {
        return parentWin._mdiController;
    }

    const parentContent = parentWin.querySelector(":scope > .content");
    if (!parentContent) {
        throw new Error("enableMDI: 親ウィンドウに .content が存在しません。");
    }

    const parentAbortSignal = parentWin._abortController?.signal;
    parentWin.classList.add("mdi-frame");
    parentContent.classList.add("mdi-host-content");

    // 1. MDIクライアント領域の構築
    let clientEl = options.clientContainer instanceof HTMLElement
        ? options.clientContainer
        : parentContent.querySelector(":scope > .mdi-client");

    if (!clientEl) {
        clientEl = document.createElement("div");
        clientEl.className = "mdi-client";
        parentContent.appendChild(clientEl);
    } else {
        clientEl.classList.add("mdi-client");
    }
    if (options.backgroundColor) {
        clientEl.style.background = options.backgroundColor;
    }

    // 2. 子ウィンドウ最大化時にリボン右上へ表示する結合コントロール（最小化・元に戻す・閉じる）と左端アイコン
    const parentRibbon = parentWin.querySelector(":scope > .window-ribbon");
    let mergedBar = null;
    let controlsHost = parentRibbon;

    if (!controlsHost) {
        mergedBar = document.createElement("div");
        mergedBar.className = "mdi-merged-bar";
        const parentTitleBar = parentWin.querySelector(":scope > .title-bar");
        if (parentTitleBar && parentTitleBar.nextSibling) {
            parentWin.insertBefore(mergedBar, parentTitleBar.nextSibling);
        } else {
            parentWin.insertBefore(mergedBar, parentContent);
        }
        controlsHost = mergedBar;
    }

    const mergedIcon = document.createElement("span");
    mergedIcon.className = "mdi-merged-icon";
    mergedIcon.title = "子ウィンドウ メニュー";
    controlsHost.insertBefore(mergedIcon, controlsHost.firstChild);

    const mergedControls = document.createElement("div");
    mergedControls.className = "mdi-merged-controls";
    mergedControls.innerHTML = `
        <button class="min-btn mdi-merged-min" data-tooltip="子ウィンドウを最小化"></button>
        <button class="mdi-merged-restore" data-tooltip="子ウィンドウを元のサイズに戻す"></button>
        <button class="close-btn mdi-merged-close" data-tooltip="子ウィンドウを閉じる"></button>
    `;
    controlsHost.appendChild(mergedControls);

    const mergedMinBtn = mergedControls.querySelector(".mdi-merged-min");
    const mergedRestoreBtn = mergedControls.querySelector(".mdi-merged-restore");
    const mergedCloseBtn = mergedControls.querySelector(".mdi-merged-close");

    // 3. MDI内部状態
    const children = [];
    let activeChild = null;
    let isMaximizedMode = false;
    let childZCounter = 0;
    let childCascadeCount = 0;
    const CHILD_CASCADE_STEP = 24;
    const MIN_ICON_W = 164;
    const MIN_ICON_H = 26;
    const MIN_ICON_GAP = 4;

    const getActiveBg = () => (themeColor2
        ? `linear-gradient(90deg, ${themeColor || DEFAULT_COLOR}, ${themeColor2})`
        : (themeColor || DEFAULT_COLOR));

    const getInactiveBg = () => (inactiveThemeColor2
        ? `linear-gradient(90deg, ${inactiveThemeColor || DEFAULT_COLOR}, ${inactiveThemeColor2})`
        : (inactiveThemeColor || DEFAULT_COLOR));

    const getMaximizedChild = () => {
        if (!isMaximizedMode) return null;
        if (activeChild && activeChild.isConnected && activeChild.classList.contains("mdi-maximized")) {
            return activeChild;
        }
        return children.find(c => c.isConnected && c.classList.contains("mdi-maximized")) || null;
    };

    const syncMergedControlsState = () => {
        const maxChild = getMaximizedChild();
        const showMerged = Boolean(maxChild);

        clientEl.classList.toggle("mdi-has-maximized", showMerged);
        mergedControls.classList.toggle("active", showMerged);
        mergedIcon.classList.toggle("active", showMerged);
        if (mergedBar) {
            mergedBar.classList.toggle("active", showMerged);
        }

        if (maxChild) {
            applyIconToElement(mergedIcon, maxChild._currentIcon || "📄");
            const cs = maxChild._controlState || { minimize: true, maximize: true, close: true };
            mergedMinBtn.classList.toggle("pointer_none", !cs.minimize);
            mergedRestoreBtn.classList.toggle("pointer_none", !cs.maximize);
            mergedCloseBtn.classList.toggle("pointer_none", !cs.close);
        }
    };

    const syncParentTitle = () => {
        if (!parentWin.isConnected) return;
        const baseTitle = parentWin.dataset.baseTitle || parentWin.dataset.title || "";
        const maxChild = getMaximizedChild();
        const nextTitle = maxChild
            ? `${baseTitle} - [${maxChild.dataset.title || ""}]`
            : baseTitle;

        parentWin.dataset.title = nextTitle;
        const parentTitleEl = parentWin.querySelector(":scope > .title-bar .title-text");
        if (parentTitleEl) {
            parentTitleEl.textContent = nextTitle;
        }

        const btn = taskbarButtons.find(b => b._window === parentWin) || parentWin._taskbarBtn;
        if (btn) {
            btn.dataset.tooltip = nextTitle;
            btn.dataset.title = nextTitle;
            const textEl = btn.querySelector(".taskbar-text");
            if (textEl) textEl.textContent = nextTitle;
        }
        syncMergedControlsState();
    };

    const syncTitleBarStates = (isParentActive) => {
        const activeBg = getActiveBg();
        const inactiveBg = getInactiveBg();

        children.forEach(child => {
            if (!child.isConnected) return;
            const tb = child.querySelector(":scope > .title-bar");
            const isChildTop = Boolean(isParentActive && activeChild === child);
            if (tb) {
                tb.style.background = isChildTop ? activeBg : inactiveBg;
            }
            child.classList.toggle("inactive-window", !isChildTop);
        });
    };

    const normalizeChildZIndices = () => {
        const sorted = children
            .filter(c => c.isConnected)
            .sort((a, b) => (parseInt(a.style.zIndex, 10) || 0) - (parseInt(b.style.zIndex, 10) || 0));
        sorted.forEach((c, idx) => {
            c.style.zIndex = String(idx + 1);
        });
        childZCounter = sorted.length;
    };

    const bringChildToFront = (child, { activateParent = true, respectMaximizedMode = true } = {}) => {
        if (!child || !child.isConnected) return;

        if (childZCounter >= 1000) {
            normalizeChildZIndices();
        }
        child.style.zIndex = String(++childZCounter);

        const prevActive = activeChild;
        activeChild = child;

        // ★ Win95 MDI仕様：最大化モード中に別の非最小化子ウィンドウをアクティブ化した場合、新しい子へ最大化を引き継ぐ
        if (respectMaximizedMode && isMaximizedMode && child.dataset.minimized !== "true") {
            children.forEach(c => {
                if (c !== child && c.classList.contains("mdi-maximized")) {
                    c.classList.remove("mdi-maximized");
                    if (c.dataset.prevLeft) c.style.left = c.dataset.prevLeft;
                    if (c.dataset.prevTop) c.style.top = c.dataset.prevTop;
                    if (c.dataset.prevWidth) c.style.width = c.dataset.prevWidth;
                    if (c.dataset.prevHeight) c.style.height = c.dataset.prevHeight;
                }
            });
            if (!child.classList.contains("mdi-maximized")) {
                if (!child.dataset.prevLeft) child.dataset.prevLeft = child.style.left || "0px";
                if (!child.dataset.prevTop) child.dataset.prevTop = child.style.top || "0px";
                if (!child.dataset.prevWidth) child.dataset.prevWidth = child.style.width || "400px";
                if (!child.dataset.prevHeight) child.dataset.prevHeight = child.style.height || "260px";
                child.classList.add("mdi-maximized");
            }
        }

        syncParentTitle();

        if (activateParent) {
            bringToFront(parentWin);
        } else {
            const isParentActive = !parentWin.classList.contains("inactive-window");
            syncTitleBarStates(isParentActive);
        }

        if (prevActive !== child) {
            emit("mdiChildActivated", {
                parentId: parentWin.dataset.windowId,
                windowId: child.dataset.windowId,
                title: child.dataset.title,
                element: child
            });
        }
    };

    // 最小化アイコンバーの空きスロット座標（左下から右へ、折り返して上へ）を算出
    const findMinimizedSlotPosition = (excludeChild = null) => {
        const clientW = Math.max(MIN_ICON_W + 8, clientEl.clientWidth);
        const clientH = Math.max(MIN_ICON_H + 8, clientEl.clientHeight);
        const colsPerRow = Math.max(1, Math.floor((clientW - MIN_ICON_GAP) / (MIN_ICON_W + MIN_ICON_GAP)));

        const occupied = children
            .filter(c => c !== excludeChild && c.isConnected && c.dataset.minimized === "true")
            .map(c => ({
                left: parseFloat(c.style.left) || 0,
                top: parseFloat(c.style.top) || 0
            }));

        for (let slot = 0; slot < 200; slot++) {
            const row = Math.floor(slot / colsPerRow);
            const col = slot % colsPerRow;
            const candLeft = MIN_ICON_GAP + col * (MIN_ICON_W + MIN_ICON_GAP);
            const candTop = Math.max(MIN_ICON_GAP, clientH - (row + 1) * (MIN_ICON_H + MIN_ICON_GAP));

            const collides = occupied.some(pos =>
                Math.abs(pos.left - candLeft) < (MIN_ICON_W - 12) &&
                Math.abs(pos.top - candTop) < (MIN_ICON_H - 6)
            );
            if (!collides) {
                return { left: candLeft, top: candTop };
            }
        }
        return { left: MIN_ICON_GAP, top: Math.max(MIN_ICON_GAP, clientH - MIN_ICON_H - MIN_ICON_GAP) };
    };

    // リボン位置（最大化アニメーションの到達点・復元時の開始点）を算出
    const getMaximizeAnchorRect = () => {
        if (parentRibbon && parentRibbon.isConnected) {
            const r = parentRibbon.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) {
                return { left: r.left, top: r.top, width: Math.max(120, r.width), height: r.height };
            }
        }
        if (mergedBar && mergedBar.isConnected) {
            const r = mergedBar.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) {
                return { left: r.left, top: r.top, width: Math.max(120, r.width), height: r.height };
            }
        }
        const parentTitleBar = parentWin.querySelector(":scope > .title-bar");
        if (parentTitleBar && parentTitleBar.isConnected) {
            const tbRect = parentTitleBar.getBoundingClientRect();
            return {
                left: tbRect.left,
                top: tbRect.bottom,
                width: Math.max(120, tbRect.width),
                height: tbRect.height
            };
        }
        const clientRect = clientEl.getBoundingClientRect();
        return {
            left: clientRect.left,
            top: clientRect.top,
            width: Math.max(120, clientRect.width),
            height: 22
        };
    };

    // ★ stopPropagation を行わず ui.js（document.body の mousedown）へ伝播させて .pressed 効果・ツールチップ消去を有効化
    mergedControls.addEventListener("mousedown", () => {
        bringToFront(parentWin);
    }, { signal: parentAbortSignal });

    mergedIcon.addEventListener("mousedown", () => {
        bringToFront(parentWin);
    }, { signal: parentAbortSignal });

    // 結合3連ボタンのイベント
    mergedMinBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const maxChild = getMaximizedChild();
        if (maxChild && typeof maxChild._mdiMinimize === "function") {
            maxChild._mdiMinimize();
        }
    }, { signal: parentAbortSignal });

    mergedRestoreBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const maxChild = getMaximizedChild();
        if (maxChild && typeof maxChild._mdiRestoreFromMaximize === "function") {
            maxChild._mdiRestoreFromMaximize();
        }
    }, { signal: parentAbortSignal });

    mergedCloseBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const maxChild = getMaximizedChild();
        if (maxChild && typeof maxChild._destroy === "function") {
            maxChild._destroy();
        }
    }, { signal: parentAbortSignal });

    // 最大化時の子アイコン（システムメニュー相当）のダブルクリックで閉じる / 右クリックでメニュー
    mergedIcon.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        const maxChild = getMaximizedChild();
        if (maxChild && typeof maxChild._destroy === "function") {
            maxChild._destroy();
        }
    }, { signal: parentAbortSignal });

    attachContextMenu(mergedIcon, () => {
        const maxChild = getMaximizedChild();
        if (!maxChild) return [];
        const cs = maxChild._controlState || { minimize: true, maximize: true, close: true };
        return [
            {
                label: "元のサイズに戻す",
                action: () => maxChild._mdiRestoreFromMaximize?.(),
                disabled: !cs.maximize
            },
            {
                label: "最小化",
                action: () => maxChild._mdiMinimize?.(),
                disabled: !cs.minimize
            },
            {
                label: "閉じる (Ctrl+F4)",
                action: () => maxChild._destroy?.(),
                disabled: !cs.close
            }
        ];
    });

    // 整列機能群
    const exitMaximizedModeForArrange = () => {
        if (!isMaximizedMode) return;
        isMaximizedMode = false;
        children.forEach(c => {
            if (c.classList.contains("mdi-maximized")) {
                c.classList.remove("mdi-maximized");
            }
        });
        syncParentTitle();
    };

    const getRestorableChildren = () =>
        children.filter(c => c.isConnected && c.dataset.minimized !== "true");

    const getMinimizedChildren = () =>
        children.filter(c => c.isConnected && c.dataset.minimized === "true");

    const arrangeIcons = () => {
        const mins = getMinimizedChildren();
        if (mins.length === 0) return;

        const clientW = Math.max(MIN_ICON_W + 8, clientEl.clientWidth);
        const clientH = Math.max(MIN_ICON_H + 8, clientEl.clientHeight);
        const colsPerRow = Math.max(1, Math.floor((clientW - MIN_ICON_GAP) / (MIN_ICON_W + MIN_ICON_GAP)));

        mins.forEach((child, idx) => {
            const row = Math.floor(idx / colsPerRow);
            const col = idx % colsPerRow;
            const left = MIN_ICON_GAP + col * (MIN_ICON_W + MIN_ICON_GAP);
            const top = Math.max(MIN_ICON_GAP, clientH - (row + 1) * (MIN_ICON_H + MIN_ICON_GAP));
            child.style.left = `${left}px`;
            child.style.top = `${top}px`;
            child.dataset.userMovedIcon = "false";
        });
    };

    const cascade = () => {
        exitMaximizedModeForArrange();
        const restorable = getRestorableChildren();
        if (restorable.length === 0) return;

        // Windows標準順：背面から現在のzIndex順に並べ、アクティブ子ウィンドウを必ず一番手前（最後）へ配置
        const ordered = [...restorable].sort((a, b) => {
            if (a === activeChild) return 1;
            if (b === activeChild) return -1;
            return (parseInt(a.style.zIndex, 10) || 0) - (parseInt(b.style.zIndex, 10) || 0);
        });

        const hasMin = getMinimizedChildren().length > 0;
        const availW = Math.max(220, clientEl.clientWidth);
        const availH = Math.max(150, clientEl.clientHeight - (hasMin ? (MIN_ICON_H + MIN_ICON_GAP * 2) : 0));

        const targetW = Math.max(200, Math.round(availW * 0.72));
        const targetH = Math.max(140, Math.round(availH * 0.72));
        const maxLeft = Math.max(0, availW - targetW);
        const maxTop = Math.max(0, availH - targetH);
        const maxSteps = Math.max(1, Math.floor(Math.min(maxLeft, maxTop) / CHILD_CASCADE_STEP) + 1);

        ordered.forEach((child, idx) => {
            const step = idx % maxSteps;
            const colShift = (Math.floor(idx / maxSteps) % 4) * CHILD_CASCADE_STEP;
            const left = Math.min(maxLeft, colShift + step * CHILD_CASCADE_STEP);
            const top = Math.min(maxTop, step * CHILD_CASCADE_STEP);
            child.style.left = `${left}px`;
            child.style.top = `${top}px`;
            child.style.width = `${targetW}px`;
            child.style.height = `${targetH}px`;
            child.dataset.prevLeft = child.style.left;
            child.dataset.prevTop = child.style.top;
            child.dataset.prevWidth = child.style.width;
            child.dataset.prevHeight = child.style.height;
            bringChildToFront(child, { activateParent: false, respectMaximizedMode: false });
        });

        clientEl.scrollLeft = 0;
        clientEl.scrollTop = 0;
        if (hasMin) arrangeIcons();
        bringToFront(parentWin);
    };

    const tileHorizontal = () => {
        exitMaximizedModeForArrange();
        const list = getRestorableChildren();
        if (list.length === 0) return;

        const hasMin = getMinimizedChildren().length > 0;
        const availW = Math.max(160, clientEl.clientWidth);
        const availH = Math.max(100, clientEl.clientHeight - (hasMin ? (MIN_ICON_H + MIN_ICON_GAP * 2) : 0));
        const eachH = Math.max(90, Math.floor(availH / list.length));

        list.forEach((child, idx) => {
            const top = idx * eachH;
            const height = (idx === list.length - 1) ? Math.max(90, availH - top) : eachH;
            child.style.left = "0px";
            child.style.top = `${top}px`;
            child.style.width = `${availW}px`;
            child.style.height = `${height}px`;
            child.dataset.prevLeft = child.style.left;
            child.dataset.prevTop = child.style.top;
            child.dataset.prevWidth = child.style.width;
            child.dataset.prevHeight = child.style.height;
        });

        clientEl.scrollLeft = 0;
        clientEl.scrollTop = 0;
        if (hasMin) arrangeIcons();
        bringToFront(parentWin);
    };

    const tileVertical = () => {
        exitMaximizedModeForArrange();
        const list = getRestorableChildren();
        if (list.length === 0) return;

        const hasMin = getMinimizedChildren().length > 0;
        const availW = Math.max(160, clientEl.clientWidth);
        const availH = Math.max(100, clientEl.clientHeight - (hasMin ? (MIN_ICON_H + MIN_ICON_GAP * 2) : 0));
        const eachW = Math.max(160, Math.floor(availW / list.length));

        list.forEach((child, idx) => {
            const left = idx * eachW;
            const width = (idx === list.length - 1) ? Math.max(160, availW - left) : eachW;
            child.style.left = `${left}px`;
            child.style.top = "0px";
            child.style.width = `${width}px`;
            child.style.height = `${availH}px`;
            child.dataset.prevLeft = child.style.left;
            child.dataset.prevTop = child.style.top;
            child.dataset.prevWidth = child.style.width;
            child.dataset.prevHeight = child.style.height;
        });

        clientEl.scrollLeft = 0;
        clientEl.scrollTop = 0;
        if (hasMin) arrangeIcons();
        bringToFront(parentWin);
    };

    const cycleChild = (delta = 1) => {
        const alive = children.filter(c => c.isConnected);
        if (alive.length <= 1) return activeChild;
        const currentIndex = alive.indexOf(activeChild);
        const nextIndex = (currentIndex === -1)
            ? 0
            : (currentIndex + delta + alive.length) % alive.length;
        const nextChild = alive[nextIndex];
        if (nextChild.dataset.minimized === "true") {
            nextChild._mdiRestoreFromMinimize?.();
        } else {
            bringChildToFront(nextChild, { activateParent: true, respectMaximizedMode: true });
        }
        return nextChild;
    };

    const closeAll = (force = false) => {
        const snapshot = [...children];
        let allClosed = true;
        for (const child of snapshot) {
            if (!child.isConnected) continue;
            const closed = child._destroy ? child._destroy(force) : (child.remove(), true);
            if (!closed) {
                allClosed = false;
            }
        }
        return allClosed;
    };

    // 親クライアント領域の右クリックメニュー
    if (!options.disableClientContextMenu) {
        attachContextMenu(clientEl, (e) => {
            if (e && e.target && e.target.closest(".mdi-child-window")) return null;
            const hasChildren = children.some(c => c.isConnected);
            const hasRestorable = getRestorableChildren().length > 0;
            const hasMinimized = getMinimizedChildren().length > 0;

            return [
                { label: "重ねて表示", action: () => cascade(), disabled: !hasRestorable },
                { label: "上下に並べて表示", action: () => tileHorizontal(), disabled: !hasRestorable },
                { label: "左右に並べて表示", action: () => tileVertical(), disabled: !hasRestorable },
                { label: "アイコンの整列", action: () => arrangeIcons(), disabled: !hasMinimized },
                { label: "すべてのウィンドウを閉じる", action: () => closeAll(false), disabled: !hasChildren }
            ];
        });
    }

    // Win95 MDI 標準ショートカット（Ctrl+F6 / Ctrl+Tab / Ctrl+F4）
    if (!options.disableShortcuts) {
        parentWin.addEventListener("keydown", (e) => {
            if (!e.ctrlKey || e.altKey || e.metaKey) return;
            if (e.key === "F6" || e.key === "Tab") {
                if (children.length > 0) {
                    e.preventDefault();
                    e.stopPropagation();
                    cycleChild(e.shiftKey ? -1 : 1);
                }
            } else if (e.key === "F4") {
                if (activeChild && activeChild.isConnected) {
                    e.preventDefault();
                    e.stopPropagation();
                    activeChild._destroy?.(false);
                }
            }
        }, { signal: parentAbortSignal });
    }

    // 親クライアント領域のサイズ変更時に、手動移動していない最小化アイコンを下端へ自動追随
    if (typeof ResizeObserver === "function") {
        const ro = new ResizeObserver(() => {
            const autoIcons = getMinimizedChildren().filter(c => c.dataset.userMovedIcon !== "true");
            if (autoIcons.length > 0) {
                arrangeIcons();
            }
        });
        ro.observe(clientEl);
        parentAbortSignal?.addEventListener("abort", () => ro.disconnect(), { once: true });
    }

    // =========================================
    // 子ウィンドウ生成関数
    // =========================================
    const createChild = (childTitle, childOptions = {}) => {
        const childAbort = new AbortController();
        const childSignal = childAbort.signal;
        const childId = `mdi_${++windowIdCounter}`;

        const c = document.createElement("div");
        c.className = "mdi-child-window";
        c.dataset.windowId = childId;
        c.dataset.mdiChild = "true";
        c.dataset.mdiParentId = parentWin.dataset.windowId;
        c.dataset.title = childTitle;
        c.dataset.minimized = "false";
        c._mdiParent = parentWin;
        c._abortController = childAbort;

        // 初期サイズ・カスケード位置の計算
        const clientW = Math.max(320, clientEl.clientWidth || 600);
        const clientH = Math.max(200, clientEl.clientHeight || 360);
        const defaultW = Math.min(460, Math.max(240, Math.round(clientW * 0.72)));
        const defaultH = Math.min(300, Math.max(160, Math.round(clientH * 0.72)));

        if (children.filter(item => item.isConnected).length === 0) {
            childCascadeCount = 0;
        }
        const maxCascade = Math.max(24, Math.min(clientW - 180, clientH - 120, 220));
        if (childCascadeCount * CHILD_CASCADE_STEP > maxCascade) {
            childCascadeCount = 0;
        }
        const offset = childCascadeCount++ * CHILD_CASCADE_STEP;

        c.style.left = childOptions.left || `${offset}px`;
        c.style.top = childOptions.top || `${offset}px`;
        c.style.width = childOptions.width || `${defaultW}px`;
        c.style.height = childOptions.height || `${defaultH}px`;

        const initialIcon = "./icons/file_default.png";
        const finalIcon = childOptions.icon || getIcon(childTitle, childOptions.node || { type: "file" });

        c.innerHTML = `
<div class="title-bar" style="display: flex; align-items: center; padding: 0 4px;">
    <span class="window-icon" style="margin-right: 5px; width: 15px; height: 15px; font-size: 13px; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; line-height: 1;"></span>
    <span class="title-text" style="flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;"></span>
    <div class="window-controls" style="display: flex; flex-shrink: 0;">
        <button class="min-btn" data-tooltip="最小化"></button>
        <button class="max-btn" data-tooltip="最大化 / 元のサイズに戻す"></button>
        <button class="close-btn" data-tooltip="閉じる"></button>
    </div>
</div>
<div class="mdi-child-content"></div>
${childOptions.showStatus ? `<div class="window-statusbar resize_icon">Ready</div>` : ""}
`;

        const childTitleBar = c.querySelector(":scope > .title-bar");
        const childIconEl = childTitleBar.querySelector(".window-icon");
        const childTitleTextEl = childTitleBar.querySelector(".title-text");
        const childContent = c.querySelector(":scope > .mdi-child-content");
        const childStatusBar = c.querySelector(":scope > .window-statusbar");
        const minBtn = childTitleBar.querySelector(".min-btn");
        const maxBtn = childTitleBar.querySelector(".max-btn");
        const closeBtn = childTitleBar.querySelector(".close-btn");

        c._currentIcon = finalIcon;
        c._mdiContent = childContent;
        c._statusBar = childStatusBar;
        childContent._mdiChild = c;
        childContent._mdiParent = parentWin;
        childContent._mdiController = controller;

        if (childIconEl) applyIconToElement(childIconEl, finalIcon || initialIcon, "15px");
        if (childTitleTextEl) childTitleTextEl.textContent = childTitle;

        c._applyRealIcon = (newTitle = null, newNode = null) => {
            if (!c.isConnected) return;
            const resolvedIcon = (newTitle || newNode)
                ? getIcon(newTitle || c.dataset.title || childTitle, newNode || childOptions.node || { type: "file" })
                : finalIcon;
            c._currentIcon = resolvedIcon;
            if (childIconEl) applyIconToElement(childIconEl, resolvedIcon, "15px");
            if (getMaximizedChild() === c) {
                applyIconToElement(mergedIcon, resolvedIcon, "15px");
            }
        };

        // 操作有効/無効状態
        const controlState = {
            minimize: childOptions.disableMinimize !== undefined
                ? !childOptions.disableMinimize
                : (childOptions.minimizable !== undefined ? Boolean(childOptions.minimizable) : !childOptions.disableControls),
            maximize: childOptions.disableMaximize !== undefined
                ? !childOptions.disableMaximize
                : (childOptions.maximizable !== undefined ? Boolean(childOptions.maximizable) : !childOptions.disableControls),
            close: childOptions.disableClose !== undefined
                ? !childOptions.disableClose
                : (childOptions.closable !== undefined ? Boolean(childOptions.closable) : true),
            resize: childOptions.disableResize !== undefined
                ? !childOptions.disableResize
                : (childOptions.resizable !== undefined ? Boolean(childOptions.resizable) : true)
        };
        c._controlState = controlState;
        c._resizeHandles = [];

        const applyControlStates = () => {
            if (minBtn) {
                minBtn.classList.toggle("pointer_none", !controlState.minimize);
                minBtn.setAttribute("aria-disabled", String(!controlState.minimize));
            }
            if (maxBtn) {
                maxBtn.classList.toggle("pointer_none", !controlState.maximize);
                maxBtn.setAttribute("aria-disabled", String(!controlState.maximize));
            }
            if (closeBtn) {
                closeBtn.classList.toggle("pointer_none", !controlState.close);
                closeBtn.setAttribute("aria-disabled", String(!controlState.close));
            }
            c._resizeHandles.forEach(h => {
                h.style.display = controlState.resize ? "" : "none";
                h.style.pointerEvents = controlState.resize ? "auto" : "none";
            });
            if (childStatusBar) {
                childStatusBar.classList.toggle("resize_icon", Boolean(controlState.resize));
            }
            if (getMaximizedChild() === c) {
                syncMergedControlsState();
            }
        };

        c._setControls = (next = {}) => {
            if (typeof next.all === "boolean") {
                controlState.minimize = next.all;
                controlState.maximize = next.all;
                controlState.close = next.all;
                controlState.resize = next.all;
            }
            if (next.minimize !== undefined) controlState.minimize = Boolean(next.minimize);
            if (next.maximize !== undefined) controlState.maximize = Boolean(next.maximize);
            if (next.close !== undefined) controlState.close = Boolean(next.close);
            if (next.resize !== undefined) controlState.resize = Boolean(next.resize);
            applyControlStates();
            return { ...controlState };
        };
        c._getControls = () => ({ ...controlState });

        // サイズ保存キー（任意で saveSize: true を指定した子ウィンドウのみDB保存）
        const sizeKey = childOptions.saveSize
            ? (childOptions.sizeKey || `mdi::${parentWin.dataset.baseTitle || "MDI"}::${childTitle}`)
            : null;

        if (sizeKey) {
            const cached = windowSizeCache.get(sizeKey);
            if (cached) {
                if (cached.w) c.style.width = `${Math.max(160, cached.w)}px`;
                if (cached.h) c.style.height = `${Math.max(90, cached.h)}px`;
                if (cached.x !== undefined) c.style.left = `${Math.max(0, cached.x)}px`;
                if (cached.y !== undefined) c.style.top = `${Math.max(0, cached.y)}px`;
            } else {
                loadWindowSize(sizeKey).then(size => {
                    if (!size || !c.isConnected || c.classList.contains("mdi-maximized") || c.dataset.minimized === "true") return;
                    windowSizeCache.set(sizeKey, size);
                    if (size.w) c.style.width = `${Math.max(160, size.w)}px`;
                    if (size.h) c.style.height = `${Math.max(90, size.h)}px`;
                    if (size.x !== undefined) c.style.left = `${Math.max(0, size.x)}px`;
                    if (size.y !== undefined) c.style.top = `${Math.max(0, size.y)}px`;
                }).catch(() => { });
            }
        }

        // クライアント内ローカル座標プレビュー枠生成
        let childPreview = null;
        const createChildPreview = () => {
            if (!ENABLE_WINDOW_PREVIEW) return;
            if (childPreview) childPreview.remove();
            childPreview = document.createElement("div");
            childPreview.className = "mdi-preview-box";
            childPreview.style.left = `${parseFloat(c.style.left) || 0}px`;
            childPreview.style.top = `${parseFloat(c.style.top) || 0}px`;
            childPreview.style.width = `${c.offsetWidth}px`;
            childPreview.style.height = `${c.offsetHeight}px`;
            clientEl.appendChild(childPreview);
        };

        // 状態記憶ヘルパー
        const saveNormalBounds = () => {
            if (c.classList.contains("mdi-maximized") || c.dataset.minimized === "true") return;
            c.dataset.prevLeft = c.style.left || `${c.offsetLeft}px`;
            c.dataset.prevTop = c.style.top || `${c.offsetTop}px`;
            c.dataset.prevWidth = c.style.width || `${c.offsetWidth}px`;
            c.dataset.prevHeight = c.style.height || `${c.offsetHeight}px`;
        };

        const restoreNormalBounds = () => {
            if (c.dataset.prevLeft) c.style.left = c.dataset.prevLeft;
            if (c.dataset.prevTop) c.style.top = c.dataset.prevTop;
            if (c.dataset.prevWidth) c.style.width = c.dataset.prevWidth;
            if (c.dataset.prevHeight) c.style.height = c.dataset.prevHeight;
        };

        // --- 最大化 / 最大化からの復元 ---
        const maximizeChild = (skipAnimation = false) => {
            if (!controlState.maximize) return;
            if (c._animating) return;

            const wasMinimized = c.dataset.minimized === "true";
            if (!wasMinimized) {
                saveNormalBounds();
            }

            const finalizeMaximize = () => {
                c.dataset.minimized = "false";
                c.classList.remove("mdi-minimized");
                if (minBtn) minBtn.dataset.tooltip = "最小化";

                isMaximizedMode = true;
                children.forEach(other => {
                    if (other !== c && other.classList.contains("mdi-maximized")) {
                        other.classList.remove("mdi-maximized");
                        if (other.dataset.prevLeft) other.style.left = other.dataset.prevLeft;
                        if (other.dataset.prevTop) other.style.top = other.dataset.prevTop;
                        if (other.dataset.prevWidth) other.style.width = other.dataset.prevWidth;
                        if (other.dataset.prevHeight) other.style.height = other.dataset.prevHeight;
                    }
                });
                c.classList.add("mdi-maximized");
                clientEl.scrollLeft = 0;
                clientEl.scrollTop = 0;
                bringChildToFront(c, { activateParent: true, respectMaximizedMode: false });
                c._animating = false;
            };

            if (!skipAnimation && !childOptions.silent) {
                playSystemEventSound("maximize");
            }

            if (skipAnimation || !ENABLE_WINDOW_ANIMATION || !childTitleBar || !childTitleTextEl) {
                finalizeMaximize();
                return;
            }

            c._animating = true;
            const anchorRect = getMaximizeAnchorRect();
            const clone = createTitleClone(parentWin, childTitleBar, childTitleTextEl);
            animateTitleClone(
                clone,
                {
                    left: anchorRect.left,
                    top: anchorRect.top,
                    width: anchorRect.width
                },
                undefined,
                () => {
                    clone.remove();
                    finalizeMaximize();
                }
            );
        };

        const restoreFromMaximize = (skipAnimation = false) => {
            if (!c.classList.contains("mdi-maximized")) return;
            if (c._animating) return;

            const finalizeRestore = () => {
                isMaximizedMode = false;
                c.classList.remove("mdi-maximized");
                restoreNormalBounds();
                bringChildToFront(c, { activateParent: true, respectMaximizedMode: false });
                c._animating = false;
            };

            if (!skipAnimation && !childOptions.silent) {
                playSystemEventSound("restore");
            }

            if (skipAnimation || !ENABLE_WINDOW_ANIMATION || !childTitleBar || !childTitleTextEl) {
                finalizeRestore();
                return;
            }

            c._animating = true;
            const anchorRect = getMaximizeAnchorRect();
            const clientRect = clientEl.getBoundingClientRect();
            const targetLeft = clientRect.left + clientEl.clientLeft + (parseFloat(c.dataset.prevLeft) || 0) - clientEl.scrollLeft;
            const targetTop = clientRect.top + clientEl.clientTop + (parseFloat(c.dataset.prevTop) || 0) - clientEl.scrollTop;
            const targetWidth = parseFloat(c.dataset.prevWidth) || 320;

            const clone = createTitleClone(parentWin, parentWin.querySelector(":scope > .title-bar") || childTitleBar, childTitleTextEl);
            const clonedText = clone.querySelector(".title-text");
            if (clonedText) clonedText.textContent = c.dataset.title || "";
            const clonedIcon = clone.querySelector(".window-icon");
            if (clonedIcon) applyIconToElement(clonedIcon, c._currentIcon || "📄");
            Object.assign(clone.style, {
                left: `${anchorRect.left}px`,
                top: `${anchorRect.top}px`,
                width: `${anchorRect.width}px`
            });

            animateTitleClone(
                clone,
                { left: targetLeft, top: targetTop, width: targetWidth },
                undefined,
                () => {
                    clone.remove();
                    finalizeRestore();
                }
            );
        };

        // --- 最小化（Win95アイコンバー化） / 最小化からの復元 ---
        const minimizeChild = (skipAnimation = false) => {
            if (!controlState.minimize) return;
            if (c.dataset.minimized === "true" || c._animating) return;

            const wasMaximized = c.classList.contains("mdi-maximized");
            if (!wasMaximized) {
                saveNormalBounds();
            }

            const slot = findMinimizedSlotPosition(c);

            const finalizeMinimize = () => {
                if (wasMaximized) {
                    c.classList.remove("mdi-maximized");
                }
                c.classList.add("mdi-minimized");
                c.dataset.minimized = "true";
                c.dataset.userMovedIcon = "false";
                c.style.left = `${slot.left}px`;
                c.style.top = `${slot.top}px`;
                if (minBtn) minBtn.dataset.tooltip = "元のサイズに戻す";

                // 他に最大化可能な非最小化子があれば切り替え、なければ最大化モードを解除
                const otherRestorable = getRestorableChildren()
                    .filter(other => other !== c)
                    .sort((a, b) => (parseInt(b.style.zIndex, 10) || 0) - (parseInt(a.style.zIndex, 10) || 0));

                if (otherRestorable.length > 0) {
                    bringChildToFront(otherRestorable[0], {
                        activateParent: false,
                        respectMaximizedMode: wasMaximized
                    });
                } else {
                    isMaximizedMode = false;
                    syncParentTitle();
                    syncTitleBarStates(!parentWin.classList.contains("inactive-window"));
                }
                c._animating = false;
            };

            if (!skipAnimation && !childOptions.silent) {
                playSystemEventSound("minimize");
            }

            if (skipAnimation || !ENABLE_WINDOW_ANIMATION || !childTitleBar || !childTitleTextEl) {
                finalizeMinimize();
                return;
            }

            c._animating = true;
            const anchorRect = getMaximizeAnchorRect();
            const clientRect = clientEl.getBoundingClientRect();
            const targetLeft = clientRect.left + clientEl.clientLeft + slot.left - clientEl.scrollLeft;
            const targetTop = clientRect.top + clientEl.clientTop + slot.top - clientEl.scrollTop;

            const sourceBar = wasMaximized ? (parentWin.querySelector(":scope > .title-bar") || childTitleBar) : childTitleBar;
            const clone = createTitleClone(parentWin, sourceBar, childTitleTextEl);
            if (wasMaximized) {
                const clonedText = clone.querySelector(".title-text");
                if (clonedText) clonedText.textContent = c.dataset.title || "";
                const clonedIcon = clone.querySelector(".window-icon");
                if (clonedIcon) applyIconToElement(clonedIcon, c._currentIcon || "📄");
                Object.assign(clone.style, {
                    left: `${anchorRect.left}px`,
                    top: `${anchorRect.top}px`,
                    width: `${anchorRect.width}px`
                });
            }

            animateTitleClone(
                clone,
                { left: targetLeft, top: targetTop, width: MIN_ICON_W },
                undefined,
                () => {
                    clone.remove();
                    finalizeMinimize();
                }
            );
        };

        const restoreFromMinimize = (skipAnimation = false) => {
            if (c.dataset.minimized !== "true" || c._animating) return;

            if (isMaximizedMode && controlState.maximize) {
                maximizeChild(skipAnimation);
                return;
            }

            const finalizeRestore = () => {
                c.classList.remove("mdi-minimized");
                c.dataset.minimized = "false";
                if (minBtn) minBtn.dataset.tooltip = "最小化";
                restoreNormalBounds();
                bringChildToFront(c, { activateParent: true, respectMaximizedMode: false });
                c._animating = false;
            };

            if (!skipAnimation && !childOptions.silent) {
                playSystemEventSound("restore");
            }

            if (skipAnimation || !ENABLE_WINDOW_ANIMATION || !childTitleBar || !childTitleTextEl) {
                finalizeRestore();
                return;
            }

            c._animating = true;
            const clientRect = clientEl.getBoundingClientRect();
            const targetLeft = clientRect.left + clientEl.clientLeft + (parseFloat(c.dataset.prevLeft) || 0) - clientEl.scrollLeft;
            const targetTop = clientRect.top + clientEl.clientTop + (parseFloat(c.dataset.prevTop) || 0) - clientEl.scrollTop;
            const targetWidth = parseFloat(c.dataset.prevWidth) || 320;

            const clone = createTitleClone(parentWin, childTitleBar, childTitleTextEl);
            animateTitleClone(
                clone,
                { left: targetLeft, top: targetTop, width: targetWidth },
                undefined,
                () => {
                    clone.remove();
                    finalizeRestore();
                }
            );
        };

        const toggleMaximize = () => {
            if (!controlState.maximize) return;
            if (c.classList.contains("mdi-maximized")) {
                restoreFromMaximize(false);
            } else {
                maximizeChild(false);
            }
        };

        // --- 子ウィンドウ破棄 ---
        const destroyChild = (force = false) => {
            if (!force && !controlState.close) return false;
            if (!force && typeof childOptions.onBeforeClose === "function") {
                const allow = childOptions.onBeforeClose(c, childContent);
                if (allow === false) return false;
            }

            const wasMaximized = c.classList.contains("mdi-maximized");
            const wasActive = (activeChild === c);

            childAbort.abort();
            if (childPreview) {
                childPreview.remove();
                childPreview = null;
            }

            if (!childOptions.silent && !force) {
                playSystemEventSound("close");
            }

            const idx = children.indexOf(c);
            if (idx !== -1) children.splice(idx, 1);

            if (c.isConnected) c.remove();

            if (typeof childOptions.onClose === "function") {
                try { childOptions.onClose(childId); } catch (err) { console.error(err); }
            }

            emit("mdiChildDestroyed", {
                parentId: parentWin.dataset.windowId,
                windowId: childId,
                title: c.dataset.title,
                element: c
            });

            if (wasActive || wasMaximized) {
                activeChild = null;
                const remaining = children
                    .filter(item => item.isConnected)
                    .sort((a, b) => (parseInt(b.style.zIndex, 10) || 0) - (parseInt(a.style.zIndex, 10) || 0));

                const nextNonMin = remaining.find(item => item.dataset.minimized !== "true");
                if (nextNonMin) {
                    bringChildToFront(nextNonMin, {
                        activateParent: false,
                        respectMaximizedMode: isMaximizedMode
                    });
                } else if (remaining.length > 0) {
                    isMaximizedMode = false;
                    bringChildToFront(remaining[0], {
                        activateParent: false,
                        respectMaximizedMode: false
                    });
                } else {
                    isMaximizedMode = false;
                    syncParentTitle();
                    syncTitleBarStates(!parentWin.classList.contains("inactive-window"));
                }
            }
            return true;
        };

        // 子要素への操作フック登録
        c._mdiFocus = () => {
            if (c.dataset.minimized === "true") {
                bringChildToFront(c, { activateParent: true, respectMaximizedMode: false });
            } else {
                bringChildToFront(c, { activateParent: true, respectMaximizedMode: true });
            }
        };
        c._mdiMinimize = () => minimizeChild(false);
        c._mdiRestoreFromMinimize = () => restoreFromMinimize(false);
        c._mdiMaximize = () => maximizeChild(false);
        c._mdiRestoreFromMaximize = () => restoreFromMaximize(false);
        c._mdiToggleMaximize = toggleMaximize;
        c._onBeforeClose = typeof childOptions.onBeforeClose === "function" ? childOptions.onBeforeClose : null;
        c._destroy = destroyChild;

        // フォーカスハンドラ
        c.addEventListener("mousedown", () => {
            c._mdiFocus();
        }, { signal: childSignal });

        // タイトルバーボタンのイベント
        minBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            if (c.dataset.minimized === "true") {
                restoreFromMinimize(false);
            } else {
                minimizeChild(false);
            }
        }, { signal: childSignal });

        maxBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            toggleMaximize();
        }, { signal: childSignal });

        closeBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            destroyChild(false);
        }, { signal: childSignal });

        // 子タイトルバー右クリックメニュー
        if (!childOptions.disableContextMenu) {
            attachContextMenu(childTitleBar, () => {
                const isMin = c.dataset.minimized === "true";
                const isMax = c.classList.contains("mdi-maximized");
                return [
                    {
                        label: "元のサイズに戻す",
                        action: () => {
                            if (isMin) restoreFromMinimize(false);
                            else if (isMax) restoreFromMaximize(false);
                        },
                        disabled: (!isMin && !isMax) || (isMax && !controlState.maximize)
                    },
                    {
                        label: "最小化",
                        action: () => minimizeChild(false),
                        disabled: isMin || !controlState.minimize
                    },
                    {
                        label: "最大化",
                        action: () => maximizeChild(false),
                        disabled: isMax || !controlState.maximize
                    },
                    {
                        label: "閉じる (Ctrl+F4)",
                        action: () => destroyChild(false),
                        disabled: !controlState.close
                    }
                ];
            });
        }

        // --- 子ウィンドウのドラッグ移動（スクロール領域＋最小化アイコンバー移動両対応） ---
        let dragging = false;
        let dragStarted = false;
        let didMove = false;
        let downX = 0;
        let downY = 0;
        let startLeft = 0;
        let startTop = 0;
        let lastTap = 0;
        let dragRafId = null;
        let latestClientX = 0;
        let latestClientY = 0;
        const DRAG_THRESHOLD = 3;

        childTitleBar.addEventListener("pointerdown", (e) => {
            if (e.pointerType === "mouse" && e.button !== 0) return;

            const now = Date.now();
            if (now - lastTap < 300) {
                if (e.target.closest(".window-controls")) return;
                e.stopPropagation();
                if (c.dataset.minimized === "true") {
                    restoreFromMinimize(false);
                } else if (controlState.maximize) {
                    toggleMaximize();
                }
                lastTap = 0;
                return;
            }
            lastTap = now;

            if (e.target.closest(".window-controls") || e.target.closest(".resize-handle")) return;
            if (c.classList.contains("mdi-maximized")) return;

            e.stopPropagation();
            c._mdiFocus();

            dragging = true;
            dragStarted = false;
            didMove = false;
            downX = e.clientX;
            downY = e.clientY;
            startLeft = parseFloat(c.style.left) || 0;
            startTop = parseFloat(c.style.top) || 0;

            const dragShield = document.createElement("div");
            Object.assign(dragShield.style, {
                position: "fixed",
                top: 0,
                left: 0,
                width: "100vw",
                height: "100vh",
                zIndex: 9998,
                background: "transparent"
            });
            document.body.appendChild(dragShield);
            document.body.style.userSelect = "none";

            const onPointerMove = (moveEv) => {
                if (!dragging) return;
                latestClientX = moveEv.clientX;
                latestClientY = moveEv.clientY;
                if (dragRafId) return;

                dragRafId = requestAnimationFrame(() => {
                    dragRafId = null;
                    if (!dragging) return;

                    const dx = latestClientX - downX;
                    const dy = latestClientY - downY;

                    if (!dragStarted && (Math.abs(dx) > DRAG_THRESHOLD || Math.abs(dy) > DRAG_THRESHOLD)) {
                        dragStarted = true;
                        createChildPreview();
                    }
                    if (!dragStarted) return;

                    let newLeft = startLeft + dx;
                    let newTop = startTop + dy;

                    // クライアント領域の左・上端より奥へ消えるのを防止
                    if (newLeft < 0) newLeft = 0;
                    if (newTop < 0) newTop = 0;

                    if (childPreview) {
                        childPreview.style.left = `${newLeft}px`;
                        childPreview.style.top = `${newTop}px`;
                    } else {
                        c.style.left = `${newLeft}px`;
                        c.style.top = `${newTop}px`;
                    }
                    didMove = true;
                });
            };

            const endDrag = async () => {
                document.removeEventListener("pointermove", onPointerMove);
                window.removeEventListener("blur", endDrag);

                if (dragRafId) {
                    cancelAnimationFrame(dragRafId);
                    dragRafId = null;
                }
                if (!dragging) return;

                document.body.style.userSelect = "";
                if (childPreview) {
                    if (childPreview.parentElement) {
                        c.style.left = childPreview.style.left;
                        c.style.top = childPreview.style.top;
                    }
                    childPreview.remove();
                    childPreview = null;
                }
                dragShield.remove();
                dragging = false;
                dragStarted = false;

                if (didMove) {
                    if (c.dataset.minimized === "true") {
                        c.dataset.userMovedIcon = "true";
                    } else {
                        saveNormalBounds();
                        if (sizeKey) {
                            const data = {
                                w: c.offsetWidth,
                                h: c.offsetHeight,
                                x: Math.round(parseFloat(c.style.left) || 0),
                                y: Math.round(parseFloat(c.style.top) || 0)
                            };
                            windowSizeCache.set(sizeKey, data);
                            await saveWindowSize(sizeKey, data);
                        }
                    }
                }
                didMove = false;
            };

            document.addEventListener("pointermove", onPointerMove);
            document.addEventListener("pointerup", endDrag, { capture: true, once: true });
            document.addEventListener("pointercancel", endDrag, { capture: true, once: true });
            window.addEventListener("blur", endDrag, { once: true });
        }, { signal: childSignal });

        // --- 子ウィンドウの8方向リサイズ ---
        const minW = childOptions.minWidth || 160;
        const minH = childOptions.minHeight || 90;
        const directions = ["top", "bottom", "left", "right", "topLeft", "topRight", "bottomLeft", "bottomRight"];
        const handles = {};

        directions.forEach(dir => {
            const h = document.createElement("div");
            h.className = "resize-handle " + dir;
            h.style.position = "absolute";
            h.style.background = "transparent";
            c.appendChild(h);
            handles[dir] = h;
        });
        c._resizeHandles = Object.values(handles);

        Object.assign(handles.top.style, { top: "-5px", left: "0", right: "0", height: "9px", cursor: "ns-resize" });
        Object.assign(handles.bottom.style, { bottom: "-5px", left: "0", right: "0", height: "9px", cursor: "ns-resize" });
        Object.assign(handles.left.style, { left: "-5px", top: "0", bottom: "0", width: "9px", cursor: "ew-resize" });
        Object.assign(handles.right.style, { right: "-5px", top: "0", bottom: "0", width: "9px", cursor: "ew-resize" });
        Object.assign(handles.topLeft.style, { left: "-5px", top: "-5px", width: "12px", height: "12px", cursor: "nwse-resize" });
        Object.assign(handles.topRight.style, { right: "-5px", top: "-5px", width: "12px", height: "12px", cursor: "nesw-resize" });
        Object.assign(handles.bottomLeft.style, { left: "-5px", bottom: "-5px", width: "12px", height: "12px", cursor: "nesw-resize" });
        Object.assign(handles.bottomRight.style, { right: "-5px", bottom: "-5px", width: "16px", height: "16px", cursor: "nwse-resize" });

        applyControlStates();

        let resizing = false;
        let currentHandle = null;
        let resizeStartX = 0;
        let resizeStartY = 0;
        let startBox = null;
        let resizeRafId = null;
        let latestResizeX = 0;
        let latestResizeY = 0;

        const startChildResize = (e, handle) => {
            if (!controlState.resize || c.classList.contains("mdi-maximized") || c.dataset.minimized === "true") return;
            if (e.pointerType === "mouse" && e.button !== 0) return;

            e.stopPropagation();
            c._mdiFocus();

            resizing = true;
            currentHandle = handle;
            resizeStartX = e.clientX;
            resizeStartY = e.clientY;
            startBox = {
                left: parseFloat(c.style.left) || 0,
                top: parseFloat(c.style.top) || 0,
                width: c.offsetWidth,
                height: c.offsetHeight
            };

            createChildPreview();
            document.body.style.userSelect = "none";

            const cursors = {
                top: "ns-resize", bottom: "ns-resize",
                left: "ew-resize", right: "ew-resize",
                topLeft: "nwse-resize", bottomRight: "nwse-resize",
                topRight: "nesw-resize", bottomLeft: "nesw-resize"
            };
            const cursorName = cursors[handle] || "default";
            document.body.style.cursor = cursorName;

            const resizeShield = document.createElement("div");
            Object.assign(resizeShield.style, {
                position: "fixed",
                top: 0,
                left: 0,
                width: "100vw",
                height: "100vh",
                zIndex: 9998,
                background: "transparent",
                cursor: cursorName
            });
            document.body.appendChild(resizeShield);

            const onResizeMove = (moveEv) => {
                if (!resizing) return;
                latestResizeX = moveEv.clientX;
                latestResizeY = moveEv.clientY;
                if (resizeRafId) return;

                resizeRafId = requestAnimationFrame(() => {
                    resizeRafId = null;
                    if (!resizing) return;

                    const dx = latestResizeX - resizeStartX;
                    const dy = latestResizeY - resizeStartY;

                    let newLeft = startBox.left;
                    let newTop = startBox.top;
                    let newWidth = startBox.width;
                    let newHeight = startBox.height;

                    switch (currentHandle) {
                        case "topLeft":
                            newWidth = Math.max(minW, startBox.width - dx);
                            newHeight = Math.max(minH, startBox.height - dy);
                            newLeft = startBox.left + (startBox.width - newWidth);
                            newTop = startBox.top + (startBox.height - newHeight);
                            break;
                        case "topRight":
                            newWidth = Math.max(minW, startBox.width + dx);
                            newHeight = Math.max(minH, startBox.height - dy);
                            newTop = startBox.top + (startBox.height - newHeight);
                            break;
                        case "bottomLeft":
                            newWidth = Math.max(minW, startBox.width - dx);
                            newHeight = Math.max(minH, startBox.height + dy);
                            newLeft = startBox.left + (startBox.width - newWidth);
                            break;
                        case "bottomRight":
                            newWidth = Math.max(minW, startBox.width + dx);
                            newHeight = Math.max(minH, startBox.height + dy);
                            break;
                        case "top":
                            newHeight = Math.max(minH, startBox.height - dy);
                            newTop = startBox.top + (startBox.height - newHeight);
                            break;
                        case "bottom":
                            newHeight = Math.max(minH, startBox.height + dy);
                            break;
                        case "left":
                            newWidth = Math.max(minW, startBox.width - dx);
                            newLeft = startBox.left + (startBox.width - newWidth);
                            break;
                        case "right":
                            newWidth = Math.max(minW, startBox.width + dx);
                            break;
                    }

                    // 左端・上端クランプ時にサイズも連動補正
                    if (newLeft < 0) {
                        newWidth = Math.max(minW, newWidth + newLeft);
                        newLeft = 0;
                    }
                    if (newTop < 0) {
                        newHeight = Math.max(minH, newHeight + newTop);
                        newTop = 0;
                    }

                    const target = childPreview || c;
                    target.style.left = `${newLeft}px`;
                    target.style.top = `${newTop}px`;
                    target.style.width = `${newWidth}px`;
                    target.style.height = `${newHeight}px`;
                });
            };

            const endResize = async () => {
                document.removeEventListener("pointermove", onResizeMove);
                document.removeEventListener("pointerup", endResize, { capture: true });
                document.removeEventListener("pointercancel", endResize, { capture: true });
                window.removeEventListener("blur", endResize);

                if (resizeRafId) {
                    cancelAnimationFrame(resizeRafId);
                    resizeRafId = null;
                }
                if (!resizing) return;

                document.body.style.userSelect = "";
                document.body.style.cursor = "";
                if (childPreview) {
                    if (childPreview.parentElement) {
                        c.style.left = childPreview.style.left;
                        c.style.top = childPreview.style.top;
                        c.style.width = childPreview.style.width;
                        c.style.height = childPreview.style.height;
                    }
                    childPreview.remove();
                    childPreview = null;
                }
                resizeShield.remove();
                resizing = false;
                currentHandle = null;

                saveNormalBounds();
                if (!childOptions.silent) {
                    playSystemEventSound("resize");
                }
                if (sizeKey) {
                    const data = {
                        w: c.offsetWidth,
                        h: c.offsetHeight,
                        x: Math.round(parseFloat(c.style.left) || 0),
                        y: Math.round(parseFloat(c.style.top) || 0)
                    };
                    windowSizeCache.set(sizeKey, data);
                    await saveWindowSize(sizeKey, data);
                }
            };

            document.addEventListener("pointermove", onResizeMove);
            document.addEventListener("pointerup", endResize, { capture: true, once: true });
            document.addEventListener("pointercancel", endResize, { capture: true, once: true });
            window.addEventListener("blur", endResize, { once: true });
        };

        directions.forEach(dir => {
            handles[dir].addEventListener("pointerdown", (e) => {
                if (e.pointerType === "mouse" && e.button !== 0) return;
                startChildResize(e, dir);
            }, { signal: childSignal });
        });

        // DOMへ追加して管理配列へ登録
        clientEl.appendChild(c);
        children.push(c);
        saveNormalBounds();

        // 初期状態が最大化指定、または既に最大化モード中なら自動最大化（Win95仕様）
        if ((childOptions.maximized || isMaximizedMode) && controlState.maximize) {
            maximizeChild(true);
        } else if (childOptions.minimized && controlState.minimize) {
            minimizeChild(true);
        } else {
            bringChildToFront(c, { activateParent: true, respectMaximizedMode: false });
        }

        if (!childOptions.silent) {
            playSystemEventSound("open");
        }

        emit("mdiChildCreated", {
            parentId: parentWin.dataset.windowId,
            windowId: childId,
            title: childTitle,
            element: c,
            options: childOptions
        });

        return childContent;
    };

    const controller = {
        parentWindow: parentWin,
        clientElement: clientEl,
        createChild,
        getChildren: () => children.filter(c => c.isConnected).map(c => ({
            id: c.dataset.windowId,
            title: c.dataset.title || "Untitled",
            minimized: c.dataset.minimized === "true",
            maximized: c.classList.contains("mdi-maximized"),
            zIndex: Number(c.style.zIndex || 0),
            el: c,
            content: c._mdiContent
        })),
        getActiveChild: () => (activeChild && activeChild.isConnected ? activeChild : null),
        getMaximizedChild,
        activateChild: (target) => {
            const el = resolveTargetWindowElement(target);
            if (el && children.includes(el)) {
                if (el.dataset.minimized === "true") {
                    el._mdiRestoreFromMinimize?.();
                } else {
                    bringChildToFront(el, { activateParent: true, respectMaximizedMode: true });
                }
                return true;
            }
            return false;
        },
        nextChild: () => cycleChild(1),
        prevChild: () => cycleChild(-1),
        cascade,
        tileHorizontal,
        tileVertical,
        arrangeIcons,
        closeAll,
        syncParentTitle,
        syncTitleBarStates,
        _canParentClose: () => {
            // 子ウィンドウを破棄せず、すべての子のクローズ許可（controlState.close / onBeforeClose）だけを確認
            for (const child of [...children]) {
                if (!child.isConnected) continue;
                if (child._controlState && !child._controlState.close) return false;
                if (typeof child._onBeforeClose === "function") {
                    const allow = child._onBeforeClose(child, child._mdiContent);
                    if (allow === false) return false;
                }
            }
            return true;
        },
        _handleParentClosing: () => {
            // 全子の許可を確認してから一括破棄し、途中キャンセルによる部分破棄を防止
            for (const child of [...children]) {
                if (!child.isConnected) continue;
                if (child._controlState && !child._controlState.close) return false;
                if (typeof child._onBeforeClose === "function") {
                    const allow = child._onBeforeClose(child, child._mdiContent);
                    if (allow === false) return false;
                }
            }
            for (const child of [...children]) {
                if (!child.isConnected) continue;
                if (child._destroy) child._destroy(true);
                else child.remove();
            }
            return true;
        }
    };

    parentWin._mdiController = controller;
    parentContent._mdiController = controller;

    return controller;
}

export function getMDIController(parentTarget) {
    const parentWin = resolveMDIParentWindow(parentTarget);
    return parentWin?._mdiController || null;
}

export function createMDIChild(parentTarget, title, options = {}) {
    const controller = getMDIController(parentTarget) || enableMDI(parentTarget);
    return controller.createChild(title, options);
}

export function getMDIChildren(parentTarget) {
    const controller = getMDIController(parentTarget);
    return controller ? controller.getChildren() : [];
}

export function cascadeMDIChildren(parentTarget) {
    const controller = getMDIController(parentTarget);
    if (!controller) return false;
    controller.cascade();
    return true;
}

export function tileMDIChildrenHorizontal(parentTarget) {
    const controller = getMDIController(parentTarget);
    if (!controller) return false;
    controller.tileHorizontal();
    return true;
}

export function tileMDIChildrenVertical(parentTarget) {
    const controller = getMDIController(parentTarget);
    if (!controller) return false;
    controller.tileVertical();
    return true;
}

export function arrangeMDIIcons(parentTarget) {
    const controller = getMDIController(parentTarget);
    if (!controller) return false;
    controller.arrangeIcons();
    return true;
}

/* =========================
   Event & Extension System
========================= */
const eventListeners = new Map();
const customExtensions = {};

export function on(event, callback) {
    if (!eventListeners.has(event)) eventListeners.set(event, new Set());
    eventListeners.get(event).add(callback);
    return () => off(event, callback);
}

export function off(event, callback) {
    eventListeners.get(event)?.delete(callback);
}

export function emit(event, detail) {
    eventListeners.get(event)?.forEach(cb => {
        try { cb(detail); } catch (e) { console.error(`Error in event listener (${event}):`, e); }
    });
}

export function extendAPI(name, fn) {
    if (customExtensions[name]) {
        console.warn(`Extension "${name}" is already registered. Overwriting.`);
    }
    customExtensions[name] = fn;
}

/* =========================
   Kernel Integration Hook
========================= */
let kernelWindowCreator = null;

/**
 * カーネル側からウィンドウ生成の仲介関数を注入する
 * （循環参照を回避しつつ、カーネル経由での作成を強制するため）
 */
export function setKernelWindowCreator(fn) {
    kernelWindowCreator = fn;
}

export function initWindowAPI() {
    if (typeof window === "undefined") return;

    // 1. 外部に公開しても安全な機能だけをまとめたオブジェクトを作成
    const secureWindowAPI = {
        // ★ カーネル経由のクリエイターが登録されている場合はそちらを経由し、
        // 未登録の場合のみ window.js 内の元の createWindow を直接呼び出す
        createWindow: (title, options) => {
            if (kernelWindowCreator) {
                return kernelWindowCreator(title, options);
            }
            return createWindow(title, options);
        },
        closeWindowById: (id, force) => closeWindowById(id, force),
        minimizeWindowById: (id) => minimizeWindowById(id),
        maximizeWindowById: (id) => maximizeWindowById(id),
        focusWindowById: (id) => focusWindowById(id),
        bringToFront: (win, options) => bringToFront(win, options),
        destroyWindow: (win, force) => destroyWindow(win, force),
        detachWindowResources: (win) => detachWindowResources(win),
        removeAllTaskbarButtons: () => removeAllTaskbarButtons(),
        updateWindowTitle: (win, title, isDirty, newNode) => updateWindowTitle(win, title, isDirty, newNode),
        getWindows: (includeMDIChildren = false) => getWindows(includeMDIChildren).map(({ el, ...rest }) => rest),

        // Windows 95 準拠 MDI (Multiple Document Interface) API
        enableMDI: (parentTarget, options) => enableMDI(parentTarget, options),
        getMDIController: (parentTarget) => getMDIController(parentTarget),
        createMDIChild: (parentTarget, title, options) => createMDIChild(parentTarget, title, options),
        getMDIChildren: (parentTarget) => getMDIChildren(parentTarget).map(({ el, content, ...rest }) => rest),
        cascadeMDIChildren: (parentTarget) => cascadeMDIChildren(parentTarget),
        tileMDIChildrenHorizontal: (parentTarget) => tileMDIChildrenHorizontal(parentTarget),
        tileMDIChildrenVertical: (parentTarget) => tileMDIChildrenVertical(parentTarget),
        arrangeMDIIcons: (parentTarget) => arrangeMDIIcons(parentTarget),

        // デスクトップ通常ウィンドウ一括整列・デスクトップ表示
        cascadeWindows: () => cascadeWindows(),
        tileWindowsHorizontal: () => tileWindowsHorizontal(),
        tileWindowsVertical: () => tileWindowsVertical(),
        minimizeAllWindows: () => minimizeAllWindows(),
        restoreMinimizedAllWindows: () => restoreMinimizedAllWindows(),
        toggleShowDesktop: () => toggleShowDesktop(),

        refreshTopWindow: (forcedTopWindow) => refreshTopWindow(forcedTopWindow),
        scheduleRefreshTopWindow: () => scheduleRefreshTopWindow(),

        // ダイアログ・通知系ウィンドウ
        showModalWindow: (title, message, options) => showModalWindow(title, message, options),
        alertWindow: (message, options) => alertWindow(message, options),
        errorWindow: (message, options) => errorWindow(message, options),
        infoWindow: (message, options) => infoWindow(message, options),
        questionWindow: (message, callback, options) => questionWindow(message, callback, options),
        confirmWindow: (message, callback, options) => confirmWindow(message, callback, options),
        progressWindow: (title, itemName, options) => progressWindow(title, itemName, options),
        openFileDialog: (options) => openFileDialog(options),
        saveFileDialog: (options) => saveFileDialog(options),

        // ウィンドウ操作の有効/無効切り替え（全ウィンドウ・モーダル対応）
        setWindowControls: (target, controls) => setWindowControls(target, controls),
        getWindowControls: (target) => getWindowControls(target),
        toggleWindowControl: (target, controlName, forceState) => toggleWindowControl(target, controlName, forceState),
        setModalBackgroundClickable: (target, clickable) => setModalBackgroundClickable(target, clickable),
        toggleModalBackgroundClickable: (target, forceState) => toggleModalBackgroundClickable(target, forceState),

        // 設定系
        setAnimationEnabled: (v) => setWindowAnimationEnabled(v),
        setPreviewEnabled: (v) => setWindowPreviewEnabled(v),

        // イベント購読と拡張のためのメソッドを公開
        on: (event, cb) => on(event, cb),
        off: (event, cb) => off(event, cb),
        registerExtension: (name, fn) => extendAPI(name, fn),

        // 追加された独自拡張メソッド群にアクセスするためのプロキシ
        get extra() {
            return { ...customExtensions };
        }
    };

    // 2. Object.freeze() でプロパティの追加・削除・書き換えを完全に防止
    Object.freeze(secureWindowAPI);

    // 3. window.nexser 名前空間を安全に定義（すでに存在する場合は上書きされないよう配慮）
    window.nexser = window.nexser || {};

    // 4. Object.defineProperty を使って再定義・削除不可の安全なプロパティとして登録
    Object.defineProperty(window.nexser, "windowAPI", {
        value: secureWindowAPI,
        writable: false,     // 書き換え不可
        configurable: false, // 削除・再定義不可
        enumerable: true     // 列挙可能
    });
}
initWindowAPI();