// Explorer.js
import {
    resolveFS,
    resolveFSWithPath,
    findChildKeyCaseInsensitive,
    ensureDirectory,
    readFileContent,
    validateName,
    importFileSmart,
    getUniqueName,
    isDescendantOrSelf,
    isSystemMetaKey,
    cloneFSNode,
    resolveLinkTarget,
    clearSystemProtection,
    processStorageRecursively,
    createUrlShortcutNode,
    renameFSItem,
    setFSClipboard,
    getFSClipboard,
    clearFSClipboard,
    isPathCutInClipboard
} from "../fs-utils.js";
import { FS, forceSave, markDefaultDeleted, unmarkDefaultDeleted, setBulkUpdating, isFSReadOnly } from "../fs.js";
import { copyFileContent, moveFileContent, deleteFileContentRecursive } from "../fs-db.js";
import { attachContextMenu } from "../context-menu.js";
import { resolveAppByPath, getIcon, getDisplayFileName, renderIconHTML, applyIconToElement } from "../file-associations.js";
import { addRecent } from "../recent.js";
import { setupRibbon } from "../ribbon.js";
import { saveSetting as rawSaveSetting, loadSetting as rawLoadSetting } from "./settings.js";

// プロパティウィンドウの重複チェック用
const propertyWindows = {};

