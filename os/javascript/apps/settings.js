// Settings.js
import { openDB } from "../db.js";
import { clearRecent } from "../recent.js";
import { FS, forceSave } from "../fs.js";
import { resolveFS, readFileContent, isSystemMetaKey, isChildNodeObject } from "../fs-utils.js";

const STORE = "settings";

function escapeHTML(str) {
    return String(str ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function showConfirm(root, message, onYes, onNo) {
    const win = root.closest(".window");
    window.nexser?.windowAPI.confirmWindow(message, (result) => {
        if (result) onYes?.();
        else onNo?.();
    }, { parentWin: win });
}

/* =========================
   DB
========================= */
let dbPromise = null;
async function getDB() {
    if (!dbPromise) dbPromise = openDB();
    return dbPromise;
}

async function getStorageInfo() {
    const fallbackQuota = 100 * 1024 * 1024 * 1024; // 100GB
    if (navigator.storage && navigator.storage.estimate) {
        try {
            const { usage = 0, quota = fallbackQuota } = await navigator.storage.estimate();
            return { usage, quota };
        } catch (e) {
            console.warn("Storage estimate failed:", e);
        }
    }
    return { usage: 0, quota: fallbackQuota };
}


const settingCache = new Map();
const inflightSettingLoads = new Map();
let isSelfSettingDispatch = false;

function cloneCachedValue(val) {
    if (val === null || val === undefined || typeof val !== "object") return val;
    return structuredClone(val);
}

export function invalidateSettingCache(key = null) {
    if (key === null || key === undefined) {
        settingCache.clear();
        inflightSettingLoads.clear();
    } else {
        settingCache.delete(key);
        inflightSettingLoads.delete(key);
    }
}

export async function saveSetting(key, value) {
    if (window.nexser?.kernelAPI?.getSystemState?.()?.isSystemDead) {
        return false;
    }
    try {
        const db = await getDB();

        const { usage, quota } = await getStorageInfo();
        if (usage >= quota * 0.95) {
            const activeWin = document.querySelector(".window:not([style*='display: none'])");
            window.nexser?.windowAPI.alertWindow("ディスク領域不足のため、設定を保存できませんでした。", { title: "nexser", parentWin: activeWin });
            return false;
        }

        const cloned = structuredClone(value);
        const tx = db.transaction(STORE, "readwrite");
        tx.objectStore(STORE).put(cloned, key);
        await new Promise((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });

        settingCache.set(key, cloned === undefined ? null : cloned);
        inflightSettingLoads.delete(key);

        isSelfSettingDispatch = true;
        try {
            window.dispatchEvent(new CustomEvent("setting-changed", { detail: { key } }));
        } finally {
            isSelfSettingDispatch = false;
        }
        return true;
    } catch (e) {
        console.error("saveSetting failed:", e);
        return false;
    }
}

export async function loadSetting(key) {
    if (settingCache.has(key)) {
        return cloneCachedValue(settingCache.get(key));
    }
    if (inflightSettingLoads.has(key)) {
        return cloneCachedValue(await inflightSettingLoads.get(key));
    }

    const loadPromise = (async () => {
        try {
            const db = await getDB();
            const tx = db.transaction(STORE, "readonly");
            const req = tx.objectStore(STORE).get(key);
            const result = await new Promise(resolve => {
                req.onsuccess = () => resolve(req.result ?? null);
                req.onerror = () => resolve(null);
            });
            settingCache.set(key, result);
            return result;
        } catch {
            return null;
        } finally {
            inflightSettingLoads.delete(key);
        }
    })();

    inflightSettingLoads.set(key, loadPromise);
    return cloneCachedValue(await loadPromise);
}

/* =========================
   Theme / Desktop Background
========================= */
export let themeColor = "darkblue";
export let themeColor2 = null;
export let inactiveThemeColor = "gray";
export let inactiveThemeColor2 = null;
export let desktopColor = null;

const DEFAULT_COLOR = "darkblue";

/**
 * 指定された要素に壁紙の表示形式（wpStyle）に応じたスタイルを適用する
 */
function applyBackgroundStyle(element, wpStyle) {
    const styles = {
        center: { size: "auto", repeat: "no-repeat", pos: "center" },
        tile: { size: "auto", repeat: "repeat", pos: "0 0" },
        stretch: { size: "100% 100%", repeat: "no-repeat", pos: "center" },
        fit: { size: "contain", repeat: "no-repeat", pos: "center" },
        fill: { size: "cover", repeat: "no-repeat", pos: "center" }
    };
    const config = styles[wpStyle] || styles.fill;
    element.style.backgroundSize = config.size;
    element.style.backgroundRepeat = config.repeat;
    element.style.backgroundPosition = config.pos;
}

export async function applyDesktopBackground() {
    const desk = document.querySelector("#desktop");
    if (!desk) return;

    const color = await loadSetting("desktopColor");
    const wpUrl = await loadSetting("wallpaperUrl");
    const wpStyle = await loadSetting("wallpaperStyle") || "fill";

    desk.style.backgroundImage = wpUrl ? `url(${wpUrl})` : "none";
    desk.style.backgroundColor = color || "";

    // 共通関数を呼び出し
    applyBackgroundStyle(desk, wpStyle);
}

/**
 * imageviewer.js 流用のユーティリティ
 */
async function blobToDataURL(blob) {
    return new Promise(resolve => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.readAsDataURL(blob);
    });
}

/* --- load on boot --- */
Promise.all([
    loadSetting("titlebarColor"),
    loadSetting("titlebarColor2"),
    loadSetting("inactiveTitlebarColor"),
    loadSetting("inactiveTitlebarColor2")
]).then(([color1, color2, inactColor1, inactColor2]) => {
    if (color1) themeColor = color1;
    if (color2) themeColor2 = color2;
    if (inactColor1) inactiveThemeColor = inactColor1;
    if (inactColor2) inactiveThemeColor2 = inactColor2;
    if (color1 || color2 || inactColor1 || inactColor2) window.nexser?.windowAPI.refreshTopWindow();
});

loadSetting("showRecentItems").then(val => {
    window.showRecent = val ?? true;
});

loadSetting("windowAnimationEnabled").then(v => {
    window.nexser?.windowAPI.setAnimationEnabled(v ?? true);
});






// kvストア内の全パッケージアプリ設定（app_setting:<アプリ名>:<settingKey>）から該当キーを検索
async function findAppSettingInKV(settingKey) {
    try {
        const db = await getDB();
        if (!db.objectStoreNames.contains("kv")) return undefined;

        const suffix = `:${settingKey}`;
        return await new Promise((resolve) => {
            const tx = db.transaction("kv", "readonly");
            const store = tx.objectStore("kv");
            const range = IDBKeyRange.bound("app_setting:", "app_setting:\uffff");
            const req = store.openCursor(range);
            let matched = undefined;

            req.onsuccess = (e) => {
                const cursor = e.target.result;
                if (!cursor) {
                    resolve(matched);
                    return;
                }
                const key = String(cursor.primaryKey);
                if (key.endsWith(suffix)) {
                    matched = cursor.value;
                }
                cursor.continue();
            };
            req.onerror = () => resolve(matched);
        });
    } catch (err) {
        console.warn(`[Settings] Failed to scan kv setting (${settingKey}):`, err);
        return undefined;
    }
}

// 外部パッケージアプリ（日本語名含む任意の名前空間）および旧設定からプレビュー設定を統合復元
export async function syncWidgetToolPackageSettings() {
    try {
        const { dbGet } = await import("../fs-db.js");

        const [lastWinKey, lastTbKey, legacyWin, legacyTb] = await Promise.all([
            loadSetting("widgetTool_lastWindowPreviewKey"),
            loadSetting("widgetTool_lastTaskbarPreviewKey"),
            loadSetting("widgetTool_isPreviewEnabled"),
            loadSetting("widgetTool_isTaskbarPreviewEnabled")
        ]);

        let winPreview = lastWinKey ? await dbGet(lastWinKey, "kv") : undefined;
        if (winPreview === undefined) {
            winPreview = await findAppSettingInKV("isPreviewEnabled");
        }
        if (winPreview === undefined && legacyWin !== null) {
            winPreview = legacyWin;
        }

        let tbPreview = lastTbKey ? await dbGet(lastTbKey, "kv") : undefined;
        if (tbPreview === undefined) {
            tbPreview = await findAppSettingInKV("isTaskbarPreviewEnabled");
        }
        if (tbPreview === undefined && legacyTb !== null) {
            tbPreview = legacyTb;
        }

        const finalWin = winPreview !== undefined ? (winPreview !== false) : true;
        const finalTb = tbPreview !== undefined ? (tbPreview !== false) : true;

        if (typeof window.setWindowPreviewEnabled === "function") {
            window.setWindowPreviewEnabled(finalWin);
        }
        if (typeof window.setTaskbarPreviewEnabled === "function") {
            window.setTaskbarPreviewEnabled(finalTb);
        }
    } catch (err) {
        console.warn("[Settings] Failed to sync WidgetTool package settings:", err);
    }
}

syncWidgetToolPackageSettings();
window.addEventListener("desktop-ready", syncWidgetToolPackageSettings);

// 外部アプリの syscall.saveSetting 実行時にリアルタイムで即反映＆最終キーを記録
window.addEventListener("app-setting-changed", async (e) => {
    const { key, fullKey, value } = e.detail || {};
    if (key === "isPreviewEnabled") {
        const enabled = value !== false;
        if (typeof window.setWindowPreviewEnabled === "function") {
            window.setWindowPreviewEnabled(enabled);
        }
        if (fullKey) {
            await saveSetting("widgetTool_lastWindowPreviewKey", fullKey);
        }
        await saveSetting("widgetTool_isPreviewEnabled", enabled);
    } else if (key === "isTaskbarPreviewEnabled") {
        const enabled = value !== false;
        if (typeof window.setTaskbarPreviewEnabled === "function") {
            window.setTaskbarPreviewEnabled(enabled);
        }
        if (fullKey) {
            await saveSetting("widgetTool_lastTaskbarPreviewKey", fullKey);
        }
        await saveSetting("widgetTool_isTaskbarPreviewEnabled", enabled);
    }
});





const settingChangeHandlers = {
    async titlebarColor() {
        themeColor = (await loadSetting("titlebarColor")) || "darkblue";
        themeColor2 = (await loadSetting("titlebarColor2")) || null;
        window.nexser?.windowAPI.refreshTopWindow();
    },
    async titlebarColor2() {
        await this.titlebarColor();
    },
    async inactiveTitlebarColor() {
        inactiveThemeColor = (await loadSetting("inactiveTitlebarColor")) || "gray";
        inactiveThemeColor2 = (await loadSetting("inactiveTitlebarColor2")) || null;
        window.nexser?.windowAPI.refreshTopWindow();
    },
    async inactiveTitlebarColor2() {
        await this.inactiveTitlebarColor();
    },
    async desktopColor() {
        applyDesktopBackground();
    },
    async wallpaperUrl() {
        applyDesktopBackground();
    },
    async wallpaperStyle() {
        applyDesktopBackground();
    },
    async windowAnimationEnabled() {
        let val = await loadSetting("windowAnimationEnabled");
        // もし過去のバグ等で文字列の "false" が保存されていた場合の保護
        if (val === "false") val = false;
        window.nexser?.windowAPI.setAnimationEnabled(val ?? true);
    },
    async showRecentItems() {
        window.showRecent = (await loadSetting("showRecentItems")) ?? true;
        window.dispatchEvent(new Event("recent-updated"));
    },
    async userName() {
        const newName = (await loadSetting("userName")) || "Admin";
        window.dispatchEvent(new CustomEvent("user-profile-updated", { detail: newName }));
    },
    async widgetTool_isPreviewEnabled() {
        await handlePreviewSetting("widgetTool_isPreviewEnabled", window.setWindowPreviewEnabled);
    },
    async widgetTool_isTaskbarPreviewEnabled() {
        await handlePreviewSetting("widgetTool_isTaskbarPreviewEnabled", window.setTaskbarPreviewEnabled);
    }
};

async function handlePreviewSetting(key, fn) {
    const val = await loadSetting(key);
    if (typeof fn === 'function') {
        fn(val ?? true);
    }
}

window.addEventListener("setting-changed", async (e) => {
    const key = e.detail?.key;
    // RegistryEditor など外部からの直接DB書き換え時はキャッシュを無効化してから再読込
    if (!isSelfSettingDispatch) {
        invalidateSettingCache(key ?? null);
    }
    if (key && settingChangeHandlers[key]) {
        await settingChangeHandlers[key]();
    }
});

window.addEventListener("nexser-logoff", () => {
    invalidateSettingCache(null);
});

/* =========================
   Settings App (Tabs)
========================= */
export default async function SettingsApp(content) {
    content.innerHTML = `
    <div class="win95-tab-container">
        <div id="tabs" class="win95-tabs"></div>
        <div id="tab-body" class="win95-tab-body"></div>
    </div>
`;

    const tabsEl = content.querySelector("#tabs");
    const bodyEl = content.querySelector("#tab-body");

    /* ---------- Tabs ---------- */
    // 改善点: Userタブを追加
    const tabs = [
        { id: "appearance", label: "Appearance", render: renderAppearance },
        { id: "screensaver", label: "Screen Saver", render: renderScreensaver },
        { id: "sound", label: "Sound", render: renderSound },
        { id: "user", label: "User", render: renderUser },
        { id: "general", label: "General", render: renderGeneral },
        { id: "system", label: "System", render: renderSystem }
    ];
    let currentTabId = null; // ★追加：現在アクティブなタブを管理

    async function selectTab(id) {
        if (currentTabId === id) return;
        currentTabId = id;

        [...tabsEl.children].forEach(btn => {
            const active = btn.dataset.id === id;
            btn.classList.toggle("active", active);
            btn.classList.toggle("inactive", !active);
        });

        // 以前のタブのクリーンアップ（タイマー停止など）
        if (bodyEl._cleanup) {
            bodyEl._cleanup();
            bodyEl._cleanup = null;
        }
        bodyEl.innerHTML = "";

        const tab = tabs.find(t => t.id === id);
        if (!tab) return;

        // ★重要：この変数に実行時のIDを閉じ込める（クロージャ）
        const thisExecutionTabId = id;

        try {
            // タブの描画（awaitで待機）
            await tab.render(bodyEl);

            // 【チェック】awaitが終わった時点で、まだこのタブが「最新」か確認
            // もしawait中に別のタブがクリックされていたら、中身をこれ以上操作しない
            if (currentTabId !== thisExecutionTabId) {
                console.log("Tab switch detected, cancelling render for:", thisExecutionTabId);
                return;
            }
        } catch (e) {
            console.error("Render failed:", e);
        }
    }

    tabs.forEach(t => {
        const btn = document.createElement("button");
        btn.textContent = t.label;
        btn.dataset.id = t.id;
        btn.className = "win95-tab inactive";
        btn.onmousedown = () => selectTab(t.id);
        tabsEl.appendChild(btn);
    });

    // Win95 コントロールパネル風 共通グループボックス生成ヘルパー
    function createGroupBox(titleText) {
        const box = document.createElement("div");
        box.className = "settings-group";

        const titleEl = document.createElement("div");
        titleEl.className = "settings-group-title";
        titleEl.textContent = titleText;

        const body = document.createElement("div");
        body.className = "settings-group-body";

        box.append(titleEl, body);
        return { box, body };
    }

    selectTab("appearance");

    /* ---------- Appearance ---------- */
    async function renderAppearance(root) {
        root.innerHTML = "";

        const [savedDeskColor, savedWpUrl, savedWpStyle, savedAnimEnabled] = await Promise.all([
            loadSetting("desktopColor"),
            loadSetting("wallpaperUrl"),
            loadSetting("wallpaperStyle"),
            loadSetting("windowAnimationEnabled")
        ]);
        if (currentTabId !== "appearance") return;

        let previewDeskColor = savedDeskColor || "#52adad";
        let previewWpUrl = savedWpUrl || null;
        let previewWpStyle = savedWpStyle || "fill";

        const stack = document.createElement("div");
        stack.className = "settings-stack";

        // 1. ライブプレビュー（Win95「画面のプロパティ」風）
        const previewGroup = createGroupBox("Preview");
        const previewStage = document.createElement("div");
        previewStage.className = "settings-appearance-preview";
        previewStage.innerHTML = `
            <div class="settings-mini-win inactive">
                <div class="settings-mini-titlebar"><span>Inactive Window</span><span>_ □ ×</span></div>
                <div class="settings-mini-body"></div>
            </div>
            <div class="settings-mini-win active">
                <div class="settings-mini-titlebar"><span>Active Window</span><span>_ □ ×</span></div>
                <div class="settings-mini-body">Window Text</div>
            </div>
        `;
        const miniActiveBar = previewStage.querySelector(".settings-mini-win.active .settings-mini-titlebar");
        const miniInactiveBar = previewStage.querySelector(".settings-mini-win.inactive .settings-mini-titlebar");

        const updateAppearancePreview = () => {
            previewStage.style.backgroundColor = previewDeskColor || "#52adad";
            previewStage.style.backgroundImage = previewWpUrl ? `url(${previewWpUrl})` : "none";
            applyBackgroundStyle(previewStage, previewWpStyle);

            if (miniActiveBar) {
                miniActiveBar.style.background = themeColor2
                    ? `linear-gradient(90deg, ${themeColor || DEFAULT_COLOR}, ${themeColor2})`
                    : (themeColor || DEFAULT_COLOR);
            }
            if (miniInactiveBar) {
                miniInactiveBar.style.background = inactiveThemeColor2
                    ? `linear-gradient(90deg, ${inactiveThemeColor || "gray"}, ${inactiveThemeColor2})`
                    : (inactiveThemeColor || "gray");
            }
        };
        updateAppearancePreview();
        previewGroup.body.appendChild(previewStage);

        // 共通カラーパレット
        const colors = ["#1E90FF", "#FF4500", "#32CD32", "#FFD700", "#8A2BE2",
            "#FF1493", "#00CED1", "#FF8C00", "#A52A2A", "#2F4F4F"];

        function createColorPalette(onClickCallback) {
            const container = document.createElement("div");
            container.className = "settings-palette";
            colors.forEach(c => {
                const btn = document.createElement("button");
                btn.type = "button";
                btn.className = "settings-swatch";
                btn.style.background = c;
                btn.title = c;
                btn.onclick = () => onClickCallback(c);
                container.appendChild(btn);
            });
            return container;
        }

        // 2. タイトルバー配色（Active / Inactive を2カラム並列配置）
        const titlebarsGrid = document.createElement("div");
        titlebarsGrid.className = "settings-grid-2";

        /* ---- Active Titlebar Color ---- */
        const activeGroup = createGroupBox("Active Titlebar");

        const colorInput1 = document.createElement("input");
        colorInput1.type = "color";
        colorInput1.value = themeColor.startsWith("#") ? themeColor : "#00008b";

        const enableGradient = document.createElement("input");
        enableGradient.type = "checkbox";
        enableGradient.checked = !!themeColor2;

        const gradCheckLabel = document.createElement("label");
        gradCheckLabel.className = "settings-check-label";
        gradCheckLabel.append(enableGradient, document.createTextNode("Gradient"));

        const colorInput2 = document.createElement("input");
        colorInput2.type = "color";
        colorInput2.value = (themeColor2 && themeColor2.startsWith("#")) ? themeColor2 : "#00bfff";
        colorInput2.disabled = !enableGradient.checked;

        const updateTitlebar = async () => {
            themeColor = colorInput1.value;
            themeColor2 = enableGradient.checked ? colorInput2.value : null;
            updateAppearancePreview();
            await saveSetting("titlebarColor", themeColor);
            await saveSetting("titlebarColor2", themeColor2);
            window.nexser?.windowAPI.refreshTopWindow();
        };

        colorInput1.oninput = updateTitlebar;
        colorInput2.oninput = updateTitlebar;
        enableGradient.onchange = () => {
            colorInput2.disabled = !enableGradient.checked;
            updateTitlebar();
        };

        const colorControls = document.createElement("div");
        colorControls.className = "settings-row";
        colorControls.append(colorInput1, gradCheckLabel, colorInput2);

        const palette = createColorPalette((selectedColor) => {
            enableGradient.checked = false;
            colorInput2.disabled = true;
            colorInput1.value = selectedColor;
            updateTitlebar();
        });

        const gradientSamples = [
            { c1: "#1E90FF", c2: "#00CED1" },
            { c1: "#FF4500", c2: "#FFD700" },
            { c1: "#8A2BE2", c2: "#FF1493" },
            { c1: "#32CD32", c2: "#00FA9A" },
            { c1: "#2F4F4F", c2: "#A9A9A9" },
            { c1: "#0A246A", c2: "#A6CAF0" }
        ];

        const gradPalette = document.createElement("div");
        gradPalette.className = "settings-palette";
        gradientSamples.forEach(g => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "settings-swatch-wide";
            btn.style.background = `linear-gradient(90deg, ${g.c1}, ${g.c2})`;
            btn.onclick = () => {
                enableGradient.checked = true;
                colorInput2.disabled = false;
                colorInput1.value = g.c1;
                colorInput2.value = g.c2;
                updateTitlebar();
            };
            gradPalette.appendChild(btn);
        });

        const resetBtn = document.createElement("button");
        resetBtn.type = "button";
        resetBtn.textContent = "Reset Default";
        resetBtn.onclick = () => {
            colorInput1.value = "#00008b";
            enableGradient.checked = false;
            colorInput2.disabled = true;
            updateTitlebar();
        };

        const activeActions = document.createElement("div");
        activeActions.className = "settings-row";
        activeActions.appendChild(resetBtn);

        activeGroup.body.append(colorControls, palette, gradPalette, activeActions);

        /* ---- Inactive Titlebar Color ---- */
        const inactiveGroup = createGroupBox("Inactive Titlebar");

        const inactColorInput1 = document.createElement("input");
        inactColorInput1.type = "color";
        inactColorInput1.value = inactiveThemeColor.startsWith("#") ? inactiveThemeColor : "#808080";

        const inactEnableGradient = document.createElement("input");
        inactEnableGradient.type = "checkbox";
        inactEnableGradient.checked = !!inactiveThemeColor2;

        const inactGradLabel = document.createElement("label");
        inactGradLabel.className = "settings-check-label";
        inactGradLabel.append(inactEnableGradient, document.createTextNode("Gradient"));

        const inactColorInput2 = document.createElement("input");
        inactColorInput2.type = "color";
        inactColorInput2.value = (inactiveThemeColor2 && inactiveThemeColor2.startsWith("#")) ? inactiveThemeColor2 : "#b5b5b5";
        inactColorInput2.disabled = !inactEnableGradient.checked;

        const updateInactiveTitlebar = async () => {
            inactiveThemeColor = inactColorInput1.value;
            inactiveThemeColor2 = inactEnableGradient.checked ? inactColorInput2.value : null;
            updateAppearancePreview();
            await saveSetting("inactiveTitlebarColor", inactiveThemeColor);
            await saveSetting("inactiveTitlebarColor2", inactiveThemeColor2);
            window.nexser?.windowAPI.refreshTopWindow();
        };

        inactColorInput1.oninput = updateInactiveTitlebar;
        inactColorInput2.oninput = updateInactiveTitlebar;
        inactEnableGradient.onchange = () => {
            inactColorInput2.disabled = !inactEnableGradient.checked;
            updateInactiveTitlebar();
        };

        const inactColorControls = document.createElement("div");
        inactColorControls.className = "settings-row";
        inactColorControls.append(inactColorInput1, inactGradLabel, inactColorInput2);

        const inactPalette = createColorPalette((selectedColor) => {
            inactEnableGradient.checked = false;
            inactColorInput2.disabled = true;
            inactColorInput1.value = selectedColor;
            updateInactiveTitlebar();
        });

        const inactResetBtn = document.createElement("button");
        inactResetBtn.type = "button";
        inactResetBtn.textContent = "Reset Default";
        inactResetBtn.onclick = () => {
            inactColorInput1.value = "#808080";
            inactEnableGradient.checked = false;
            inactColorInput2.disabled = true;
            updateInactiveTitlebar();
        };

        const inactActions = document.createElement("div");
        inactActions.className = "settings-row";
        inactActions.appendChild(inactResetBtn);

        inactiveGroup.body.append(inactColorControls, inactPalette, inactActions);
        titlebarsGrid.append(activeGroup.box, inactiveGroup.box);

        // 3. デスクトップ背景（背景色＆壁紙）
        const deskGroup = createGroupBox("Desktop Background & Wallpaper");

        const deskInput = document.createElement("input");
        deskInput.type = "color";
        deskInput.value = previewDeskColor;
        deskInput.oninput = async () => {
            previewDeskColor = deskInput.value;
            updateAppearancePreview();
            await saveSetting("desktopColor", deskInput.value);
            applyDesktopBackground();
        };

        const styleSelect = document.createElement("select");
        const styles = [
            { id: "fill", label: "Fill (拡大して全体)" },
            { id: "fit", label: "Fit (全体を表示)" },
            { id: "stretch", label: "Stretch (引き伸ばし)" },
            { id: "tile", label: "Tile (並べて表示)" },
            { id: "center", label: "Center (中央)" }
        ];
        styles.forEach(s => {
            const opt = document.createElement("option");
            opt.value = s.id;
            opt.textContent = s.label;
            if (s.id === previewWpStyle) opt.selected = true;
            styleSelect.appendChild(opt);
        });
        styleSelect.onchange = async () => {
            previewWpStyle = styleSelect.value;
            updateAppearancePreview();
            await saveSetting("wallpaperStyle", styleSelect.value);
            applyDesktopBackground();
        };

        const deskResetBtn = document.createElement("button");
        deskResetBtn.type = "button";
        deskResetBtn.textContent = "Reset Color";
        deskResetBtn.onclick = async () => {
            const defaultDeskColor = "#52adad";
            deskInput.value = defaultDeskColor;
            previewDeskColor = defaultDeskColor;
            updateAppearancePreview();
            await saveSetting("desktopColor", defaultDeskColor);
            applyDesktopBackground();
        };

        const deskTopRow = document.createElement("div");
        deskTopRow.className = "settings-row";
        deskTopRow.append(deskInput, styleSelect, deskResetBtn);

        const deskPalette = createColorPalette(async (selectedColor) => {
            deskInput.value = selectedColor;
            previewDeskColor = selectedColor;
            updateAppearancePreview();
            await saveSetting("desktopColor", selectedColor);
            applyDesktopBackground();
        });

        const wpRow = document.createElement("div");
        wpRow.className = "settings-row";

        const wpBtn = document.createElement("button");
        wpBtn.type = "button";
        wpBtn.textContent = "Select Wallpaper Image...";
        wpBtn.onclick = () => {
            const input = document.createElement("input");
            input.type = "file";
            input.accept = "image/*";
            input.onchange = async (e) => {
                const file = e.target.files[0];
                if (!file) return;
                const dataUrl = await blobToDataURL(file);
                previewWpUrl = dataUrl;
                updateAppearancePreview();
                await saveSetting("wallpaperUrl", dataUrl);
                applyDesktopBackground();
                window.nexser?.windowAPI.alertWindow("Wallpaper updated.", {
                    title: "Settings",
                    parentWin: content.closest(".window")
                });
            };
            input.click();
        };

        const wpReset = document.createElement("button");
        wpReset.type = "button";
        wpReset.textContent = "Clear Image";
        wpReset.onclick = async () => {
            previewWpUrl = null;
            updateAppearancePreview();
            await saveSetting("wallpaperUrl", null);
            applyDesktopBackground();
        };
        wpRow.append(wpBtn, wpReset);
        deskGroup.body.append(deskTopRow, deskPalette, wpRow);

        // 4. ウィンドウ効果
        const effectGroup = createGroupBox("Window Effects");
        const animToggle = document.createElement("input");
        animToggle.type = "checkbox";
        animToggle.checked = savedAnimEnabled ?? true;
        animToggle.onchange = async () => {
            window.nexser?.windowAPI.setAnimationEnabled(animToggle.checked);
            await saveSetting("windowAnimationEnabled", animToggle.checked);
        };

        const animLabel = document.createElement("label");
        animLabel.className = "settings-check-label";
        animLabel.append(animToggle, document.createTextNode("Enable Window Animations (Minimize / Maximize)"));
        effectGroup.body.appendChild(animLabel);

        stack.append(previewGroup.box, titlebarsGrid, deskGroup.box, effectGroup.box);
        root.appendChild(stack);
    }

    /* ---------- Screen Saver (新規タブ) 修正版 ---------- */
    async function renderScreensaver(root) {
        root.innerHTML = "";

        // ★ プレビューのクリーンアップ関数を保持する変数
        let currentPreviewCleanup = null;
        let isDestroyed = false; // タブが破棄されたかどうかのフラグ

        const ssBlock = document.createElement("div");
        ssBlock.style.marginTop = "8px";

        // 1. プレビュー用モニターのCSS構造
        const monitorContainer = document.createElement("div");
        monitorContainer.style.cssText = `
            width: 152px; height: 120px;
            background: #c0c0c0;
            border-top: 2px solid #dfdfdf; border-left: 2px solid #dfdfdf;
            border-bottom: 2px solid #000; border-right: 2px solid #000;
            border-radius: 4px;
            margin: 0 auto 12px auto;
            position: relative;
        `;

        const monitorScreen = document.createElement("div");
        monitorScreen.style.cssText = `
            position: absolute;
            top: 10px; left: 10px; right: 10px; bottom: 20px;
            box-shadow: inset 0 0 4px #000;
            overflow: hidden;
        `;

        const monitorLed = document.createElement("div");
        monitorLed.style.cssText = `
            position: absolute;
            bottom: 6px; right: 12px;
            width: 4px; height: 4px;
            background: #0f0;
            border-radius: 50%;
        `;
        monitorContainer.append(monitorScreen, monitorLed);

        // 2. 共通 Win95 グループ枠を使用
        const ssGroup = createGroupBox("Screen Saver");
        const ssControlBlock = ssGroup.box;

        const ssInner = document.createElement("div");
        ssInner.className = "settings-row";

        // セレクトボックス
        const ssSelect = document.createElement("select");
        const ssOptions = [
            { id: "none", label: "(None)" },
            { id: "blank", label: "Blank Screen" },
            { id: "marquee", label: "伝言板 (Marquee)" },
            { id: "text", label: "3D Text" },
            { id: "mystify", label: "Mystify" },
            { id: "starfield", label: "Starfield (Win 3.1)" },
            { id: "maze", label: "3D Maze (Win 95/98)" }
        ];

        const currentSs = await loadSetting("screensaverType") || "none";

        // もし非同期読み込みの最中にユーザーが別タブに移動していたら処理を中断
        if (isDestroyed) return;

        ssOptions.forEach(o => {
            const opt = document.createElement("option");
            opt.value = o.id;
            opt.textContent = o.label;
            if (o.id === currentSs) opt.selected = true;
            ssSelect.appendChild(opt);
        });

        const previewBtn = document.createElement("button");
        previewBtn.textContent = "Preview";
        previewBtn.style.padding = "2px 8px";

        // 詳細オプション用コンテナ
        const ssOptionsBlock = document.createElement("div");
        ssOptionsBlock.style.cssText = "width: 100%; display: flex; flex-direction: column; gap: 6px; margin-top: 4px; padding-top: 8px; border-top: 1px solid #808080;";

        // ★追加：色設定UIの動的描画関数
        const renderColorSettings = async (type) => {
            ssOptionsBlock.innerHTML = ""; // 初期化

            if (type === "marquee") {
                // ★追加: 伝言板の設定UI (メッセージ, 文字色, 背景色, 速度)
                const textLabel = document.createElement("label");
                textLabel.style.cssText = "font-size: 12px; display: flex; align-items: center; gap: 6px; margin-bottom: 6px;";
                textLabel.textContent = "メッセージ: ";

                const textInput = document.createElement("input");
                textInput.type = "text";
                textInput.value = (await loadSetting("screensaverMarqueeText")) ?? "伝言板";
                textInput.style.flex = "1";

                textInput.onchange = async () => {
                    await saveSetting("screensaverMarqueeText", textInput.value);
                    window.dispatchEvent(new Event("screensaver-settings-changed"));
                    updatePreviewMonitor(type);
                };
                textLabel.appendChild(textInput);
                ssOptionsBlock.appendChild(textLabel);

                const textColorLabel = document.createElement("label");
                textColorLabel.style.cssText = "font-size: 12px; display: flex; align-items: center; gap: 6px; margin-bottom: 6px;";
                textColorLabel.textContent = "文字色: ";

                const textColorInput = document.createElement("input");
                textColorInput.type = "color";
                textColorInput.value = (await loadSetting("screensaverColor_marquee_text")) || "#ffffff";

                textColorInput.onchange = async () => {
                    await saveSetting("screensaverColor_marquee_text", textColorInput.value);
                    window.dispatchEvent(new Event("screensaver-settings-changed"));
                    updatePreviewMonitor(type);
                };
                textColorLabel.appendChild(textColorInput);
                ssOptionsBlock.appendChild(textColorLabel);

                const bgColorLabel = document.createElement("label");
                bgColorLabel.style.cssText = "font-size: 12px; display: flex; align-items: center; gap: 6px; margin-bottom: 6px;";
                bgColorLabel.textContent = "背景色: ";

                const bgColorInput = document.createElement("input");
                bgColorInput.type = "color";
                bgColorInput.value = (await loadSetting("screensaverColor_marquee_bg")) || "#000000";

                bgColorInput.onchange = async () => {
                    await saveSetting("screensaverColor_marquee_bg", bgColorInput.value);
                    window.dispatchEvent(new Event("screensaver-settings-changed"));
                    updatePreviewMonitor(type);
                };
                bgColorLabel.appendChild(bgColorInput);
                ssOptionsBlock.appendChild(bgColorLabel);

                const speedLabel = document.createElement("label");
                speedLabel.style.cssText = "font-size: 12px; display: flex; align-items: center; gap: 6px;";
                speedLabel.textContent = "速度 (1〜10): ";

                const speedInput = document.createElement("input");
                speedInput.type = "number";
                speedInput.min = "1";
                speedInput.max = "10";
                speedInput.value = (await loadSetting("screensaverMarqueeSpeed")) || "5";
                speedInput.style.width = "40px";

                speedInput.onchange = async () => {
                    let val = parseInt(speedInput.value, 10) || 5;
                    val = Math.min(10, Math.max(1, val));
                    speedInput.value = val;
                    await saveSetting("screensaverMarqueeSpeed", val);
                    window.dispatchEvent(new Event("screensaver-settings-changed"));
                    updatePreviewMonitor(type);
                };
                speedLabel.appendChild(speedInput);
                ssOptionsBlock.appendChild(speedLabel);

            } else if (type === "text") {
                const colorLabel = document.createElement("label");
                colorLabel.style.cssText = "font-size: 12px; display: flex; align-items: center; gap: 6px;";
                colorLabel.textContent = "テキスト色: ";

                const colorInput = document.createElement("input");
                colorInput.type = "color";
                colorInput.value = (await loadSetting("screensaverColor_text")) || "#ff0000";

                colorInput.onchange = async () => {
                    await saveSetting("screensaverColor_text", colorInput.value);
                    window.dispatchEvent(new Event("screensaver-settings-changed"));
                    updatePreviewMonitor(type);
                };

                colorLabel.appendChild(colorInput);
                ssOptionsBlock.appendChild(colorLabel);

            } else if (type === "mystify") {
                // ★追加: 線の数（上限15まで）の設定UI
                const linesLabel = document.createElement("label");
                linesLabel.style.cssText = "font-size: 12px; display: flex; align-items: center; gap: 6px; margin-bottom: 6px;";
                linesLabel.textContent = "線の数 (1〜15): ";

                const linesInput = document.createElement("input");
                linesInput.type = "number";
                linesInput.min = "1";
                linesInput.max = "15";
                linesInput.value = (await loadSetting("screensaverMystifyLines")) || "5";
                linesInput.style.width = "40px";

                linesInput.onchange = async () => {
                    let val = parseInt(linesInput.value, 10) || 5;
                    val = Math.min(15, Math.max(1, val)); // 上限15、下限1に制限
                    linesInput.value = val;
                    await saveSetting("screensaverMystifyLines", val);
                    window.dispatchEvent(new Event("screensaver-settings-changed"));
                    updatePreviewMonitor(type);
                };
                linesLabel.appendChild(linesInput);
                ssOptionsBlock.appendChild(linesLabel);

                // ★追加: オブジェクト1の色設定UI
                const color1Label = document.createElement("label");
                color1Label.style.cssText = "font-size: 12px; display: flex; align-items: center; gap: 6px; margin-bottom: 4px;";
                color1Label.textContent = "オブジェクト1の色: ";

                const color1Input = document.createElement("input");
                color1Input.type = "color";
                color1Input.value = (await loadSetting("screensaverColor_mystify_1")) || "#00ff00";

                color1Input.onchange = async () => {
                    await saveSetting("screensaverColor_mystify_1", color1Input.value);
                    window.dispatchEvent(new Event("screensaver-settings-changed"));
                    updatePreviewMonitor(type);
                };
                color1Label.appendChild(color1Input);
                ssOptionsBlock.appendChild(color1Label);

                // ★追加: オブジェクト2の色設定UI
                const color2Label = document.createElement("label");
                color2Label.style.cssText = "font-size: 12px; display: flex; align-items: center; gap: 6px;";
                color2Label.textContent = "オブジェクト2の色: ";

                const color2Input = document.createElement("input");
                color2Input.type = "color";
                color2Input.value = (await loadSetting("screensaverColor_mystify_2")) || "#00ffff";

                color2Input.onchange = async () => {
                    await saveSetting("screensaverColor_mystify_2", color2Input.value);
                    window.dispatchEvent(new Event("screensaver-settings-changed"));
                    updatePreviewMonitor(type);
                };
                color2Label.appendChild(color2Input);
                ssOptionsBlock.appendChild(color2Label);

            } else if (type === "maze") {
                // ★追加: 迷路の場合は「壁」「床」「天井」の3つの設定を用意
                const mazeSettings = [
                    { key: "screensaverColor_maze_wall", label: "壁の色: ", defaultVal: "#008080" },
                    { key: "screensaverColor_maze_floor", label: "床の色: ", defaultVal: "#333333" },
                    { key: "screensaverColor_maze_ceiling", label: "天井の色: ", defaultVal: "#555555" }
                ];

                for (const setting of mazeSettings) {
                    const colorLabel = document.createElement("label");
                    colorLabel.style.cssText = "font-size: 12px; display: flex; align-items: center; gap: 6px; margin-bottom: 4px;";
                    colorLabel.textContent = setting.label;

                    const colorInput = document.createElement("input");
                    colorInput.type = "color";
                    colorInput.value = (await loadSetting(setting.key)) || setting.defaultVal;

                    const targetKey = setting.key;
                    colorInput.onchange = async () => {
                        await saveSetting(targetKey, colorInput.value);
                        window.dispatchEvent(new Event("screensaver-settings-changed"));
                        updatePreviewMonitor(type);
                    };

                    colorLabel.appendChild(colorInput);
                    ssOptionsBlock.appendChild(colorLabel);
                }
            } else if (type === "starfield") {
                // ★追加: Starfieldの設定UI
                const countLabel = document.createElement("label");
                countLabel.style.cssText = "font-size: 12px; display: flex; align-items: center; gap: 6px; margin-bottom: 6px;";
                countLabel.textContent = "星の数 (10〜1000): ";

                const countInput = document.createElement("input");
                countInput.type = "number";
                countInput.min = "10";
                countInput.max = "1000";
                countInput.value = (await loadSetting("screensaverStarfieldCount")) || "200";
                countInput.style.width = "50px";

                countInput.onchange = async () => {
                    let val = parseInt(countInput.value, 10) || 200;
                    val = Math.min(1000, Math.max(10, val));
                    countInput.value = val;
                    await saveSetting("screensaverStarfieldCount", val);
                    window.dispatchEvent(new Event("screensaver-settings-changed"));
                    updatePreviewMonitor(type);
                };
                countLabel.appendChild(countInput);
                ssOptionsBlock.appendChild(countLabel);

                const speedLabel = document.createElement("label");
                speedLabel.style.cssText = "font-size: 12px; display: flex; align-items: center; gap: 6px; margin-bottom: 6px;";
                speedLabel.textContent = "速度 (1〜20): ";

                const speedInput = document.createElement("input");
                speedInput.type = "number";
                speedInput.min = "1";
                speedInput.max = "20";
                speedInput.value = (await loadSetting("screensaverStarfieldSpeed")) || "4";
                speedInput.style.width = "40px";

                speedInput.onchange = async () => {
                    let val = parseInt(speedInput.value, 10) || 4;
                    val = Math.min(20, Math.max(1, val));
                    speedInput.value = val;
                    await saveSetting("screensaverStarfieldSpeed", val);
                    window.dispatchEvent(new Event("screensaver-settings-changed"));
                    updatePreviewMonitor(type);
                };
                speedLabel.appendChild(speedInput);
                ssOptionsBlock.appendChild(speedLabel);

                const colorLabel = document.createElement("label");
                colorLabel.style.cssText = "font-size: 12px; display: flex; align-items: center; gap: 6px;";
                colorLabel.textContent = "星の色: ";

                const colorInput = document.createElement("input");
                colorInput.type = "color";
                colorInput.value = (await loadSetting("screensaverColor_starfield")) || "#ffffff";

                colorInput.onchange = async () => {
                    await saveSetting("screensaverColor_starfield", colorInput.value);
                    window.dispatchEvent(new Event("screensaver-settings-changed"));
                    updatePreviewMonitor(type);
                };
                colorLabel.appendChild(colorInput);
                ssOptionsBlock.appendChild(colorLabel);
            }
        };

        // 初期描画時に現在の設定に合わせた色設定を表示
        await renderColorSettings(currentSs);

        // モニター画面にアニメーションを反映するヘルパー関数
        const updatePreviewMonitor = async (type) => {
            if (isDestroyed) return;
            try {
                // ★追加: screensaver.js 側の設定非同期読み込み完了を待つための微小待機
                // (これを入れないと「1個前のデータ」がプレビューに反映されてしまうため)
                await new Promise(resolve => setTimeout(resolve, 100));
                if (isDestroyed) return;

                // 古いプレビューが動いていれば先に停止する
                if (currentPreviewCleanup) {
                    currentPreviewCleanup();
                    currentPreviewCleanup = null;
                }

                // モニターの背景を一旦リセット
                monitorScreen.innerHTML = "";
                monitorScreen.style.backgroundImage = "none";
                monitorScreen.style.backgroundColor = "";

                // noneの場合は実際のデスクトップ背景色・壁紙を適用する
                if (type === "none") {
                    const color = await loadSetting("desktopColor");
                    const wpUrl = await loadSetting("wallpaperUrl");
                    const wpStyle = await loadSetting("wallpaperStyle") || "fill";

                    if (isDestroyed) return;

                    monitorScreen.style.backgroundColor = color || "#52adad";

                    if (wpUrl) {
                        monitorScreen.style.backgroundImage = `url(${wpUrl})`;
                        applyBackgroundStyle(monitorScreen, wpStyle);
                    }
                    return;
                }

                // ★ 各種タイプに応じた最新の設定値を読み込む
                let options = {};
                if (type === "maze") {
                    options = {
                        wallColor: await loadSetting("screensaverColor_maze_wall") || "#008080",
                        floorColor: await loadSetting("screensaverColor_maze_floor") || "#333333",
                        ceilingColor: await loadSetting("screensaverColor_maze_ceiling") || "#555555"
                    };
                } else if (type === "mystify") {
                    options = {
                        lines: parseInt(await loadSetting("screensaverMystifyLines"), 10) || 5,
                        color1: (await loadSetting("screensaverColor_mystify_1")) || "#00ff00",
                        color2: (await loadSetting("screensaverColor_mystify_2")) || "#00ffff"
                    };
                }

                const { startPreview } = await import("../screensaver.js");
                if (isDestroyed) return;

                currentPreviewCleanup = startPreview(monitorScreen, type, options);
            } catch (e) {
                console.warn("プレビューの読み込みに失敗しました", e);
            }
        };

        // 設定の保存とプレビュー更新
        ssSelect.onchange = async () => {
            const type = ssSelect.value;
            await saveSetting("screensaverType", type);
            await renderColorSettings(type); // ★色設定UIの切り替えを追加
            window.dispatchEvent(new Event("screensaver-settings-changed"));
            updatePreviewMonitor(type);
        };
        // Previewボタンでフルスクリーン起動テスト
        previewBtn.onclick = async () => {
            const type = ssSelect.value;
            if (type === "none") return;
            try {
                const { testScreensaver } = await import("../screensaver.js");
                testScreensaver();
            } catch (e) {
                console.warn(e);
            }
        };

        // 待機時間の入力 UI
        const waitBlock = document.createElement("div");
        waitBlock.style.marginLeft = "auto";

        const ssWaitLabel = document.createElement("span");
        ssWaitLabel.textContent = "Wait: ";

        const ssWaitInput = document.createElement("input");
        ssWaitInput.type = "number";
        ssWaitInput.min = "1";
        ssWaitInput.max = "60";
        ssWaitInput.value = await loadSetting("screensaverWait") || "10";
        ssWaitInput.style.width = "40px";

        if (isDestroyed) return;

        const ssWaitUnit = document.createElement("span");
        ssWaitUnit.textContent = " minutes";

        ssWaitInput.onchange = async () => {
            await saveSetting("screensaverWait", ssWaitInput.value);
            window.dispatchEvent(new Event("screensaver-settings-changed"));
        };

        waitBlock.style.display = "inline-flex";
        waitBlock.style.alignItems = "center";
        waitBlock.style.gap = "4px";
        waitBlock.append(ssWaitLabel, ssWaitInput, ssWaitUnit);
        ssInner.append(ssSelect, previewBtn, waitBlock);

        ssGroup.body.append(ssInner, ssOptionsBlock);
        ssBlock.append(monitorContainer, ssControlBlock);

        root.append(ssBlock);

        // プレビュー描画を実行
        requestAnimationFrame(() => {
            if (!isDestroyed) {
                updatePreviewMonitor(currentSs);
            }
        });

        // ★ 【超重要】親（selectTab）がタブを切り替えたときに自動で呼ばれるクリーンアップを設定
        root._cleanup = () => {
            isDestroyed = true;
            if (currentPreviewCleanup) {
                currentPreviewCleanup();
                currentPreviewCleanup = null;
            }
        };
    }


    /* ---------- Sound (機能拡張・安定版) ---------- */
    async function renderSound(root) {
        root.innerHTML = "";
        const soundGroup = createGroupBox("System Event Sounds");
        const soundDesc = document.createElement("div");
        soundDesc.className = "settings-muted";
        soundDesc.textContent = "C:/Programs/Music フォルダ内の音声ファイルを各OSイベントに割り当てます。";
        const soundList = document.createElement("div");
        soundList.className = "settings-sound-list";
        soundGroup.body.append(soundDesc, soundList);
        root.appendChild(soundGroup.box);

        // FSとConfigの初期化
        if (!FS["C:"]) FS["C:"] = { type: "folder" };
        if (!FS["C:"].System) FS["C:"].System = { type: "folder" };
        if (!FS["C:"].System["SoundConfig.json"]) {
            FS["C:"].System["SoundConfig.json"] = { type: "file", content: "{}" };
        }

        let config = {};
        try {
            config = JSON.parse(FS["C:"].System["SoundConfig.json"].content || "{}");
        } catch (e) {
            config = {};
        }

        // 音声ファイル収集ロジック（音声拡張子のみ抽出）
        const AUDIO_EXT_REGEX = /\.(mp3|wav|ogg|m4a|flac|aac|webm|opus)$/i;
        const collectAudioFiles = (node, currentPath = "", visited = new Set()) => {
            let files = [];
            if (!node || typeof node !== "object" || visited.has(node)) return files;
            visited.add(node);

            for (const name of Object.keys(node)) {
                if (isSystemMetaKey(name)) continue;
                const child = node[name];
                if (!isChildNodeObject(child)) continue;
                const fullPath = currentPath ? `${currentPath}/${name}` : name;
                if (child.type === "folder") {
                    files = files.concat(collectAudioFiles(child, fullPath, visited));
                } else if (child.type === "file" && AUDIO_EXT_REGEX.test(name)) {
                    files.push(fullPath);
                }
            }
            return files;
        };

        const musicNode = resolveFS("C:/Programs/Music");
        const files = musicNode ? collectAudioFiles(musicNode) : [];

        // soundplayer.js と完全に一致させた全イベントリスト
        const events = [
            { id: "startup", label: "起動音" },
            { id: "logoff", label: "ログオフ" },
            { id: "error", label: "エラー" },
            { id: "notify", label: "通知" },
            { id: "minimize", label: "最小化" },
            { id: "maximize", label: "最大化" },
            { id: "restore", label: "元に戻す" },
            { id: "resize", label: "サイズ変更" },
            { id: "open", label: "ウィンドウの起動" },
            { id: "close", label: "ウィンドウを閉じる" }
        ];

        let previewAudio = null;
        let previewObjectUrl = null;
        let isSoundTabDestroyed = false;

        const stopPreviewAudio = () => {
            if (previewAudio) {
                try { previewAudio.pause(); } catch (_) { }
                previewAudio = null;
            }
            if (previewObjectUrl) {
                try { URL.revokeObjectURL(previewObjectUrl); } catch (_) { }
                previewObjectUrl = null;
            }
        };

        events.forEach(ev => {
            const row = document.createElement("div");
            row.className = "settings-sound-row";

            const labelEl = document.createElement("label");
            labelEl.className = "settings-field-label";
            labelEl.textContent = ev.label;

            const select = document.createElement("select");
            select.style.width = "100%";

            const noneOpt = document.createElement("option");
            noneOpt.value = "";
            noneOpt.textContent = "(なし)";
            select.appendChild(noneOpt);

            files.forEach(f => {
                const opt = document.createElement("option");
                opt.value = f;
                opt.textContent = f;
                if (config[ev.id] === f) opt.selected = true;
                select.appendChild(opt);
            });

            // 試聴ボタン
            const testBtn = document.createElement("button");
            testBtn.type = "button";
            testBtn.textContent = "▶ 試聴";
            testBtn.style.padding = "2px 6px";
            testBtn.disabled = !select.value;
            testBtn.classList.toggle("pointer_none", !select.value);

            testBtn.onclick = async () => {
                const selectedFile = select.value;
                if (!selectedFile) return;

                stopPreviewAudio();

                const fullPath = `C:/Programs/Music/${selectedFile}`;
                const audioData = await readFileContent(fullPath);
                if (isSoundTabDestroyed || !audioData) {
                    if (!audioData) console.error("Audio data could not be loaded.");
                    return;
                }

                let audioSrc = "";
                if (audioData instanceof Blob) {
                    previewObjectUrl = URL.createObjectURL(audioData);
                    audioSrc = previewObjectUrl;
                } else if (audioData instanceof ArrayBuffer || ArrayBuffer.isView(audioData)) {
                    previewObjectUrl = URL.createObjectURL(new Blob([audioData]));
                    audioSrc = previewObjectUrl;
                } else if (typeof audioData === "string") {
                    audioSrc = audioData;
                } else {
                    return;
                }

                previewAudio = new Audio(audioSrc);
                previewAudio.onended = () => {
                    if (previewObjectUrl && previewAudio?.src === previewObjectUrl) {
                        try { URL.revokeObjectURL(previewObjectUrl); } catch (_) { }
                        previewObjectUrl = null;
                    }
                };
                previewAudio.play().catch(err => console.error("Playback failed:", err));
            };

            select.onchange = async () => {
                testBtn.disabled = !select.value;
                testBtn.classList.toggle("pointer_none", !select.value);
                config[ev.id] = select.value || undefined;
                if (!FS["C:"]) FS["C:"] = { type: "folder" };
                if (!FS["C:"].System) FS["C:"].System = { type: "folder" };

                FS["C:"].System["SoundConfig.json"].content = JSON.stringify(config, null, 2);
                await forceSave?.();
                window.dispatchEvent(new Event("fs-updated"));
            };

            row.append(labelEl, select, testBtn);
            soundList.appendChild(row);
        });

        // タブ移動時に確実に停止＆ObjectURL解放させる
        root._cleanup = () => {
            isSoundTabDestroyed = true;
            stopPreviewAudio();
        };
    }


    /* ---------- User ---------- */
    async function renderUser(root) {
        root.innerHTML = "";
        const currentUserName = (await loadSetting("userName")) || "Admin";
        if (currentTabId !== "user") return;

        const stack = document.createElement("div");
        stack.className = "settings-stack";

        const profileGroup = createGroupBox("User Profile");

        const desc = document.createElement("div");
        desc.className = "settings-muted";
        desc.textContent = "スタートメニューやシステム情報に表示されるユーザー名を設定します（20文字以内）。";

        const fieldRow = document.createElement("div");
        fieldRow.className = "settings-field";

        const label = document.createElement("label");
        label.className = "settings-field-label";
        label.textContent = "Owner Name:";

        const nameInput = document.createElement("input");
        nameInput.type = "text";
        nameInput.maxLength = 20;
        nameInput.style.width = "100%";
        nameInput.value = currentUserName;

        fieldRow.append(label, nameInput);

        const actionsRow = document.createElement("div");
        actionsRow.className = "settings-row";
        actionsRow.style.justifyContent = "flex-end";

        const saveBtn = document.createElement("button");
        saveBtn.type = "button";
        saveBtn.textContent = "Save Changes";
        saveBtn.onclick = async () => {
            const newName = nameInput.value.trim();
            const parentWin = root.closest(".window");

            if (newName === "") {
                window.nexser?.windowAPI.alertWindow("名前を入力してください。空欄にすることはできません。", {
                    title: "Settings",
                    parentWin
                });
                nameInput.value = (await loadSetting("userName")) || "Admin";
                return;
            }

            if (newName.length > 20) {
                window.nexser?.windowAPI.alertWindow("名前が長すぎます（20文字以内）。", {
                    title: "Settings",
                    parentWin
                });
                return;
            }

            await saveSetting("userName", newName);
            window.dispatchEvent(new CustomEvent("user-profile-updated", { detail: newName }));
            window.nexser?.windowAPI.alertWindow("User profile saved.", {
                title: "Settings",
                parentWin
            });
        };

        nameInput.addEventListener("keydown", (e) => {
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter") {
                e.preventDefault();
                saveBtn.click();
            }
        });

        actionsRow.appendChild(saveBtn);
        profileGroup.body.append(desc, fieldRow, actionsRow);
        stack.appendChild(profileGroup.box);
        root.appendChild(stack);
    }

    /* ---------- General ---------- */
    async function renderGeneral(root) {
        root.innerHTML = "";
        const showRecentVal = (await loadSetting("showRecentItems")) ?? true;
        if (currentTabId !== "general") return;

        const stack = document.createElement("div");
        stack.className = "settings-stack";

        // 1. スタートメニュー・履歴設定（上部）
        const recentGroup = createGroupBox("Start Menu & Recent Items");

        const toggle = document.createElement("input");
        toggle.type = "checkbox";
        toggle.checked = showRecentVal;
        toggle.onchange = async () => {
            window.showRecent = toggle.checked;
            await saveSetting("showRecentItems", toggle.checked);
            window.dispatchEvent(new Event("recent-updated"));
        };

        const label = document.createElement("label");
        label.className = "settings-check-label";
        label.append(toggle, document.createTextNode("Show Recent Items in Start Menu"));

        const clearRow = document.createElement("div");
        clearRow.className = "settings-row";

        const clearBtn = document.createElement("button");
        clearBtn.type = "button";
        clearBtn.textContent = "Clear Recent History";
        clearBtn.onclick = () => {
            showConfirm(content, "最近使った項目を削除しますか？", () => {
                clearRecent();
            });
        };
        clearRow.appendChild(clearBtn);
        recentGroup.body.append(label, clearRow);

        // 2. 設定初期化（下部の独立した危険操作枠へ分離）
        const dangerGroup = createGroupBox("Factory Reset");
        const dangerDesc = document.createElement("div");
        dangerDesc.className = "settings-muted";
        dangerDesc.textContent = "配色・壁紙・アニメーション・ユーザー名など、すべてのシステム設定を初期値に戻します（仮想FS上のファイルは消去されません）。";

        const resetRow = document.createElement("div");
        resetRow.className = "settings-row";

        const resetAll = document.createElement("button");
        resetAll.type = "button";
        resetAll.textContent = "Reset All Settings";
        resetAll.className = "settings-danger-btn";

        resetAll.onclick = () => {
            showConfirm(content, "全ての設定を初期化しますか？", async () => {
                try {
                    const db = await getDB();
                    const tx = db.transaction(STORE, "readwrite");
                    tx.objectStore(STORE).clear();
                    await new Promise((resolve, reject) => {
                        tx.oncomplete = () => resolve();
                        tx.onerror = () => reject(tx.error);
                        tx.onabort = () => reject(tx.error);
                    });
                    invalidateSettingCache(null);

                    themeColor = DEFAULT_COLOR;
                    themeColor2 = null;
                    inactiveThemeColor = "gray";
                    inactiveThemeColor2 = null;
                    window.showRecent = true;

                    await saveSetting("titlebarColor", DEFAULT_COLOR);
                    await saveSetting("titlebarColor2", null);
                    await saveSetting("inactiveTitlebarColor", "gray");
                    await saveSetting("inactiveTitlebarColor2", null);
                    await saveSetting("desktopColor", null);
                    await saveSetting("wallpaperUrl", null);
                    await saveSetting("wallpaperStyle", "fill");
                    await saveSetting("showRecentItems", true);
                    await saveSetting("windowAnimationEnabled", true);
                    await saveSetting("userName", "Admin");

                    applyDesktopBackground();
                    window.nexser?.windowAPI.setAnimationEnabled(true);
                    window.nexser?.windowAPI.refreshTopWindow();
                    window.dispatchEvent(new Event("recent-updated"));

                    window.nexser?.windowAPI.alertWindow("全ての設定が初期化されました。", {
                        title: "Settings",
                        parentWin: content.closest(".window")
                    });

                    if (toggle) toggle.checked = true;
                } catch (e) {
                    console.error("Reset failed:", e);
                    window.nexser?.windowAPI.alertWindow("初期化に失敗しました", {
                        title: "Settings",
                        parentWin: content.closest(".window")
                    });
                }
            });
        };

        resetRow.appendChild(resetAll);
        dangerGroup.body.append(dangerDesc, resetRow);

        stack.append(recentGroup.box, dangerGroup.box);
        root.appendChild(stack);
    }

    // 単位変換
    function formatBytes(bytes) {
        if (bytes === 0) return "0.00 B";
        const k = 1024;
        const dm = 2;
        const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        const res = parseFloat((bytes / Math.pow(k, i)).toFixed(dm));
        return `${res.toFixed(dm)} ${sizes[i]}`;
    }

    /* ---------- System ---------- */
    async function renderSystem(root) {
        root.innerHTML = "";

        const stack = document.createElement("div");
        stack.className = "settings-stack";

        const infoGroup = createGroupBox("System Information");
        const info = document.createElement("div");
        info.className = "settings-sysinfo-grid";
        infoGroup.body.appendChild(info);

        const storageBox = document.createElement("div");
        storageBox.className = "settings-stack";

        stack.append(infoGroup.box, storageBox);
        root.appendChild(stack);

        let activeStorageWorker = null;

        // 進捗バーUI生成ヘルパー
        function showStorageProgress() {
            storageBox.innerHTML = `
                <div style="padding: 8px; background: #c0c0c0; border: 1px inset #808080;">
                    <div id="storage-progress-label" style="font-size: 12px; margin-bottom: 4px; font-weight: bold;">
                        ストレージ情報を読み込み中... (0%)
                    </div>
                    <div style="width: 100%; height: 16px; background: #fff; border: 1px inset #808080; padding: 1px; box-sizing: border-box;">
                        <div id="storage-progress-bar" style="width: 0%; height: 100%; background: #000080; transition: width 0.12s linear;"></div>
                    </div>
                    <div id="storage-progress-detail" style="font-size: 11px; color: #333; margin-top: 4px; font-family: monospace; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                        Initializing storage scanner...
                    </div>
                </div>
            `;
            return {
                update(percent, detail) {
                    const labelEl = storageBox.querySelector("#storage-progress-label");
                    const barEl = storageBox.querySelector("#storage-progress-bar");
                    const detailEl = storageBox.querySelector("#storage-progress-detail");
                    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
                    if (labelEl) labelEl.textContent = `ストレージ情報を読み込み中... (${clamped}%)`;
                    if (barEl) barEl.style.width = `${clamped}%`;
                    if (detailEl && detail) detailEl.textContent = detail;
                }
            };
        }

        // 個別ストアの削除機能
        async function clearStore(storeName) {
            const parentWin = root.closest(".window");
            showConfirm(root, `${storeName} のデータをすべて削除しますか？`, async () => {
                try {
                    const db = await getDB();
                    await new Promise((resolve, reject) => {
                        const tx = db.transaction(storeName, "readwrite");
                        tx.objectStore(storeName).clear();
                        tx.oncomplete = () => resolve();
                        tx.onerror = () => reject(tx.error || new Error("Clear failed"));
                        tx.onabort = () => reject(tx.error || new Error("Clear aborted"));
                    });
                    window.nexser?.windowAPI.alertWindow(`${storeName} を空にしました。`, {
                        title: "Settings",
                        parentWin
                    });
                    renderStorage();
                } catch (e) {
                    window.nexser?.windowAPI.alertWindow("削除に失敗しました。", {
                        title: "Settings",
                        parentWin
                    });
                }
            });
        }

        // Worker 経由で新DB形式のサイズ・内訳とリアルタイム進捗を取得
        async function getStoreSizes(onProgress) {
            if (activeStorageWorker) {
                activeStorageWorker.terminate();
                activeStorageWorker = null;
            }

            return new Promise((resolve) => {
                const worker = new Worker(new URL("./worker/settings-worker.js", import.meta.url), { type: "module" });
                activeStorageWorker = worker;

                worker.onmessage = (e) => {
                    const msg = e.data;
                    if (msg.type === "PROGRESS") {
                        onProgress?.(msg.percent, msg.detail);
                        return;
                    }

                    worker.terminate();
                    if (activeStorageWorker === worker) activeStorageWorker = null;

                    if (msg.success) {
                        resolve({ sizes: msg.sizes || {}, breakdown: msg.breakdown || {} });
                    } else {
                        console.error("[Settings Worker] failed:", msg.error);
                        resolve({ sizes: {}, breakdown: {} });
                    }
                };

                worker.onerror = (err) => {
                    console.error("[Settings Worker] error:", err);
                    worker.terminate();
                    if (activeStorageWorker === worker) activeStorageWorker = null;
                    resolve({ sizes: {}, breakdown: {} });
                };

                worker.postMessage({ type: "GET_STORE_SIZES" });
            });
        }

        async function renderStorage() {
            if (!document.body.contains(root) || currentTabId !== "system") return;

            const progressUI = showStorageProgress();
            const { sizes, breakdown } = await getStoreSizes((pct, detail) => {
                if (document.body.contains(storageBox) && currentTabId === "system") {
                    progressUI.update(pct, detail);
                }
            });
            const { quota } = await getStorageInfo();

            // 非同期処理を待っている間にタブが切り替わったり閉じられたら、処理を中断するガード
            if (!document.body.contains(storageBox) || currentTabId !== "system") return;

            const frag = document.createDocumentFragment();
            let virtualUsedBytes = 0;

            const storageGroup = createGroupBox("Storage Properties (C:)");
            const storage_colors = ["#000080", "#008080", "#800080", "#008000", "#808000", "#4682B4", "#D2691E"];

            const listTable = document.createElement("div");
            listTable.style.cssText = "font-size: 12px; background: #fff; padding: 4px 6px;";
            listTable.className = "border";

            let colorIdx = 0;
            for (const [name, bytes] of Object.entries(sizes)) {
                virtualUsedBytes += bytes;
                const currentColor = storage_colors[colorIdx % storage_colors.length];

                const row = document.createElement("div");
                row.style.cssText = "display:flex; justify-content:space-between; align-items:center; gap:8px; padding:4px 0; border-bottom:1px dashed #d0d0d0;";

                const nameWrapper = document.createElement("div");
                nameWrapper.style.cssText = "display:flex; flex-direction:column; min-width:0;";

                const nameTop = document.createElement("div");
                nameTop.style.cssText = "display:flex; align-items:center;";

                const colorChip = document.createElement("div");
                colorChip.style.cssText = `width: 10px; height: 10px; background-color: ${currentColor}; margin-right: 6px; border: 1px solid #000; flex-shrink: 0;`;

                const nameSpan = document.createElement("span");
                nameSpan.textContent = name;
                nameSpan.style.fontWeight = "bold";

                nameTop.append(colorChip, nameSpan);
                nameWrapper.appendChild(nameTop);

                if (name === "kv" && typeof breakdown.kvNodes === "number") {
                    const sub = document.createElement("span");
                    sub.style.cssText = "font-size: 10px; color: #555; margin-left: 16px;";
                    sub.textContent = `階層ノード (fs_node): ${breakdown.kvNodes}件 (${formatBytes(breakdown.kvNodeBytes || 0)})`;
                    nameWrapper.appendChild(sub);
                } else if (name === "files" && typeof breakdown.externalFileCount === "number") {
                    const sub = document.createElement("span");
                    sub.style.cssText = "font-size: 10px; color: #555; margin-left: 16px;";
                    sub.textContent = `外部実データ: ${breakdown.externalFileCount}件 / チャンク: ${breakdown.chunkCount || 0}個`;
                    nameWrapper.appendChild(sub);
                }

                const rightSide = document.createElement("div");
                rightSide.style.cssText = "display:flex; align-items:center; gap:8px; flex-shrink:0;";
                const sizeSpan = document.createElement("span");
                sizeSpan.style.cssText = "font-size:12px; font-family:monospace;";
                sizeSpan.textContent = formatBytes(bytes);
                rightSide.appendChild(sizeSpan);

                const PROTECTED_STORES = new Set(["settings", "kv", "files"]);
                if (!PROTECTED_STORES.has(name)) {
                    const delBtn = document.createElement("button");
                    delBtn.type = "button";
                    delBtn.textContent = "Clear";
                    delBtn.style.cssText = "font-size:11px; padding:1px 6px;";
                    delBtn.onclick = () => clearStore(name);
                    rightSide.appendChild(delBtn);
                } else {
                    const protectedLabel = document.createElement("span");
                    protectedLabel.textContent = "Protected";
                    protectedLabel.style.cssText = "font-size: 11px; color: #777; font-style: italic;";
                    rightSide.appendChild(protectedLabel);
                }

                row.append(nameWrapper, rightSide);
                listTable.appendChild(row);
                colorIdx++;
            }

            const freeSpace = Math.max(0, quota - virtualUsedBytes);
            const usedRatio = quota > 0 ? (virtualUsedBytes / quota) : 0;
            const finalPercent = (usedRatio * 100).toFixed(4);

            const radius = 12.5;
            const strokeWidth = 12.5;
            const innerRadius = radius - (strokeWidth / 2);
            const circumference = 2 * Math.PI * innerRadius;

            let pieCircles = "";
            let cumulativeRatio = 0;
            let pieColorIdx = 0;

            for (const [name, bytes] of Object.entries(sizes)) {
                if (bytes > 0) {
                    let itemRatio = bytes / quota;
                    const minRatio = 0.025;
                    if (itemRatio > 0 && itemRatio < minRatio) {
                        itemRatio = minRatio;
                    }
                    const itemLength = itemRatio * circumference;
                    const offset = -(cumulativeRatio * circumference);

                    pieCircles += `
            <circle cx="16" cy="16" r="${innerRadius}" fill="none" 
                    stroke="${storage_colors[pieColorIdx % storage_colors.length]}" 
                    stroke-width="${strokeWidth}" 
                    stroke-dasharray="${itemLength} ${circumference}" 
                    stroke-dashoffset="${offset}" />`;
                    cumulativeRatio += itemRatio;
                }
                pieColorIdx++;
            }

            const overviewRow = document.createElement("div");
            overviewRow.className = "settings-storage-overview";

            const pieContainer = document.createElement("div");
            pieContainer.style.cssText = "display:flex; justify-content:center; flex-shrink:0;";
            pieContainer.innerHTML = `
        <svg width="88" height="88" viewBox="0 0 32 32" style="transform: rotate(-90deg);">
            <circle cx="16" cy="16" r="${radius}" fill="#FF00FF" />
            ${pieCircles}
            <circle cx="16" cy="16" r="${radius}" fill="none" stroke="#000" stroke-width="0.25" />
        </svg>
    `;

            const statsBox = document.createElement("div");
            statsBox.style.cssText = "flex: 1 1 200px; padding: 6px 8px; background: #fff; box-sizing: border-box;";
            statsBox.className = "border";
            statsBox.innerHTML = `
        <div style="display:flex; align-items:center; margin-bottom:4px; font-size:12px; color:#000080;">
            <div style="width:10px; height:10px; background:#000080; margin-right:6px; border:1px solid #000;"></div>
            <span style="flex:1;">Used space:</span>
            <span style="font-weight:bold; font-family:monospace;">${formatBytes(virtualUsedBytes)}</span>
        </div>
        <div style="display:flex; align-items:center; margin-bottom:4px; font-size:12px; color:#a000a0;">
            <div style="width:10px; height:10px; background:#FF00FF; margin-right:6px; border:1px solid #000;"></div>
            <span style="flex:1;">Free space:</span>
            <span style="font-family:monospace;">${formatBytes(freeSpace)}</span>
        </div>
        <div style="border-top:1px solid #808080; margin:5px 0;"></div>
        <div style="display:flex; justify-content:space-between; font-size:12px; font-weight:bold;">
            <span>Capacity:</span>
            <span style="font-family:monospace;">${formatBytes(quota)}</span>
        </div>
    `;
            overviewRow.append(pieContainer, statsBox);

            const barContainer = document.createElement("div");
            const barBg = document.createElement("div");
            barBg.style.cssText = "width:100%; height:16px; background:#eee; position:relative; display:flex; overflow:hidden;";
            barBg.className = "border";

            let barColorIdx = 0;
            for (const [name, bytes] of Object.entries(sizes)) {
                if (bytes > 0) {
                    const segmentWidth = (bytes / quota) * 100;
                    const segment = document.createElement("div");
                    segment.style.cssText = `width: ${segmentWidth}%; height: 100%; background-color: ${storage_colors[barColorIdx % storage_colors.length]}; transition: opacity 0.2s;`;
                    segment.title = `${name}: ${formatBytes(bytes)}`;
                    segment.onmouseover = () => segment.style.opacity = "0.8";
                    segment.onmouseout = () => segment.style.opacity = "1";
                    barBg.appendChild(segment);
                }
                barColorIdx++;
            }

            const gridOverlay = document.createElement("div");
            gridOverlay.style.cssText = "position: absolute; top: 0; left: 0; width: 100%; height: 100%; background-image: linear-gradient(90deg, rgba(255,255,255,0.2) 1px, transparent 1px); background-size: 5% 100%; pointer-events: none;";
            barBg.appendChild(gridOverlay);
            barContainer.appendChild(barBg);

            const percentLabel = document.createElement("div");
            percentLabel.style.cssText = "text-align:right; font-size:11px; font-weight:bold; color:#000080; margin-top:2px; font-family:monospace;";
            percentLabel.textContent = `${finalPercent}% Used`;
            barContainer.appendChild(percentLabel);

            storageGroup.body.append(overviewRow, barContainer, listTable);
            frag.appendChild(storageGroup.box);

            // ==========================================
            // システム診断・クリーンアップツールUI
            // ==========================================
            const toolsGroup = createGroupBox("System Maintenance & Repair");
            const toolsSection = toolsGroup.body;
            toolsSection.innerHTML = `
        <div class="settings-row">
            <button type="button" id="btn-scan">Scan System</button>
            <button type="button" id="btn-clean" style="background:#2d7a2d; color:#fff;" disabled>Run Cleanup & Repair</button>
        </div>
        <div id="maintenance-console" class="border" style="background:#000; color:#0f0; font-family:monospace; font-size:11px; padding:6px; height:86px; overflow-y:auto; line-height:1.45;">
            システムは正常です。スキャンを実行してください。
        </div>
    `;
            frag.appendChild(toolsGroup.box);

            const btnScan = toolsSection.querySelector("#btn-scan");
            const btnClean = toolsSection.querySelector("#btn-clean");
            const consoleBox = toolsSection.querySelector("#maintenance-console");
            let lastReport = null;

            btnScan.onclick = async () => {
                if (btnScan.disabled) return;
                btnScan.disabled = true;
                btnClean.disabled = true;
                consoleBox.textContent = "Scanning system structure and temporary files...";

                try {
                    const { diagnoseAndCleanFS } = await import("../fs.js");
                    await new Promise(r => setTimeout(r, 300));
                    if (!document.body.contains(consoleBox) || currentTabId !== "system") return;

                    lastReport = await diagnoseAndCleanFS(false);
                    if (!document.body.contains(consoleBox) || currentTabId !== "system") return;

                    if (lastReport.logs.length === 0) {
                        consoleBox.textContent = "◇ スキャン完了: 検出された問題や不要なデータはありません。システムは完全にクリーンです。";
                        btnClean.disabled = true;
                    } else {
                        const lines = ["<b>◇ スキャン結果:</b>"];
                        lastReport.logs.forEach(log => {
                            const safeLog = escapeHTML(log);
                            if (log.includes("【警告】")) {
                                lines.push(`> <span style="color: #ff4d4d; font-weight: bold;">[破損検知] ${safeLog}</span>`);
                            } else {
                                lines.push(`> <span style="color: #ffb300;">${safeLog}</span>`);
                            }
                        });
                        if (lastReport.garbageNames && lastReport.garbageNames.length > 0) {
                            lines.push(`> <span style="color: #aaa;">[詳細] ゴミ箱内ファイル: ${escapeHTML(lastReport.garbageNames.join(", "))}</span>`);
                        }
                        const orphanCount = lastReport.orphanFiles || 0;
                        lines.push(`<br><span style="color: #0f0;">[要アクション] 不要項目: ${lastReport.garbageItems}件 (孤立データ: ${orphanCount}件) / システム破損: ${lastReport.corruptionDetected ? "あり (要修復)" : "なし"}</span>`);
                        consoleBox.innerHTML = lines.join("<br>");
                        btnClean.disabled = false;
                    }
                    consoleBox.scrollTop = consoleBox.scrollHeight;
                } catch (err) {
                    if (document.body.contains(consoleBox)) {
                        consoleBox.textContent = `[エラー] スキャンに失敗しました: ${err?.message || err}`;
                    }
                } finally {
                    if (document.body.contains(btnScan)) {
                        btnScan.disabled = false;
                    }
                }
            };

            btnClean.onclick = () => {
                const msg = lastReport?.corruptionDetected
                    ? "データ破損が検出されています。システムファイルを修復し、ゴミ箱・孤立データをクリーンアップしてもよろしいですか？"
                    : "ゴミ箱を空にして孤立・一時データをクリーンアップしますか？";

                showConfirm(root, msg, async () => {
                    btnScan.disabled = true;
                    btnClean.disabled = true;
                    consoleBox.textContent = "Executing system maintenance...";

                    try {
                        const { diagnoseAndCleanFS } = await import("../fs.js");
                        const finalReport = await diagnoseAndCleanFS(true);
                        if (!document.body.contains(consoleBox) || currentTabId !== "system") return;

                        const lines = ["<b>[メンテナンス完了]</b>"];
                        finalReport.logs.forEach(log => {
                            lines.push(`<span style="color:#fff;">> ${escapeHTML(log)}</span>`);
                        });
                        if (finalReport.garbageNames && finalReport.garbageNames.length > 0) {
                            lines.push(`> <span style="color: #aaa;">[詳細] 削除されたゴミ箱ファイル: ${escapeHTML(finalReport.garbageNames.join(", "))}</span>`);
                        }
                        lines.push("システム構造の最適化とクリーンアップが成功しました。");
                        consoleBox.innerHTML = lines.join("<br>");
                        consoleBox.scrollTop = consoleBox.scrollHeight;

                        if (finalReport.garbageItems > 0 || (finalReport.orphanFiles || 0) > 0 || finalReport.corruptionDetected) {
                            renderStorage();
                        }
                    } catch (err) {
                        if (document.body.contains(consoleBox)) {
                            consoleBox.textContent = `[エラー] メンテナンスに失敗しました: ${err?.message || err}`;
                        }
                    } finally {
                        if (document.body.contains(btnScan)) {
                            btnScan.disabled = false;
                        }
                    }
                });
            };

            storageBox.replaceChildren(frag);
        }

        async function updateInfo() {
            if (!document.body.contains(info)) return;

            const rows = [
                ["OS Version", "Nexser OS v0.1.0"],
                ["Build Date", "2026-01-21"],
                ["Uptime", `${((Date.now() - (window.bootTime || Date.now())) / 1000).toFixed(1)} s`],
                ["Open Windows", `${document.querySelectorAll(".window").length}`]
            ];
            if (performance.memory) {
                rows.push(["JS Heap", `${(performance.memory.usedJSHeapSize / 1024 / 1024).toFixed(1)} MB`]);
            }

            info.innerHTML = rows.map(([k, v]) => `
                <div class="settings-sysinfo-item">
                    <span style="color:#444;">${escapeHTML(k)}:</span>
                    <span style="font-weight:bold; font-family:monospace;">${escapeHTML(v)}</span>
                </div>
            `).join("");
        }

        let storageUpdateTimer = null;

        const onFsUpdated = () => {
            // 【安全策】rootが画面から消えていたら即座にイベントリスナー自体を自爆解除する
            if (!document.body.contains(root)) {
                window.removeEventListener("fs-updated", onFsUpdated);
                if (storageUpdateTimer) clearTimeout(storageUpdateTimer);
                return;
            }

            const win = root.closest(".window");
            if (!win || win.style.display === "none" || win.dataset.minimized === "true") {
                return;
            }

            if (currentTabId !== "system") return;

            if (storageUpdateTimer) clearTimeout(storageUpdateTimer);

            storageUpdateTimer = setTimeout(() => {
                if (document.body.contains(root) && currentTabId === "system") {
                    renderStorage();
                }
                storageUpdateTimer = null;
            }, 500);
        };

        window.addEventListener("fs-updated", onFsUpdated);

        updateInfo();
        renderStorage();

        const infoTimer = setInterval(() => {
            // タブ切り替えや終了時にタイマーを自動停止
            if (!document.body.contains(root) || currentTabId !== "system") {
                clearInterval(infoTimer);
                return;
            }
            updateInfo();
        }, 5000);

        bodyEl._cleanup = () => {
            clearInterval(infoTimer);
            if (storageUpdateTimer) clearTimeout(storageUpdateTimer);
            if (activeStorageWorker) {
                activeStorageWorker.terminate();
                activeStorageWorker = null;
            }
            window.removeEventListener("fs-updated", onFsUpdated);
        };

    }

    return {
        isTabApp: true,
        dispose: () => {
            if (bodyEl._cleanup) {
                bodyEl._cleanup();
            }
        }
    };
}

// 起動時および再構築時の背景適用
applyDesktopBackground();
if (!window._desktopBackgroundInitialized) {
    window.addEventListener("desktop-ready", applyDesktopBackground);
    window._desktopBackgroundInitialized = true;
}