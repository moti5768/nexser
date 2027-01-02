// Browser.js
import { resolveFS, readFileContent, getUniqueName } from "../fs-utils.js";
import { setupRibbon } from "../ribbon.js";
import { attachContextMenu } from "../context-menu.js";

export default async function BrowserApp(root, options = {}) {
    const { path, url, syscall } = options;
    const winAPI = options.windowAPI || window.nexser?.windowAPI;
    const win = root.closest(".window");
    const DEFAULT_HOME_URL = "https://www.google.com/webhp?igu=1";
    const DEFAULT_BOOKMARKS = [
        { id: "bm_default_google", title: "Google", url: "https://www.google.com/webhp?igu=1" },
        { id: "bm_default_wiki", title: "Wikipedia", url: "https://ja.wikipedia.org/" }
    ];
    const MAX_VISIT_HISTORY = 50;

    let filePath = path || null;
    const baseTitle = "Browser";

    // --- ブラウザ設定の永続化ヘルパー（syscall 優先 / kernelAPI.settings フォールバック） ---
    const loadBrowserSetting = async (key, defaultValue) => {
        try {
            if (typeof syscall?.loadSetting === "function") {
                const val = await syscall.loadSetting(key, defaultValue);
                return val === undefined || val === null ? defaultValue : val;
            }
            if (typeof window.nexser?.kernelAPI?.settings?.load === "function") {
                const val = await window.nexser.kernelAPI.settings.load(`browser_${key}`, defaultValue);
                return val === undefined || val === null ? defaultValue : val;
            }
        } catch (err) {
            console.warn(`[Browser] Failed to load setting (${key}):`, err);
        }
        return defaultValue;
    };

    const saveBrowserSetting = async (key, value) => {
        try {
            if (typeof syscall?.saveSetting === "function") {
                await syscall.saveSetting(key, value);
                return;
            }
            if (typeof window.nexser?.kernelAPI?.settings?.save === "function") {
                await window.nexser.kernelAPI.settings.save(`browser_${key}`, value);
            }
        } catch (err) {
            console.warn(`[Browser] Failed to save setting (${key}):`, err);
        }
    };

    const [savedHomeUrl, savedBookmarks, savedShowBookmarkBar, savedVisitHistory] = await Promise.all([
        loadBrowserSetting("homeUrl", DEFAULT_HOME_URL),
        loadBrowserSetting("bookmarks", null),
        loadBrowserSetting("showBookmarkBar", true),
        loadBrowserSetting("visitHistory", [])
    ]);

    let homeUrl = (typeof savedHomeUrl === "string" && savedHomeUrl.trim())
        ? savedHomeUrl.trim()
        : DEFAULT_HOME_URL;
    const getHomeUrl = () => homeUrl || DEFAULT_HOME_URL;

    let bookmarks = Array.isArray(savedBookmarks)
        ? savedBookmarks.filter(b => b && typeof b.url === "string" && b.url.trim())
        : DEFAULT_BOOKMARKS.map(b => ({ ...b }));
    let showBookmarkBar = savedShowBookmarkBar !== false && savedShowBookmarkBar !== "false";
    let visitHistory = Array.isArray(savedVisitHistory)
        ? savedVisitHistory.filter(h => h && typeof h.url === "string" && h.url.trim()).slice(0, MAX_VISIT_HISTORY)
        : [];

    // --- Base64デコード用ヘルパー関数 ---
    const getDecodedContent = (content) => {
        if (typeof content !== "string") return "";
        if (content.startsWith("data:")) {
            try {
                const base64Index = content.indexOf(";base64,");
                if (base64Index !== -1) {
                    const base64 = content.substring(base64Index + 8);
                    const binary = atob(base64);
                    const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
                    return new TextDecoder().decode(bytes);
                }
            } catch (e) {
                console.error("Base64 decode error:", e);
            }
        }
        return content;
    };

    // --- YouTubeのURLを埋め込み用(embed)に変換するヘルパー関数（watch / youtu.be / shorts / live 対応） ---
    const convertYouTubeUrl = (urlStr) => {
        try {
            const parsed = new URL(urlStr);
            const host = parsed.hostname.replace(/^www\./i, "").toLowerCase();
            let videoId = null;

            if (host === "youtube.com" || host === "m.youtube.com") {
                if (parsed.pathname === "/watch") {
                    videoId = parsed.searchParams.get("v");
                } else if (parsed.pathname.startsWith("/shorts/") || parsed.pathname.startsWith("/live/")) {
                    videoId = parsed.pathname.split("/")[2] || null;
                }
            } else if (host === "youtu.be") {
                videoId = parsed.pathname.slice(1).split("/")[0] || null;
            }

            if (videoId) {
                const startParam = parsed.searchParams.get("t") || parsed.searchParams.get("start");
                const startSec = startParam ? parseInt(startParam, 10) : NaN;
                const query = !Number.isNaN(startSec) && startSec > 0 ? `?start=${startSec}` : "";
                return `https://www.youtube.com/embed/${encodeURIComponent(videoId)}${query}`;
            }
        } catch (_) {
            // URLパースエラー時はそのまま返す
        }
        return urlStr;
    };

    // --- オムニボックス入力（URL / 検索キーワード）の正規化 ---
    const normalizeUserInputToUrl = (rawInput) => {
        const trimmed = String(rawInput ?? "").trim();
        if (!trimmed) return getHomeUrl();

        if (/^(javascript|vbscript):/i.test(trimmed)) {
            return "about:blank";
        }
        if (/^about:/i.test(trimmed)) {
            return trimmed;
        }
        if (/^https?:\/\//i.test(trimmed)) {
            return convertYouTubeUrl(trimmed);
        }

        const hasSpaces = /\s/.test(trimmed);
        const isLocalHostOrIp = /^(localhost|\d{1,3}(?:\.\d{1,3}){3})(:\d+)?(\/.*)?$/i.test(trimmed);
        const looksLikeDomain = !hasSpaces && /^[a-z0-9-]+(\.[a-z0-9-]+)+(?::\d+)?(\/.*)?$/i.test(trimmed);

        if (isLocalHostOrIp) {
            return convertYouTubeUrl(`http://${trimmed}`);
        }
        if (looksLikeDomain) {
            return convertYouTubeUrl(`https://${trimmed}`);
        }

        return `https://www.google.com/search?igu=1&q=${encodeURIComponent(trimmed)}`;
    };

    // --- URLやパスからタブの見出しを生成 ---
    const deriveTabTitle = (displayUrl, explicitTitle = "") => {
        if (explicitTitle && explicitTitle.trim()) return explicitTitle.trim();
        const str = String(displayUrl || "").trim();
        if (!str || str === "about:blank") return "新しいタブ";
        if (/^c:[\\/]/i.test(str)) {
            return str.split(/[\\/]/).pop() || str;
        }
        try {
            const parsed = new URL(str);
            const host = parsed.hostname.replace(/^www\./i, "");
            if (host.includes("google.") && parsed.pathname === "/search") {
                const q = parsed.searchParams.get("q");
                if (q) return `${q} - Google 検索`;
            }
            if (host.includes("google.") && parsed.pathname.startsWith("/webhp")) {
                return "Google";
            }
            if (host.includes("youtube.com") && parsed.pathname.startsWith("/embed/")) {
                return "YouTube";
            }
            return host || str;
        } catch (_) {
            return str.slice(0, 32);
        }
    };

    // --- 仮想FSファイル（.html / .url）およびURL/検索語の共通解決 ---
    const resolveSourceInput = async (rawInput, tabBlobUrls) => {
        const home = getHomeUrl();
        if (rawInput && typeof rawInput === "object" && "frameSrc" in rawInput) {
            return {
                displayUrl: rawInput.displayUrl || home,
                frameSrc: rawInput.frameSrc || home,
                title: deriveTabTitle(rawInput.displayUrl, rawInput.title || "")
            };
        }

        const rawStr = String(rawInput ?? "").trim();
        if (!rawStr || rawStr.toLowerCase().endsWith("browser.app")) {
            return {
                displayUrl: home,
                frameSrc: home,
                title: deriveTabTitle(home)
            };
        }

        if (/^c:[\\/]/i.test(rawStr)) {
            const node = resolveFS(rawStr);
            if (node && node.type === "file") {
                let text = "";
                try {
                    const rawData = syscall?.readFile
                        ? await syscall.readFile(rawStr)
                        : await readFileContent(rawStr);
                    if (rawData instanceof Blob) {
                        text = await rawData.text();
                    } else if (rawData instanceof ArrayBuffer || ArrayBuffer.isView(rawData)) {
                        text = new TextDecoder().decode(rawData);
                    } else if (rawData !== null && rawData !== undefined) {
                        text = String(rawData);
                    }
                } catch (e) {
                    console.error("[Browser] Failed to read FS file:", e);
                }

                const decoded = getDecodedContent(text);
                const fileName = rawStr.split(/[\\/]/).pop() || rawStr;

                if (/\.(html?|svg)$/i.test(rawStr)) {
                    const mime = /\.svg$/i.test(rawStr) ? "image/svg+xml;charset=utf-8" : "text/html;charset=utf-8";
                    const blobUrl = URL.createObjectURL(new Blob([decoded], { type: mime }));
                    tabBlobUrls?.add(blobUrl);
                    return { displayUrl: rawStr, frameSrc: blobUrl, title: fileName };
                }

                if (decoded.includes("URL=")) {
                    const match = decoded.match(/URL=(.+)/i);
                    const extracted = normalizeUserInputToUrl(match ? match[1].trim() : decoded.trim());
                    return { displayUrl: extracted, frameSrc: extracted, title: fileName.replace(/\.url$/i, "") };
                }
            }
        }

        const normalized = normalizeUserInputToUrl(rawStr);
        return {
            displayUrl: normalized,
            frameSrc: normalized,
            title: deriveTabTitle(normalized)
        };
    };

    const initialLaunchTarget = (filePath && !filePath.toLowerCase().endsWith("browser.app") && resolveFS(filePath)?.type === "file")
        ? filePath
        : (url || getHomeUrl());

    // コンテンツエリアのオーバーフロー制御
    const contentEl = win?.querySelector(".content");
    if (contentEl) contentEl.style.overflow = "hidden";

    /* =========================
       UI 構築（タブバー＋ツールバー＋マルチiframe領域）
    ========================== */
    root.innerHTML = `
        <div class="browser-tabbar" style="display: flex; align-items: flex-end; gap: 2px; padding: 3px 4px 0; background: #B0B4B8; border-bottom: 1px solid #808080; user-select: none; flex-shrink: 0;">
            <div class="browser-tabs-scroll scrollbar-none" style="display: flex; align-items: flex-end; gap: 2px; flex: 1 1 auto; min-width: 0; overflow-x: auto; overflow-y: hidden;"></div>
            <button type="button" class="browser-new-tab button" style="width: 24px; height: 22px; margin-bottom: 2px; padding: 0; font-size: 13px; font-weight: bold; flex-shrink: 0; cursor: pointer;" data-tooltip="新しいタブ (Ctrl+T)">+</button>
        </div>
        <div class="browser-toolbar" style="display: flex; padding: 4px; background: #C3C7CB; border-bottom: 1px solid #808080; align-items: center; gap: 4px; user-select: none; flex-shrink: 0;">
            <button type="button" class="browser-back button" style="width: 26px; height: 24px; padding: 0; font-size: 11px; cursor: pointer;" data-tooltip="戻る (Alt+←)">◀</button>
            <button type="button" class="browser-forward button" style="width: 26px; height: 24px; padding: 0; font-size: 11px; cursor: pointer;" data-tooltip="進む (Alt+→)">▶</button>
            <button type="button" class="browser-reload button" style="width: 26px; height: 24px; padding: 0; font-size: 12px; cursor: pointer;" data-tooltip="最新の情報に更新">↻</button>
            <button type="button" class="browser-home button" style="width: 26px; height: 24px; padding: 0; font-size: 12px; cursor: pointer;" data-tooltip="ホーム">🏠</button>
            <span style="font-size: 12px; font-family: 'MS PGothic', sans-serif; margin-left: 2px;">アドレス:</span>
            <div style="flex: 1; min-width: 80px; display: flex; align-items: center; gap: 3px;">
                <input type="text" class="border browser-address" placeholder="URL または検索キーワードを入力..." style="flex: 1; min-width: 60px; height: 24px; padding: 2px 6px; font-size: 12px; background: white; color: black; box-sizing: border-box;" />
                <button type="button" class="browser-nav-badge button" style="display: none; height: 24px; padding: 0 6px; font-size: 11px; color: #000080; background: #e8eef7; white-space: nowrap; flex-shrink: 0; cursor: pointer; align-items: center;"></button>
            </div>
            <button type="button" class="browser-go button" style="height: 24px; padding: 0 10px; font-size: 12px; cursor: pointer;" data-tooltip="移動 / 検索">移動</button>
            <button type="button" class="browser-bookmark-star button" style="width: 26px; height: 24px; padding: 0; font-size: 14px; line-height: 1; cursor: pointer;" data-tooltip="このページをブックマークに追加 (Ctrl+D)">☆</button>
            <button type="button" class="browser-external button" style="width: 26px; height: 24px; padding: 0; font-size: 12px; cursor: pointer;" data-tooltip="新しいブラウザタブで開く（表示できないサイト用）">↗</button>
        </div>
        <div class="browser-bookmarkbar scrollbar-none" style="display: ${showBookmarkBar ? "flex" : "none"}; align-items: center; gap: 3px; padding: 2px 4px; background: #C3C7CB; border-bottom: 1px solid #808080; overflow-x: auto; overflow-y: hidden; user-select: none; flex-shrink: 0; min-height: 24px; box-sizing: border-box;"></div>
        <div class="browser-loading-track" style="height: 2px; width: 100%; background: #C3C7CB; overflow: hidden; flex-shrink: 0;">
            <div class="browser-loading-bar" style="height: 100%; width: 0%; background: #000080; transition: width 0.2s ease;"></div>
        </div>
        <div class="browser-dropzone" style="flex: 1; min-height: 0; position: relative; width: 100%; background: #fff;"></div>
    `;

    root.style.display = "flex";
    root.style.flexDirection = "column";
    root.style.height = "100%";

    const tabsContainer = root.querySelector(".browser-tabs-scroll");
    const newTabBtn = root.querySelector(".browser-new-tab");
    const toolbarEl = root.querySelector(".browser-toolbar");
    const addressInput = root.querySelector(".browser-address");
    const navBadgeEl = root.querySelector(".browser-nav-badge");
    const goBtn = root.querySelector(".browser-go");
    const backBtn = root.querySelector(".browser-back");
    const forwardBtn = root.querySelector(".browser-forward");
    const reloadBtn = root.querySelector(".browser-reload");
    const homeBtn = root.querySelector(".browser-home");
    const bookmarkStarBtn = root.querySelector(".browser-bookmark-star");
    const externalBtn = root.querySelector(".browser-external");
    const bookmarkBarEl = root.querySelector(".browser-bookmarkbar");
    const loadingBar = root.querySelector(".browser-loading-bar");
    const dropZone = root.querySelector(".browser-dropzone");

    // --- マルチタブ＆デュアル履歴（アドレスバー履歴＋iframe内 history.back/forward）管理 ---
    const abortController = new AbortController();
    const { signal } = abortController;
    const IFRAME_SANDBOX = "allow-same-origin allow-scripts allow-popups allow-forms allow-pointer-lock allow-modals allow-downloads";

    const tabs = [];
    const closedTabsStack = [];
    const MAX_CLOSED_TABS = 20;
    let activeTabId = null;
    let tabSeq = 0;
    let lastObservedHistoryLength = window.history.length;
    let jointHistoryOwnerTabId = null;

    function getActiveTab() {
        return tabs.find(t => t.id === activeTabId) || tabs[0] || null;
    }

    function getTabCurrentEntry(tab) {
        if (!tab || tab.historyList.length === 0) {
            const home = getHomeUrl();
            return { displayUrl: home, frameSrc: home, title: deriveTabTitle(home), iframeBackDepth: 0, iframeForwardDepth: 0 };
        }
        return tab.historyList[tab.historyIndex] || tab.historyList[0];
    }

    function isSameOriginFrame(frameEl) {
        if (!frameEl) return false;
        try {
            void frameEl.contentWindow?.location?.href;
            return true;
        } catch (_) {
            return false;
        }
    }

    // iframe 内の SPA (pushState) 等で load が飛ばずに増えた履歴も検知して戻るボタンへ反映
    function syncObservedHistoryDelta(tab = getActiveTab()) {
        const curLen = window.history.length;
        if (curLen <= lastObservedHistoryLength) return;

        const delta = curLen - lastObservedHistoryLength;
        lastObservedHistoryLength = curLen;

        if (!tab || !tab.hasInitialLoad || tab.pendingNavType) return;
        const entry = getTabCurrentEntry(tab);
        entry.iframeBackDepth += delta;
        entry.iframeForwardDepth = 0;
        jointHistoryOwnerTabId = tab.id;
        if (tab.id === activeTabId) {
            updateNavButtons();
        }
    }

    function canTabGoBack(tab) {
        if (!tab) return false;
        const entry = getTabCurrentEntry(tab);
        return tab.historyIndex > 0 || entry.iframeBackDepth > 0;
    }

    function canTabGoForward(tab) {
        if (!tab) return false;
        const entry = getTabCurrentEntry(tab);
        return tab.historyIndex < tab.historyList.length - 1 || entry.iframeForwardDepth > 0;
    }

    function updateNavButtons() {
        const tab = getActiveTab();
        const canBack = canTabGoBack(tab);
        const canForward = canTabGoForward(tab);
        const curDisplay = getTabCurrentEntry(tab).displayUrl;
        const canOpenExternal = /^https?:\/\//i.test(curDisplay);

        backBtn.disabled = !canBack;
        backBtn.classList.toggle("pointer_none", !canBack);
        forwardBtn.disabled = !canForward;
        forwardBtn.classList.toggle("pointer_none", !canForward);

        externalBtn.disabled = !canOpenExternal;
        externalBtn.classList.toggle("pointer_none", !canOpenExternal);

        const canBookmark = Boolean(curDisplay && curDisplay !== "about:blank");
        const bookmarked = canBookmark && Boolean(findBookmarkByUrl(curDisplay));
        bookmarkStarBtn.disabled = !canBookmark;
        bookmarkStarBtn.classList.toggle("pointer_none", !canBookmark);
        bookmarkStarBtn.textContent = bookmarked ? "★" : "☆";
        bookmarkStarBtn.style.color = bookmarked ? "#c58b00" : "#000";
        bookmarkStarBtn.dataset.tooltip = bookmarked
            ? "ブックマークを編集 / 削除 (Ctrl+D)"
            : "このページをブックマークに追加 (Ctrl+D)";

        const entry = getTabCurrentEntry(tab);
        const isCrossOriginSubNav = Boolean(
            tab?.frame &&
            !isSameOriginFrame(tab.frame) &&
            entry.iframeBackDepth > 0
        );
        if (navBadgeEl) {
            navBadgeEl.style.display = isCrossOriginSubNav ? "inline-flex" : "none";
            if (isCrossOriginSubNav) {
                navBadgeEl.textContent = `サイト内 +${entry.iframeBackDepth}`;
                navBadgeEl.dataset.tooltip = `外部サイト内を移動中 (+${entry.iframeBackDepth}) / クリックで起点へ戻る`;
            }
        }
        if (addressInput) {
            const isEditingAddress = document.activeElement === addressInput;
            addressInput.style.color = (!isEditingAddress && isCrossOriginSubNav) ? "#666" : "#000";
            if (isCrossOriginSubNav) {
                addressInput.dataset.tooltip = "起点URL（サイト内を移動中）";
            } else {
                delete addressInput.dataset.tooltip;
            }
        }

        if (tab?.isLoading) {
            reloadBtn.textContent = "✕";
            reloadBtn.dataset.tooltip = "読み込みを中止";
        } else {
            reloadBtn.textContent = "↻";
            reloadBtn.dataset.tooltip = "最新の情報に更新";
        }
    }

    function updateWindowHeaderAndStatus(prefix = null) {
        const tab = getActiveTab();
        if (!tab) return;
        const entry = getTabCurrentEntry(tab);
        const shownTitle = tab.title || entry.title || entry.displayUrl;
        winAPI?.updateWindowTitle(win, `${shownTitle} - ${baseTitle}`, false);

        if (win?._statusBar) {
            const stateLabel = prefix || (tab.isLoading ? "読み込み中" : "完了");
            const extraDepth = entry.iframeBackDepth > 0 ? ` (ページ内履歴 +${entry.iframeBackDepth})` : "";
            win._statusBar.textContent = `${stateLabel}: ${entry.displayUrl}${extraDepth}`;
        }
    }

    function syncLoadingBarUI() {
        const tab = getActiveTab();
        if (!tab || !loadingBar) return;
        if (tab.isLoading) {
            loadingBar.style.transition = "width 0.35s ease";
            loadingBar.style.width = "75%";
        } else {
            loadingBar.style.transition = "none";
            loadingBar.style.width = "0%";
        }
    }

    function setTabLoadingState(tab, loading, statusOverride = null) {
        if (!tab) return;
        tab.isLoading = Boolean(loading);

        if (tab.loadingTimer) {
            clearTimeout(tab.loadingTimer);
            tab.loadingTimer = null;
        }

        if (tab.isLoading) {
            tab.loadingTimer = setTimeout(() => {
                if (tab.isLoading) setTabLoadingState(tab, false);
            }, 12000);
        }

        if (tab.id === activeTabId) {
            updateNavButtons();
            if (tab.isLoading) {
                loadingBar.style.transition = "width 0.35s ease";
                loadingBar.style.width = "75%";
                updateWindowHeaderAndStatus(statusOverride || "読み込み中");
            } else {
                loadingBar.style.transition = "width 0.15s ease";
                loadingBar.style.width = "100%";
                setTimeout(() => {
                    const active = getActiveTab();
                    if (active && !active.isLoading && loadingBar) {
                        loadingBar.style.transition = "none";
                        loadingBar.style.width = "0%";
                    }
                }, 180);
                updateWindowHeaderAndStatus(statusOverride || "完了");
            }
        }
        renderTabBar();
    }

    function renderTabBar() {
        tabsContainer.innerHTML = "";
        const frag = document.createDocumentFragment();

        tabs.forEach((tab) => {
            const isActive = tab.id === activeTabId;
            const entry = getTabCurrentEntry(tab);

            const tabEl = document.createElement("div");
            tabEl.className = isActive ? "browser-tab active" : "browser-tab";
            tabEl.dataset.tabId = tab.id;
            tabEl.dataset.tooltip = `${tab.title || entry.displayUrl}\n${entry.displayUrl}`;
            Object.assign(tabEl.style, {
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                minWidth: "76px",
                maxWidth: "170px",
                height: isActive ? "24px" : "21px",
                padding: "0 4px 0 8px",
                fontSize: "11px",
                fontWeight: isActive ? "bold" : "normal",
                background: isActive ? "#C3C7CB" : "#AEB2B6",
                color: "#000",
                borderTop: "1.5px solid #ffffff",
                borderLeft: "1.5px solid #ffffff",
                borderRight: "1.5px solid #404040",
                borderBottom: isActive ? "1px solid #C3C7CB" : "1px solid #808080",
                marginBottom: isActive ? "-1px" : "0px",
                position: "relative",
                zIndex: isActive ? "2" : "1",
                boxSizing: "border-box",
                cursor: "pointer",
                flexShrink: "0"
            });

            const titleSpan = document.createElement("span");
            titleSpan.textContent = `${tab.isLoading ? "⏳ " : ""}${tab.title || entry.title || "タブ"}`;
            titleSpan.style.cssText = "flex: 1 1 auto; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;";

            const closeTabBtn = document.createElement("button");
            closeTabBtn.type = "button";
            closeTabBtn.textContent = "×";
            closeTabBtn.dataset.tooltip = "タブを閉じる (Ctrl+W)";
            closeTabBtn.style.cssText = "width: 15px; height: 15px; padding: 0; line-height: 13px; font-size: 11px; flex-shrink: 0; cursor: pointer; display: inline-flex; align-items: center; justify-content: center;";
            closeTabBtn.addEventListener("mousedown", (e) => e.stopPropagation());
            closeTabBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                closeTab(tab.id);
            });

            tabEl.addEventListener("mousedown", (e) => {
                if (e.button === 1) {
                    e.preventDefault();
                    e.stopPropagation();
                    closeTab(tab.id);
                    return;
                }
                if (e.button === 0 && tab.id !== activeTabId) {
                    switchTab(tab.id);
                }
            });

            attachContextMenu(tabEl, () => {
                const curIdx = tabs.indexOf(tab);
                return [
                    { label: "新しいタブ (Ctrl+T)", action: () => createTab(getHomeUrl(), { activate: true, focusAddress: true }) },
                    { label: "タブを複製", action: () => duplicateTab(tab) },
                    { label: "再読み込み (Ctrl+R)", action: () => reloadTab(tab) },
                    { label: "---" },
                    { label: "タブを閉じる (Ctrl+W)", action: () => closeTab(tab.id) },
                    {
                        label: "他のタブをすべて閉じる",
                        disabled: tabs.length <= 1,
                        action: () => closeOtherTabs(tab.id)
                    },
                    {
                        label: "右側のタブを閉じる",
                        disabled: curIdx === -1 || curIdx >= tabs.length - 1,
                        action: () => closeTabsToRight(tab.id)
                    },
                    { label: "---" },
                    {
                        label: "閉じたタブを開く (Ctrl+Shift+T)",
                        disabled: closedTabsStack.length === 0,
                        action: () => reopenClosedTab()
                    }
                ];
            });

            tabEl.appendChild(titleSpan);
            tabEl.appendChild(closeTabBtn);
            frag.appendChild(tabEl);
        });

        tabsContainer.appendChild(frag);
    }

    // 同一オリジン（GitHub Pages 内ページ / 仮想FSの .html 等）のURL・SPA遷移・タイトルをリアルタイム同期
    function formatSameOriginDisplayUrl(entry, href, hash = "") {
        if (!href || href === "about:blank") return entry.displayUrl;
        if (href.startsWith("blob:")) {
            const baseLocal = entry.baseDisplayUrl || String(entry.displayUrl || "").split("#")[0];
            return hash ? `${baseLocal}${hash}` : baseLocal;
        }
        if (/^https?:\/\//i.test(href)) {
            return href;
        }
        return entry.displayUrl;
    }

    function attachSameOriginNavigationHooks(tab, frameEl) {
        if (!tab || !frameEl || tab.frame !== frameEl || !isSameOriginFrame(frameEl)) return;

        let cw;
        let doc;
        try {
            cw = frameEl.contentWindow;
            doc = frameEl.contentDocument;
        } catch (_) {
            return;
        }
        if (!cw || cw._nexserBrowserNavHooked) return;
        cw._nexserBrowserNavHooked = true;

        const syncSameOriginUi = (fromPopOrHash = false) => {
            if (tab.frame !== frameEl) return;
            const entry = getTabCurrentEntry(tab);
            let href = "";
            let hash = "";
            let docTitle = "";
            try {
                href = cw.location?.href || "";
                hash = cw.location?.hash || "";
                docTitle = doc?.title?.trim() || "";
            } catch (_) {
                return;
            }

            const nextDisplay = formatSameOriginDisplayUrl(entry, href, hash);
            const changedUrl = nextDisplay !== entry.displayUrl;
            entry.displayUrl = nextDisplay;
            if (docTitle) {
                tab.title = docTitle;
            } else if (changedUrl) {
                tab.title = deriveTabTitle(nextDisplay);
            }

            if (fromPopOrHash && (tab.pendingNavType === "iframe-back" || tab.pendingNavType === "iframe-forward")) {
                tab.pendingNavType = null;
                if (tab.pendingNavTimer) {
                    clearTimeout(tab.pendingNavTimer);
                    tab.pendingNavTimer = null;
                }
                setTabLoadingState(tab, false);
            }

            if (tab.id === activeTabId) {
                if (document.activeElement !== addressInput) {
                    addressInput.value = entry.displayUrl;
                }
                updateNavButtons();
                updateWindowHeaderAndStatus();
            }
            renderTabBar();
        };

        // SPA の pushState / replaceState をフックしてリアルタイム反映
        try {
            const origPushState = cw.history.pushState.bind(cw.history);
            cw.history.pushState = function (...args) {
                const ret = origPushState(...args);
                const entry = getTabCurrentEntry(tab);
                entry.iframeBackDepth++;
                entry.iframeForwardDepth = 0;
                jointHistoryOwnerTabId = tab.id;
                syncSameOriginUi(false);
                return ret;
            };

            const origReplaceState = cw.history.replaceState.bind(cw.history);
            cw.history.replaceState = function (...args) {
                const ret = origReplaceState(...args);
                syncSameOriginUi(false);
                return ret;
            };
        } catch (_) { }

        cw.addEventListener("popstate", () => {
            syncSameOriginUi(true);
        });

        cw.addEventListener("hashchange", () => {
            if (!tab.pendingNavType) {
                const entry = getTabCurrentEntry(tab);
                entry.iframeBackDepth++;
                entry.iframeForwardDepth = 0;
                jointHistoryOwnerTabId = tab.id;
            }
            syncSameOriginUi(true);
        });

        // 動的に書き換わる <title> の追従（軽量監視・ページ切替時に破棄）
        if (tab.titleObserver) {
            try { tab.titleObserver.disconnect(); } catch (_) { }
            tab.titleObserver = null;
        }
        if (doc?.head && typeof MutationObserver === "function") {
            const titleObs = new MutationObserver(() => syncSameOriginUi(false));
            titleObs.observe(doc.head, { subtree: true, childList: true, characterData: true });
            tab.titleObserver = titleObs;
        }
    }

    // タブ専用の <iframe> を生成・差し替え（アドレスバー移動時に window.history を汚さない設計）
    function replaceTabFrame(tab, frameSrc) {
        if (tab.pendingNavTimer) {
            clearTimeout(tab.pendingNavTimer);
            tab.pendingNavTimer = null;
        }
        if (tab.titleObserver) {
            try { tab.titleObserver.disconnect(); } catch (_) { }
            tab.titleObserver = null;
        }
        tab.pendingNavType = null;
        tab.hasInitialLoad = false;

        if (tab.frame) {
            try { tab.frame.src = "about:blank"; } catch (_) { }
            tab.frame.remove();
            tab.frame = null;
        }

        const newFrame = document.createElement("iframe");
        newFrame.className = "browser-frame";
        newFrame.setAttribute("sandbox", IFRAME_SANDBOX);
        Object.assign(newFrame.style, {
            position: "absolute",
            inset: "0",
            width: "100%",
            height: "100%",
            border: "none",
            background: "#fff",
            display: tab.id === activeTabId ? "block" : "none"
        });

        newFrame.addEventListener("load", () => {
            if (tab.frame !== newFrame) return;

            const entry = getTabCurrentEntry(tab);
            const curLen = window.history.length;
            const prevLen = lastObservedHistoryLength;
            const grew = curLen > prevLen;
            const shrank = curLen < prevLen;
            const atCap = curLen >= 50;
            lastObservedHistoryLength = curLen;

            // 同一オリジン時は実タイトル・実URL・SPAフックを同期
            let sameOriginHref = null;
            let sameOriginHash = "";
            let sameOriginTitle = null;
            try {
                sameOriginHref = newFrame.contentWindow?.location?.href || null;
                sameOriginHash = newFrame.contentWindow?.location?.hash || "";
                sameOriginTitle = newFrame.contentDocument?.title?.trim() || null;
            } catch (_) { }

            if (sameOriginHref) {
                attachSameOriginNavigationHooks(tab, newFrame);
            }
            if (sameOriginTitle) {
                tab.title = sameOriginTitle;
            }

            const resolvedDisplay = sameOriginHref
                ? formatSameOriginDisplayUrl(entry, sameOriginHref, sameOriginHash)
                : null;

            if (!tab.hasInitialLoad) {
                // 新規 iframe マウント直後の初回ロード完了
                tab.hasInitialLoad = true;
                if (resolvedDisplay) {
                    entry.displayUrl = resolvedDisplay;
                    if (tab.id === activeTabId && document.activeElement !== addressInput) {
                        addressInput.value = resolvedDisplay;
                    }
                }
            } else if (tab.pendingNavType === "iframe-back" || tab.pendingNavType === "iframe-forward") {
                // 戻る／進むボタン経由のロード完了
                tab.pendingNavType = null;
                if (tab.pendingNavTimer) {
                    clearTimeout(tab.pendingNavTimer);
                    tab.pendingNavTimer = null;
                }
                if (resolvedDisplay) {
                    entry.displayUrl = resolvedDisplay;
                    if (tab.id === activeTabId && document.activeElement !== addressInput) {
                        addressInput.value = resolvedDisplay;
                    }
                }
            } else {
                // iframe 内部でのリンククリック等による遷移を検知し、history.back() 対象として記録
                if (resolvedDisplay && resolvedDisplay !== entry.displayUrl) {
                    entry.displayUrl = resolvedDisplay;
                    if (!sameOriginTitle) tab.title = deriveTabTitle(resolvedDisplay);
                    if (tab.id === activeTabId && document.activeElement !== addressInput) {
                        addressInput.value = resolvedDisplay;
                    }
                    entry.iframeBackDepth++;
                    entry.iframeForwardDepth = 0;
                    jointHistoryOwnerTabId = tab.id;
                } else if (!sameOriginHref && (grew || shrank || entry.iframeForwardDepth > 0 || atCap)) {
                    // 戻る操作後の別リンク遷移（フォワード履歴上書きで length が増えない・減るケース）も確実に捕捉
                    const stepDelta = grew ? (curLen - prevLen) : 1;
                    entry.iframeBackDepth += stepDelta;
                    entry.iframeForwardDepth = 0;
                    jointHistoryOwnerTabId = tab.id;
                }
            }

            setTabLoadingState(tab, false);
            if (tab.id === activeTabId) {
                updateNavButtons();
                updateWindowHeaderAndStatus("完了");
            }
        });

        tab.frame = newFrame;
        dropZone.appendChild(newFrame);
        setTabLoadingState(tab, true);
        newFrame.src = frameSrc;
    }

    // 指定タブのナビゲーション（新規URL / 履歴前後移動）
    async function navigateTab(tab, targetInput, isHistoryNav = false) {
        if (!tab) return;

        let resolved;
        if (isHistoryNav && targetInput && typeof targetInput === "object") {
            resolved = targetInput;
        } else {
            resolved = await resolveSourceInput(targetInput, tab.blobUrls);
        }

        // 非同期解決中にタブ閉鎖またはウィンドウ破棄された場合は孤立 iframe / Blob URL を防ぐ
        if (signal.aborted || !tabs.includes(tab)) {
            if (resolved?.frameSrc?.startsWith("blob:")) {
                try { URL.revokeObjectURL(resolved.frameSrc); } catch (_) { }
            }
            return;
        }

        const cur = getTabCurrentEntry(tab);
        if (!isHistoryNav) {
            if (tab.historyList.length === 0 || resolved.displayUrl !== cur.displayUrl || resolved.frameSrc !== cur.frameSrc) {
                tab.historyList = tab.historyList.slice(0, tab.historyIndex + 1);
                tab.historyList.push({
                    displayUrl: resolved.displayUrl,
                    baseDisplayUrl: String(resolved.displayUrl || "").split("#")[0],
                    frameSrc: resolved.frameSrc,
                    title: resolved.title,
                    iframeBackDepth: 0,
                    iframeForwardDepth: 0
                });
                tab.historyIndex = tab.historyList.length - 1;
            } else {
                cur.iframeBackDepth = 0;
                cur.iframeForwardDepth = 0;
            }
        } else {
            // 履歴リスト間の移動時はページ内履歴カウントを初期化して整合性を保つ
            resolved.iframeBackDepth = 0;
            resolved.iframeForwardDepth = 0;
        }

        tab.title = resolved.title || deriveTabTitle(resolved.displayUrl);

        if (!isHistoryNav) {
            recordVisitHistory(resolved.displayUrl, tab.title);
        }

        if (tab.id === activeTabId) {
            addressInput.value = resolved.displayUrl;
            updateNavButtons();
            updateWindowHeaderAndStatus("読み込み中");
        }
        renderTabBar();
        replaceTabFrame(tab, resolved.frameSrc);
    }

    // 戻る（iframe 内部 history.back() 優先 → その後タブ履歴 historyList へフォールバック）
    function goBack(tab = getActiveTab()) {
        if (!tab) return;
        syncObservedHistoryDelta(tab);
        const entry = getTabCurrentEntry(tab);

        if (entry.iframeBackDepth > 0 && tab.frame) {
            const sameOrigin = isSameOriginFrame(tab.frame);
            if (sameOrigin) {
                entry.iframeBackDepth = Math.max(0, entry.iframeBackDepth - 1);
                entry.iframeForwardDepth++;
                tab.pendingNavType = "iframe-back";
                if (tab.pendingNavTimer) clearTimeout(tab.pendingNavTimer);
                tab.pendingNavTimer = setTimeout(() => {
                    tab.pendingNavType = null;
                    tab.pendingNavTimer = null;
                    if (tab.isLoading) setTabLoadingState(tab, false);
                }, 1500);
                setTabLoadingState(tab, true, "戻っています");
                try {
                    tab.frame.contentWindow.history.back();
                } catch (_) {
                    tab.pendingNavType = null;
                    setTabLoadingState(tab, false);
                }
                updateNavButtons();
                return;
            }

            // クロスオリジン：このタブが現在の結合履歴オーナーかつホストを離脱しない場合のみ history.back()
            if (jointHistoryOwnerTabId === tab.id && window.history.length > 1) {
                entry.iframeBackDepth = Math.max(0, entry.iframeBackDepth - 1);
                entry.iframeForwardDepth++;
                tab.pendingNavType = "iframe-back";
                if (tab.pendingNavTimer) clearTimeout(tab.pendingNavTimer);
                tab.pendingNavTimer = setTimeout(() => {
                    tab.pendingNavType = null;
                    tab.pendingNavTimer = null;
                    if (tab.isLoading) setTabLoadingState(tab, false);
                }, 1800);
                setTabLoadingState(tab, true, "戻っています");
                window.history.back();
                updateNavButtons();
                return;
            }

            // 他タブ操作で結合履歴所有権が移っていた場合は、現在エントリの元ページへ安全に復帰
            entry.iframeBackDepth = 0;
            entry.iframeForwardDepth = 0;
            replaceTabFrame(tab, entry.frameSrc);
            updateNavButtons();
            return;
        }

        if (tab.historyIndex > 0) {
            tab.historyIndex--;
            navigateTab(tab, tab.historyList[tab.historyIndex], true);
        }
    }

    // 進む（iframe 内部 history.forward() 優先 → その後タブ履歴 historyList へフォールバック）
    function goForward(tab = getActiveTab()) {
        if (!tab) return;
        const entry = getTabCurrentEntry(tab);

        if (entry.iframeForwardDepth > 0 && tab.frame) {
            const sameOrigin = isSameOriginFrame(tab.frame);
            if (sameOrigin) {
                entry.iframeForwardDepth = Math.max(0, entry.iframeForwardDepth - 1);
                entry.iframeBackDepth++;
                tab.pendingNavType = "iframe-forward";
                if (tab.pendingNavTimer) clearTimeout(tab.pendingNavTimer);
                tab.pendingNavTimer = setTimeout(() => {
                    tab.pendingNavType = null;
                    tab.pendingNavTimer = null;
                    if (tab.isLoading) setTabLoadingState(tab, false);
                }, 1500);
                setTabLoadingState(tab, true, "進んでいます");
                try {
                    tab.frame.contentWindow.history.forward();
                } catch (_) {
                    tab.pendingNavType = null;
                    setTabLoadingState(tab, false);
                }
                updateNavButtons();
                return;
            }

            if (jointHistoryOwnerTabId === tab.id) {
                entry.iframeForwardDepth = Math.max(0, entry.iframeForwardDepth - 1);
                entry.iframeBackDepth++;
                tab.pendingNavType = "iframe-forward";
                if (tab.pendingNavTimer) clearTimeout(tab.pendingNavTimer);
                tab.pendingNavTimer = setTimeout(() => {
                    tab.pendingNavType = null;
                    tab.pendingNavTimer = null;
                    if (tab.isLoading) setTabLoadingState(tab, false);
                }, 1800);
                setTabLoadingState(tab, true, "進んでいます");
                window.history.forward();
                updateNavButtons();
                return;
            }

            entry.iframeForwardDepth = 0;
            updateNavButtons();
            return;
        }

        if (tab.historyIndex < tab.historyList.length - 1) {
            tab.historyIndex++;
            navigateTab(tab, tab.historyList[tab.historyIndex], true);
        }
    }

    function switchTab(tabId) {
        const target = tabs.find(t => t.id === tabId);
        if (!target) return;

        syncObservedHistoryDelta(getActiveTab());
        activeTabId = target.id;

        tabs.forEach(t => {
            if (t.frame) {
                t.frame.style.display = t.id === activeTabId ? "block" : "none";
            }
        });

        const entry = getTabCurrentEntry(target);
        addressInput.value = entry.displayUrl;
        syncLoadingBarUI();
        updateNavButtons();
        updateWindowHeaderAndStatus();
        renderTabBar();

        const activeTabEl = tabsContainer.querySelector(`.browser-tab[data-tab-id="${activeTabId}"]`);
        activeTabEl?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }

    function cleanupTabResources(tab) {
        if (!tab) return;
        if (tab.loadingTimer) {
            clearTimeout(tab.loadingTimer);
            tab.loadingTimer = null;
        }
        if (tab.pendingNavTimer) {
            clearTimeout(tab.pendingNavTimer);
            tab.pendingNavTimer = null;
        }
        if (tab.titleObserver) {
            try { tab.titleObserver.disconnect(); } catch (_) { }
            tab.titleObserver = null;
        }
        if (tab.frame) {
            try { tab.frame.src = "about:blank"; } catch (_) { }
            tab.frame.remove();
            tab.frame = null;
        }
        tab.blobUrls?.forEach(u => { try { URL.revokeObjectURL(u); } catch (_) { } });
        tab.blobUrls?.clear();
        if (jointHistoryOwnerTabId === tab.id) {
            jointHistoryOwnerTabId = null;
        }
    }

    async function createTab(targetInput = getHomeUrl(), { activate = true, focusAddress = false } = {}) {
        const tab = {
            id: `tab_${++tabSeq}`,
            title: "読み込み中...",
            historyList: [],
            historyIndex: -1,
            frame: null,
            isLoading: false,
            loadingTimer: null,
            hasInitialLoad: false,
            pendingNavType: null,
            pendingNavTimer: null,
            blobUrls: new Set()
        };

        tabs.push(tab);
        if (activate || !activeTabId) {
            activeTabId = tab.id;
            tabs.forEach(t => {
                if (t.frame) t.frame.style.display = "none";
            });
        }

        renderTabBar();
        await navigateTab(tab, targetInput, false);

        if (activate) {
            switchTab(tab.id);
            if (focusAddress) {
                requestAnimationFrame(() => {
                    addressInput.focus();
                    addressInput.select();
                });
            }
        }
        return tab;
    }

    function recordClosedTab(tab) {
        if (!tab) return;
        const entry = getTabCurrentEntry(tab);
        if (!entry?.displayUrl || entry.displayUrl === "about:blank") return;
        closedTabsStack.push({
            displayUrl: entry.displayUrl,
            title: tab.title || entry.title || deriveTabTitle(entry.displayUrl)
        });
        if (closedTabsStack.length > MAX_CLOSED_TABS) {
            closedTabsStack.shift();
        }
    }

    function reopenClosedTab() {
        const last = closedTabsStack.pop();
        if (!last) return;
        createTab(last.displayUrl, { activate: true });
    }

    function reloadTab(tab = getActiveTab()) {
        if (!tab || !tab.frame) return;

        if (tab.isLoading) {
            try {
                tab.frame.contentWindow?.stop?.();
            } catch (_) {
                tab.frame.src = "about:blank";
            }
            setTabLoadingState(tab, false, "読み込み中止");
            return;
        }

        const cur = getTabCurrentEntry(tab);
        setTabLoadingState(tab, true, "再読み込み中");
        try {
            tab.frame.contentWindow.location.reload();
        } catch (_) {
            cur.iframeBackDepth = 0;
            cur.iframeForwardDepth = 0;
            replaceTabFrame(tab, cur.frameSrc);
        }
    }

    function closeTab(tabId) {
        const idx = tabs.findIndex(t => t.id === tabId);
        if (idx === -1) return;

        // 最後の1タブを閉じた場合は一般的なブラウザと同様にウィンドウごと閉じる
        if (tabs.length <= 1) {
            if (winAPI?.destroyWindow && win) {
                winAPI.destroyWindow(win);
                return;
            }
            const onlyTab = tabs[0];
            navigateTab(onlyTab, getHomeUrl(), false);
            return;
        }

        const [removed] = tabs.splice(idx, 1);
        recordClosedTab(removed);
        cleanupTabResources(removed);

        if (removed.id === activeTabId) {
            const nextTab = tabs[Math.min(idx, tabs.length - 1)];
            switchTab(nextTab.id);
        } else {
            renderTabBar();
        }
    }

    function closeOtherTabs(keepTabId) {
        const keeper = tabs.find(t => t.id === keepTabId);
        if (!keeper || tabs.length <= 1) return;

        for (let i = tabs.length - 1; i >= 0; i--) {
            if (tabs[i].id !== keepTabId) {
                const [removed] = tabs.splice(i, 1);
                recordClosedTab(removed);
                cleanupTabResources(removed);
            }
        }
        switchTab(keeper.id);
    }

    function closeTabsToRight(tabId) {
        const idx = tabs.findIndex(t => t.id === tabId);
        if (idx === -1 || idx >= tabs.length - 1) return;

        const removedList = tabs.splice(idx + 1);
        let closedActive = false;
        for (let i = removedList.length - 1; i >= 0; i--) {
            const t = removedList[i];
            if (t.id === activeTabId) closedActive = true;
            recordClosedTab(t);
            cleanupTabResources(t);
        }
        if (closedActive) {
            switchTab(tabs[idx].id);
        } else {
            renderTabBar();
        }
    }

    function duplicateTab(tab = getActiveTab()) {
        if (!tab) return;
        const entry = getTabCurrentEntry(tab);
        createTab(entry.displayUrl, { activate: true });
    }

    // =========================================================
    // ブックマーク・閲覧履歴・ホームページ設定の管理ロジック
    // =========================================================
    let isRibbonReady = false;

    function normalizeCompareUrl(rawUrl) {
        return String(rawUrl || "").trim().replace(/\/+$/, "").toLowerCase();
    }

    function findBookmarkByUrl(targetUrl) {
        const key = normalizeCompareUrl(targetUrl);
        if (!key) return null;
        return bookmarks.find(b => normalizeCompareUrl(b.url) === key) || null;
    }

    async function persistBookmarks() {
        await saveBrowserSetting("bookmarks", bookmarks);
        renderBookmarkBar();
        updateNavButtons();
        if (isRibbonReady) refreshBrowserRibbon();
    }

    async function recordVisitHistory(targetUrl, pageTitle = "") {
        const cleanUrl = String(targetUrl || "").trim();
        if (!cleanUrl || cleanUrl === "about:blank") return;

        const key = normalizeCompareUrl(cleanUrl);
        const label = (pageTitle && pageTitle.trim()) || deriveTabTitle(cleanUrl);
        const existingIdx = visitHistory.findIndex(h => normalizeCompareUrl(h.url) === key);
        if (existingIdx !== -1) {
            visitHistory.splice(existingIdx, 1);
        }
        visitHistory.unshift({
            title: label,
            url: cleanUrl,
            visitedAt: Date.now()
        });
        if (visitHistory.length > MAX_VISIT_HISTORY) {
            visitHistory.length = MAX_VISIT_HISTORY;
        }
        await saveBrowserSetting("visitHistory", visitHistory);
        if (isRibbonReady) refreshBrowserRibbon();
    }

    async function clearVisitHistory() {
        visitHistory = [];
        await saveBrowserSetting("visitHistory", visitHistory);
        if (isRibbonReady) refreshBrowserRibbon();
    }

    function renderBookmarkBar() {
        if (!bookmarkBarEl) return;
        bookmarkBarEl.style.display = showBookmarkBar ? "flex" : "none";
        if (!showBookmarkBar) return;

        bookmarkBarEl.innerHTML = "";
        if (bookmarks.length === 0) {
            const hint = document.createElement("span");
            hint.textContent = "☆ ボタン (Ctrl+D) で現在のページをブックマークに追加できます";
            hint.style.cssText = "font-size: 11px; color: #555; padding: 0 4px; white-space: nowrap;";
            bookmarkBarEl.appendChild(hint);
            return;
        }

        const frag = document.createDocumentFragment();
        bookmarks.forEach((bm) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "browser-bookmark-item button";
            btn.textContent = `★ ${bm.title || deriveTabTitle(bm.url)}`;
            btn.dataset.tooltip = `${bm.title || bm.url}\n${bm.url}`;
            btn.style.cssText = "height: 20px; max-width: 150px; padding: 0 6px; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex-shrink: 0; cursor: pointer;";

            btn.addEventListener("click", (e) => {
                if (e.ctrlKey || e.shiftKey) {
                    createTab(bm.url, { activate: true });
                } else {
                    navigateTab(getActiveTab(), bm.url, false);
                }
            });
            btn.addEventListener("mousedown", (e) => {
                if (e.button === 1) {
                    e.preventDefault();
                    e.stopPropagation();
                    createTab(bm.url, { activate: true });
                }
            });

            attachContextMenu(btn, () => [
                { label: "開く", action: () => navigateTab(getActiveTab(), bm.url, false) },
                { label: "新しいタブで開く", action: () => createTab(bm.url, { activate: true }) },
                { label: "---" },
                { label: "編集...", action: () => openBookmarkDialog(bm) },
                {
                    label: "削除",
                    action: async () => {
                        bookmarks = bookmarks.filter(item => item.id !== bm.id);
                        await persistBookmarks();
                    }
                }
            ]);

            frag.appendChild(btn);
        });
        bookmarkBarEl.appendChild(frag);
    }

    function openBookmarkDialog(targetBookmark = null) {
        const tab = getActiveTab();
        const curEntry = getTabCurrentEntry(tab);
        const existing = targetBookmark || findBookmarkByUrl(curEntry.displayUrl);
        const targetUrl = existing ? existing.url : curEntry.displayUrl;

        if (!targetUrl || targetUrl === "about:blank") {
            winAPI?.alertWindow("このページはブックマークに追加できません。", { title: "ブックマーク", parentWin: win });
            return;
        }

        let titleInput = null;
        let urlInput = null;

        const buttons = [
            {
                label: "保存",
                onClick: async () => {
                    const rawUrl = (urlInput?.value || "").trim() || targetUrl;
                    const nextUrl = /^c:[\\/]/i.test(rawUrl) ? rawUrl : normalizeUserInputToUrl(rawUrl);
                    if (!nextUrl || nextUrl === "about:blank") {
                        winAPI?.alertWindow("有効な URL またはファイルパスを入力してください。", { title: "ブックマーク", parentWin: win });
                        return;
                    }
                    const nextTitle = (titleInput?.value || "").trim() || deriveTabTitle(nextUrl);
                    if (existing) {
                        existing.title = nextTitle;
                        existing.url = nextUrl;
                    } else {
                        bookmarks.push({
                            id: `bm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                            title: nextTitle,
                            url: nextUrl
                        });
                    }
                    await persistBookmarks();
                }
            }
        ];

        if (existing) {
            buttons.push({
                label: "削除",
                onClick: async () => {
                    bookmarks = bookmarks.filter(item => item.id !== existing.id);
                    await persistBookmarks();
                }
            });
        }
        buttons.push({ label: "キャンセル", onClick: null });

        const dlgContent = winAPI?.showModalWindow(
            existing ? "ブックマークの編集" : "ブックマークに追加",
            `<div style="width:100%; display:flex; flex-direction:column; gap:8px; font-size:12px;">
                <div>
                    <div style="margin-bottom:3px;">名前:</div>
                    <input type="text" class="bm-title-input" style="width:100%; box-sizing:border-box; padding:3px 5px; font-size:12px; background:#fff; color:#000;">
                </div>
                <div>
                    <div style="margin-bottom:3px;">URL:</div>
                    <input type="text" class="bm-url-input" style="width:100%; box-sizing:border-box; padding:3px 5px; font-size:12px; background:#fff; color:#000;">
                </div>
            </div>`,
            {
                width: 390,
                overlay: true,
                isHtml: true,
                allowDuplicate: true,
                parentWin: win,
                buttons
            }
        );

        if (dlgContent) {
            titleInput = dlgContent.querySelector(".bm-title-input");
            urlInput = dlgContent.querySelector(".bm-url-input");
            if (titleInput) {
                titleInput.value = existing ? existing.title : (tab?.title || deriveTabTitle(targetUrl));
                requestAnimationFrame(() => {
                    titleInput.focus();
                    titleInput.select();
                });
            }
            if (urlInput) {
                urlInput.value = targetUrl;
            }
        }
    }

    function openHistoryDialog() {
        const dlgContent = winAPI?.showModalWindow(
            "閲覧履歴",
            `<div style="width:100%; display:flex; flex-direction:column; gap:6px; font-size:12px;">
                <input type="text" class="hist-filter-input" placeholder="履歴を検索..." style="width:100%; box-sizing:border-box; padding:3px 6px; font-size:12px; background:#fff; color:#000;">
                <div class="hist-list border" style="height:210px; overflow-y:auto; background:#fff; padding:2px; box-sizing:border-box;"></div>
            </div>`,
            {
                width: 460,
                overlay: true,
                isHtml: true,
                allowDuplicate: true,
                disableEnterConfirm: true,
                parentWin: win,
                buttons: [
                    {
                        label: "履歴をすべて消去",
                        onClick: async () => {
                            await clearVisitHistory();
                        }
                    },
                    { label: "閉じる", onClick: null }
                ]
            }
        );

        if (!dlgContent) return;
        const modalWin = dlgContent.closest(".window");
        const filterInput = dlgContent.querySelector(".hist-filter-input");
        const listEl = dlgContent.querySelector(".hist-list");

        const renderHistoryList = (query = "") => {
            listEl.innerHTML = "";
            const q = query.trim().toLowerCase();
            const filtered = q
                ? visitHistory.filter(h => h.title.toLowerCase().includes(q) || h.url.toLowerCase().includes(q))
                : visitHistory;

            if (filtered.length === 0) {
                const empty = document.createElement("div");
                empty.textContent = q ? "一致する履歴はありません。" : "閲覧履歴はありません。";
                empty.style.cssText = "padding:8px; color:#666;";
                listEl.appendChild(empty);
                return;
            }

            const frag = document.createDocumentFragment();
            filtered.forEach((item) => {
                const row = document.createElement("div");
                row.style.cssText = "display:flex; align-items:center; justify-content:space-between; gap:8px; padding:4px 6px; border-bottom:1px solid #eee; cursor:pointer;";

                const info = document.createElement("div");
                info.style.cssText = "flex:1; min-width:0;";

                const titleLine = document.createElement("div");
                titleLine.textContent = item.title || item.url;
                titleLine.style.cssText = "font-weight:bold; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;";

                const urlLine = document.createElement("div");
                urlLine.textContent = item.url;
                urlLine.style.cssText = "font-size:11px; color:#555; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;";

                info.appendChild(titleLine);
                info.appendChild(urlLine);

                const timeSpan = document.createElement("span");
                timeSpan.textContent = item.visitedAt
                    ? new Date(item.visitedAt).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" })
                    : "";
                timeSpan.style.cssText = "font-size:11px; color:#666; flex-shrink:0;";

                row.appendChild(info);
                row.appendChild(timeSpan);

                row.addEventListener("mouseover", () => { row.style.background = "#e8eef7"; });
                row.addEventListener("mouseout", () => { row.style.background = ""; });
                row.addEventListener("click", (e) => {
                    if (e.ctrlKey || e.shiftKey) {
                        createTab(item.url, { activate: true });
                    } else {
                        navigateTab(getActiveTab(), item.url, false);
                    }
                    modalWin?._closeDialog?.();
                });

                frag.appendChild(row);
            });
            listEl.appendChild(frag);
        };

        filterInput?.addEventListener("input", () => renderHistoryList(filterInput.value));
        renderHistoryList("");
        requestAnimationFrame(() => filterInput?.focus());
    }

    function openHomeSettingsDialog() {
        let homeInput = null;
        const curDisplay = getTabCurrentEntry(getActiveTab()).displayUrl;

        const dlgContent = winAPI?.showModalWindow(
            "ホームページの設定",
            `<div style="width:100%; display:flex; flex-direction:column; gap:8px; font-size:12px;">
                <div>ホームボタンおよび新規タブで開く URL:</div>
                <input type="text" class="home-url-input" style="width:100%; box-sizing:border-box; padding:3px 5px; font-size:12px; background:#fff; color:#000;">
                <div style="display:flex; gap:6px;">
                    <button type="button" class="home-use-current button" style="padding:2px 8px; font-size:11px; cursor:pointer;">現在のページを使用</button>
                    <button type="button" class="home-use-default button" style="padding:2px 8px; font-size:11px; cursor:pointer;">既定に戻す</button>
                </div>
            </div>`,
            {
                width: 410,
                overlay: true,
                isHtml: true,
                allowDuplicate: true,
                parentWin: win,
                buttons: [
                    {
                        label: "保存",
                        onClick: async () => {
                            const raw = (homeInput?.value || "").trim();
                            homeUrl = raw ? normalizeUserInputToUrl(raw) : DEFAULT_HOME_URL;
                            await saveBrowserSetting("homeUrl", homeUrl);
                            winAPI?.alertWindow(`ホームページを設定しました:\n${homeUrl}`, { title: "ブラウザ設定", parentWin: win });
                        }
                    },
                    { label: "キャンセル", onClick: null }
                ]
            }
        );

        if (!dlgContent) return;
        homeInput = dlgContent.querySelector(".home-url-input");
        const useCurrentBtn = dlgContent.querySelector(".home-use-current");
        const useDefaultBtn = dlgContent.querySelector(".home-use-default");

        if (homeInput) {
            homeInput.value = getHomeUrl();
            requestAnimationFrame(() => {
                homeInput.focus();
                homeInput.select();
            });
        }
        if (useCurrentBtn) {
            useCurrentBtn.addEventListener("click", () => {
                if (homeInput && curDisplay && curDisplay !== "about:blank") {
                    homeInput.value = curDisplay;
                }
            });
        }
        if (useDefaultBtn) {
            useDefaultBtn.addEventListener("click", () => {
                if (homeInput) homeInput.value = DEFAULT_HOME_URL;
            });
        }
    }

    // 初期タブを起動＆ブックマークバー描画
    renderBookmarkBar();
    await createTab(initialLaunchTarget, { activate: true });

    // アドレスバー操作（フォーカス時全選択・IME変換中Enter防止・Escで入力破棄）
    let addressJustFocused = false;
    addressInput.addEventListener("focus", () => {
        addressJustFocused = true;
        addressInput.style.color = "#000";
        requestAnimationFrame(() => addressInput.select());
    });
    addressInput.addEventListener("blur", () => {
        addressJustFocused = false;
        updateNavButtons();
    });
    addressInput.addEventListener("mouseup", (e) => {
        if (addressJustFocused) {
            e.preventDefault();
            addressJustFocused = false;
        }
    });
    addressInput.addEventListener("keydown", (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter") {
            e.preventDefault();
            const tab = getActiveTab();
            if (e.altKey) {
                createTab(addressInput.value, { activate: true });
            } else {
                navigateTab(tab, addressInput.value, false);
            }
            addressInput.blur();
        } else if (e.key === "Escape") {
            e.preventDefault();
            addressInput.value = getTabCurrentEntry(getActiveTab()).displayUrl;
            addressInput.blur();
        }
    });

    // ツールバー・タブバーイベント（iframe から抜けた瞬間に SPA 履歴増分も同期）
    toolbarEl.addEventListener("mouseenter", () => syncObservedHistoryDelta(getActiveTab()));
    toolbarEl.addEventListener("mousedown", () => syncObservedHistoryDelta(getActiveTab()));
    window.addEventListener("focus", () => syncObservedHistoryDelta(getActiveTab()), { signal });

    newTabBtn.addEventListener("click", () => createTab(getHomeUrl(), { activate: true, focusAddress: true }));
    goBtn.addEventListener("click", () => navigateTab(getActiveTab(), addressInput.value, false));
    homeBtn.addEventListener("click", () => navigateTab(getActiveTab(), getHomeUrl(), false));
    bookmarkStarBtn.addEventListener("click", () => openBookmarkDialog());

    externalBtn.addEventListener("click", () => {
        const curDisplay = getTabCurrentEntry(getActiveTab()).displayUrl;
        if (/^https?:\/\//i.test(curDisplay)) {
            window.open(curDisplay, "_blank", "noopener,noreferrer");
        }
    });

    reloadBtn.addEventListener("click", () => reloadTab(getActiveTab()));
    backBtn.addEventListener("click", () => goBack(getActiveTab()));
    forwardBtn.addEventListener("click", () => goForward(getActiveTab()));
    navBadgeEl?.addEventListener("click", () => {
        const tab = getActiveTab();
        if (!tab) return;
        const entry = getTabCurrentEntry(tab);
        entry.iframeBackDepth = 0;
        entry.iframeForwardDepth = 0;
        replaceTabFrame(tab, entry.frameSrc);
        updateNavButtons();
    });

    // --- 共通ダイアログ連携（仮想FSの .html / .url を開く・任意フォルダへショートカット保存） ---
    async function openLocalFileWithDialog() {
        if (typeof winAPI?.openFileDialog !== "function") {
            winAPI?.alertWindow("ファイル選択ダイアログを利用できません。", { title: "システム", parentWin: win });
            return;
        }
        const selectedPath = await winAPI.openFileDialog({
            title: "Web ページ / ショートカットを開く",
            parentWin: win,
            initialPath: "C:/Desktop",
            filters: [
                { label: "Web / ショートカット (*.html;*.htm;*.url;*.svg)", extensions: [".html", ".htm", ".url", ".svg"] },
                { label: "すべてのファイル (*.*)", extensions: ["*"] }
            ]
        });
        if (!selectedPath) return;
        await navigateTab(getActiveTab(), selectedPath, false);
    }

    async function saveShortcutWithDialog() {
        const tab = getActiveTab();
        const curDisplay = getTabCurrentEntry(tab).displayUrl;
        if (!/^https?:\/\//i.test(curDisplay)) {
            winAPI?.alertWindow("現在のページはURLショートカットとして保存できません。", { title: "システム", parentWin: win });
            return;
        }

        const safeBase = (tab?.title || baseTitle).replace(/[\\/:*?"<>|]/g, "_").trim() || "Shortcut";
        let targetPath = null;

        if (typeof winAPI?.saveFileDialog === "function") {
            targetPath = await winAPI.saveFileDialog({
                title: "ショートカットを保存",
                parentWin: win,
                initialPath: "C:/Desktop",
                defaultFileName: `${safeBase}.url`,
                filters: [
                    { label: "インターネット ショートカット (*.url)", extensions: [".url"] },
                    { label: "すべてのファイル (*.*)", extensions: ["*"] }
                ]
            });
            if (!targetPath) return;
        } else {
            const desktop = resolveFS("C:/Desktop");
            if (!desktop) {
                winAPI?.alertWindow("Desktop が見つかりません", { title: "システム", parentWin: win });
                return;
            }
            const finalName = getUniqueName(desktop, `${safeBase}.url`);
            targetPath = `C:/Desktop/${finalName}`;
        }

        const shortcutContent = `[InternetShortcut]\nURL=${curDisplay}`;
        try {
            if (typeof syscall?.writeFile === "function") {
                await syscall.writeFile(targetPath, shortcutContent);
            } else if (typeof window.nexser?.kernelAPI?.fs?.writeFile === "function") {
                await window.nexser.kernelAPI.fs.writeFile(targetPath, shortcutContent);
            } else {
                throw new Error("ファイル書き込み API が利用できません。");
            }
            winAPI?.alertWindow(`ショートカットを保存しました:\n${targetPath}`, { title: "システム", parentWin: win });
        } catch (err) {
            console.error("[Browser] Failed to save shortcut:", err);
            winAPI?.alertWindow(`ショートカットの保存に失敗しました: ${err.message}`, { title: "システム", parentWin: win });
        }
    }

    function focusAddressBar() {
        addressInput.focus();
        addressInput.select();
    }

    // ウィンドウアクティブ時のブラウザ標準ショートカット一式
    window.addEventListener("keydown", (e) => {
        if (!win || !win.isConnected || win.classList.contains("inactive-window")) return;
        if (e.isComposing || e.keyCode === 229) return;

        // F5：再読み込み
        if (!e.ctrlKey && !e.altKey && !e.metaKey && e.key === "F5") {
            e.preventDefault();
            e.stopPropagation();
            reloadTab(getActiveTab());
            return;
        }

        if (e.ctrlKey && !e.altKey && !e.metaKey) {
            const key = e.key.toLowerCase();

            // Ctrl+Shift+T：閉じたタブを復元
            if (key === "t" && e.shiftKey) {
                e.preventDefault();
                e.stopPropagation();
                reopenClosedTab();
                return;
            }
            // Ctrl+T：新しいタブ
            if (key === "t" && !e.shiftKey) {
                e.preventDefault();
                e.stopPropagation();
                createTab(getHomeUrl(), { activate: true, focusAddress: true });
                return;
            }
            // Ctrl+W：現在のタブを閉じる
            if (key === "w" && !e.shiftKey) {
                e.preventDefault();
                e.stopPropagation();
                if (activeTabId) closeTab(activeTabId);
                return;
            }
            // Ctrl+L：アドレスバーを選択
            if (key === "l" && !e.shiftKey) {
                e.preventDefault();
                e.stopPropagation();
                focusAddressBar();
                return;
            }
            // Ctrl+R：再読み込み
            if (key === "r") {
                e.preventDefault();
                e.stopPropagation();
                reloadTab(getActiveTab());
                return;
            }
            // Ctrl+D：ブックマーク追加／編集
            if (key === "d" && !e.shiftKey) {
                e.preventDefault();
                e.stopPropagation();
                openBookmarkDialog();
                return;
            }
            // Ctrl+H：閲覧履歴ダイアログ
            if (key === "h" && !e.shiftKey) {
                e.preventDefault();
                e.stopPropagation();
                openHistoryDialog();
                return;
            }
            // Ctrl+O：ファイルを開く
            if (key === "o" && !e.shiftKey) {
                e.preventDefault();
                e.stopPropagation();
                openLocalFileWithDialog();
                return;
            }
            // Ctrl+S：ショートカットを保存
            if (key === "s" && !e.shiftKey) {
                e.preventDefault();
                e.stopPropagation();
                saveShortcutWithDialog();
                return;
            }
            // Ctrl+1〜9：番号指定でタブ切替（9 は末尾タブ）
            if (!e.shiftKey && /^[1-9]$/.test(e.key) && tabs.length > 1) {
                const num = Number(e.key);
                const targetTab = num === 9 ? tabs[tabs.length - 1] : tabs[num - 1];
                if (targetTab) {
                    e.preventDefault();
                    e.stopPropagation();
                    switchTab(targetTab.id);
                    return;
                }
            }
            // Ctrl+Tab / Ctrl+Shift+Tab：タブ巡回切替
            if (e.key === "Tab" && tabs.length > 1) {
                e.preventDefault();
                e.stopPropagation();
                const curIdx = tabs.findIndex(t => t.id === activeTabId);
                const nextIdx = (curIdx + (e.shiftKey ? -1 : 1) + tabs.length) % tabs.length;
                switchTab(tabs[nextIdx].id);
                return;
            }
        }

        if (e.altKey && !e.ctrlKey && !e.metaKey) {
            if (e.key === "ArrowLeft") {
                e.preventDefault();
                e.stopPropagation();
                goBack(getActiveTab());
            } else if (e.key === "ArrowRight") {
                e.preventDefault();
                e.stopPropagation();
                goForward(getActiveTab());
            } else if (e.key.toLowerCase() === "d") {
                e.preventDefault();
                e.stopPropagation();
                focusAddressBar();
            }
        }
    }, { signal });

    // --- ブラウザへのドラッグ＆ドロップ（Shift押下で新規タブ起動にも対応） ---
    dropZone.addEventListener("dragover", (e) => {
        e.preventDefault();
        e.stopPropagation();
    });

    dropZone.addEventListener("drop", async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const openInNewTab = e.shiftKey;

        const uriList = e.dataTransfer.getData("text/uri-list");
        const textPlain = e.dataTransfer.getData("text/plain");

        // Nexser の Desktop / Explorer から仮想ファイル（.url / .html 等）がドロップされた場合を直接開く
        if (textPlain && textPlain.trim().startsWith("{")) {
            try {
                const parsed = JSON.parse(textPlain);
                if (parsed && (parsed.type === "explorer-icons" || parsed.type === "desktop-icons")) {
                    const baseDir = (parsed.type === "desktop-icons" ? "C:/Desktop" : (parsed.sourcePath || "C:/Desktop"))
                        .replace(/\\/g, "/")
                        .replace(/\/+$/, "");
                    const names = parsed.type === "desktop-icons"
                        ? (parsed.names || [])
                        : (parsed.draggedItems || []).map(it => it.name);

                    const targetPaths = names
                        .filter(Boolean)
                        .map(n => `${baseDir}/${n}`)
                        .filter(p => resolveFS(p)?.type === "file");

                    if (targetPaths.length > 0) {
                        for (let i = 0; i < targetPaths.length; i++) {
                            if (i === 0 && !openInNewTab) {
                                await navigateTab(getActiveTab(), targetPaths[i], false);
                            } else {
                                await createTab(targetPaths[i], { activate: i === targetPaths.length - 1 });
                            }
                        }
                    }
                    return;
                }
            } catch (_) { }
        }

        let droppedUrl = uriList || textPlain;

        if (!droppedUrl && e.dataTransfer.items && e.dataTransfer.items.length > 0) {
            const item = e.dataTransfer.items[0];
            if (item.kind === "file") {
                const file = item.getAsFile();
                if (file) {
                    try {
                        const text = await file.text();
                        const decoded = getDecodedContent(text);
                        if (/\.(html?|svg)$/i.test(file.name)) {
                            const mime = /\.svg$/i.test(file.name) ? "image/svg+xml;charset=utf-8" : "text/html;charset=utf-8";
                            const targetTab = openInNewTab ? await createTab("about:blank", { activate: true }) : getActiveTab();
                            const blobUrl = URL.createObjectURL(new Blob([decoded], { type: mime }));
                            targetTab?.blobUrls.add(blobUrl);
                            await navigateTab(targetTab, { displayUrl: file.name, frameSrc: blobUrl, title: file.name }, false);
                            return;
                        }
                        if (decoded.includes("URL=")) {
                            const match = decoded.match(/URL=(.+)/i);
                            droppedUrl = match ? match[1].trim() : decoded.trim();
                        } else {
                            droppedUrl = decoded.trim();
                        }
                    } catch (err) {
                        console.error("Failed to read dropped file:", err);
                    }
                }
            }
        }

        if (droppedUrl) {
            if (droppedUrl.includes("URL=")) {
                const match = droppedUrl.match(/URL=(.+)/i);
                droppedUrl = match ? match[1].trim() : droppedUrl;
            }
            if (openInNewTab) {
                await createTab(droppedUrl, { activate: true });
            } else {
                await navigateTab(getActiveTab(), droppedUrl, false);
            }
        }
    });

    /* =========================
         リボンUI（ブックマーク・履歴更新時に動的再同期）
      ========================== */
    function refreshBrowserRibbon() {
        if (!win) return;

        const bookmarkMenuItems = [
            { label: "このページをブックマークに追加 / 編集 (Ctrl+D)", action: () => openBookmarkDialog() },
            {
                label: `ブックマークバーを表示 ${showBookmarkBar ? "✔" : ""}`,
                action: async () => {
                    showBookmarkBar = !showBookmarkBar;
                    await saveBrowserSetting("showBookmarkBar", showBookmarkBar);
                    renderBookmarkBar();
                    refreshBrowserRibbon();
                }
            },
            { label: "---" },
            {
                label: "現在のページをホームページに設定",
                disabled: () => {
                    const u = getTabCurrentEntry(getActiveTab()).displayUrl;
                    return !u || u === "about:blank";
                },
                action: async () => {
                    const cur = getTabCurrentEntry(getActiveTab()).displayUrl;
                    if (!cur || cur === "about:blank") return;
                    homeUrl = cur;
                    await saveBrowserSetting("homeUrl", homeUrl);
                    winAPI?.alertWindow(`ホームページを設定しました:\n${homeUrl}`, { title: "ブラウザ設定", parentWin: win });
                }
            },
            { label: "ホームページの設定...", action: () => openHomeSettingsDialog() }
        ];

        if (bookmarks.length > 0) {
            bookmarkMenuItems.push({ label: "---" });
            bookmarks.slice(0, 15).forEach(bm => {
                const shortLabel = (bm.title || bm.url).slice(0, 32);
                bookmarkMenuItems.push({
                    label: `★ ${shortLabel}`,
                    action: () => navigateTab(getActiveTab(), bm.url, false)
                });
            });
        }

        const historyMenuItems = [
            { label: "戻る (Alt+←)", disabled: () => !canTabGoBack(getActiveTab()), action: () => goBack(getActiveTab()) },
            { label: "進む (Alt+→)", disabled: () => !canTabGoForward(getActiveTab()), action: () => goForward(getActiveTab()) },
            { label: "---" },
            { label: "すべての閲覧履歴を表示...", action: () => openHistoryDialog() },
            {
                label: "閲覧履歴を消去",
                disabled: () => visitHistory.length === 0,
                action: async () => {
                    await clearVisitHistory();
                    winAPI?.alertWindow("閲覧履歴を消去しました。", { title: "閲覧履歴", parentWin: win });
                }
            }
        ];

        if (visitHistory.length > 0) {
            historyMenuItems.push({ label: "---" });
            visitHistory.slice(0, 10).forEach(h => {
                const shortLabel = (h.title || h.url).slice(0, 32);
                historyMenuItems.push({
                    label: shortLabel,
                    action: () => navigateTab(getActiveTab(), h.url, false)
                });
            });
        }

        const ribbonMenus = [
            {
                title: "File",
                items: [
                    { label: "新しいタブ (Ctrl+T)", action: () => createTab(getHomeUrl(), { activate: true, focusAddress: true }) },
                    {
                        label: "閉じたタブを開く (Ctrl+Shift+T)",
                        disabled: () => closedTabsStack.length === 0,
                        action: () => reopenClosedTab()
                    },
                    { label: "タブを複製", action: () => duplicateTab(getActiveTab()) },
                    { label: "現在のタブを閉じる (Ctrl+W)", action: () => { if (activeTabId) closeTab(activeTabId); } },
                    { label: "---" },
                    { label: "ファイルを開く... (Ctrl+O)", action: () => openLocalFileWithDialog() },
                    {
                        label: "ショートカットを保存... (Ctrl+S)",
                        disabled: () => !/^https?:\/\//i.test(getTabCurrentEntry(getActiveTab()).displayUrl),
                        action: () => saveShortcutWithDialog()
                    },
                    {
                        label: "新しいブラウザタブで開く",
                        disabled: () => !/^https?:\/\//i.test(getTabCurrentEntry(getActiveTab()).displayUrl),
                        action: () => externalBtn.click()
                    }
                ]
            },
            {
                title: "Navigation",
                items: [
                    { label: "ホーム", action: () => navigateTab(getActiveTab(), getHomeUrl(), false) },
                    { label: "戻る (Alt+←)", disabled: () => !canTabGoBack(getActiveTab()), action: () => goBack(getActiveTab()) },
                    { label: "進む (Alt+→)", disabled: () => !canTabGoForward(getActiveTab()), action: () => goForward(getActiveTab()) },
                    { label: "再読み込み", action: () => reloadBtn.click() },
                    { label: "---" },
                    { label: "Blank", action: () => navigateTab(getActiveTab(), "about:blank", false) }
                ]
            },
            {
                title: "Bookmarks",
                items: bookmarkMenuItems
            },
            {
                title: "History",
                items: historyMenuItems
            }
        ];

        setupRibbon(win, () => filePath, null, ribbonMenus);
    }

    isRibbonReady = true;
    refreshBrowserRibbon();

    return {
        isTabApp: true,
        openNewTab: (targetPathOrUrl) => {
            createTab(targetPathOrUrl || getHomeUrl(), { activate: true });
        },
        dispose: () => {
            abortController.abort();
            tabs.forEach(cleanupTabResources);
            tabs.length = 0;
            closedTabsStack.length = 0;
            activeTabId = null;
            jointHistoryOwnerTabId = null;
            console.log("Browser app resources released.");
        }
    };
}