function escapeHTML(str) {
    return String(str ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function escapeSelectorAttr(val) {
    const str = String(val ?? "");
    return typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(str)
        : str.replace(/["\\]/g, "\\$&");
}

function isKernelHaltedOrLoggingOff() {
    const state = window.nexser?.kernelAPI?.getSystemState?.();
    if (state) {
        return Boolean(state.isSystemDead || state.isLoggingOff || !state.isGuiActive);
    }
    return Boolean(window.nexser?.isLoggingOff);
}

function assertWritableFS(notify = true) {
    if (isKernelHaltedOrLoggingOff()) return false;
    if (typeof isFSReadOnly === "function" && isFSReadOnly()) {
        if (notify) {
            window.nexser?.windowAPI?.alertWindow("ファイルシステムは現在読み取り専用のため変更できません。", { title: "システム保護" });
        }
        return false;
    }
    return true;
}

async function loadSetting(key) {
    if (typeof window.nexser?.kernelAPI?.settings?.load === "function") {
        return await window.nexser.kernelAPI.settings.load(key, null);
    }
    return await rawLoadSetting(key);
}

async function saveSetting(key, value) {
    if (isKernelHaltedOrLoggingOff()) return false;
    if (typeof window.nexser?.kernelAPI?.settings?.save === "function") {
        return await window.nexser.kernelAPI.settings.save(key, value);
    }
    return await rawSaveSetting(key, value);
}

export function hasExtension(name) {
    return /\.[a-z0-9]+$/i.test(name);
}

// ------------------------
// 共通関数
// ------------------------
async function deleteFSItem(parentPath, itemName, rerender, dispatchEvent = true) {
    if (!assertWritableFS()) return false;
    const parentNode = resolveFS(parentPath);
    if (!parentNode || !parentNode[itemName]) return false;

    // --- ゴミ箱内からの完全消去の場合 ---
    if (isTrashPath(parentPath)) {
        const msg = `
            <div style="padding:10px; font-size:13px;">
                「${escapeHTML(itemName)}」を完全に消去しますか？<br>
                <small style="color:#ff4444;">※この操作は取り消せません。</small>
            </div>`;

        window.nexser?.windowAPI?.showModalWindow("完全削除の確認", msg, {
            width: 320,
            height: 200,
            taskbar: false,
            overlay: true,
            isHtml: true,
            buttons: [
                {
                    label: "削除",
                    action: async () => {
                        const targetNode = resolveFS(parentPath);
                        if (targetNode && targetNode[itemName]) {
                            try {
                                const item = targetNode[itemName];
                                if (item.system === true) {
                                    throw new Error("Protected system item");
                                }

                                // ゴミ箱での衝突回避用プレフィックス（Date.now()_）を除去して元のパスを特定
                                const cleanName = itemName.replace(/^\d+_/, "");
                                const originalPath = item.originalPath ? `${item.originalPath}/${cleanName}` : cleanName;
                                const trashItemPath = parentPath ? `${parentPath}/${itemName}` : `C:/Trash/${itemName}`;

                                const deleted = delete targetNode[itemName];
                                if (!deleted) throw new Error("Blocked by Proxy");

                                // IndexedDB上の大容量実データも再帰的に完全消去
                                await deleteFileContentRecursive(trashItemPath);

                                await markDefaultDeleted(originalPath);
                            } catch (e) {
                                // エラーをキャッチしてBSoDを防ぐ
                                window.nexser?.windowAPI?.alertWindow(`「${itemName}」は保護されているため完全に削除できません。`, { title: "システム保護" });
                            }
                        }
                        await forceSave();
                        if (dispatchEvent) {
                            window.dispatchEvent(new Event("fs-updated"));
                        }
                        if (typeof rerender === "function") rerender();
                    }
                },
                {
                    label: "キャンセル",
                    action: null
                }
            ]
        });
        return true;
    }

    // --- 通常フォルダからゴミ箱への移動の場合 ---
    try {
        const parentResolved = resolveFSWithPath(parentPath);
        const canonicalParent = parentResolved
            ? (parentResolved.canonicalPath.replace(/\/+$/, "") || "C:")
            : parentPath.replace(/\\/g, "/").replace(/\/+$/, "");
        const actualItemName = findChildKeyCaseInsensitive(parentNode, itemName, false) || itemName;
        const rawItem = parentNode[actualItemName];
        if (!rawItem) return false;

        // システム保護アイテムは実データ退避前にブロック
        if (rawItem.system === true) {
            throw new Error("Protected system item");
        }

        const trashNode = resolveFS("C:/Trash");
        if (!trashNode) return false;

        const targetItemData = cloneFSNode(rawItem);
        targetItemData.originalPath = canonicalParent;

        let targetName = actualItemName;
        if (findChildKeyCaseInsensitive(trashNode, actualItemName, false)) {
            let counter = 1;
            const baseName = `${Date.now()}_${actualItemName}`;
            targetName = baseName;
            while (findChildKeyCaseInsensitive(trashNode, targetName, false)) {
                targetName = `${baseName}_${counter++}`;
            }
        }

        const sourceFullPath = canonicalParent ? `${canonicalParent}/${actualItemName}` : actualItemName;
        const trashFullPath = `C:/Trash/${targetName}`;

        if (targetItemData.type === "file" || targetItemData.type === "app") {
            await moveFileContent(sourceFullPath, trashFullPath);
        } else if (targetItemData.type === "folder") {
            await processStorageRecursively(rawItem, sourceFullPath, trashFullPath, false);
        }

        // 仮想FSツリーから削除（排他ロック等で拒否された場合は実データを元のパスへロールバック）
        const deleted = delete parentNode[itemName];
        if (!deleted) {
            if (targetItemData.type === "file" || targetItemData.type === "app") {
                await moveFileContent(trashFullPath, sourceFullPath).catch(() => deleteFileContentRecursive(trashFullPath));
            } else if (targetItemData.type === "folder") {
                await processStorageRecursively(rawItem, trashFullPath, sourceFullPath, false).catch(() => deleteFileContentRecursive(trashFullPath));
            }
            throw new Error("Blocked by Proxy or File Lock");
        }

        trashNode[targetName] = targetItemData;

        // デフォルトアイテムがゴミ箱へ移動された場合、再起動時の自動復活（二重増殖）を防止
        await markDefaultDeleted(sourceFullPath);

        // 実データ退避と仮想FS更新の整合性を保つため、単体削除時は即座に永続化
        if (dispatchEvent) {
            await forceSave();
            window.dispatchEvent(new Event("fs-updated"));
        }
        rerender?.();
        return true;
    } catch (e) {
        window.nexser?.windowAPI?.alertWindow(`「${itemName}」は保護されているため削除できません。`, { title: "システム保護" });
        return false;
    }
}

/**
 * ゴミ箱から元に戻す機能（実データおよび元のパスへの復元に対応）
 */
export async function restoreFSItem(itemName, rerender, dispatchEvent = true) {
    if (!assertWritableFS()) return false;
    const trash = resolveFS("C:/Trash");
    if (!trash) return false;
    const item = trash[itemName];
    if (!item) return false;

    // 1. 復元先のパスとノードを大文字・小文字無視で実名解決する（途中の親フォルダが消えている場合は自動再生成）
    let destPath = item.originalPath
        ? item.originalPath.replace(/\\/g, "/").replace(/\/+$/, "")
        : "";
    let destResolved = destPath ? resolveFSWithPath(destPath) : null;
    let destNode = destResolved?.node || null;

    if ((!destNode || destNode.type !== "folder") && /^c:\//i.test(destPath)) {
        try {
            const recreated = ensureDirectory(destPath);
            if (recreated && recreated.type === "folder") {
                destResolved = resolveFSWithPath(destPath);
                destNode = destResolved?.node || recreated;
            }
        } catch (dirErr) {
            console.warn("[Explorer] 復元先フォルダの再生成に失敗しました:", dirErr);
            destNode = null;
        }
    }

    if (destResolved && destNode?.type === "folder") {
        destPath = destResolved.canonicalPath.replace(/\/+$/, "") || "C:";
    }

    // どうしても復元先を解決できない場合のみ Desktop を代替にする
    if (!destNode || destNode.type !== "folder") {
        destPath = "C:/Desktop";
        destNode = resolveFS(destPath);
    }
    if (!destNode) return false;

    const data = cloneFSNode(item);
    delete data.originalPath;

    // ゴミ箱用につけた「Date.now()_」プレフィックスがあれば除去
    const cleanName = itemName.replace(/^\d+_/, "");

    // 復元先での名前重複を回避
    const finalName = getUniqueName(destNode, cleanName);

    const trashFullPath = `C:/Trash/${itemName}`;
    const destFullPath = `${destPath}/${finalName}`;

    // 2. IndexedDB上のファイル実データ（Blob等）も、仮想ツリーと同じ元のパスへ確実に連動移動する
    try {
        if (data.type === "file" || data.type === "app") {
            await moveFileContent(trashFullPath, destFullPath);
        } else if (data.type === "folder") {
            await processStorageRecursively(data, trashFullPath, destFullPath, false);
        }
    } catch (err) {
        console.error("[FS] 復元時の実データ移動に失敗しました:", err);
        window.nexser?.windowAPI?.errorWindow(`「${cleanName}」の実データ復元に失敗したため、処理を中断しました。`);
        return false;
    }

    // 3. 仮想ファイルシステム上のツリーを更新（ゴミ箱から削除してから復元先へ格納）
    let removedFromTrash = false;
    try {
        removedFromTrash = delete trash[itemName];
    } catch (e) {
        removedFromTrash = false;
    }
    if (!removedFromTrash) {
        if (data.type === "file" || data.type === "app") {
            await moveFileContent(destFullPath, trashFullPath).catch(() => { });
        } else if (data.type === "folder") {
            await processStorageRecursively(data, destFullPath, trashFullPath, false).catch(() => { });
        }
        return false;
    }

    destNode[finalName] = data;
    await unmarkDefaultDeleted(destFullPath);

    // 4. 単体復元時のみ即座に永続化と画面更新を通知
    if (dispatchEvent) {
        try {
            await forceSave();
        } catch (e) {
            console.error("[FS] 復元時の保存に失敗しました:", e);
        }
        rerender?.();
        window.dispatchEvent(new Event("fs-updated"));
    }
    return true;
}

/**
 * ゴミ箱を空にする機能
 */
export function emptyTrash(rerender) {
    if (!assertWritableFS()) return;
    const trash = resolveFS("C:/Trash");
    if (!trash) return;

    const keys = Object.keys(trash).filter(key => !isSystemMetaKey(key));

    if (keys.length === 0) {
        return window.nexser?.windowAPI?.alertWindow("ゴミ箱は空です。", { title: "explorer" });
    }

    const msg = `
        <div style="padding:10px; font-size:13px;">
            ゴミ箱にある ${keys.length} 個のアイテムをすべて完全に削除しますか？
        </div>`;

    window.nexser?.windowAPI?.showModalWindow("ゴミ箱を空にする", msg, {
        width: 320,
        height: 175,
        overlay: true,
        isHtml: true,
        buttons: [
            {
                label: "すべて削除",
                action: async () => {
                    const latestTrash = resolveFS("C:/Trash");
                    let hasProtectedFiles = false; // 保護されたファイルがあったかどうかのフラグ

                    setBulkUpdating(true);
                    try {
                        for (const key of keys) {
                            const item = latestTrash[key];
                            if (item) {
                                try {
                                    if (item.system === true) {
                                        throw new Error("Protected system item");
                                    }
                                    const cleanName = key.replace(/^\d+_/, "");
                                    const originalPath = item.originalPath ? `${item.originalPath}/${cleanName}` : cleanName;
                                    const deleted = delete latestTrash[key];
                                    if (!deleted) throw new Error("Blocked by Proxy");

                                    await deleteFileContentRecursive(`C:/Trash/${key}`);
                                    await markDefaultDeleted(originalPath);
                                } catch (e) {
                                    // システムファイルの場合は削除をスキップ
                                    hasProtectedFiles = true;
                                }
                            }
                        }

                        await forceSave();
                    } finally {
                        setBulkUpdating(false);
                    }
                    window.dispatchEvent(new Event("fs-updated"));
                    rerender?.();

                    if (hasProtectedFiles) {
                        window.nexser?.windowAPI?.alertWindow("一部のアイテムは保護されているため削除できませんでした。", { title: "システム保護" });
                    }
                }
            },
            {
                label: "キャンセル",
                action: null
            }
        ]
    });
}

function createNewItem(currentPath, listContainer, renderCallback, type = "folder") {
    if (!assertWritableFS()) return;
    const folderNode = resolveFS(currentPath);
    if (!folderNode || !listContainer) return;

    if (listContainer.querySelector("input")) return;

    // 初期名の設定
    let baseName = type === "folder" ? "新規フォルダ" : "新しいテキスト.txt";
    let itemName = getUniqueName(folderNode, baseName);

    const itemDiv = document.createElement("div");
    itemDiv.className = "explorer-item";

    const input = document.createElement("input");
    input.type = "text";
    input.value = itemName;
    input.style.cssText = "font-size:13px; text-align:left; width:auto; min-width:100px;";
    itemDiv.appendChild(input);

    const adjustWidth = () => {
        input.style.width = `${Math.max(input.value.length * 8, 100)}px`;
    };
    adjustWidth();
    input.addEventListener("input", adjustWidth);
    listContainer.appendChild(itemDiv);

    input.focus();

    // ファイルの場合は拡張子の手前までを選択、フォルダは全選択
    const dotIndex = itemName.lastIndexOf(".");
    if (type === "file" && dotIndex > 0) {
        input.setSelectionRange(0, dotIndex);
    } else {
        input.select();
    }

    let isCommitting = false;

    const cleanup = () => {
        itemDiv.remove();
    };

    const finishEditing = () => {
        if (isCommitting) return;
        isCommitting = true;

        let newName = input.value.trim() || itemName;
        const error = validateName(newName);

        if (error) {
            cleanup();
            window.nexser?.windowAPI?.alertWindow(error, { width: 360, height: 160 });
            return;
        }

        cleanup();

        let finalName = getUniqueName(folderNode, newName);

        // 指定されたタイプで作成（フォルダー自体がロック中の場合などの例外を捕捉）
        try {
            const now = Date.now();
            if (type === "folder") {
                folderNode[finalName] = { type: "folder", lastModified: now };
            } else {
                folderNode[finalName] = { type: "file", content: "", lastModified: now };
            }
        } catch (err) {
            console.error("[Explorer] 新規作成に失敗しました:", err);
            window.nexser?.windowAPI?.alertWindow(
                "このフォルダーは現在使用中または保護されているため、新しい項目を作成できません。",
                { title: "アクセス拒否", width: 380, height: 160 }
            );
            return;
        }

        window.dispatchEvent(new Event("fs-updated"));
    };

    input.addEventListener("blur", () => {
        if (isCommitting) return;
        // 入力途中でフォーカスが外れた場合は、削除せずに入力を確定(保存)させる
        finishEditing();
    });

    input.addEventListener("keydown", e => {
        e.stopPropagation();
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter") {
            e.preventDefault();
            finishEditing();
        } else if (e.key === "Escape") {
            e.preventDefault();
            isCommitting = true;
            cleanup();
        }
    });
}

// ----------------------------------------------------------------
// 共通ヘルパー関数（重複防止用）
// ----------------------------------------------------------------
function isTrashPath(path) {
    if (!path) return false;
    const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    return (
        normalized === "c:/trash" ||
        normalized === "trash" ||
        normalized.startsWith("c:/trash/") ||
        normalized.startsWith("trash/") ||
        normalized.endsWith("/trash")
    );
}

function updateStatusBarSummary(statusBar, folderNode) {
    if (!statusBar || !folderNode) return;
    const counts = {};

    for (const key in folderNode) {
        if (isSystemMetaKey(key)) continue;
        const type = folderNode[key].type;
        if (type) counts[type] = (counts[type] || 0) + 1;
    }

    const parts = Object.entries(counts).map(
        ([type, count]) => `${count} ${type}${count > 1 ? "s" : ""}`
    );

    statusBar.textContent = parts.length ? parts.join(", ") : "(empty)";
}

// ------------------------
// Explorer 本体
// ------------------------
export default async function Explorer(root, options = {}) {
    const win = root.closest(".window");
    const titleEl = win?.querySelector(".title-text");
    const taskBtn = win?._taskbarBtn;

    // ウィンドウごとに独立した選択状態を保持（複数ウィンドウ同時操作時の競合を防止）
    const globalSelected = { items: new Set(), window: win, lastSelected: null };
    let isDisposed = false;
    let activePathInputCleanup = null;
    const isAlive = () => !isDisposed && Boolean(win?.isConnected) && !isKernelHaltedOrLoggingOff();

    let currentPath = (options.path || "C:/Desktop").replace(/\/+$/, "") || "C:";
    const initialResolved = resolveFSWithPath(currentPath);
    if (initialResolved?.node?.type === "folder") {
        currentPath = initialResolved.canonicalPath.replace(/\/+$/, "") || "C:";
    } else {
        currentPath = "C:/Desktop";
    }
    let historyStack = [];
    let forwardStack = [];

    // 6つの設定読み込みを Promise.all で並列一括処理し、起動を高速化
    const [
        savedViewMode,
        rawHidden,
        rawShowExt,
        savedSortKey,
        savedSortOrder,
        rawSidebar,
        savedAutoArrange
    ] = await Promise.all([
        loadSetting("explorerViewMode"),
        loadSetting("explorerShowHidden"),
        loadSetting("explorerShowFileExtensions"),
        loadSetting("explorerSortKey"),
        loadSetting("explorerSortOrder"),
        loadSetting("explorerShowSidebar"),
        loadSetting("explorerAutoArrange")
    ]);

    let viewMode = savedViewMode || "list";
    let showHidden = rawHidden === true || rawHidden === "true";
    let showFileExtensions = rawShowExt === null ? true : (rawShowExt === true || rawShowExt === "true");
    let sortKey = savedSortKey || "name"; // 'name', 'type', 'size', 'date'
    let sortOrder = savedSortOrder || "asc"; // 'asc', 'desc'

    // 左ナビゲーション（サイドバー）の表示・非表示状態のロード
    let showSidebar = rawSidebar === null ? true : (rawSidebar === true || rawSidebar === "true");

    // 自動整列のオン・オフ状態と座標保存用変数（未保存時の null も正しく true として扱う）
    let autoArrange = (savedAutoArrange === null || savedAutoArrange === undefined)
        ? true
        : (savedAutoArrange === true || savedAutoArrange === "true");
    let iconPositions = {};
    let renderSeq = 0;

    // 固定参照保持（nth-child 依存を排し、生成時のボタン参照を直接保持）
    let listContainer, pathLabel, treeContainer, searchInput, sidebarContainer;
    let backBtnEl, forwardBtnEl, upBtnEl, viewControlsEl;
    let activeSearchQuery = null;

    // リボン構造が変わった時だけ再構築する（選択状態の disabled は展開時に ribbon.js が動的評価）
    let lastRibbonSignature = "";
    const syncExplorerRibbon = (force = false) => {
        if (!win) return;
        const signature = [
            isTrashPath(currentPath),
            viewMode,
            showSidebar,
            showFileExtensions,
            autoArrange,
            sortKey,
            sortOrder
        ].join("|");
        if (!force && signature === lastRibbonSignature) return;
        lastRibbonSignature = signature;
        setupRibbon(win, () => currentPath, render, getExplorerMenus());
    };

    // 通常一覧・検索結果の双方からアイテムの実体パスとノードを正確に解決する共通ヘルパー
    const getItemLocation = (itemEl) => {
        if (!itemEl) return null;
        const name = itemEl.dataset.name;
        if (!name) return null;
        const parentPath = itemEl.dataset.parentPath !== undefined
            ? itemEl.dataset.parentPath
            : currentPath;
        const fullPath = itemEl.dataset.fullPath
            || (parentPath ? `${parentPath}/${name}` : name);
        const node = resolveFS(parentPath)?.[name] || null;
        return { name, parentPath, fullPath, node };
    };

    // 検索中は検索結果を最新化、通常時はカレントフォルダを再描画
    const refreshCurrentView = () => {
        if (activeSearchQuery) {
            renderSearchResults(activeSearchQuery);
        } else {
            render(currentPath);
        }
    };

    // 選択処理の共通化 (Ctrl/Shift 複数選択・検索結果対応)
    const selectItemUI = async (targetItem, e) => {
        if (!listContainer || !targetItem) return;
        globalSelected.window = win;
        const itemsArray = Array.from(listContainer.querySelectorAll(".explorer-item"));

        if (e && e.ctrlKey) {
            if (globalSelected.items.has(targetItem)) {
                globalSelected.items.delete(targetItem);
                targetItem.classList.remove("selected");
            } else {
                globalSelected.items.add(targetItem);
                targetItem.classList.add("selected");
            }
            globalSelected.lastSelected = targetItem;
        } else if (e && e.shiftKey && globalSelected.lastSelected) {
            const startIdx = itemsArray.indexOf(globalSelected.lastSelected);
            const endIdx = itemsArray.indexOf(targetItem);
            const [min, max] = [Math.min(startIdx, endIdx), Math.max(startIdx, endIdx)];

            globalSelected.items.forEach(i => i.classList.remove("selected"));
            globalSelected.items.clear();

            for (let i = min; i <= max; i++) {
                globalSelected.items.add(itemsArray[i]);
                itemsArray[i].classList.add("selected");
            }
        } else {
            globalSelected.items.forEach(i => i.classList.remove("selected"));
            globalSelected.items.clear();
            globalSelected.items.add(targetItem);
            targetItem.classList.add("selected");
            globalSelected.lastSelected = targetItem;
        }

        const statusBar = win?._statusBar;
        if (statusBar && globalSelected.items.size === 1) {
            const loc = getItemLocation(targetItem);
            if (loc?.node) {
                const size = await calcNodeSize(loc.node, loc.fullPath);
                if (!isAlive() || globalSelected.items.size !== 1 || !globalSelected.items.has(targetItem)) return;
                statusBar.textContent = `${loc.name} | ${loc.node.type} | ${formatSize(size)}`;
            }
        } else if (statusBar && globalSelected.items.size > 1) {
            statusBar.textContent = `${globalSelected.items.size} 個のアイテムを選択中`;
        }
    };

    let isSelecting = false;
    let selectionBox = null;
    let startX, startY;
    let wasDragging = false;
    let isRafScheduled = false;

    let handleGlobalMouseMove = null;
    let handleGlobalMouseUp = null;

    // 範囲選択の状態を完全にリセットする関数
    const cancelSelection = () => {
        startX = undefined;
        startY = undefined;
        isRafScheduled = false;

        if (isSelecting) {
            isSelecting = false;
            if (selectionBox) {
                selectionBox.remove();
                selectionBox = null;
            }
            setTimeout(() => { wasDragging = false; }, 50);
        }
    };

    const navigateTo = (path, saveHistory = true) => {
        let nextPath = typeof path === "string" ? path.replace(/\\/g, "/").replace(/\/+$/, "") : "";

        if (nextPath !== "") {
            const resolved = resolveFSWithPath(nextPath);
            if (!resolved?.node || resolved.node.type !== "folder") {
                window.nexser?.windowAPI?.alertWindow(`指定されたパス「${nextPath}」はフォルダではないか、存在しません。`, { title: "explorer", width: 350, height: 180 });
                return;
            }
            nextPath = resolved.canonicalPath.replace(/\/+$/, "") || "C:";
        }

        if (saveHistory && nextPath.toLowerCase() === currentPath.toLowerCase()) return;

        const prevPath = currentPath;
        if (saveHistory) {
            historyStack.push(currentPath);
            forwardStack = [];
        }
        currentPath = nextPath;
        window.dispatchEvent(new CustomEvent("explorer-path-changed", {
            detail: {
                processKey: win?.dataset?.processKey || null,
                oldPath: prevPath,
                newPath: currentPath
            }
        }));
        render(currentPath);
    };

    // ------------------------
    // ダブルクリック・アドレスバー共通ロジック
    // ------------------------
    function openFSItem(name, node, parentPath) {
        // ゴミ箱内のアイテムは直接実行・編集させず、元の場所への復元確認へ誘導する
        if (isTrashPath(parentPath)) {
            const cleanDisplayName = name.replace(/^\d+_/, "");
            window.nexser?.windowAPI?.confirmWindow(
                `ゴミ箱内の「${cleanDisplayName}」は直接開けません。\n元の場所へ復元しますか？`,
                async (confirmed) => {
                    if (!confirmed) return;
                    await restoreFSItem(name, () => refreshCurrentView(), true);
                },
                { title: "ゴミ箱", parentWin: win, width: 380 }
            );
            return;
        }

        const initialPath = parentPath ? `${parentPath}/${name}` : name;
        const resolved = resolveLinkTarget(node, initialPath);
        const targetNode = resolved.node;
        const targetPath = resolved.path;

        if (!targetNode) {
            window.nexser?.windowAPI?.alertWindow(`リンク先「${targetPath}」が存在しません`, {
                title: "explorer",
                width: 360,
                height: 160,
                taskbar: false
            });
            return;
        }

        const effectiveType = targetNode.type;

        switch (effectiveType) {
            case "folder":
                navigateTo(targetPath);
                addRecent({ type: "folder", path: targetPath });
                break;
            case "app":
                window.nexser?.kernelAPI.launch(targetPath, { path: targetPath, uniqueKey: targetPath });
                break;
            case "file": {
                const appPath = resolveAppByPath(targetPath);
                if (appPath) {
                    window.nexser?.kernelAPI.launch(appPath, { path: targetPath, node: targetNode, uniqueKey: targetPath });
                } else if (targetNode.type === "file") {
                    openWithDialog(targetPath, targetNode);
                }
                break;
            }
        }
    }

    // ------------------------
    // 折りたたみ式アドレスバー作成（開いた時だけ＆展開階層のみ遅延構築）
    // ------------------------
    const isPathOrAncestor = (targetPath, prefixPath) => {
        const normTarget = (targetPath || "").replace(/\/+$/, "");
        const normPrefix = (prefixPath || "").replace(/\/+$/, "");
        return normTarget === normPrefix || normTarget.startsWith(`${normPrefix}/`);
    };

    function rebuildTreePanelContent() {
        const treePanel = win?._treePanel;
        if (!treePanel) return;

        treePanel.innerHTML = "";
        win._treePanelDirty = false;

        function buildTreeLevel(node, parentEl, path = "", depth = 0, prefix = "", visited = new Set()) {
            if (!node || typeof node !== "object" || depth > 20 || visited.has(node)) return;
            const nextVisited = new Set(visited);
            nextVisited.add(node);

            const entries = Object.entries(node).filter(([k, v]) => !isSystemMetaKey(k) && v && typeof v === "object" && (showHidden || !v.hidden));
            const fragment = document.createDocumentFragment();

            entries.forEach(([name, child], index) => {
                const fullPath = path ? `${path}/${name}` : name;
                const isFolder = child.type === "folder";
                const hasChildren = isFolder && Object.keys(child).some(k => !isSystemMetaKey(k));

                const isLast = index === entries.length - 1;
                const newPrefix = prefix + (isLast ? "└─ " : "├─ ");
                const childIndentPrefix = prefix + (isLast ? "   " : "│  ");

                const item = document.createElement("div");
                item.className = "tree-item";
                item.style.fontFamily = "Consolas, monospace";
                item.style.cursor = "pointer";
                fragment.appendChild(item);

                if (hasChildren) {
                    const arrowBtn = document.createElement("button");
                    arrowBtn.className = "tree-arrow";
                    arrowBtn.textContent = "▶";
                    arrowBtn.style.cssText = "margin-right:4px; font-family:Consolas, monospace; width:20px; height:20px; padding:0; line-height:18px; text-align:center;";
                    item.appendChild(arrowBtn);

                    const subContainer = document.createElement("div");
                    subContainer.style.marginLeft = "12px";
                    subContainer.dataset.loaded = "false";
                    fragment.appendChild(subContainer);

                    const ensureChildrenBuilt = () => {
                        if (subContainer.dataset.loaded === "true") return;
                        subContainer.dataset.loaded = "true";
                        buildTreeLevel(child, subContainer, fullPath, depth + 1, childIndentPrefix, nextVisited);
                    };

                    if (isPathOrAncestor(currentPath, fullPath)) {
                        subContainer.style.display = "block";
                        arrowBtn.textContent = "▼";
                        ensureChildrenBuilt();
                    } else {
                        subContainer.style.display = "none";
                    }

                    arrowBtn.addEventListener("click", e => {
                        e.stopPropagation();
                        const expanded = subContainer.style.display === "block";
                        if (!expanded) ensureChildrenBuilt();
                        subContainer.style.display = expanded ? "none" : "block";
                        arrowBtn.textContent = expanded ? "▶" : "▼";
                    });
                } else {
                    const spacer = document.createElement("span");
                    spacer.style.display = "inline-block";
                    spacer.style.width = "24px";
                    item.appendChild(spacer);
                }

                const text = document.createElement("span");
                text.textContent = newPrefix + name;
                item.appendChild(text);

                item.addEventListener("click", e => {
                    e.stopPropagation();
                    openFSItem(name, child, path || "");
                    if (win._treePanel) {
                        win._treePanel.style.display = "none";
                    }
                });
            });

            parentEl.appendChild(fragment);
        }

        buildTreeLevel(FS, treePanel, "", 0, "", new Set());
    }

    function createTreeDropdown(container, targetPath) {
        const displayLabel = (targetPath || "C:").split("/").filter(Boolean).pop() || "C:";

        if (!container._treeDropdownInitialized) {
            container._treeDropdownInitialized = true;
            container.innerHTML = "";
            container.classList.add("tree-container");
            container.dataset.tooltip = "別のフォルダ / ファイルに移動する";

            const label = document.createElement("span");
            label.className = "tree-label";

            const labelText = document.createElement("span");
            labelText.className = "tree-label-text";
            label.appendChild(labelText);

            const arrowBtn = document.createElement("button");
            arrowBtn.className = "tree-label-arrow";
            arrowBtn.textContent = "▼";
            arrowBtn.style.position = "absolute";
            arrowBtn.style.marginRight = "0px";
            arrowBtn.style.right = "0px";
            label.appendChild(arrowBtn);

            container.appendChild(label);
            win._treeLabelText = labelText;

            let treePanel = win._treePanel;
            if (!treePanel) {
                treePanel = document.createElement("div");
                treePanel.className = "tree-panel";
                treePanel.style.display = "none";
                const winEl = root.closest(".window");
                winEl.appendChild(treePanel);
                treePanel.style.position = "fixed";
                win._treePanel = treePanel;
            }

            const positionTreePanel = () => {
                const rect = label.getBoundingClientRect();
                treePanel.style.left = rect.left + "px";
                treePanel.style.top = rect.bottom + "px";
            };

            const toggleTreePanel = (e) => {
                e.stopPropagation();
                document.querySelectorAll(".ribbon-dropdown").forEach(dd => dd.style.display = "none");
                document.querySelectorAll(".ribbon-menu").forEach(m => m.classList.remove("selected"));
                const parentWinEl = label.closest(".window");
                if (parentWinEl) window.nexser?.windowAPI?.bringToFront(parentWinEl);

                const isOpen = treePanel.style.display === "block";
                if (isOpen) {
                    treePanel.style.display = "none";
                } else {
                    positionTreePanel();
                    if (win._treePanelDirty || treePanel.childElementCount === 0) {
                        rebuildTreePanelContent();
                    }
                    treePanel.style.display = "block";
                }
            };

            arrowBtn.addEventListener("mousedown", toggleTreePanel);
            label.addEventListener("mousedown", toggleTreePanel);

            if (!win._treeOutsideHandlerInstalled) {
                win._treeOutsideHandlerInstalled = true;
                win._treeOutsideClickHandler = e => {
                    const panel = win._treePanel;
                    if (!panel || panel.style.display === "none") return;

                    const isSafeElement =
                        e.target.closest(".tree-container") ||
                        e.target.closest(".tree-panel") ||
                        e.target.closest(".ribbon-menu") ||
                        e.target.closest("#start-btn");

                    if (!isSafeElement) {
                        panel.style.display = "none";
                    }
                };
                document.addEventListener("mousedown", win._treeOutsideClickHandler);
            }
        }

        if (win._treeLabelText) {
            win._treeLabelText.textContent = displayLabel;
        }
        win._treePanelDirty = true;

        // パネルが開かれている最中だけ即時更新し、閉じている間はDOM生成を一切行わない
        if (win._treePanel && win._treePanel.style.display === "block") {
            rebuildTreePanelContent();
        }
    }

    // ------------------------
    // 描画
    // ------------------------
    const render = async (path) => {
        if (!isAlive()) return;
        const mySeq = ++renderSeq;
        activeSearchQuery = null;
        currentPath = path;

        if (searchInput && document.activeElement !== searchInput) {
            searchInput.value = "";
        }

        if (listContainer) {
            listContainer.querySelectorAll(".no-result-message,.search-result-item").forEach(el => el.remove());
        }

        // 拡張子表示設定とアイコン座標設定を並列読み込み
        const safePath = currentPath.replace(/\//g, "_") || "root";
        const [latestShowExt, savedPositions] = await Promise.all([
            loadSetting("explorerShowFileExtensions"),
            loadSetting(`explorerIconPositions_${safePath}`)
        ]);
        // 待機中に別のフォルダ移動や検索が実行されていた場合は古い描画を破棄
        if (!isAlive() || mySeq !== renderSeq) return;

        showFileExtensions = latestShowExt === null ? true : (latestShowExt === true || latestShowExt === "true");
        iconPositions = savedPositions || {};

        // 複数選択解除
        if (globalSelected.items.size > 0) {
            globalSelected.items.forEach(i => i.classList.remove("selected"));
            globalSelected.items.clear();
            globalSelected.lastSelected = null;
            globalSelected.window = null;
        }

        syncExplorerRibbon(false);

        // 初回生成
        if (!listContainer) {
            const content = root.querySelector(".content") || root;
            content.innerHTML = "";

            const container = document.createElement("div");
            container.className = "explorer-container";

            const mainBody = document.createElement("div");
            mainBody.className = "explorer-main-body";

            sidebarContainer = document.createElement("div");
            sidebarContainer.className = "explorer-sidebar";
            sidebarContainer.style.cssText = `display: ${showSidebar ? "block" : "none"};`;

            listContainer = document.createElement("div");
            listContainer.className = "explorer-list";
            listContainer.style.flex = "1 1 auto";
            listContainer.style.overflowY = "auto";

            listContainer.tabIndex = 0;

            listContainer.addEventListener("dragover", (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (!listContainer.classList.contains("drag-over")) {
                    listContainer.classList.add("drag-over");
                }
            });

            listContainer.addEventListener("dragleave", (e) => {
                e.preventDefault();
                e.stopPropagation();
                listContainer.classList.remove("drag-over");
            });

            listContainer.addEventListener("drop", async (e) => {
                e.preventDefault();
                e.stopPropagation();
                listContainer.classList.remove("drag-over");
                if (!isAlive()) return;

                const dataStr = e.dataTransfer.getData("text/plain");

                // 1. 【最優先】自動整列オフ時の同一フォルダ内アイコン自由配置（移動）処理
                try {
                    const data = dataStr ? JSON.parse(dataStr) : null;
                    const normalizedSource = (data?.sourcePath || "").replace(/\\/g, "/").replace(/\/+$/, "");
                    const normalizedCurrent = (currentPath || "").replace(/\\/g, "/").replace(/\/+$/, "");
                    if (data && data.type === "explorer-icons" && normalizedSource === normalizedCurrent && viewMode === "icon" && !autoArrange) {
                        const containerRect = listContainer.getBoundingClientRect();
                        if (data.draggedItems) {
                            data.draggedItems.forEach((info) => {
                                const dropX = Math.max(0, e.clientX - containerRect.left + listContainer.scrollLeft - info.offsetX);
                                const dropY = Math.max(0, e.clientY - containerRect.top + listContainer.scrollTop - info.offsetY);

                                iconPositions[info.name] = { x: dropX, y: dropY };

                                const el = listContainer.querySelector(`[data-name="${escapeSelectorAttr(info.name)}"]`);
                                if (el) {
                                    el.style.left = `${dropX}px`;
                                    el.style.top = `${dropY}px`;
                                }
                            });
                        }
                        const safePath = currentPath.replace(/\//g, "_") || "root";
                        await saveSetting(`explorerIconPositions_${safePath}`, iconPositions);
                        return;
                    }
                } catch (err) { }

                // 2. 共通関数（エクスプローラー間・デスクトップからの移動・コピー）
                try {
                    const data = dataStr ? JSON.parse(dataStr) : null;
                    if (data && (data.type === "explorer-icons" || data.type === "desktop-icons")) {
                        const isCopy = e.ctrlKey;
                        const handled = await handleItemDropMove(data, currentPath, currentPath, render, isCopy);
                        if (handled) return;
                    }
                } catch (err) { }

                // ゴミ箱および検索結果画面への外部ファイル／URL直接ドロップを禁止
                if (isTrashPath(currentPath) || activeSearchQuery) return;

                const folderNode = resolveFS(currentPath);
                if (!folderNode || folderNode.type !== "folder") return;

                // 3. ドロップされた直後のエントリを取得
                const initialEntries = [];
                let hasFiles = false;
                if (e.dataTransfer.items) {
                    for (let i = 0; i < e.dataTransfer.items.length; i++) {
                        const item = e.dataTransfer.items[i];
                        if (item.kind === "file") {
                            hasFiles = true;
                            const entry = item.webkitGetAsEntry();
                            if (entry) initialEntries.push(entry);
                        }
                    }
                } else {
                    if (e.dataTransfer.files.length > 0) hasFiles = true;
                    initialEntries.push(...Array.from(e.dataTransfer.files));
                }

                // URLがドロップされた場合の処理（fs-utils.js共通ヘルパー）
                const uriList = e.dataTransfer.getData("text/uri-list");
                const textPlain = e.dataTransfer.getData("text/plain");
                const urlToSave = uriList || textPlain;

                if (!hasFiles && urlToSave) {
                    if (!assertWritableFS()) return;
                    if (createUrlShortcutNode(urlToSave, folderNode)) {
                        await forceSave();
                        window.dispatchEvent(new Event("fs-updated"));
                        render(currentPath);
                        return;
                    }
                }

                if (initialEntries.length === 0) return;

                // プログレスウィンドウ生成・半透明化の前に必ず書き込み権限を検証する
                if (!assertWritableFS()) return;

                // 4. 総項目数をカウントする
                let totalFiles = 0;
                const countEntries = async (entry) => {
                    totalFiles++;
                    if (entry.isDirectory) {
                        const reader = entry.createReader();
                        const getEntries = () => new Promise(res => reader.readEntries(res));
                        let batch;
                        do {
                            batch = await getEntries();
                            if (batch) {
                                for (const sub of batch) await countEntries(sub);
                            }
                        } while (batch && batch.length > 0);
                    }
                };

                for (const ent of initialEntries) {
                    if (ent instanceof File) totalFiles++;
                    else await countEntries(ent);
                }

                // 5. プログレスウィンドウの生成
                const pg = window.nexser?.windowAPI?.progressWindow("コピー中...", "コピーの準備をしています...", {
                    width: 380,
                    height: 250,
                    autoClose: true
                });

                listContainer.style.opacity = "0.5";

                let processedCount = 0;

                const addFileToNode = async (file, targetNode) => {
                    pg?.update(processedCount, totalFiles, `${file.name} をコピーしています...`);
                    let targetName = getUniqueName(targetNode, file.name);

                    try {
                        const content = await importFileSmart(file);
                        targetNode[targetName] = {
                            type: "file",
                            content,
                            size: file.size,
                            lastModified: file.lastModified || Date.now()
                        };
                    } catch (err) {
                        console.error(`Failed to read file: ${file.name}`, err);
                    }
                    processedCount++;
                };

                const processEntry = async (entry, targetNode) => {
                    if (entry.isFile) {
                        const file = await new Promise(res => entry.file(res));
                        await addFileToNode(file, targetNode);
                    } else if (entry.isDirectory) {
                        let dirName = getUniqueName(targetNode, entry.name);
                        targetNode[dirName] = {
                            type: "folder",
                            lastModified: Date.now()
                        };
                        const newDirNode = targetNode[dirName];

                        processedCount++;
                        pg?.update(processedCount, totalFiles, `${dirName} を作成しています...`);

                        const reader = entry.createReader();
                        const getEntries = () => new Promise(res => reader.readEntries(res));
                        let batch;
                        do {
                            batch = await getEntries();
                            if (batch) {
                                for (const subEntry of batch) {
                                    await processEntry(subEntry, newDirNode);
                                }
                            }
                        } while (batch && batch.length > 0);
                    }
                };

                setBulkUpdating(true);
                try {
                    for (const item of initialEntries) {
                        if (!isAlive() || !assertWritableFS(false)) break;
                        if (item instanceof File) {
                            await addFileToNode(item, folderNode);
                        } else {
                            await processEntry(item, folderNode);
                        }
                    }
                    folderNode.lastModified = Date.now();
                    pg?.update(totalFiles, totalFiles, "すべての項目のコピーが完了しました。");
                    await forceSave();
                } catch (err) {
                    console.error("Drop processing failed:", err);
                    if (pg && typeof pg.close === "function") pg.close();
                } finally {
                    setBulkUpdating(false);
                    if (listContainer) listContainer.style.opacity = "1";

                    initialEntries.length = 0;

                    if (e.dataTransfer) {
                        if (typeof e.dataTransfer.clearData === "function") {
                            e.dataTransfer.clearData();
                        }
                        if (e.dataTransfer.items && typeof e.dataTransfer.items.clear === "function") {
                            try { e.dataTransfer.items.clear(); } catch (err) { }
                        }
                    }

                    if (isAlive()) {
                        window.dispatchEvent(new Event("fs-updated"));
                        render(currentPath);
                    }

                    const closeProgress = (progressWindowObj) => {
                        if (progressWindowObj && typeof progressWindowObj.close === "function") {
                            progressWindowObj.close();
                        }
                    };
                    setTimeout(closeProgress, 500, pg);
                }
            });

            mainBody.appendChild(sidebarContainer);
            mainBody.appendChild(listContainer);
            container.appendChild(mainBody);

            const header = document.createElement("div");
            header.className = "explorer-header scrollbar_none";
            header.style.display = "flex";
            header.style.flexWrap = "nowrap";
            header.style.alignItems = "center";
            header.style.gap = "4px";
            header.style.padding = "2px";
            header.style.overflowX = "auto";

            const backBtn = document.createElement("button");
            backBtn.textContent = "←";
            backBtn.style.flexShrink = "0";
            backBtn.disabled = historyStack.length === 0;
            backBtn.classList.toggle("pointer_none", historyStack.length === 0);
            backBtnEl = backBtn;

            const upBtn = document.createElement("button");
            upBtn.className = "up-button";
            upBtn.textContent = "↑";
            upBtn.dataset.tooltip = "上の階層へ";
            upBtnEl = upBtn;

            upBtn.onclick = () => {
                const isAtRoot = currentPath === "" || currentPath === "C:" || currentPath === "C" || currentPath === "C:/";
                if (isAtRoot) return;
                const pathParts = currentPath.split("/");
                if (pathParts.length > 1) {
                    pathParts.pop();
                    const nextPath = pathParts.join("/");
                    navigateTo(nextPath === "C" ? "C:" : nextPath);
                } else {
                    navigateTo("C:");
                }
            };

            const forwardBtn = document.createElement("button");
            forwardBtn.textContent = "→";
            forwardBtn.style.flexShrink = "0";
            forwardBtn.disabled = forwardStack.length === 0;
            forwardBtn.classList.toggle("pointer_none", forwardStack.length === 0);
            forwardBtnEl = forwardBtn;

            const refreshBtn = document.createElement("button");
            refreshBtn.textContent = "↻";
            refreshBtn.dataset.tooltip = "最新の情報に更新";
            refreshBtn.style.flexShrink = "0";
            refreshBtn.onclick = () => {
                sidebarInitialized = false;
                render(currentPath);
            };

            const viewControls = document.createElement("div");
            viewControlsEl = viewControls;
            viewControls.className = "view-controls";
            viewControls.style.display = "flex";
            viewControls.style.flexWrap = "nowrap";
            viewControls.style.gap = "0px";
            viewControls.style.marginRight = "4px";
            viewControls.style.marginTop = "4px";
            viewControls.style.flexShrink = "0";

            const createViewModeBtn = (label, mode, title) => {
                const btn = document.createElement("button");
                btn.className = viewMode === mode ? "view-mode-btn selected" : "view-mode-btn";
                btn.textContent = label;
                btn.dataset.tooltip = title;
                btn.dataset.mode = mode;
                btn.style.padding = "2px 6px";
                btn.style.marginRight = "4px";

                btn.onmousedown = async () => {
                    viewMode = mode;
                    await saveSetting("explorerViewMode", viewMode);
                    viewControls.querySelectorAll(".view-mode-btn").forEach(b => {
                        b.classList.remove("selected");
                    });
                    btn.classList.add("selected");
                    render(currentPath);
                };
                return btn;
            };

            const listBtn = createViewModeBtn("目", "list", "リスト表示");
            const iconBtn = createViewModeBtn("⊞", "icon", "アイコン表示");
            const detailBtn = createViewModeBtn("≡", "details", "詳細表示");

            const hiddenContainer = document.createElement("label");
            hiddenContainer.style.display = "flex";
            hiddenContainer.style.alignItems = "center";
            hiddenContainer.style.marginLeft = "10px";
            hiddenContainer.style.fontSize = "12px";
            hiddenContainer.style.cursor = "pointer";

            const hiddenCheckbox = document.createElement("input");
            hiddenCheckbox.type = "checkbox";
            hiddenCheckbox.checked = showHidden;
            hiddenCheckbox.style.marginRight = "4px";
            hiddenCheckbox.onchange = async () => {
                showHidden = hiddenCheckbox.checked;
                await saveSetting("explorerShowHidden", showHidden);
                render(currentPath);
            };

            hiddenContainer.appendChild(hiddenCheckbox);
            hiddenContainer.appendChild(document.createTextNode("隠しファイル"));

            viewControls.appendChild(listBtn);
            viewControls.appendChild(iconBtn);
            viewControls.appendChild(detailBtn);
            viewControls.appendChild(hiddenContainer);

            backBtn.onclick = () => {
                if (historyStack.length > 0) {
                    forwardStack.push(currentPath);
                    const prev = historyStack.pop();
                    navigateTo(prev, false);
                }
            };

            forwardBtn.onclick = () => {
                if (forwardStack.length > 0) {
                    historyStack.push(currentPath);
                    const next = forwardStack.pop();
                    navigateTo(next, false);
                }
            };

            pathLabel = document.createElement("div");
            pathLabel.className = "path-label-container border";
            pathLabel.style.cssText = "flex: 1 1 0px; min-width: 0px; height: 24px; flex-shrink: 1; overflow: hidden; display: flex; align-items: center; cursor: text; background: #fff; box-sizing: border-box;";

            setupPathInput(pathLabel, currentPath, (newPath) => navigateTo(newPath), () => render(currentPath));

            treeContainer = document.createElement("div");
            treeContainer.className = "tree-container";
            treeContainer.style.flexShrink = "0";

            createTreeDropdown(treeContainer, currentPath);

            header.appendChild(backBtn);
            header.appendChild(forwardBtn);
            header.appendChild(upBtn);
            header.appendChild(refreshBtn);
            header.appendChild(viewControls);
            header.appendChild(treeContainer);
            header.appendChild(pathLabel);

            searchInput = document.createElement("input");
            searchInput.type = "text";
            searchInput.placeholder = "検索...";
            searchInput.className = "explorer-search-input border";
            Object.assign(searchInput.style, {
                width: "150px",
                minWidth: "100px",
                marginLeft: "auto",
                marginRight: "4px",
                fontSize: "12px",
                height: "18px",
                flexShrink: "1"
            });

            searchInput.addEventListener("keydown", (e) => {
                if (e.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") {
                    const query = searchInput.value.trim();
                    if (query) {
                        renderSearchResults(query);
                    } else {
                        render(currentPath);
                    }
                }
            });
            header.appendChild(searchInput);

            const ribbon = win?._ribbon;
            if (ribbon) {
                const separator = document.createElement("div");
                separator.className = "explorer-separator";
                ribbon.insertAdjacentElement("afterend", separator);
                separator.insertAdjacentElement("afterend", header);
            } else {
                root.insertBefore(header, content);
            }

            content.appendChild(container);

            listContainer.addEventListener("mousedown", (e) => {
                if (e.button !== 0) return;

                if (e.target.closest(".explorer-item")) {
                    startX = undefined;
                    startY = undefined;
                    return;
                }

                startX = e.clientX;
                startY = e.clientY;
                isSelecting = false;
                wasDragging = false;
            });

            handleGlobalMouseMove = (e) => {
                if (startX === undefined || startY === undefined) return;

                const dx = Math.abs(e.clientX - startX);
                const dy = Math.abs(e.clientY - startY);

                if (!isSelecting && (dx > 3 || dy > 3)) {
                    isSelecting = true;
                    wasDragging = true;

                    if (!e.ctrlKey) {
                        globalSelected.items.forEach(i => i.classList.remove("selected"));
                        globalSelected.items.clear();
                        globalSelected.lastSelected = null;
                    }

                    selectionBox = document.createElement("div");
                    selectionBox.style.cssText = "position:absolute; border:1px solid #0078D7; background-color:rgba(0, 120, 215, 0.2); z-index:1000; pointer-events:none;";
                    listContainer.style.position = "relative";
                    listContainer.appendChild(selectionBox);
                }

                if (isSelecting && selectionBox) {
                    e.preventDefault();

                    if (isRafScheduled) return;
                    isRafScheduled = true;

                    const currentX = e.clientX;
                    const currentY = e.clientY;
                    const isCtrlPressed = e.ctrlKey;

                    requestAnimationFrame(() => {
                        if (!isSelecting || !selectionBox || startX === undefined) {
                            isRafScheduled = false;
                            return;
                        }

                        const containerRect = listContainer.getBoundingClientRect();

                        const relStartX = startX - containerRect.left + listContainer.scrollLeft;
                        const relStartY = startY - containerRect.top + listContainer.scrollTop;
                        const relCurrentX = Math.max(containerRect.left, Math.min(currentX, containerRect.right)) - containerRect.left + listContainer.scrollLeft;
                        const relCurrentY = Math.max(containerRect.top, Math.min(currentY, containerRect.bottom)) - containerRect.top + listContainer.scrollTop;

                        selectionBox.style.left = Math.min(relStartX, relCurrentX) + "px";
                        selectionBox.style.top = Math.min(relStartY, relCurrentY) + "px";
                        selectionBox.style.width = Math.abs(relStartX - relCurrentX) + "px";
                        selectionBox.style.height = Math.abs(relStartY - relCurrentY) + "px";

                        const boxRect = selectionBox.getBoundingClientRect();
                        const items = listContainer.querySelectorAll(".explorer-item");

                        items.forEach(item => {
                            const itemRect = item.getBoundingClientRect();
                            const isIntersecting = !(
                                itemRect.right < boxRect.left || itemRect.left > boxRect.right ||
                                itemRect.bottom < boxRect.top || itemRect.top > boxRect.bottom
                            );

                            if (isIntersecting) {
                                item.classList.add("selected");
                                globalSelected.items.add(item);
                            } else if (!isCtrlPressed) {
                                item.classList.remove("selected");
                                globalSelected.items.delete(item);
                            }
                        });

                        isRafScheduled = false;
                    });
                }
            };

            handleGlobalMouseUp = () => {
                cancelSelection();
            };

            document.addEventListener("mousemove", handleGlobalMouseMove);
            document.addEventListener("mouseup", handleGlobalMouseUp);

            if (!listContainer._delegationBound) {
                listContainer._delegationBound = true;

                listContainer.addEventListener("click", async e => {
                    if (wasDragging) return;
                    const item = e.target.closest(".explorer-item");

                    if (!item) {
                        if (globalSelected.items.size > 0) {
                            globalSelected.items.forEach(i => i.classList.remove("selected"));
                            globalSelected.items.clear();
                            globalSelected.lastSelected = null;
                            globalSelected.window = null;

                            const statusBar = win?._statusBar;
                            if (statusBar) {
                                updateStatusBarSummary(statusBar, resolveFS(currentPath));
                            }
                        }
                        return;
                    }

                    e.stopPropagation();
                    await selectItemUI(item, e);
                    listContainer.focus();
                });

                listContainer.addEventListener("dblclick", (e) => {
                    const item = e.target.closest(".explorer-item");
                    if (!item) return;

                    const loc = getItemLocation(item);
                    if (!loc?.node) return;

                    openFSItem(loc.name, loc.node, loc.parentPath);
                });
            }
        }

        if (treeContainer) createTreeDropdown(treeContainer, currentPath);

        if (viewControlsEl) {
            viewControlsEl.querySelectorAll(".view-mode-btn").forEach(b => {
                b.classList.toggle("selected", b.dataset.mode === viewMode);
            });
        }

        if (backBtnEl) {
            const isBackDisabled = historyStack.length === 0;
            backBtnEl.disabled = isBackDisabled;
            backBtnEl.classList.toggle("pointer_none", isBackDisabled);
        }

        if (forwardBtnEl) {
            const isForwardDisabled = forwardStack.length === 0;
            forwardBtnEl.disabled = isForwardDisabled;
            forwardBtnEl.classList.toggle("pointer_none", isForwardDisabled);
        }

        if (upBtnEl) {
            const isAtRoot = currentPath === "" || currentPath === "C:" || currentPath === "C" || currentPath === "C:/";
            upBtnEl.disabled = isAtRoot;
            upBtnEl.classList.toggle("pointer_none", isAtRoot);
        }

        // ファイル・フォルダリスト
        const folder = resolveFS(currentPath);
        if (!folder) return;

        const itemsList = [];
        for (const name in folder) {
            if (isSystemMetaKey(name)) continue;
            const itemData = folder[name];
            if (!itemData) continue;

            if (!showHidden && itemData.hidden) continue;

            let size = 0;
            if (itemData.type === "file" || itemData.type === "app") {
                size = getDirectFileSize(itemData);
            }

            itemsList.push({ name, itemData, size });
        }

        const sortedItems = itemsList.sort((a, b) => {
            const isFolderA = a.itemData.type === "folder";
            const isFolderB = b.itemData.type === "folder";

            if (isFolderA && !isFolderB) return -1;
            if (!isFolderA && isFolderB) return 1;

            let result = 0;
            if (sortKey === "date") {
                const dateA = a.itemData.lastModified || 0;
                const dateB = b.itemData.lastModified || 0;
                result = dateA - dateB;
            } else if (sortKey === "size") {
                result = a.size - b.size;
            } else if (sortKey === "type") {
                const typeA = a.itemData.type || "";
                const typeB = b.itemData.type || "";
                result = typeA.localeCompare(typeB, "ja");
                if (result === 0) result = a.name.localeCompare(b.name, "ja");
            } else {
                result = a.name.localeCompare(b.name, "ja");
            }

            return sortOrder === "asc" ? result : -result;
        });

        if (viewMode === "icon") {
            if (autoArrange) {
                listContainer.style.display = "grid";
                listContainer.style.gridTemplateColumns = "repeat(auto-fill, minmax(100px, 1fr))";
                listContainer.style.gridAutoRows = "max-content";
                listContainer.style.alignContent = "start";
                listContainer.style.gap = "4px";
                listContainer.style.padding = "10px";
                listContainer.style.position = "relative";
            } else {
                listContainer.style.display = "block";
                listContainer.style.position = "relative";
                listContainer.style.padding = "0";
                listContainer.style.height = "100%";
            }
        } else {
            listContainer.style.display = "block";
            listContainer.style.padding = "0";
        }

        // 1. 既存のDOM要素を Map で管理（差分更新）
        const existingItemsMap = new Map();
        listContainer.querySelectorAll(".explorer-item").forEach(el => {
            existingItemsMap.set(el.dataset.name, el);
        });

        const oldHeader = listContainer.querySelector(".details-header-row");
        if (oldHeader) oldHeader.remove();

        const newElementSet = new Set(sortedItems.map(i => i.name));

        // 2. 削除されたアイテムのDOMを削除
        existingItemsMap.forEach((el, name) => {
            if (!newElementSet.has(name)) {
                if (globalSelected.items.has(el)) globalSelected.items.delete(el);
                el.remove();
                existingItemsMap.delete(name);
            }
        });

        const fragment = document.createDocumentFragment();

        if (viewMode === "details") {
            const headerRow = document.createElement("div");
            headerRow.className = "details-header-row";
            headerRow.style.cssText = "display: flex; padding: 4px 8px; border-bottom: 1px solid #ccc; background: #f8f9fa; font-size: 12px; position: sticky; top: 0; z-index: 10;";

            const createColHeader = (text, key, flexStyle, padLeft) => {
                const col = document.createElement("div");
                const sortMark = sortKey === key ? (sortOrder === "asc" ? " ▲" : " ▼") : "";
                col.textContent = `${text}${sortMark}`;
                col.style.cssText = `flex: ${flexStyle}; min-width: 0; padding-left: ${padLeft}; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; user-select: none;`;

                col.onclick = async () => {
                    if (sortKey === key) {
                        sortOrder = sortOrder === "asc" ? "desc" : "asc";
                    } else {
                        sortKey = key;
                        sortOrder = "asc";
                    }
                    await saveSetting("explorerSortKey", sortKey);
                    await saveSetting("explorerSortOrder", sortOrder);
                    render(currentPath);
                };
                return col;
            };

            headerRow.appendChild(createColHeader("名前", "name", "1 1 auto", "34px"));
            headerRow.appendChild(createColHeader("種類", "type", "0 0 130px", "8px"));
            headerRow.appendChild(createColHeader("サイズ", "size", "0 0 100px", "8px"));
            headerRow.appendChild(createColHeader("更新日時", "date", "0 0 140px", "8px"));
            fragment.appendChild(headerRow);
        }

        // 3. ソート順に従って既存DOMを再利用・更新、または新規作成
        for (const [index, { name, itemData, size: sizeValue }] of sortedItems.entries()) {
            const childPath = currentPath ? `${currentPath}/${name}` : name;

            let item = existingItemsMap.get(name);
            const isNew = !item;

            if (isNew) {
                item = document.createElement("div");
                item.dataset.name = name;
                item.draggable = true;

                item.addEventListener("dragstart", (e) => {
                    cancelSelection();
                    wasDragging = true;
                    if (!globalSelected.items.has(item)) {
                        globalSelected.items.forEach(i => i.classList.remove("selected"));
                        globalSelected.items.clear();
                        globalSelected.items.add(item);
                        item.classList.add("selected");
                        globalSelected.lastSelected = item;
                    }

                    const draggedItemsInfo = Array.from(globalSelected.items).map(i => {
                        const rect = i.getBoundingClientRect();
                        return {
                            name: i.dataset.name,
                            offsetX: e.clientX - rect.left,
                            offsetY: e.clientY - rect.top
                        };
                    });

                    e.dataTransfer.setData("text/plain", JSON.stringify({
                        type: "explorer-icons",
                        sourcePath: currentPath,
                        draggedItems: draggedItemsInfo
                    }));
                    e.dataTransfer.effectAllowed = "copyMove";
                });

                item.addEventListener("dragend", () => {
                    setTimeout(() => { wasDragging = false; }, 50);
                });
            }

            const expectedClassName = `explorer-item ${viewMode}-view`;
            if (item.className !== expectedClassName) {
                item.className = expectedClassName;
            }

            const isCut = isPathCutInClipboard(currentPath, name);
            const expectedOpacity = (itemData.hidden || isCut) ? "0.5" : "1";
            if (item.style.opacity !== expectedOpacity) {
                item.style.opacity = expectedOpacity;
            }

            const iconChar = getIcon(name, itemData, childPath, currentPath);
            const iconSize = viewMode === "icon" ? "40px" : "18px";
            const iconHtml = renderIconHTML(iconChar, iconSize);
            const isFolder = itemData && itemData.type === "folder";
            const displayName = isFolder ? name : getDisplayFileName(name, showFileExtensions);
            const safeDisplayName = escapeHTML(displayName);
            const hasInlineInput = Boolean(item.querySelector("input"));

            if (viewMode === "icon") {
                item.style.display = "";
                item.style.alignItems = "";
                item.style.padding = "";
                item.style.minHeight = "";
                if (!autoArrange) {
                    item.style.position = "absolute";
                    if (iconPositions[name]) {
                        item.style.left = `${iconPositions[name].x}px`;
                        item.style.top = `${iconPositions[name].y}px`;
                    } else {
                        const rowHeight = 100;
                        const colWidth = 100;
                        const maxCols = Math.max(1, Math.floor((listContainer.clientWidth || 500) / colWidth));
                        const row = Math.floor(index / maxCols);
                        const col = index % maxCols;

                        item.style.left = `${10 + col * colWidth}px`;
                        item.style.top = `${10 + row * rowHeight}px`;
                    }
                } else {
                    item.style.position = "";
                    item.style.left = "";
                    item.style.top = "";
                }

                const nextRenderKey = `icon|${iconChar}|${displayName}`;
                if (hasInlineInput || item.dataset.renderKey !== nextRenderKey) {
                    item.dataset.renderKey = nextRenderKey;
                    item.innerHTML = `<div class="item-icon-large" style="width: 44px; height: 44px; display: flex; align-items: center; justify-content: center; flex-shrink: 0; line-height: 1;">${iconHtml}</div><div class="item-name-label">${safeDisplayName}</div>`;
                }
            } else if (viewMode === "details") {
                const size = itemData.type === "folder" ? "" : formatSize(sizeValue);

                item.style.display = "flex";
                item.style.alignItems = "center";
                item.style.minHeight = "24px";
                item.style.padding = "2px 8px";
                item.style.position = "";
                item.style.left = "";
                item.style.top = "";

                let typeLabel = "ファイル";
                switch (itemData.type) {
                    case "folder": typeLabel = "フォルダ"; break;
                    case "link": typeLabel = "ショートカット"; break;
                    case "app": typeLabel = "アプリ"; break;
                    case "file": typeLabel = "ファイル"; break;
                    default: typeLabel = "不明";
                }

                const dateOpts = { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" };
                const modifiedStr = itemData.lastModified
                    ? new Date(itemData.lastModified).toLocaleDateString("ja-JP", dateOpts)
                    : "";

                const nextRenderKey = `details|${iconChar}|${displayName}|${typeLabel}|${size}|${modifiedStr}`;
                if (hasInlineInput || item.dataset.renderKey !== nextRenderKey) {
                    item.dataset.renderKey = nextRenderKey;
                    item.innerHTML = `<div style="flex: 1 1 auto; min-width: 0; padding: 0 4px 0 8px; display: flex; align-items: center; gap: 6px; overflow: hidden;"><span class="item-icon-small" style="width: 18px; height: 18px; flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center; line-height: 1;">${iconHtml}</span><span class="item-name-text" style="line-height: 1.4;">${safeDisplayName}</span></div><span class="item-type-text" style="flex: 0 0 130px; padding-left: 8px;">${typeLabel}</span><span class="item-size-text" style="flex: 0 0 100px; padding-left: 8px;">${size}</span><span class="item-date-text" style="flex: 0 0 140px; padding-left: 8px;">${modifiedStr}</span>`;
                }
            } else {
                item.style.display = "";
                item.style.alignItems = "";
                item.style.padding = "";
                item.style.minHeight = "24px";
                item.style.position = "";
                item.style.left = "";
                item.style.top = "";

                const nextRenderKey = `list|${iconChar}|${displayName}`;
                if (hasInlineInput || item.dataset.renderKey !== nextRenderKey) {
                    item.dataset.renderKey = nextRenderKey;
                    item.innerHTML = `<span class="item-icon-small" style="width: 18px; height: 18px; flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center; line-height: 1;">${iconHtml}</span><span class="item-name-text">${safeDisplayName}</span>`;
                }
            }

            // 新規作成された要素の場合のみドロップ等のイベントを設定（実行時に最新の currentPath と dataset.name から動的解決）
            if (isNew) {
                item.addEventListener("dragover", (e) => {
                    const itemName = item.dataset.name;
                    const currentItemNode = resolveFS(currentPath)?.[itemName];
                    if (!currentItemNode) return;
                    const dynamicChildPath = currentPath ? `${currentPath}/${itemName}` : itemName;
                    const resolved = resolveLinkTarget(currentItemNode, dynamicChildPath);
                    if (!resolved.node || resolved.node.type !== "folder") return;

                    e.preventDefault();
                    e.stopPropagation();
                    e.dataTransfer.dropEffect = e.ctrlKey ? "copy" : "move";
                    if (!item.classList.contains("drag-target")) {
                        item.classList.add("drag-target");
                    }
                });

                item.addEventListener("dragleave", (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    item.classList.remove("drag-target");
                });

                item.addEventListener("drop", async (e) => {
                    item.classList.remove("drag-target");
                    const itemName = item.dataset.name;
                    const currentItemNode = resolveFS(currentPath)?.[itemName];
                    if (!currentItemNode) return;

                    const dynamicChildPath = currentPath ? `${currentPath}/${itemName}` : itemName;
                    const resolved = resolveLinkTarget(currentItemNode, dynamicChildPath);
                    if (!resolved.node || resolved.node.type !== "folder") return;

                    e.preventDefault();
                    e.stopPropagation();

                    const dataStr = e.dataTransfer.getData("text/plain");
                    try {
                        const data = dataStr ? JSON.parse(dataStr) : null;
                        if (data) {
                            const isCopy = e.ctrlKey;
                            await handleItemDropMove(data, resolved.path, currentPath, render, isCopy);
                        }
                    } catch (err) {
                        console.error("Folder/Link drop move failed:", err);
                    }
                });
            }

            fragment.appendChild(item);
        }

        // 4. コンテナへ適用
        listContainer.appendChild(fragment);

        // 右クリックメニュー（背景とアイテムで切り替え）
        const contentEl = root.querySelector(".content") || root.closest(".window")?.querySelector(".content");
        if (contentEl && !contentEl._contextMenuInstalled) {
            contentEl._contextMenuInstalled = true;

            attachContextMenu(contentEl, (e) => {
                const isInsideTrash = isTrashPath(currentPath);
                const clickedItem = e.target.closest(".explorer-item");

                // 1. 背景（何もアイテムがない場所）を右クリックした場合
                if (!clickedItem) {
                    if (globalSelected.items.size > 0) {
                        globalSelected.items.forEach(i => i.classList.remove("selected"));
                        globalSelected.items.clear();
                        globalSelected.lastSelected = null;
                    }

                    return [
                        {
                            label: `ナビゲーション ウィンドウ ${showSidebar ? "✔" : ""}`,
                            action: async () => {
                                showSidebar = !showSidebar;
                                await saveSetting("explorerShowSidebar", showSidebar);
                                render(currentPath);
                            }
                        },
                        { label: "---" },
                        { label: `表示: 大アイコン ${viewMode === "icon" ? "✔" : ""}`, action: async () => { viewMode = "icon"; await saveSetting("explorerViewMode", viewMode); render(currentPath); } },
                        { label: `表示: リスト ${viewMode === "list" ? "✔" : ""}`, action: async () => { viewMode = "list"; await saveSetting("explorerViewMode", viewMode); render(currentPath); } },
                        { label: `表示: 詳細 ${viewMode === "details" ? "✔" : ""}`, action: async () => { viewMode = "details"; await saveSetting("explorerViewMode", viewMode); render(currentPath); } },
                        { label: "---" },
                        {
                            label: `自動整列 ${autoArrange ? "✔" : ""}`,
                            action: async () => {
                                const nextAutoArrange = !autoArrange;
                                const safePath = currentPath.replace(/\//g, "_") || "root";

                                if (autoArrange && !nextAutoArrange && viewMode === "icon") {
                                    const items = listContainer.querySelectorAll(".explorer-item");
                                    const containerRect = listContainer.getBoundingClientRect();
                                    iconPositions = {};
                                    items.forEach(item => {
                                        const name = item.dataset.name;
                                        const rect = item.getBoundingClientRect();
                                        iconPositions[name] = {
                                            x: rect.left - containerRect.left + listContainer.scrollLeft,
                                            y: rect.top - containerRect.top + listContainer.scrollTop
                                        };
                                    });
                                    await saveSetting(`explorerIconPositions_${safePath}`, iconPositions);
                                } else if (nextAutoArrange) {
                                    iconPositions = {};
                                    await saveSetting(`explorerIconPositions_${safePath}`, {});
                                }
                                autoArrange = nextAutoArrange;
                                await saveSetting("explorerAutoArrange", autoArrange);
                                render(currentPath);
                            }
                        },
                        { label: "---" },
                        { label: `並べ替え: 名前 ${sortKey === "name" ? "●" : ""}`, action: async () => { sortKey = "name"; await saveSetting("explorerSortKey", sortKey); render(currentPath); } },
                        { label: `並べ替え: 種類 ${sortKey === "type" ? "●" : ""}`, action: async () => { sortKey = "type"; await saveSetting("explorerSortKey", sortKey); render(currentPath); } },
                        { label: `並べ替え: サイズ ${sortKey === "size" ? "●" : ""}`, action: async () => { sortKey = "size"; await saveSetting("explorerSortKey", sortKey); render(currentPath); } },
                        { label: `並べ替え: 更新日時 ${sortKey === "date" ? "●" : ""}`, action: async () => { sortKey = "date"; await saveSetting("explorerSortKey", sortKey); render(currentPath); } },
                        { label: `昇順 / 降順 (${sortOrder === "asc" ? "昇順" : "降順"})`, action: async () => { sortOrder = sortOrder === "asc" ? "desc" : "asc"; await saveSetting("explorerSortOrder", sortOrder); render(currentPath); } },
                        { label: "---" },
                        {
                            label: "最新の情報に更新",
                            action: () => {
                                sidebarInitialized = false;
                                render(currentPath);
                            }
                        },
                        { label: "---" },
                        {
                            label: "貼り付け",
                            disabled: isInsideTrash || Boolean(activeSearchQuery) || !getFSClipboard(),
                            action: () => pasteClipboardToExplorer()
                        },
                        { label: "---" },
                        { label: "新規フォルダ", action: () => createNewItem(currentPath, listContainer, () => render(currentPath), "folder"), disabled: isInsideTrash || Boolean(activeSearchQuery) },
                        { label: "新規テキストファイル", action: () => createNewItem(currentPath, listContainer, () => render(currentPath), "file"), disabled: isInsideTrash || Boolean(activeSearchQuery) }
                    ];
                }

                // 2. アイテム上を右クリックした場合
                if (!globalSelected.items.has(clickedItem)) {
                    globalSelected.items.forEach(i => i.classList.remove("selected"));
                    globalSelected.items.clear();
                    globalSelected.items.add(clickedItem);
                    clickedItem.classList.add("selected");
                    globalSelected.lastSelected = clickedItem;
                }

                const fileMenu = getExplorerMenus().find(m => m.title === "File");
                const baseItems = fileMenu ? fileMenu.items.map(it => ({
                    label: it.label,
                    action: it.action,
                    disabled: typeof it.disabled === "function" ? it.disabled() : it.disabled
                })) : [];

                const openItems = baseItems.filter(it => it.label === "開く" || it.label === "元に戻す" || it.label === "プログラムから開く");
                const editItems = baseItems.filter(it => it.label === "切り取り" || it.label === "コピー" || it.label === "ショートカットの作成" || it.label === "名前の変更");
                const deleteItems = baseItems.filter(it => it.label === "選択アイテムを削除" || it.label === "完全に削除" || it.label === "ゴミ箱を空にする");
                const propItems = baseItems.filter(it => it.label === "プロパティ");

                const result = [...openItems];
                if (editItems.length) {
                    if (result.length) result.push({ label: "---" });
                    result.push(...editItems);
                }
                if (deleteItems.length) {
                    if (result.length) result.push({ label: "---" });
                    result.push(...deleteItems);
                }
                if (propItems.length) {
                    if (result.length) result.push({ label: "---" });
                    result.push(...propItems);
                }

                return result;
            });
        }

        // ステータスバー
        const statusBar = win?._statusBar;
        if (statusBar && globalSelected.items.size === 0) {
            updateStatusBarSummary(statusBar, folder);
        }

        if (!listContainer._keydownBound) {
            listContainer.addEventListener("keydown", async e => {
                e.stopPropagation();
                const items = Array.from(listContainer.querySelectorAll(".explorer-item"));
                if (!items.length) return;

                const firstSelected = Array.from(globalSelected.items)[0];
                let currentIndex = items.findIndex(el => el === firstSelected);

                async function selectItem(index) {
                    const items = listContainer.querySelectorAll(".explorer-item");
                    const item = items[index];
                    if (!item) return;

                    await selectItemUI(item, null);
                    item.scrollIntoView({ block: "nearest" });
                }

                if (e.key === "ArrowDown" || e.key === "ArrowRight") {
                    e.preventDefault();
                    currentIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % items.length;
                    selectItem(currentIndex);
                }

                if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
                    e.preventDefault();
                    currentIndex = currentIndex === -1 ? items.length - 1 : (currentIndex - 1 + items.length) % items.length;
                    selectItem(currentIndex);
                }

                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
                    e.preventDefault();
                    globalSelected.items.clear();
                    items.forEach(item => {
                        item.classList.add("selected");
                        globalSelected.items.add(item);
                    });
                    if (items.length > 0) {
                        globalSelected.lastSelected = items[items.length - 1];
                    }

                    const statusBar = win?._statusBar;
                    if (statusBar) {
                        statusBar.textContent = `${globalSelected.items.size} 個のアイテムを選択中`;
                    }
                    return;
                }

                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
                    const locs = Array.from(globalSelected.items)
                        .map(el => getItemLocation(el))
                        .filter(loc => loc?.node && !isTrashPath(loc.parentPath));
                    if (locs.length > 0) {
                        e.preventDefault();
                        const parentSet = new Set(locs.map(l => l.parentPath));
                        if (parentSet.size > 1) {
                            window.nexser?.windowAPI?.alertWindow("異なるフォルダのアイテムを同時にコピーすることはできません。", { title: "explorer", parentWin: win });
                            return;
                        }
                        setFSClipboard("copy", locs[0].parentPath, locs.map(l => l.name));
                    }
                    return;
                }

                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "x") {
                    const locs = Array.from(globalSelected.items)
                        .map(el => getItemLocation(el))
                        .filter(loc => loc?.node && !isTrashPath(loc.parentPath) && loc.node.system !== true);
                    if (locs.length > 0) {
                        e.preventDefault();
                        const parentSet = new Set(locs.map(l => l.parentPath));
                        if (parentSet.size > 1) {
                            window.nexser?.windowAPI?.alertWindow("異なるフォルダのアイテムを同時に切り取ることはできません。", { title: "explorer", parentWin: win });
                            return;
                        }
                        setFSClipboard("cut", locs[0].parentPath, locs.map(l => l.name));
                    }
                    return;
                }

                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") {
                    if (!isTrashPath(currentPath) && !activeSearchQuery) {
                        e.preventDefault();
                        await pasteClipboardToExplorer();
                    }
                    return;
                }

                if (e.key === "F2" && globalSelected.items.size === 1) {
                    const targetEl = Array.from(globalSelected.items)[0];
                    const loc = getItemLocation(targetEl);
                    if (loc?.node && !isTrashPath(loc.parentPath)) {
                        e.preventDefault();
                        startExplorerInlineRename(targetEl, loc.name, loc.parentPath);
                    }
                    return;
                }

                if ((e.altKey && e.key === "ArrowUp") || e.key === "Backspace") {
                    if (activeSearchQuery) {
                        e.preventDefault();
                        render(currentPath);
                        return;
                    }
                    const isAtRoot = currentPath === "" || currentPath === "C:" || currentPath === "C" || currentPath === "C:/";
                    if (!isAtRoot) {
                        e.preventDefault();
                        const parts = currentPath.split("/");
                        parts.pop();
                        const nextPath = parts.join("/");
                        navigateTo(nextPath === "C" ? "C:" : nextPath);
                    }
                    return;
                }

                if (e.key === "Enter") {
                    e.preventDefault();
                    if (globalSelected.items.size === 0) return;

                    Array.from(globalSelected.items).forEach(selectedItem => {
                        const loc = getItemLocation(selectedItem);
                        if (loc?.node) openFSItem(loc.name, loc.node, loc.parentPath);
                    });
                }

                if (e.key === "Delete") {
                    e.preventDefault();
                    if (globalSelected.items.size === 0) return;

                    const selectedLocs = Array.from(globalSelected.items)
                        .map(item => getItemLocation(item))
                        .filter(loc => Boolean(loc?.node));
                    if (selectedLocs.length === 0) return;

                    const trashLocs = selectedLocs.filter(loc => isTrashPath(loc.parentPath));
                    const normalLocs = selectedLocs.filter(loc => !isTrashPath(loc.parentPath));

                    const executeNormalDeletes = async () => {
                        if (normalLocs.length === 0) return;
                        setBulkUpdating(true);
                        try {
                            for (const loc of normalLocs) {
                                await deleteFSItem(loc.parentPath, loc.name, null, false);
                            }
                            await forceSave();
                        } finally {
                            setBulkUpdating(false);
                        }
                    };

                    if (trashLocs.length > 0) {
                        const msg = `
                            <div style="padding:10px; font-size:13px;">
                                選択した ${trashLocs.length} 個のゴミ箱アイテムを完全に消去しますか？<br>
                                <small style="color:#ff4444;">※この操作は取り消せません。</small>
                            </div>`;

                        window.nexser?.windowAPI?.showModalWindow("完全削除の確認", msg, {
                            width: 320,
                            height: 200,
                            taskbar: false,
                            overlay: true,
                            isHtml: true,
                            buttons: [
                                {
                                    label: "削除",
                                    action: async () => {
                                        let hasProtectedFiles = false;
                                        setBulkUpdating(true);
                                        try {
                                            for (const loc of trashLocs) {
                                                const targetNode = resolveFS(loc.parentPath);
                                                const item = targetNode?.[loc.name];
                                                if (!item) continue;
                                                try {
                                                    if (item.system === true) {
                                                        throw new Error("Protected system item");
                                                    }
                                                    const cleanName = loc.name.replace(/^\d+_/, "");
                                                    const originalPath = item.originalPath ? `${item.originalPath}/${cleanName}` : cleanName;
                                                    const deleted = delete targetNode[loc.name];
                                                    if (!deleted) throw new Error("Blocked by Proxy");

                                                    await deleteFileContentRecursive(loc.fullPath);
                                                    await markDefaultDeleted(originalPath);
                                                } catch (e) {
                                                    hasProtectedFiles = true;
                                                }
                                            }
                                            for (const loc of normalLocs) {
                                                await deleteFSItem(loc.parentPath, loc.name, null, false);
                                            }
                                            await forceSave();
                                        } finally {
                                            setBulkUpdating(false);
                                        }

                                        window.dispatchEvent(new Event("fs-updated"));
                                        refreshCurrentView();

                                        if (hasProtectedFiles) {
                                            window.nexser?.windowAPI?.alertWindow("一部のアイテムは保護されているため削除できませんでした。", { title: "システム保護" });
                                        }
                                    }
                                },
                                {
                                    label: "キャンセル",
                                    action: null
                                }
                            ]
                        });
                    } else {
                        await executeNormalDeletes();
                        window.dispatchEvent(new Event("fs-updated"));
                        refreshCurrentView();
                    }
                }
            });
            listContainer._keydownBound = true;
        }
        requestAnimationFrame(() => {
            if (!isAlive() || mySeq !== renderSeq || activeSearchQuery) return;
            updateTitle_explorer(currentPath);
        });
        renderSidebar();
    };

    /**
     * 共通のアイテム移動・コピー処理（エクスプローラー内 / デスクトップからのD&D共通）
     */
    async function handleItemDropMove(data, targetPath, currentPath, render, isCopy = false) {
        if (!data || !assertWritableFS()) return false;

        const resolved = resolveLinkTarget(targetPath);
        const canonicalTarget = resolved.path ? resolveFSWithPath(resolved.path) : null;
        const effectiveTargetPath = (canonicalTarget ? canonicalTarget.canonicalPath : (resolved.path || ""))
            .replace(/\\/g, "/")
            .replace(/\/+$/, "") || "C:";
        const targetFolderNode = canonicalTarget?.node || resolved.node;
        if (!targetFolderNode || targetFolderNode.type !== "folder") return false;

        const isDroppingToTrash = isTrashPath(effectiveTargetPath);
        const effectiveIsCopy = isDroppingToTrash ? false : isCopy;

        setBulkUpdating(true);
        let hasModified = false;
        const blockedItems = [];

        try {
            const processDropItem = async (sourceBasePath, sourceFolder, itemName) => {
                const actualItemName = findChildKeyCaseInsensitive(sourceFolder, itemName, false);
                if (!actualItemName) return;
                const rawSourceItem = sourceFolder[actualItemName];
                if (!rawSourceItem) return;

                const cleanSourceBase = sourceBasePath.replace(/\\/g, "/").replace(/\/+$/, "") || "C:";
                const sourceFullPath = `${cleanSourceBase}/${actualItemName}`;

                if (isDroppingToTrash && rawSourceItem.system === true) {
                    blockedItems.push(actualItemName);
                    return;
                }
                if (!effectiveIsCopy && rawSourceItem.system === true) {
                    blockedItems.push(actualItemName);
                    return;
                }
                if (isDescendantOrSelf(sourceFullPath, effectiveTargetPath)) return;

                if (!effectiveIsCopy && effectiveTargetPath.toLowerCase() === cleanSourceBase.toLowerCase()) return;

                const isTakingOutFromTrash = isTrashPath(cleanSourceBase) && !isDroppingToTrash;
                const cleanBaseName = isTakingOutFromTrash ? actualItemName.replace(/^\d+_/, "") : actualItemName;

                let uniqueTargetName = getUniqueName(targetFolderNode, cleanBaseName);
                if (isDroppingToTrash && findChildKeyCaseInsensitive(targetFolderNode, actualItemName, false)) {
                    let counter = 1;
                    const baseName = `${Date.now()}_${actualItemName}`;
                    uniqueTargetName = baseName;
                    while (findChildKeyCaseInsensitive(targetFolderNode, uniqueTargetName, false)) {
                        uniqueTargetName = `${baseName}_${counter++}`;
                    }
                }

                const sourceItemNode = cloneFSNode(rawSourceItem);
                if (isDroppingToTrash) {
                    sourceItemNode.originalPath = cleanSourceBase;
                } else if (isTakingOutFromTrash) {
                    delete sourceItemNode.originalPath;
                }

                const newTargetFullPath = `${effectiveTargetPath}/${uniqueTargetName}`;

                if (effectiveIsCopy) {
                    clearSystemProtection(sourceItemNode);
                    if (sourceItemNode.type === "file" || sourceItemNode.type === "app") {
                        await copyFileContent(sourceFullPath, newTargetFullPath);
                    } else if (sourceItemNode.type === "folder") {
                        await processStorageRecursively(sourceItemNode, sourceFullPath, newTargetFullPath, true);
                    }
                    targetFolderNode[uniqueTargetName] = sourceItemNode;
                    hasModified = true;
                } else {
                    if (sourceItemNode.type === "file" || sourceItemNode.type === "app") {
                        await moveFileContent(sourceFullPath, newTargetFullPath);
                    } else if (sourceItemNode.type === "folder") {
                        await processStorageRecursively(sourceItemNode, sourceFullPath, newTargetFullPath, false);
                    }

                    let moved = false;
                    try {
                        moved = delete sourceFolder[actualItemName];
                    } catch (_) {
                        moved = false;
                    }

                    if (moved) {
                        targetFolderNode[uniqueTargetName] = sourceItemNode;
                        if (isDroppingToTrash) {
                            await markDefaultDeleted(sourceFullPath);
                        } else if (isTakingOutFromTrash) {
                            await unmarkDefaultDeleted(newTargetFullPath);
                        }
                        hasModified = true;
                    } else {
                        // ロック中・保護対象で削除拒否された場合は実データを元のパスへ復元して中断
                        if (sourceItemNode.type === "file" || sourceItemNode.type === "app") {
                            await moveFileContent(newTargetFullPath, sourceFullPath).catch(() => deleteFileContentRecursive(newTargetFullPath));
                        } else if (sourceItemNode.type === "folder") {
                            await processStorageRecursively(sourceItemNode, newTargetFullPath, sourceFullPath, false).catch(() => deleteFileContentRecursive(newTargetFullPath));
                        }
                        blockedItems.push(actualItemName);
                    }
                }
            };

            // 1. エクスプローラー内からのD&D（移動またはコピー）
            if (data.type === "explorer-icons") {
                const rawSourcePath = data.sourcePath !== undefined ? data.sourcePath : currentPath;
                const sourceResolved = resolveFSWithPath(rawSourcePath);
                const sourceFolder = sourceResolved?.node;
                if (!sourceFolder) return false;
                const canonicalSourcePath = sourceResolved.canonicalPath.replace(/\/+$/, "") || "C:";

                const sortedItems = [...data.draggedItems].sort((a, b) => {
                    const pathA = `${canonicalSourcePath}/${a.name}`;
                    const pathB = `${canonicalSourcePath}/${b.name}`;
                    return pathB.split("/").length - pathA.split("/").length;
                });

                for (const draggedInfo of sortedItems) {
                    await processDropItem(canonicalSourcePath, sourceFolder, draggedInfo.name);
                }
            }
            // 2. デスクトップからのD&D（移動またはコピー）
            else if (data.type === "desktop-icons") {
                const desktopFS = resolveFS("C:/Desktop");
                if (!desktopFS) return false;

                const sortedNames = [...data.names].sort((a, b) => {
                    const pathA = `C:/Desktop/${a}`;
                    const pathB = `C:/Desktop/${b}`;
                    return pathB.split("/").length - pathA.split("/").length;
                });

                for (const itemName of sortedNames) {
                    await processDropItem("C:/Desktop", desktopFS, itemName);
                }
            }

            if (hasModified) {
                await forceSave();
                window.dispatchEvent(new Event("fs-updated"));
                render(currentPath);
            }
            if (blockedItems.length > 0) {
                window.nexser?.windowAPI?.alertWindow(
                    `次の項目は使用中（ロック中）またはシステム保護されているため移動できませんでした:\n${blockedItems.join(", ")}`,
                    { title: "移動できません", parentWin: win }
                );
            }
            return hasModified;
        } catch (err) {
            console.error("Drop processing error:", err);
            return false;
        } finally {
            setBulkUpdating(false);
        }
    }

    async function pasteClipboardToExplorer() {
        const clip = getFSClipboard();
        if (!clip || isTrashPath(currentPath)) return;

        const payload = {
            type: "explorer-icons",
            sourcePath: clip.sourcePath,
            draggedItems: clip.names.map(name => ({ name }))
        };
        const isCopy = clip.mode === "copy";
        const ok = await handleItemDropMove(payload, currentPath, currentPath, render, isCopy);
        if (ok && !isCopy) {
            clearFSClipboard();
        }
    }

    function startExplorerInlineRename(itemEl, oldName, targetParentPath = currentPath) {
        const node = resolveFS(targetParentPath)?.[oldName];
        if (!node || node.system === true) {
            window.nexser?.windowAPI?.alertWindow(`「${oldName}」は保護されているため名前を変更できません。`, { title: "システム保護", width: 350, height: 140 });
            return;
        }

        const labelEl = itemEl.querySelector(".item-name-label, .item-name-text");
        if (!labelEl || itemEl.querySelector("input")) return;

        labelEl.style.display = "none";
        const input = document.createElement("input");
        input.type = "text";
        input.value = oldName;
        input.style.cssText = "font-size:12px; padding:1px 4px; width:140px; max-width:90%; z-index:20;";
        labelEl.parentElement.insertBefore(input, labelEl);
        input.focus();

        const dotIndex = oldName.lastIndexOf(".");
        if (node.type !== "folder" && dotIndex > 0) {
            input.setSelectionRange(0, dotIndex);
        } else {
            input.select();
        }

        let isDone = false;
        let isAlerting = false;

        const commit = async () => {
            if (isDone || isAlerting) return;
            isAlerting = true;

            const nextName = input.value.trim();
            if (!nextName || nextName === oldName) {
                isDone = true;
                refreshCurrentView();
                return;
            }

            const res = await renameFSItem(targetParentPath, oldName, nextName);
            isDone = true;
            refreshCurrentView();

            if (!res.ok) {
                window.nexser?.windowAPI?.alertWindow(res.error, { width: 360, height: 160 });
            }
        };

        input.addEventListener("mousedown", e => e.stopPropagation());
        input.addEventListener("click", e => e.stopPropagation());
        input.addEventListener("dblclick", e => e.stopPropagation());
        input.addEventListener("keydown", e => {
            e.stopPropagation();
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter") {
                e.preventDefault();
                commit();
            } else if (e.key === "Escape") {
                e.preventDefault();
                isDone = true;
                refreshCurrentView();
            }
        });
        input.addEventListener("blur", commit);
    }

    // ==========================================
    // サイドバー（左ナビゲーション）の最適化管理
    // ==========================================
    let sidebarInitialized = false;

    const setupSidebarDrop = (itemEl, targetPath) => {
        itemEl.addEventListener("dragover", (e) => {
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = e.ctrlKey ? "copy" : "move";
            itemEl.style.background = "black";
            itemEl.style.color = "white";
        });

        itemEl.addEventListener("dragleave", (e) => {
            e.preventDefault();
            e.stopPropagation();
            itemEl.style.background = (currentPath === targetPath) ? "navy" : "transparent";
            itemEl.style.color = (currentPath === targetPath) ? "white" : "";
        });

        itemEl.addEventListener("drop", async (e) => {
            e.preventDefault();
            e.stopPropagation();
            itemEl.style.background = (currentPath === targetPath) ? "navy" : "transparent";
            itemEl.style.color = (currentPath === targetPath) ? "white" : "";

            const dataStr = e.dataTransfer.getData("text/plain");
            try {
                const data = dataStr ? JSON.parse(dataStr) : null;
                if (data) {
                    const isCopy = e.ctrlKey;
                    await handleItemDropMove(data, targetPath, currentPath, render, isCopy);
                }
            } catch (err) {
                console.error("Sidebar drop failed:", err);
            }
        });
    };

    const createBaseSidebarItem = (icon, label, targetPath) => {
        const item = document.createElement("div");
        item.className = "sidebar-item base-sidebar-item";
        item.dataset.path = targetPath;
        item.style.cssText = "display: flex; align-items: center; padding: 3px 6px; cursor: pointer; gap: 6px;";

        item.onmouseover = () => { if (currentPath !== targetPath) item.style.background = "#ececec"; };
        item.onmouseout = () => { if (currentPath !== targetPath) item.style.background = "transparent"; };

        const iconSpan = document.createElement("span");
        iconSpan.style.cssText = "width: 16px; height: 16px; font-size: 14px; flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center; line-height: 1;";
        applyIconToElement(iconSpan, icon, "16px");

        const textSpan = document.createElement("span");
        textSpan.textContent = label;
        textSpan.style.cssText = "white-space: nowrap; overflow: hidden; text-overflow: ellipsis;";

        item.appendChild(iconSpan);
        item.appendChild(textSpan);
        item.onclick = () => navigateTo(targetPath);

        setupSidebarDrop(item, targetPath);
        return item;
    };

    const buildStaticSidebarTree = (node, parentEl, currentDir = "", depth = 0, visited = new Set()) => {
        if (!node || typeof node !== "object" || visited.has(node) || depth > 6) return;
        visited.add(node);

        try {
            const entries = Object.entries(node).filter(([k, v]) => !isSystemMetaKey(k) && v && v.type === "folder");
            if (entries.length === 0) return;

            const fragment = document.createDocumentFragment();

            entries.forEach(([name, child]) => {
                const fullPath = currentDir ? `${currentDir}/${name}` : name;

                if (depth === 0 && (name === "Desktop" || name === "Trash")) return;

                const hasChildren = Object.entries(child).some(([k, v]) => !isSystemMetaKey(k) && v && v.type === "folder");

                const itemWrapper = document.createElement("div");
                itemWrapper.dataset.path = fullPath;

                const item = document.createElement("div");
                item.className = "sidebar-item";
                item.dataset.path = fullPath;

                const paddingLeft = 8 + (depth * 14);
                item.style.cssText = `display: flex; align-items: center; padding: 3px 4px; cursor: pointer; padding-left: ${paddingLeft}px; gap: 4px;`;

                item.onmouseover = () => { if (currentPath !== fullPath) item.style.background = "#ececec"; };
                item.onmouseout = () => { if (currentPath !== fullPath) item.style.background = "transparent"; };

                const arrowSpan = document.createElement("span");
                arrowSpan.className = "sidebar-arrow";
                arrowSpan.style.cssText = "width: 14px; text-align: center; font-size: 9px; color: #555; flex-shrink: 0;";

                let subContainer = null;

                if (hasChildren) {
                    arrowSpan.textContent = "▶";
                    subContainer = document.createElement("div");
                    subContainer.className = "sidebar-sub-container";
                    subContainer.style.display = "none";
                    subContainer.dataset.parent = fullPath;

                    buildStaticSidebarTree(child, subContainer, fullPath, depth + 1, visited);

                    arrowSpan.onclick = (e) => {
                        e.stopPropagation();
                        const isOpen = subContainer.style.display === "block";
                        subContainer.style.display = isOpen ? "none" : "block";
                        arrowSpan.textContent = isOpen ? "▶" : "▼";
                    };
                } else {
                    arrowSpan.textContent = "";
                }

                const iconSpan = document.createElement("span");
                iconSpan.style.cssText = "width: 16px; height: 16px; font-size: 14px; flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center; line-height: 1;";
                applyIconToElement(iconSpan, getIcon(name, child, fullPath, currentPath), "16px");

                const textSpan = document.createElement("span");
                textSpan.textContent = name;
                textSpan.style.cssText = "white-space: nowrap; overflow: hidden; text-overflow: ellipsis;";

                item.appendChild(arrowSpan);
                item.appendChild(iconSpan);
                item.appendChild(textSpan);

                item.onclick = () => navigateTo(fullPath);
                setupSidebarDrop(item, fullPath);

                itemWrapper.appendChild(item);
                if (subContainer) itemWrapper.appendChild(subContainer);
                fragment.appendChild(itemWrapper);
            });

            parentEl.appendChild(fragment);
        } finally {
            visited.delete(node);
        }
    };

    const updateSidebarSelection = (activePath) => {
        if (!sidebarContainer) return;

        sidebarContainer.querySelectorAll(".sidebar-item").forEach(el => {
            el.style.background = "transparent";
            el.style.color = "";
        });

        const activeElements = sidebarContainer.querySelectorAll(`[data-path="${escapeSelectorAttr(activePath)}"]`);
        activeElements.forEach(el => {
            const itemEl = el.classList.contains("sidebar-item") ? el : el.querySelector(".sidebar-item");
            if (itemEl) {
                itemEl.style.background = "navy";
                itemEl.style.color = "white";
            }
        });

        let parts = activePath.split("/");
        let accumulatedPath = "";
        for (let i = 0; i < parts.length - 1; i++) {
            accumulatedPath = accumulatedPath ? `${accumulatedPath}/${parts[i]}` : parts[i];
            const sub = sidebarContainer.querySelector(`.sidebar-sub-container[data-parent="${escapeSelectorAttr(accumulatedPath)}"]`);
            if (sub) {
                sub.style.display = "block";
                const wrapper = sub.previousElementSibling;
                const arrow = wrapper?.querySelector(".sidebar-arrow");
                if (arrow) arrow.textContent = "▼";
            }
        }
    };

    function renderSidebar() {
        if (!sidebarContainer) return;
        sidebarContainer.style.display = showSidebar ? "block" : "none";
        if (!showSidebar) return;

        if (!sidebarInitialized) {
            // 再構築前にユーザーが展開していたフォルダ一覧とスクロール位置を退避
            const expandedParents = new Set();
            sidebarContainer.querySelectorAll(".sidebar-sub-container").forEach(sub => {
                if (sub.style.display === "block" && sub.dataset.parent) {
                    expandedParents.add(sub.dataset.parent);
                }
            });
            const prevScrollTop = sidebarContainer.firstElementChild?.scrollTop || 0;

            sidebarInitialized = true;
            sidebarContainer.innerHTML = "";

            const sidebarContent = document.createElement("div");
            sidebarContent.style.cssText = "height: 100%; overflow-y: auto; font-size: 12px; user-select: none;";

            const quickAccessTitle = document.createElement("div");
            quickAccessTitle.textContent = "クイック アクセス";
            quickAccessTitle.style.cssText = "font-size: 11px; color: #000; padding: 2px 2px; font-weight: bold; background-color: #C3C7CB; border: 1.5px solid #808080; border-color: #fff #808080 #808080 #fff; box-shadow: 0.5px 0.5px black; margin-bottom: 4px; display: flex; position: sticky; top: 0px; z-index: 10;";
            sidebarContent.appendChild(quickAccessTitle);

            sidebarContent.appendChild(createBaseSidebarItem(getIcon("PC", resolveFS("C:")), "PC", "C:"));
            sidebarContent.appendChild(createBaseSidebarItem(getIcon("Desktop", resolveFS("C:/Desktop")), "デスクトップ", "C:/Desktop"));
            sidebarContent.appendChild(createBaseSidebarItem(getIcon("Trash", resolveFS("C:/Trash")), "ゴミ箱", "C:/Trash"));

            const divider = document.createElement("hr");
            divider.style.cssText = "border: 0; border-top: 1.5px solid #e0e0e0; margin: 6px 4px;";
            sidebarContent.appendChild(divider);

            const treeRootContainer = document.createElement("div");
            const rootNode = resolveFS("C:");
            if (rootNode) {
                buildStaticSidebarTree(rootNode, treeRootContainer, "C:", 0, new Set());
            }

            sidebarContent.appendChild(treeRootContainer);
            sidebarContainer.appendChild(sidebarContent);

            // 退避していた展開状態とスクロール位置を復元
            expandedParents.forEach(parentKey => {
                const sub = sidebarContainer.querySelector(`.sidebar-sub-container[data-parent="${escapeSelectorAttr(parentKey)}"]`);
                if (sub) {
                    sub.style.display = "block";
                    const arrow = sub.previousElementSibling?.querySelector(".sidebar-arrow");
                    if (arrow) arrow.textContent = "▼";
                }
            });
            sidebarContent.scrollTop = prevScrollTop;
        }

        updateSidebarSelection(currentPath);
    }

    const renderSearchResults = async (query) => {
        if (!isAlive() || !listContainer) return;
        // 進行中の非同期 render() が完了して検索結果を上書きするレースを防止
        renderSeq++;
        activeSearchQuery = query;

        // 検索切替時に古い選択状態を完全にクリア
        if (globalSelected.items.size > 0) {
            globalSelected.items.forEach(i => i.classList.remove("selected"));
            globalSelected.items.clear();
            globalSelected.lastSelected = null;
        }

        listContainer.innerHTML = "";
        listContainer.style.display = "block";
        listContainer.style.padding = "0";

        if (pathLabel) {
            setupPathInput(pathLabel, `検索: 「${query}」の検索結果`, (newPath) => navigateTo(newPath), () => render(currentPath));
        }

        const rootNode = resolveFS(currentPath);
        if (!rootNode) {
            render("C:/Desktop");
            return;
        }

        const results = searchFS(rootNode, query, currentPath, showHidden);
        const statusBar = win?._statusBar;
        if (statusBar) {
            statusBar.textContent = `検索結果: ${results.length} 件`;
        }

        if (results.length === 0) {
            listContainer.innerHTML = `<div class="no-result-message" style="padding:10px; font-size:12px; color:#666;">一致する項目はありません。</div>`;
            return;
        }

        const frag = document.createDocumentFragment();
        results.forEach(res => {
            const parentPath = res.path.split("/").slice(0, -1).join("/") || "C:";
            const item = document.createElement("div");
            // 検索結果はパスを併記するため list-view レイアウトで統一し、イベントは listContainer 委譲に一本化
            item.className = "explorer-item search-result-item list-view";
            item.dataset.name = res.name;
            item.dataset.parentPath = parentPath;
            item.dataset.fullPath = res.path;

            const isCut = isPathCutInClipboard(parentPath, res.name);
            if (res.node.hidden || isCut) {
                item.style.opacity = "0.5";
            }

            const iconChar = getIcon(res.name, res.node, res.path, currentPath);
            const iconHtml = renderIconHTML(iconChar, "18px");
            const isFolder = res.node && res.node.type === "folder";
            const displayName = isFolder ? res.name : getDisplayFileName(res.name, showFileExtensions);

            item.innerHTML = `
                <span class="item-icon-small" style="width: 18px; height: 18px; flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center; line-height: 1;">${iconHtml}</span>
                <span class="item-name-text">${escapeHTML(displayName)}</span>
                <span style="color:#888; font-size:10px; margin-left:8px;">(${escapeHTML(res.path)})</span>
            `;

            frag.appendChild(item);
        });
        listContainer.appendChild(frag);
    };

    /**
     * アドレスバーの表示とクリック時の入力切り替えをセットアップする共通関数
     */
    function setupPathInput(pathLabel, displayPath, onNavigate, onCancel) {
        if (!pathLabel) return;
        pathLabel.innerHTML = "";

        if (displayPath.startsWith("検索:")) {
            const textSpan = document.createElement("span");
            textSpan.style.cssText = "white-space: nowrap; overflow: hidden; text-overflow: ellipsis; width: 100%; display: block; font-size: 13px; padding: 0 6px;";
            textSpan.textContent = displayPath;
            pathLabel.appendChild(textSpan);
        } else {
            const crumbWrap = document.createElement("div");
            crumbWrap.style.cssText = "display: flex; align-items: center; gap: 2px; padding: 0 4px; height: 100%; overflow: hidden; flex-shrink: 0;";

            const parts = displayPath.replace(/\\/g, "/").split("/").filter(Boolean);
            let accPath = "";

            parts.forEach((part, idx) => {
                accPath = idx === 0 ? part : `${accPath}/${part}`;
                const targetJumpPath = idx === 0 && part.endsWith(":") ? `${part}/` : accPath;

                const segBtn = document.createElement("span");
                segBtn.textContent = part;
                segBtn.style.cssText = "font-size: 13px; padding: 1px 5px; cursor: pointer; white-space: nowrap; border: 1.5px solid transparent;";
                segBtn.onmouseover = () => { segBtn.style.background = "#C3C7CB"; segBtn.classList.add("button"); };
                segBtn.onmouseout = () => { segBtn.style.background = "transparent"; segBtn.classList.remove("button"); };
                segBtn.onclick = (e) => {
                    e.stopPropagation();
                    onNavigate(targetJumpPath);
                };
                crumbWrap.appendChild(segBtn);

                if (idx < parts.length - 1) {
                    const sep = document.createElement("span");
                    sep.textContent = "›";
                    sep.style.cssText = "color: #666; font-size: 13px; user-select: none;";
                    crumbWrap.appendChild(sep);
                }
            });

            const spacer = document.createElement("div");
            spacer.style.cssText = "flex: 1 1 auto; height: 100%; min-width: 16px;";
            pathLabel.appendChild(crumbWrap);
            pathLabel.appendChild(spacer);
        }

        pathLabel.onclick = () => {
            if (pathLabel.querySelector("input")) return;

            const currentFullPath = displayPath.startsWith("検索:") ? "" : displayPath;
            pathLabel.innerHTML = "";

            const input = document.createElement("input");
            input.type = "text";
            input.value = currentFullPath;
            input.style.cssText = "width: 100%; font-size: 16px; padding: 0px; outline: none; background: transparent; direction: ltr; text-align: left;";
            pathLabel.appendChild(input);
            input.focus();
            input.select();

            let isFinished = false;

            const cleanup = () => {
                document.removeEventListener("mousedown", handleOutsideMouseDown, true);
                if (activePathInputCleanup === cleanup) {
                    activePathInputCleanup = null;
                }
            };
            if (activePathInputCleanup) {
                activePathInputCleanup();
            }
            activePathInputCleanup = cleanup;

            // 編集をキャンセルして即座にボタン（パンくず）モードへ戻す
            const cancelEdit = () => {
                if (isFinished) return;
                isFinished = true;
                cleanup();

                if (displayPath.startsWith("検索:")) {
                    onCancel();
                } else {
                    setupPathInput(pathLabel, displayPath, onNavigate, onCancel);
                }
            };

            const commitChange = () => {
                if (isFinished) return;
                isFinished = true;
                cleanup();

                const rawValue = input.value;
                const cleanCheck = rawValue ? rawValue.replace(/[\s\u3000]/g, "") : "";

                if (!cleanCheck) {
                    onNavigate("C:/");
                    return;
                }

                let newPath = rawValue.trim();

                if (newPath && newPath !== "" && newPath.endsWith("/")) {
                    newPath = newPath.replace(/\/+$/, "");
                }

                const resolved = resolveFSWithPath(newPath);
                const targetNode = resolved?.node;

                if (!targetNode) {
                    window.nexser?.windowAPI?.alertWindow(`指定されたパス「${newPath}」はフォルダではないか、存在しません。`, {
                        title: "explorer",
                        width: 350,
                        height: 180
                    });
                    onCancel();
                    return;
                }

                const canonicalTarget = resolved.canonicalPath.replace(/\/+$/, "") || "C:";

                if (targetNode.type === "folder") {
                    if (canonicalTarget.toLowerCase() === currentPath.toLowerCase()) {
                        // 同じパスのまま Enter された場合は navigateTo が早期リターンするため直接ボタン表示へ戻す
                        setupPathInput(pathLabel, canonicalTarget, onNavigate, onCancel);
                    } else {
                        onNavigate(canonicalTarget);
                    }
                } else {
                    const lastSlash = canonicalTarget.lastIndexOf("/");
                    const parentPath = lastSlash !== -1 ? canonicalTarget.substring(0, lastSlash) : "C:";
                    const itemName = lastSlash !== -1 ? canonicalTarget.substring(lastSlash + 1) : canonicalTarget;
                    openFSItem(itemName, targetNode, parentPath);
                    onCancel();
                }
            };

            // 他のエリアのクリックをキャプチャ段階で検知し、確実にボタンモードへ戻す
            const handleOutsideMouseDown = (e) => {
                if (!pathLabel.contains(e.target)) {
                    cancelEdit();
                }
            };
            document.addEventListener("mousedown", handleOutsideMouseDown, true);

            input.addEventListener("keydown", (e) => {
                if (e.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") {
                    e.preventDefault();
                    commitChange();
                } else if (e.key === "Escape") {
                    e.preventDefault();
                    cancelEdit();
                }
            });

            input.addEventListener("blur", () => {
                cancelEdit();
            });
        };
    }

    // ------------------------
    // Ribbon
    // ------------------------
    function getExplorerMenus() {
        const isInsideTrash = isTrashPath(currentPath);
        const getSelectedLocs = () => Array.from(globalSelected.items)
            .map(el => getItemLocation(el))
            .filter(loc => Boolean(loc?.node));

        return [
            {
                title: "File",
                items: [
                    {
                        label: isInsideTrash ? "元に戻す" : "開く",
                        action: async () => {
                            const locs = getSelectedLocs();
                            if (locs.length === 0) return;

                            if (isInsideTrash) {
                                setBulkUpdating(true);
                                try {
                                    for (const loc of locs) {
                                        await restoreFSItem(loc.name, null, false);
                                    }
                                    await forceSave();
                                } finally {
                                    setBulkUpdating(false);
                                }
                                window.dispatchEvent(new Event("fs-updated"));
                                refreshCurrentView();
                            } else {
                                locs.forEach(loc => {
                                    openFSItem(loc.name, loc.node, loc.parentPath);
                                });
                            }
                        },
                        disabled: () => globalSelected.items.size === 0
                    },
                    {
                        label: "切り取り",
                        action: () => {
                            const locs = getSelectedLocs().filter(loc => !isTrashPath(loc.parentPath) && loc.node.system !== true);
                            if (locs.length === 0) return;
                            const parentSet = new Set(locs.map(l => l.parentPath));
                            if (parentSet.size > 1) {
                                window.nexser?.windowAPI?.alertWindow("異なるフォルダのアイテムを同時に切り取ることはできません。", { title: "explorer", parentWin: win });
                                return;
                            }
                            setFSClipboard("cut", locs[0].parentPath, locs.map(l => l.name));
                        },
                        disabled: () => {
                            if (globalSelected.items.size === 0 || isInsideTrash) return true;
                            const locs = getSelectedLocs().filter(loc => !isTrashPath(loc.parentPath) && loc.node.system !== true);
                            return locs.length === 0;
                        }
                    },
                    {
                        label: "コピー",
                        action: () => {
                            const locs = getSelectedLocs().filter(loc => !isTrashPath(loc.parentPath));
                            if (locs.length === 0) return;
                            const parentSet = new Set(locs.map(l => l.parentPath));
                            if (parentSet.size > 1) {
                                window.nexser?.windowAPI?.alertWindow("異なるフォルダのアイテムを同時にコピーすることはできません。", { title: "explorer", parentWin: win });
                                return;
                            }
                            setFSClipboard("copy", locs[0].parentPath, locs.map(l => l.name));
                        },
                        disabled: () => {
                            if (globalSelected.items.size === 0 || isInsideTrash) return true;
                            const locs = getSelectedLocs().filter(loc => !isTrashPath(loc.parentPath));
                            return locs.length === 0;
                        }
                    },
                    {
                        label: "貼り付け",
                        action: () => pasteClipboardToExplorer(),
                        disabled: () => isInsideTrash || Boolean(activeSearchQuery) || !getFSClipboard()
                    },
                    {
                        label: "名前の変更",
                        action: () => {
                            if (globalSelected.items.size !== 1) return;
                            const targetEl = Array.from(globalSelected.items)[0];
                            const loc = getItemLocation(targetEl);
                            if (loc?.node && !isTrashPath(loc.parentPath)) {
                                startExplorerInlineRename(targetEl, loc.name, loc.parentPath);
                            }
                        },
                        disabled: () => {
                            if (globalSelected.items.size !== 1) return true;
                            const loc = getItemLocation(Array.from(globalSelected.items)[0]);
                            return !loc?.node || isTrashPath(loc.parentPath) || loc.node.system === true;
                        }
                    },
                    {
                        label: "ショートカットの作成",
                        action: async () => {
                            if (globalSelected.items.size === 0 || activeSearchQuery) return;
                            const folderNode = resolveFS(currentPath);
                            if (!folderNode) return;

                            getSelectedLocs().forEach(loc => {
                                const baseName = `${loc.name} のショートカット`;
                                const uniqueName = getUniqueName(folderNode, baseName);
                                const realTargetPath = loc.node.type === "link" ? loc.node.target : loc.fullPath;
                                const inheritedIcon = loc.node.icon || resolveFS(realTargetPath)?.icon || null;

                                folderNode[uniqueName] = {
                                    type: "link",
                                    target: realTargetPath,
                                    ...(inheritedIcon ? { icon: inheritedIcon } : {}),
                                    lastModified: Date.now()
                                };
                            });

                            window.dispatchEvent(new Event("fs-updated"));
                            render(currentPath);
                        },
                        disabled: () => globalSelected.items.size === 0 || isInsideTrash || Boolean(activeSearchQuery)
                    },
                    {
                        label: "新規フォルダ",
                        action: () => createNewItem(currentPath, listContainer, () => render(currentPath), "folder"),
                        disabled: () => isInsideTrash || Boolean(activeSearchQuery)
                    },
                    {
                        label: isInsideTrash ? "ゴミ箱を空にする" : "新規テキストファイル",
                        action: () => {
                            if (isInsideTrash) {
                                emptyTrash(() => render(currentPath));
                            } else {
                                createNewItem(currentPath, listContainer, () => render(currentPath), "file");
                            }
                        },
                        disabled: () => !isInsideTrash && Boolean(activeSearchQuery)
                    },
                    {
                        label: isInsideTrash ? "完全に削除" : "選択アイテムを削除",
                        action: async () => {
                            const selectedLocs = getSelectedLocs();
                            if (selectedLocs.length === 0) return;

                            const trashLocs = selectedLocs.filter(loc => isTrashPath(loc.parentPath));
                            const normalLocs = selectedLocs.filter(loc => !isTrashPath(loc.parentPath));

                            if (trashLocs.length > 0) {
                                const msg = `
                                    <div style="padding:10px; font-size:13px;">
                                        選択した ${trashLocs.length} 個のゴミ箱アイテムを完全に消去しますか？<br>
                                        <small style="color:#ff4444;">※この操作は取り消せません。</small>
                                    </div>`;

                                window.nexser?.windowAPI?.showModalWindow("完全削除の確認", msg, {
                                    width: 320,
                                    height: 200,
                                    taskbar: false,
                                    overlay: true,
                                    isHtml: true,
                                    buttons: [
                                        {
                                            label: "削除",
                                            action: async () => {
                                                let hasProtectedFiles = false;
                                                setBulkUpdating(true);
                                                try {
                                                    for (const loc of trashLocs) {
                                                        const targetNode = resolveFS(loc.parentPath);
                                                        const item = targetNode?.[loc.name];
                                                        if (!item) continue;
                                                        try {
                                                            if (item.system === true) {
                                                                throw new Error("Protected system item");
                                                            }
                                                            const cleanName = loc.name.replace(/^\d+_/, "");
                                                            const originalPath = item.originalPath ? `${item.originalPath}/${cleanName}` : cleanName;
                                                            const deleted = delete targetNode[loc.name];
                                                            if (!deleted) throw new Error("Blocked by Proxy");

                                                            await deleteFileContentRecursive(loc.fullPath);
                                                            await markDefaultDeleted(originalPath);
                                                        } catch (e) {
                                                            hasProtectedFiles = true;
                                                        }
                                                    }
                                                    for (const loc of normalLocs) {
                                                        await deleteFSItem(loc.parentPath, loc.name, null, false);
                                                    }
                                                    await forceSave();
                                                } finally {
                                                    setBulkUpdating(false);
                                                }

                                                window.dispatchEvent(new Event("fs-updated"));
                                                refreshCurrentView();

                                                if (hasProtectedFiles) {
                                                    window.nexser?.windowAPI?.alertWindow("一部のアイテムは保護されているため削除できませんでした。", { title: "システム保護" });
                                                }
                                            }
                                        },
                                        {
                                            label: "キャンセル",
                                            action: null
                                        }
                                    ]
                                });
                            } else {
                                setBulkUpdating(true);
                                try {
                                    for (const loc of normalLocs) {
                                        await deleteFSItem(loc.parentPath, loc.name, null, false);
                                    }
                                    await forceSave();
                                } finally {
                                    setBulkUpdating(false);
                                }
                                window.dispatchEvent(new Event("fs-updated"));
                                refreshCurrentView();
                            }
                        },
                        disabled: () => globalSelected.items.size === 0
                    },
                    {
                        label: "プログラムから開く",
                        action: () => {
                            if (globalSelected.items.size === 0) return;

                            const firstItem = Array.from(globalSelected.items)[0];
                            const loc = getItemLocation(firstItem);

                            if (loc?.node && loc.node.type === "file") {
                                openWithDialog(loc.fullPath, loc.node);
                            } else {
                                window.nexser?.windowAPI?.alertWindow("このアイテムはプログラムから開くことができません。", { title: "explorer" });
                            }
                        },
                        disabled: () => {
                            if (globalSelected.items.size !== 1) return true;
                            const loc = getItemLocation(Array.from(globalSelected.items)[0]);
                            return !loc?.node || isTrashPath(loc.parentPath) || loc.node.type !== "file";
                        }
                    },
                    {
                        label: "プロパティ",
                        action: () => {
                            getSelectedLocs().forEach(loc => {
                                showProperties(loc.name, loc.node, loc.fullPath);
                            });
                        },
                        disabled: () => globalSelected.items.size === 0
                    }
                ]
            },
            {
                title: "View",
                items: [
                    {
                        label: `ナビゲーション ウィンドウ ${showSidebar ? "✔" : ""}`,
                        action: async () => {
                            showSidebar = !showSidebar;
                            await saveSetting("explorerShowSidebar", showSidebar);
                            render(currentPath);
                        }
                    },
                    {
                        label: `ファイル名拡張子 ${showFileExtensions ? "✔" : ""}`,
                        action: async () => {
                            showFileExtensions = !showFileExtensions;
                            await saveSetting("explorerShowFileExtensions", showFileExtensions);
                            window.dispatchEvent(new Event("fs-updated"));
                            render(currentPath);
                        }
                    },
                    { label: "---" },
                    {
                        label: `表示: 大アイコン ${viewMode === "icon" ? "✔" : ""}`,
                        action: async () => { viewMode = "icon"; await saveSetting("explorerViewMode", viewMode); render(currentPath); }
                    },
                    {
                        label: `表示: リスト ${viewMode === "list" ? "✔" : ""}`,
                        action: async () => { viewMode = "list"; await saveSetting("explorerViewMode", viewMode); render(currentPath); }
                    },
                    {
                        label: `表示: 詳細 ${viewMode === "details" ? "✔" : ""}`,
                        action: async () => { viewMode = "details"; await saveSetting("explorerViewMode", viewMode); render(currentPath); }
                    },
                    { label: "---" },
                    {
                        label: `自動整列 ${autoArrange ? "✔" : ""}`,
                        action: async () => {
                            const nextAutoArrange = !autoArrange;
                            const safePath = currentPath.replace(/\//g, "_") || "root";

                            if (autoArrange && !nextAutoArrange && viewMode === "icon") {
                                const items = listContainer.querySelectorAll(".explorer-item");
                                const containerRect = listContainer.getBoundingClientRect();
                                iconPositions = {};
                                items.forEach(item => {
                                    const name = item.dataset.name;
                                    const rect = item.getBoundingClientRect();
                                    iconPositions[name] = {
                                        x: rect.left - containerRect.left + listContainer.scrollLeft,
                                        y: rect.top - containerRect.top + listContainer.scrollTop
                                    };
                                });
                                await saveSetting(`explorerIconPositions_${safePath}`, iconPositions);
                            } else if (nextAutoArrange) {
                                iconPositions = {};
                                await saveSetting(`explorerIconPositions_${safePath}`, {});
                            }
                            autoArrange = nextAutoArrange;
                            await saveSetting("explorerAutoArrange", autoArrange);
                            render(currentPath);
                        }
                    },
                    { label: "---" },
                    {
                        label: "最新の情報に更新",
                        action: () => {
                            sidebarInitialized = false;
                            render(currentPath);
                        }
                    }
                ]
            },
            {
                title: "Sort",
                items: [
                    { label: `並べ替え: 名前 ${sortKey === "name" ? "●" : ""}`, action: async () => { sortKey = "name"; await saveSetting("explorerSortKey", sortKey); render(currentPath); } },
                    { label: `並べ替え: 種類 ${sortKey === "type" ? "●" : ""}`, action: async () => { sortKey = "type"; await saveSetting("explorerSortKey", sortKey); render(currentPath); } },
                    { label: `並べ替え: サイズ ${sortKey === "size" ? "●" : ""}`, action: async () => { sortKey = "size"; await saveSetting("explorerSortKey", sortKey); render(currentPath); } },
                    { label: `並べ替え: 更新日時 ${sortKey === "date" ? "●" : ""}`, action: async () => { sortKey = "date"; await saveSetting("explorerSortKey", sortKey); render(currentPath); } },
                    { label: "---" },
                    { label: `昇順 / 降順 (${sortOrder === "asc" ? "昇順" : "降順"})`, action: async () => { sortOrder = sortOrder === "asc" ? "desc" : "asc"; await saveSetting("explorerSortOrder", sortOrder); render(currentPath); } }
                ]
            }
        ];
    }

    syncExplorerRibbon(true);

    render(currentPath);

    let renderScheduled = false;
    const handleFsUpdated = () => {
        if (!isAlive() || renderScheduled) return;
        renderScheduled = true;
        requestAnimationFrame(() => {
            renderScheduled = false;
            if (!isAlive()) return;
            sidebarInitialized = false;
            if (win) win._treePanelDirty = true;
            refreshCurrentView();
        });
    };

    const handleClipboardUpdated = () => {
        if (!isAlive() || !listContainer) return;
        listContainer.querySelectorAll(".explorer-item").forEach(el => {
            const loc = getItemLocation(el);
            if (!loc) return;
            const isHidden = Boolean(loc.node?.hidden);
            const isCut = isPathCutInClipboard(loc.parentPath, loc.name);
            el.style.opacity = (isHidden || isCut) ? "0.5" : "1";
        });
    };

    function updateTitle_explorer(path) {
        if (!win) return;

        const name = path.split("/").pop() || path;
        const node = resolveFS(path);
        const iconChar = node ? getIcon(name, node, path, currentPath) : "./icons/folder_open.png";

        if (titleEl) titleEl.textContent = name;

        win._currentIcon = iconChar;
        const windowIcon = win.querySelector(".window-icon");
        if (windowIcon) {
            applyIconToElement(windowIcon, iconChar, "16px");
        }

        const currentTaskBtn = win._taskbarBtn || taskBtn;
        if (currentTaskBtn && currentTaskBtn.isConnected) {
            const iconSpan = currentTaskBtn.querySelector(".taskbar-icon");
            const textSpan = currentTaskBtn.querySelector(".taskbar-text");

            if (iconSpan) applyIconToElement(iconSpan, iconChar, "16px");
            if (textSpan) textSpan.textContent = name;
            currentTaskBtn.dataset.title = name;
            currentTaskBtn.dataset.tooltip = name;
        }

        win.dataset.baseTitle = name;
        win.dataset.title = name;

        if (pathLabel) {
            setupPathInput(pathLabel, path, (newPath) => navigateTo(newPath), () => render(currentPath));
        }
    }

    const handleFsRenamed = async (e) => {
        if (!isAlive()) return;
        const { oldPath, oldName, newName } = e.detail || {};
        if (
            oldPath &&
            oldPath.toLowerCase() === `${currentPath}/${oldName}`.toLowerCase() &&
            !autoArrange &&
            viewMode === "icon" &&
            iconPositions[oldName]
        ) {
            iconPositions[newName] = iconPositions[oldName];
            delete iconPositions[oldName];
            const safePath = currentPath.replace(/\//g, "_") || "root";
            await saveSetting(`explorerIconPositions_${safePath}`, iconPositions);
        }
    };

    if (!win._fsWatcherInstalled) {
        win._fsWatcherInstalled = true;
        window.addEventListener("fs-renamed", handleFsRenamed);
        window.addEventListener("fs-updated", handleFsUpdated);
        window.addEventListener("clipboard-updated", handleClipboardUpdated);
    }

    return {
        onRename: ({ oldPath, newPath, updatedPath }) => {
            if (!isAlive()) return;
            const replacePrefix = (p) => (p === oldPath ? newPath : (p.startsWith(oldPath + "/") ? newPath + p.slice(oldPath.length) : p));
            historyStack = historyStack.map(replacePrefix);
            forwardStack = forwardStack.map(replacePrefix);
            currentPath = updatedPath;
            sidebarInitialized = false;
            if (win) win._treePanelDirty = true;
            updateTitle_explorer(currentPath);
            render(currentPath);
        },
        dispose: () => {
            isDisposed = true;
            cancelSelection();
            if (activePathInputCleanup) {
                activePathInputCleanup();
                activePathInputCleanup = null;
            }
            window.removeEventListener("fs-renamed", handleFsRenamed);
            window.removeEventListener("fs-updated", handleFsUpdated);
            window.removeEventListener("clipboard-updated", handleClipboardUpdated);
            if (win) {
                win._fsWatcherInstalled = false;
                win._treePanelDirty = false;
            }

            document.removeEventListener("mousemove", handleGlobalMouseMove);
            document.removeEventListener("mouseup", handleGlobalMouseUp);

            if (win._treeOutsideClickHandler) {
                document.removeEventListener("mousedown", win._treeOutsideClickHandler);
                win._treeOutsideClickHandler = null;
            }
            if (win._treePanel) {
                win._treePanel.remove();
                win._treePanel = null;
            }

            if (listContainer) {
                listContainer._delegationBound = false;
                listContainer._keydownBound = false;
                listContainer.innerHTML = "";
            }

            if (sidebarContainer) {
                sidebarContainer.innerHTML = "";
            }
        }
    };
}

let explorerWorker = null;
let workerCallbackId = 0;
const workerPendingRequests = new Map();
const nodeSizeCache = new Map();

function terminateExplorerWorker() {
    if (explorerWorker) {
        try { explorerWorker.terminate(); } catch (_) { }
        explorerWorker = null;
    }
    for (const resolveFn of workerPendingRequests.values()) {
        try { resolveFn(0); } catch (_) { }
    }
    workerPendingRequests.clear();
}

function resetExplorerGlobalResources() {
    terminateExplorerWorker();
    nodeSizeCache.clear();
    for (const [propPath, propWin] of Object.entries(propertyWindows)) {
        if (typeof propWin?._propUnsub === "function") {
            try { propWin._propUnsub(); } catch (_) { }
            propWin._propUnsub = null;
        }
        delete propertyWindows[propPath];
    }
}

if (typeof window !== "undefined" && !window._explorerLifecycleHooksInstalled) {
    window._explorerLifecycleHooksInstalled = true;
    window.addEventListener("nexser-logoff", resetExplorerGlobalResources);
    window.addEventListener("nexser-bsod", resetExplorerGlobalResources);
    // ファイルの追加・削除・変更時に親フォルダの合算サイズキャッシュを確実に無効化
    window.addEventListener("fs-updated", () => nodeSizeCache.clear());
}

function getDirectFileSize(node) {
    if (!node || typeof node !== "object") return 0;
    if (node.content instanceof Blob) return node.content.size;
    if (node.content instanceof ArrayBuffer || ArrayBuffer.isView(node.content)) {
        return node.content.byteLength || 0;
    }
    if (typeof node.size === "number" && Number.isFinite(node.size) && node.size >= 0) {
        return node.size;
    }
    if (typeof node.content === "string" && node.content !== "__EXTERNAL_DATA__") {
        return node.content.length;
    }
    return 0;
}

function getExplorerWorker() {
    if (isKernelHaltedOrLoggingOff()) return null;
    if (!explorerWorker) {
        explorerWorker = new Worker(new URL("./worker/explorer.worker.js", import.meta.url), { type: "module" });
        explorerWorker.onmessage = (e) => {
            const { id, size } = e.data;
            if (workerPendingRequests.has(id)) {
                workerPendingRequests.get(id)(size);
                workerPendingRequests.delete(id);
            }
        };
        explorerWorker.onerror = (err) => {
            console.warn("[Explorer Worker] error, resetting worker:", err);
            terminateExplorerWorker();
        };
    }
    return explorerWorker;
}

export function calcNodeSize(node, path = "") {
    return new Promise((resolve) => {
        if (!node) {
            resolve(0);
            return;
        }
        if (node.type === "link") {
            resolve(typeof node.target === "string" ? node.target.length : 0);
            return;
        }
        // 単一ファイル・アプリは O(1) で即時解決し不要な Worker 通信を省略
        if (node.type === "file" || node.type === "app") {
            resolve(getDirectFileSize(node));
            return;
        }

        const cacheKey = `${path}_${node.lastModified || 0}`;
        if (nodeSizeCache.has(cacheKey)) {
            resolve(nodeSizeCache.get(cacheKey));
            return;
        }

        try {
            const safeNodePayload = sanitizeForWorker(node, new WeakSet());
            const worker = getExplorerWorker();
            if (!worker) {
                resolve(0);
                return;
            }
            const id = ++workerCallbackId;

            workerPendingRequests.set(id, (size) => {
                nodeSizeCache.set(cacheKey, size);
                resolve(size);
            });
            worker.postMessage({ type: "CALC_SIZE", payload: { node: safeNodePayload, path }, id });
        } catch (err) {
            console.warn("Worker postMessage fallback used:", err);
            const fallbackSize = typeof node.size === "number" ? node.size : 0;
            nodeSizeCache.set(cacheKey, fallbackSize);
            resolve(fallbackSize);
        }
    });
}

function sanitizeForWorker(n, visited = new WeakSet()) {
    if (!n || typeof n !== "object") return n;
    if (visited.has(n)) return null;
    visited.add(n);

    if (n.type === "file" || n.type === "app") {
        return {
            type: n.type,
            size: getDirectFileSize(n)
        };
    }
    if (n.type === "link") {
        return {
            type: "link",
            target: typeof n.target === "string" ? n.target : ""
        };
    }

    const sanitized = { type: n.type || "folder" };

    for (const key of Object.keys(n)) {
        if (isSystemMetaKey(key)) continue;
        const child = n[key];
        if (!child || typeof child !== "object" || typeof child === "function") continue;

        if (child instanceof Blob) {
            sanitized[key] = { type: "file", size: child.size };
        } else {
            try {
                const sub = sanitizeForWorker(child, visited);
                if (sub) sanitized[key] = sub;
            } catch (e) {
                continue;
            }
        }
    }
    return sanitized;
}

function formatSize(bytes) {
    if (bytes === 0) return "0 B";
    const k = 1024;
    const units = ["B", "KB", "MB", "GB", "TB", "PB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(i === 0 ? 0 : 1)) + " " + units[i];
}

function getAllApps() {
    const apps = [];
    const visited = new WeakSet();

    function traverse(node, path = "") {
        if (!node || typeof node !== "object" || visited.has(node)) return;
        visited.add(node);

        for (const name in node) {
            if (isSystemMetaKey(name)) continue;
            const child = node[name];
            if (!child || typeof child !== "object") continue;

            const fullPath = path ? `${path}/${name}` : name;

            if (child.type === "app") {
                if (name !== "Explorer.app") {
                    apps.push({ name, path: fullPath });
                }
            } else if (child.type === "folder") {
                traverse(child, fullPath);
            }
        }
    }

    const cDrive = resolveFS("C:");
    if (cDrive) {
        traverse(cDrive, "C:");
    }
    return apps;
}

export function openWithDialog(filePath, fileNode) {
    const apps = getAllApps();
    if (apps.length === 0) return window.nexser?.windowAPI?.alertWindow("アプリがありません", { title: "explorer" });

    const fileName = filePath.split("/").pop();

    const content = window.nexser?.windowAPI?.showModalWindow(`「${fileName}」を開くアプリを選択`, "", {
        taskbar: false,
        width: 300,
        height: Math.min(400, apps.length * 40 + 60),
        overlay: true,
        silent: true,
        isHtml: true,
        buttons: []
    });

    content.innerHTML = "";
    apps.forEach(app => {
        const appNode = resolveFS(app.path);
        const appIcon = getIcon(app.name, appNode, app.path);

        const btn = document.createElement("button");
        btn.style.cssText = "display: flex; align-items: center; gap: 8px; width: 100%; margin: 4px 0; padding: 6px 10px; text-align: left; cursor: pointer;";

        const iconSpan = document.createElement("span");
        iconSpan.style.cssText = "font-size: 16px; flex-shrink: 0; display: inline-flex; align-items: center;";
        applyIconToElement(iconSpan, appIcon);

        const nameSpan = document.createElement("span");
        nameSpan.textContent = app.name.replace(/\.app$/i, "");
        nameSpan.style.cssText = "overflow: hidden; text-overflow: ellipsis; white-space: nowrap;";

        btn.appendChild(iconSpan);
        btn.appendChild(nameSpan);

        btn.onclick = () => {
            window.nexser?.kernelAPI.launch(app.path, { path: filePath, node: fileNode, uniqueKey: filePath });
            closeModal(content);
        };
        content.appendChild(btn);
    });
}

function closeModal(winOrContent) {
    const targetWin = winOrContent?.classList?.contains("window")
        ? winOrContent
        : (winOrContent?.closest?.(".window") || winOrContent);
    if (!targetWin) return;
    if (window.nexser?.windowAPI?.destroyWindow) {
        window.nexser.windowAPI.destroyWindow(targetWin);
    } else {
        if (targetWin._modalOverlay) targetWin._modalOverlay.remove();
        targetWin.remove();
    }
}

function getDecodedContent(content) {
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
}

/**
 * アイテムのプロパティを表示する
 */
export async function showProperties(name, node, path) {
    const resolvedProp = resolveFSWithPath(path);
    const canonicalPath = resolvedProp ? (resolvedProp.canonicalPath.replace(/\/+$/, "") || "C:") : path;
    const propKey = canonicalPath.toLowerCase();

    if (propertyWindows[propKey] && propertyWindows[propKey].isConnected) {
        window.nexser?.windowAPI?.bringToFront(propertyWindows[propKey]);
        return;
    }

    const size = await calcNodeSize(node, path);
    if (isKernelHaltedOrLoggingOff()) return;

    const formattedSize = formatSize(size);
    const parentPath = path.split("/").slice(0, -1).join("/") || "(root)";
    const iconChar = getIcon(name, node, path);
    const iconHtml = renderIconHTML(iconChar, "36px");

    const isProtectedSystem = node?.system === true;
    const isUrl = name.toLowerCase().endsWith(".url") && node.type === "file";
    let urlValue = "";
    let urlLoadFailed = false;
    let rawUrlSource = node.content;

    if (isUrl) {
        try {
            if (node.content === "__EXTERNAL_DATA__") {
                const loaded = await readFileContent(path);
                if (loaded instanceof Blob) {
                    rawUrlSource = await loaded.text();
                } else if (loaded instanceof ArrayBuffer || ArrayBuffer.isView(loaded)) {
                    rawUrlSource = new TextDecoder().decode(loaded);
                } else if (typeof loaded === "string") {
                    rawUrlSource = loaded;
                } else {
                    rawUrlSource = "";
                    urlLoadFailed = true;
                }
            }
            const rawContent = getDecodedContent(rawUrlSource);
            if (typeof rawContent === "string") {
                const match = rawContent.match(/URL=(.+)/i);
                urlValue = match ? match[1].trim() : rawContent.trim();
            }
        } catch (err) {
            console.error("[Explorer] Failed to read .url content:", err);
            urlLoadFailed = true;
        }
    }

    const dateOpts = { year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" };
    const modifiedStr = node.lastModified
        ? new Date(node.lastModified).toLocaleDateString("ja-JP", dateOpts)
        : "不明";

    const safeName = escapeHTML(name);
    const safeUrlValue = escapeHTML(urlValue);
    const safeParentPath = escapeHTML(parentPath);
    const safeTypeLabel = escapeHTML(node.type === "folder" ? "ファイル フォルダー" : (node.type || "不明"));
    const disableUrlEdit = isProtectedSystem || urlLoadFailed;

    const msg = `
        <div style="padding:15px; font-size:12px; line-height:1.8; user-select:none; font-family: 'Segoe UI', Tahoma, sans-serif;">
            <div style="display:flex; align-items:center; gap:15px; padding-bottom:15px;">
                <span style="font-size:36px; display:inline-flex; align-items:center; justify-content:center;">${iconHtml}</span>
                <input type="text" value="${safeName}" class="border" style="flex:1; padding:3px; font-size:12px;" readonly>
            </div>
            <hr style="border:0; border-top:1px solid #dfdfdf; margin: 0 0 10px 0;">
            
            <table style="width:100%; border-collapse:collapse;">
                <tr><td style="width:85px; color:#333;">ファイルの種類:</td><td style="color:#000;">${safeTypeLabel}</td></tr>
                ${isUrl ? `<tr><td style="color:#333;">URL:</td><td><input type="text" id="prop-url-input" value="${safeUrlValue}" ${disableUrlEdit ? "disabled" : ""} style="width:100%; border:1px solid #ccc; padding:2px;"></td></tr>` : ""}
                <tr><td style="color:#333;">場所:</td><td style="color:#000;">${safeParentPath}</td></tr>
                <tr><td style="color:#333;">サイズ:</td><td style="color:#000;">${formattedSize} (${size.toLocaleString()} バイト)</td></tr>
            </table>
            
            <hr style="border:0; border-top:1px solid #dfdfdf; margin: 10px 0;">
            
            <table style="width:100%; border-collapse:collapse;">
                <tr><td style="width:85px; color:#333;">更新日時:</td><td style="color:#000;">${modifiedStr}</td></tr>
                <tr><td style="color:#333;">属性:</td><td><label><input type="checkbox" id="prop-hidden-checkbox" ${node.hidden ? "checked" : ""} ${isProtectedSystem ? "disabled" : ""}> 隠しファイル${isProtectedSystem ? " (システム保護)" : ""}</label></td></tr>
            </table>
        </div>`;

    let win = null;

    const cleanupPropertyRef = () => {
        if (propertyWindows[propKey] === win) {
            delete propertyWindows[propKey];
        }
        if (win && typeof win._propUnsub === "function") {
            win._propUnsub();
            win._propUnsub = null;
        }
    };

    const dialogButtons = [
        {
            label: "OK",
            action: async () => {
                const targetWin = win;
                cleanupPropertyRef();
                if (isProtectedSystem || !assertWritableFS()) return;

                let isChanged = false;

                if (isUrl && !urlLoadFailed && targetWin) {
                    const input = targetWin.querySelector("#prop-url-input");
                    if (input && input.value !== urlValue) {
                        const newContentText = `[InternetShortcut]\r\nURL=${input.value}\r\n`;

                        if (typeof rawUrlSource === "string" && rawUrlSource.startsWith("data:")) {
                            const bytes = new TextEncoder().encode(newContentText);
                            let binary = "";
                            for (let i = 0; i < bytes.length; i++) {
                                binary += String.fromCharCode(bytes[i]);
                            }
                            const base64 = btoa(binary);

                            const mimeMatch = rawUrlSource.match(/^data:([^;]+);/);
                            const mime = mimeMatch ? mimeMatch[1] : "application/octet-stream";

                            node.content = `data:${mime};base64,${base64}`;
                        } else {
                            node.content = newContentText;
                        }

                        node.size = new TextEncoder().encode(node.content).length;
                        node.lastModified = Date.now();
                        isChanged = true;
                    }
                }

                const hiddenCheckbox = targetWin?.querySelector("#prop-hidden-checkbox");
                if (hiddenCheckbox) {
                    if (hiddenCheckbox.checked !== !!node.hidden) {
                        if (hiddenCheckbox.checked) {
                            node.hidden = true;
                        } else {
                            delete node.hidden;
                        }
                        isChanged = true;
                    }
                }

                if (isChanged) {
                    node.lastModified = Date.now();
                    await forceSave();
                    window.dispatchEvent(new Event("fs-updated"));
                }
            }
        },
        {
            label: "キャンセル",
            action: () => {
                cleanupPropertyRef();
            }
        }
    ];

    const content = window.nexser?.windowAPI?.showModalWindow(`${name} のプロパティ`, msg, {
        width: 350,
        height: 420,
        taskbar: false,
        disableControls: true,
        overlay: false,
        silent: true,
        isHtml: true,
        buttons: dialogButtons,
        onClose: cleanupPropertyRef
    });

    win = content?.closest(".window") || content;
    propertyWindows[propKey] = win;

    if (win && typeof window.nexser?.windowAPI?.on === "function") {
        win._propUnsub = window.nexser.windowAPI.on("windowDestroyed", (detail) => {
            if (detail?.element === win || !win.isConnected) {
                cleanupPropertyRef();
            }
        });
    }
}

function searchFS(node, query, path = "", showHidden = false, visited = new WeakSet()) {
    let results = [];

    if (!query || typeof query !== "string") return results;
    const q = query.trim().toLowerCase();
    if (!q) return results;

    if (!node || typeof node !== "object" || visited.has(node)) return results;
    visited.add(node);

    for (const name in node) {
        if (isSystemMetaKey(name)) continue;
        const child = node[name];
        if (!child || typeof child !== "object") continue;
        if (!showHidden && child.hidden) continue;

        const fullPath = path ? `${path}/${name}` : name;

        if (name.toLowerCase().includes(q)) {
            results.push({ name, node: child, path: fullPath });
        }

        if (child.type === "folder") {
            results = results.concat(searchFS(child, query, fullPath, showHidden, visited));
        }
    }
    return results;
}