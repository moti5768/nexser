// fs-utils.js
import { FS, runWithFSOwner, isFSReadOnly } from "./fs.js";
import { getFileContent, deleteFileContentRecursive } from "./fs-db.js";

/**
 * パスを指定してファイルの実データ（文字列 / Blob / ArrayBuffer）を透過的に取得する
 */
export async function readFileContent(path, cwd = "C:/") {
    const resolved = resolveFSWithPath(path, cwd);
    const node = resolved?.node;
    if (!node || (node.type !== "file" && node.type !== "app")) {
        return null;
    }

    if (node.content === "__EXTERNAL_DATA__") {
        return await getFileContent(resolved.canonicalPath);
    }
    return node.content ?? "";
}

/**
 * パスを指定してファイル内容を書き込む（未存在の場合は親フォルダに新規作成。排他ロックや差分保存は FS の Proxy が自動処理）
 */
export function writeFileContent(path, data, cwd = "C:/", ownerPid = "system") {
    if (isFSReadOnly()) {
        throw new Error("ファイルシステムは現在読み取り専用です。");
    }
    return runWithFSOwner(ownerPid, () => {
        const normalized = normalizePath(path, cwd);
        const existingResolved = resolveFSWithPath(normalized);
        const existing = existingResolved?.node;

        if (existing) {
            if (existing.type !== "file" && existing.type !== "app") {
                throw new Error(`書き込み対象がファイルではありません: ${existingResolved.canonicalPath}`);
            }
            existing.content = data;
            return true;
        }

        const lastSlash = normalized.lastIndexOf("/");
        if (lastSlash === -1) {
            throw new Error(`無効なファイルパスです: ${normalized}`);
        }

        const parentPath = normalized.slice(0, lastSlash) || "C:/";
        const fileName = normalized.slice(lastSlash + 1);
        const nameError = validateName(fileName);
        if (nameError) {
            throw new Error(`無効なファイル名です (${fileName}): ${nameError}`);
        }

        const parentResolved = resolveFSWithPath(parentPath);
        const parentNode = parentResolved?.node;
        if (!parentNode || parentNode.type !== "folder") {
            throw new Error(`親フォルダが見つかりません: ${parentPath}`);
        }

        const isBlobOrBuffer =
            data instanceof Blob ||
            data instanceof ArrayBuffer ||
            ArrayBuffer.isView(data);
        const byteSize = isBlobOrBuffer
            ? (data.size || data.byteLength || 0)
            : (typeof data === "string" ? data.length : 0);

        parentNode[fileName] = {
            type: "file",
            content: data,
            size: byteSize,
            lastModified: Date.now()
        };
        return true;
    });
}

/**
 * 指定パスのディレクトリを再帰的に作成する（mkdir -p 相当・大文字小文字違いの既存フォルダは再利用）
 */
export function ensureDirectory(path, cwd = "C:/", ownerPid = "system") {
    if (isFSReadOnly()) {
        throw new Error("ファイルシステムは現在読み取り専用です。");
    }
    return runWithFSOwner(ownerPid, () => {
        const normalized = normalizePath(path, cwd).replace(/\/+$/, "");
        const parts = normalized.split("/").filter(Boolean);
        if (parts.length === 0) return null;

        let cur = FS;
        for (let i = 0; i < parts.length; i++) {
            const part = parts[i];
            if (i === 0) {
                const driveKey = findChildKeyCaseInsensitive(cur, part, true);
                if (!driveKey) throw new Error(`ドライブが見つかりません: ${part}`);
                cur = cur[driveKey];
                continue;
            }
            const existingKey = findChildKeyCaseInsensitive(cur, part, false);
            if (!existingKey) {
                const nameError = validateName(part);
                if (nameError) throw new Error(`無効なフォルダ名です (${part}): ${nameError}`);
                cur[part] = { type: "folder", lastModified: Date.now() };
                cur = cur[part];
            } else if (cur[existingKey].type !== "folder") {
                throw new Error(`ファイルと同名のフォルダは作成できません: ${part}`);
            } else {
                cur = cur[existingKey];
            }
        }
        return cur;
    });
}

/**
 * 指定ディレクトリ内の子要素一覧（メタデータ除外済み）を取得する
 */
export function listDirectory(path, cwd = "C:/") {
    const resolved = resolveFSWithPath(path, cwd);
    const node = resolved?.node;
    if (!node || node.type !== "folder") {
        const fallback = normalizePath(path, cwd).replace(/\/+$/, "") || "C:/";
        throw new Error(`フォルダが見つかりません: ${fallback}`);
    }

    const base = resolved.canonicalPath === "C:/" ? "C:" : resolved.canonicalPath.replace(/\/+$/, "");
    const entries = [];
    for (const key of Object.keys(node)) {
        if (isSystemMetaKey(key)) continue;
        const child = node[key];
        if (!isChildNodeObject(child)) continue;
        entries.push({
            name: key,
            path: `${base}/${key}`,
            type: child.type,
            size: typeof child.size === "number" ? child.size : (typeof child.content === "string" && child.content !== "__EXTERNAL_DATA__" ? child.content.length : 0),
            lastModified: child.lastModified || 0,
            hidden: Boolean(child.hidden)
        });
    }
    return entries;
}

/**
 * パスのメタ情報（存在確認・種類・サイズ・更新日時）を取得する
 */
export function statFS(path, cwd = "C:/") {
    const resolved = resolveFSWithPath(path, cwd);
    const node = resolved?.node;
    if (!node) return null;

    const canonical = resolved.canonicalPath;
    return {
        path: canonical,
        name: basename(canonical) || "C:",
        type: node.type,
        size: typeof node.size === "number" ? node.size : (typeof node.content === "string" && node.content !== "__EXTERNAL_DATA__" ? node.content.length : 0),
        lastModified: node.lastModified || 0,
        hidden: Boolean(node.hidden),
        system: Boolean(node.system),
        isPackage: node.type === "app" && Boolean(node.packageRoot)
    };
}

/**
 * パスを指定してノードおよび配下の外部実データを削除する（システム保護ノードは拒否）
 */
export async function deleteFSNode(path, cwd = "C:/", ownerPid = "system") {
    if (isFSReadOnly()) {
        throw new Error("ファイルシステムは現在読み取り専用です。");
    }
    const normalized = normalizePath(path, cwd).replace(/\/+$/, "");
    if (!normalized || normalized === "C:") {
        throw new Error("ルートドライブは削除できません。");
    }
    const lastSlash = normalized.lastIndexOf("/");
    if (lastSlash === -1) throw new Error(`無効なパスです: ${normalized}`);

    const parentPath = normalized.slice(0, lastSlash) || "C:/";
    const targetName = normalized.slice(lastSlash + 1);
    const parentResolved = resolveFSWithPath(parentPath);
    const parentNode = parentResolved?.node;
    if (!parentNode || parentNode.type !== "folder") return false;

    const actualName = findChildKeyCaseInsensitive(parentNode, targetName, false);
    if (!actualName || !parentNode[actualName]) return false;

    const parentBase = parentResolved.canonicalPath === "C:/"
        ? "C:"
        : parentResolved.canonicalPath.replace(/\/+$/, "");
    const canonicalTarget = `${parentBase}/${actualName}`;

    if (parentNode[actualName].system === true) {
        throw new Error(`システム保護されているため削除できません: ${canonicalTarget}`);
    }

    const deleted = runWithFSOwner(ownerPid, () => delete parentNode[actualName]);
    if (!deleted) {
        throw new Error(`削除が拒否されました（ロック中または保護対象）: ${canonicalTarget}`);
    }
    await deleteFileContentRecursive(canonicalTarget);
    return true;
}

/**
 * フォルダ内の子キーを大文字・小文字を無視して探索し、FS上の実キー名を返す（完全一致を最優先）
 */
export function findChildKeyCaseInsensitive(container, name, isRootLevel = false) {
    if (!container || typeof container !== "object" || typeof name !== "string" || !name) {
        return null;
    }

    // 1. 高速パス：完全一致
    if (Object.prototype.hasOwnProperty.call(container, name)) {
        const val = container[name];
        if (isRootLevel || !isSystemMetaKey(name) || isChildNodeObject(val)) {
            return name;
        }
    }

    // 2. フォールバック：大文字・小文字を無視して実キーを探索（Windows準拠）
    const lower = name.toLowerCase();
    for (const key of Object.keys(container)) {
        if (!isRootLevel && isSystemMetaKey(key) && !isChildNodeObject(container[key])) {
            continue;
        }
        if (key.toLowerCase() === lower) {
            return key;
        }
    }
    return null;
}

/**
 * パスを大文字・小文字を無視して解決し、対象ノードとFS上の実名パス（canonicalPath）を返す
 */
export function resolveFSWithPath(path, cwd = "C:/", root = FS) {
    if (typeof path !== "string") return null;
    const normalized = normalizePath(path, cwd);
    const parts = normalized.split("/").filter(Boolean);
    if (parts.length === 0) return null;

    let cur = root;
    const actualParts = [];

    for (let i = 0; i < parts.length; i++) {
        if (!cur || typeof cur !== "object") return null;
        const actualKey = findChildKeyCaseInsensitive(cur, parts[i], i === 0);
        if (!actualKey) return null;
        cur = cur[actualKey];
        if (!cur) return null;
        actualParts.push(actualKey);
    }

    const canonicalPath = actualParts.length === 1 && actualParts[0].endsWith(":")
        ? `${actualParts[0]}/`
        : actualParts.join("/");

    return { node: cur, canonicalPath };
}

/**
 * パスからファイルシステム上のノードを解決する（Windows準拠：大文字・小文字を無視）
 */
export function resolveFS(path, cwd = "C:/", root = FS) {
    return resolveFSWithPath(path, cwd, root)?.node ?? null;
}

/**
 * パス正規化
 * 堅牢性向上: ".." や "." の相対パス計算に対応し、ディレクトリトラバーサルを防止
 */
export function normalizePath(path, cwd = "C:/") {
    const cleanCwd = cwd.includes("\\") ? cwd.replace(/\\/g, "/") : cwd;
    const normalizedCwd = /^c:(?:\/|$)/i.test(cleanCwd)
        ? "C:" + cleanCwd.slice(2)
        : cleanCwd;

    if (!path || path === ".") return normalizedCwd;

    const cleanInput = path.includes("\\") ? path.replace(/\\/g, "/") : path;

    // 「C:」「c:」「C」単体、または「C:/」「c:/」で始まる場合の判定
    let fullPath;
    if (cleanInput === "C" || /^c:$/i.test(cleanInput)) {
        // "C" や "C:" / "c:" が来たら強制的に "C:/" に補正する
        fullPath = "C:/";
    } else if (/^c:\//i.test(cleanInput)) {
        fullPath = "C:/" + cleanInput.slice(3);
    } else if (cleanInput.startsWith("/")) {
        fullPath = "C:/" + cleanInput.slice(1);
    } else {
        fullPath = normalizedCwd.replace(/\/$/, "") + "/" + cleanInput;
    }

    // 分割と相対パス解決
    const normalizedPath = fullPath;
    const parts = normalizedPath.split("/").filter(Boolean);
    const stack = [];

    for (const part of parts) {
        if (part === ".") continue;
        if (part === "..") {
            if (stack.length > 1) stack.pop(); // "C:" より上には戻さない
            continue;
        }
        stack.push(part);
    }

    // ⭐ 修正: ドライブレターのみ（例: "C:" のみ）の場合は "C:/" を返すようにする
    if (stack[0] && stack[0].endsWith(":")) {
        if (stack.length === 1) {
            return stack[0] + "/"; // "C:" -> "C:/" に正規化
        }
        return stack[0] + "/" + stack.slice(1).join("/");
    }
    return "C:/" + stack.join("/");
}

/**
 * FSパス → アプリモジュールパス
 */
export function fsPathToModulePath(fsPath) {
    if (!fsPath) return "";
    const cleanPath = fsPath.replace(/\.js$/, "");
    return `./apps/${cleanPath}.js`;
}

/**
 * FileReader を Promise 化
 */
export async function loadFileAsDataURL(file) {
    return new Promise((resolve, reject) => {
        if (!(file instanceof Blob)) {
            return reject(new Error("有効なファイルではありません"));
        }
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
    });
}

/**
 * FileReader を使ってテキストとして読み込む
 */
export async function loadFileAsText(file) {
    return new Promise((resolve, reject) => {
        if (!(file instanceof Blob)) {
            return reject(new Error("有効なファイルではありません"));
        }
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsText(file);
    });
}

/**
 * 拡張子を判定し、テキストかDataURLかを自動で振り分けて読み込む
 */
export async function importFileSmart(file) {
    const textExts = /\.(txt|md|js|ts|json|css|scss|vue|html|htm|cfg)$/i;

    if (textExts.test(file.name)) {
        return await loadFileAsText(file);
    } else {
        return await loadFileAsDataURL(file);
    }
}

/**
 * ファイル/フォルダ名のバリデーション
 */
export function validateName(name) {
    if (!name) return "名前が空です";

    const trimmedName = name.trim();
    if (!trimmedName) return "空白のみの名前は使用できません";

    if (trimmedName.length > 255) return "名前が長すぎます";

    const invalidChars = /[\\\/:*?"<>|]/;
    if (invalidChars.test(trimmedName)) {
        return '次の文字は使えません: \\ / : * ? " < > |';
    }

    if (/[\. ]$/.test(trimmedName)) {
        return "名前の末尾に「.」や空白は使えません";
    }

    const reserved = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;
    if (reserved.test(trimmedName)) {
        return `システム予約名「${trimmedName}」は使用できません`;
    }

    return null;
}

/**
 * パスからファイル名（末尾の要素）を取得する
 */
export function basename(path) {
    if (typeof path !== "string" || !path) return "";

    const cleanPath = path.replace(/[\\/]+$/, "");
    const lastSlashIndex = Math.max(cleanPath.lastIndexOf("/"), cleanPath.lastIndexOf("\\"));

    if (lastSlashIndex === -1) {
        return cleanPath.endsWith(":") ? "" : cleanPath;
    }

    const result = cleanPath.substring(lastSlashIndex + 1);
    return result.endsWith(":") ? "" : result;
}

export function getUniqueName(parentNode, idealName) {
    if (!parentNode || !idealName) return idealName;

    const existingLowerNames = new Set(
        Object.keys(parentNode)
            .filter(k => !isSystemMetaKey(k) || isChildNodeObject(parentNode[k]))
            .map(k => k.toLowerCase())
    );

    if (!existingLowerNames.has(idealName.toLowerCase())) return idealName;

    const dotIndex = idealName.lastIndexOf(".");
    const hasExtension = dotIndex > 0;
    const base = hasExtension ? idealName.substring(0, dotIndex) : idealName;
    const ext = hasExtension ? idealName.substring(dotIndex) : "";

    let counter = 1;
    let finalName = idealName;

    while (existingLowerNames.has(finalName.toLowerCase())) {
        finalName = `${base} (${counter++})${ext}`;
    }

    return finalName;
}

/**
 * 移動先が自分自身、その子孫になっていないかを厳格にチェックする安全確認関数（大文字・小文字無視）
 */
export function isDescendantOrSelf(sourcePath, targetPath) {
    if (!sourcePath || !targetPath) return false;

    const sourceResolved = resolveFSWithPath(sourcePath);
    const sourceNode = sourceResolved?.node;
    if (!sourceNode) return false;

    if (sourceNode.type === "link" || sourceNode.type !== "folder") {
        return false;
    }

    const sourceNorm = sourceResolved.canonicalPath.replace(/\/+$/, "").toLowerCase();
    const targetResolved = resolveFSWithPath(targetPath);
    const targetNorm = (targetResolved ? targetResolved.canonicalPath : normalizePath(targetPath))
        .replace(/\/+$/, "")
        .toLowerCase();

    if (sourceNorm === targetNorm) return true;
    return targetNorm.startsWith(`${sourceNorm}/`);
}





// ========================================================
// 以下、Desktop / Explorer 共通FS操作ユーティリティ
// ========================================================

const META_KEYS = new Set([
    "type",
    "system",
    "originalPath",
    "lastModified",
    "hidden",
    "icon",
    "name",
    "size",
    "packageRoot",
    "main",
    "styles",
    "windowOptions",
    "permissions",
    "version",
    "entry",
    "singleton",
    "shell",
    "frameless",
    "target",
    "content"
]);

/**
 * フォルダ内のメタデータキー（子ノード以外）かどうかを判定
 */
export function isSystemMetaKey(key) {
    return META_KEYS.has(key);
}

/**
 * 値が仮想FSの子ノード（folder / file / app / link など type を持つオブジェクト）かどうかを判定
 */
const VALID_NODE_TYPES = new Set(["folder", "file", "app", "link"]);

export function isChildNodeObject(val) {
    return (
        val !== null &&
        typeof val === "object" &&
        !(val instanceof Blob) &&
        !(val instanceof ArrayBuffer) &&
        !ArrayBuffer.isView(val) &&
        VALID_NODE_TYPES.has(val.type)
    );
}
/**
 * ProxyラップされたFSノードを、DataCloneErrorやBlob破壊を起こさずに安全にディープクローンする
 */
export function cloneFSNode(node, visited = new WeakMap()) {
    if (node === null || typeof node !== "object") return node;
    if (node instanceof Blob || node instanceof ArrayBuffer || ArrayBuffer.isView(node)) {
        return node;
    }
    if (visited.has(node)) return visited.get(node);

    const copy = Array.isArray(node) ? [] : {};
    visited.set(node, copy);

    for (const key of Object.keys(node)) {
        copy[key] = cloneFSNode(node[key], visited);
    }
    return copy;
}

/**
 * ショートカット（link）を循環参照ガード付きで最終的な実体パス・ノードまで解決する
 */
export function resolveLinkTarget(pathOrNode, initialPath = "", maxDepth = 10) {
    let currentPath = typeof pathOrNode === "string" ? pathOrNode : initialPath;
    let currentNode = typeof pathOrNode === "string" ? resolveFS(pathOrNode) : pathOrNode;
    const visited = new Set();

    for (let i = 0; i < maxDepth; i++) {
        if (!currentNode || currentNode.type !== "link" || typeof currentNode.target !== "string") {
            break;
        }
        if (visited.has(currentNode.target)) {
            return { node: null, path: currentNode.target }; // 循環リンク検知
        }
        visited.add(currentNode.target);
        currentPath = currentNode.target;
        currentNode = resolveFS(currentPath);
    }

    return { node: currentNode, path: currentPath };
}

/**
 * コピー時にノードおよび配下のシステム保護フラグ（system）を再帰的に解除する
 */
export function clearSystemProtection(node, visited = new WeakSet()) {
    if (!node || typeof node !== "object" || visited.has(node)) return;
    visited.add(node);

    if ("system" in node) {
        delete node.system;
    }

    for (const key of Object.keys(node)) {
        if (isSystemMetaKey(key)) continue;
        const child = node[key];
        if (isChildNodeObject(child)) {
            clearSystemProtection(child, visited);
        }
    }
}

/**
 * IndexedDB（STORE_FILES）上の実データを再帰的にコピーまたは移動する
 */
export async function processStorageRecursively(node, oldBasePath, newBasePath, isCopyMode, visited = new WeakSet(), depth = 0) {
    if (!node || typeof node !== "object" || depth > 50 || visited.has(node)) return;
    visited.add(node);

    const { copyFileContent, moveFileContent } = await import("./fs-db.js");

    try {
        for (const key of Object.keys(node)) {
            if (isSystemMetaKey(key)) continue;
            const child = node[key];
            if (!isChildNodeObject(child)) continue;

            const oldSubPath = `${oldBasePath}/${key}`;
            const newSubPath = `${newBasePath}/${key}`;

            if (child.type === "file" || child.type === "app") {
                if (isCopyMode) {
                    await copyFileContent(oldSubPath, newSubPath);
                } else {
                    await moveFileContent(oldSubPath, newSubPath);
                }
            } else if (child.type === "folder") {
                await processStorageRecursively(child, oldSubPath, newSubPath, isCopyMode, visited, depth + 1);
            }
        }
    } finally {
        visited.delete(node);
    }
}

/**
 * ドロップされたURL文字列から .url ショートカットファイルを生成する
 */
export function createUrlShortcutNode(urlToSave, targetFolderNode) {
    if (!urlToSave || !targetFolderNode) return false;

    const lines = urlToSave.split(/\r?\n/);
    let validUrl = "";
    for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith("#") && /^https?:\/\//i.test(trimmed)) {
            validUrl = trimmed;
            break;
        }
    }
    if (!validUrl) return false;

    let urlName = "新しいショートカット.url";
    try {
        const urlObj = new URL(validUrl);
        urlName = urlObj.hostname.replace(/[\/\\?%*:|"<>]/g, "_") + ".url";
    } catch (_) { }

    const finalName = getUniqueName(targetFolderNode, urlName);
    targetFolderNode[finalName] = {
        type: "file",
        content: `[InternetShortcut]\nURL=${validUrl}`,
        size: validUrl.length + 21,
        lastModified: Date.now()
    };
    return true;
}

// ========================================================
// OS共通 クリップボード管理（Desktop / Explorer 横断）
// ========================================================
let osClipboard = null; // { mode: "copy" | "cut", sourcePath: string, names: string[] }

export function setFSClipboard(mode, sourcePath, names) {
    if (!Array.isArray(names) || names.length === 0) return;
    const cleanPath = (sourcePath || "C:/Desktop").replace(/\\/g, "/").replace(/\/+$/, "");
    osClipboard = {
        mode,
        sourcePath: cleanPath,
        names: [...names]
    };
    window.dispatchEvent(new Event("clipboard-updated"));
}

export function getFSClipboard() {
    return osClipboard;
}

export function clearFSClipboard() {
    if (!osClipboard) return;
    osClipboard = null;
    window.dispatchEvent(new Event("clipboard-updated"));
}

export function isPathCutInClipboard(parentPath, itemName) {
    if (!osClipboard || osClipboard.mode !== "cut" || !itemName) return false;
    const cleanPath = (parentPath || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    if (osClipboard.sourcePath.toLowerCase() !== cleanPath) return false;
    const lowerItem = itemName.toLowerCase();
    return osClipboard.names.some(n => n.toLowerCase() === lowerItem);
}

// ========================================================
// 共通アイテムリネーム処理（仮想FS + IndexedDB実データ + ウィンドウ連動）
// ========================================================
export async function renameFSItem(parentPath, oldName, rawNewName) {
    if (isFSReadOnly()) {
        return { ok: false, error: "ファイルシステムは現在読み取り専用のため名前を変更できません。" };
    }
    const parentResolved = resolveFSWithPath(parentPath || "C:/Desktop");
    const parentNode = parentResolved?.node;
    if (!parentNode || parentNode.type !== "folder") {
        return { ok: false, error: "対象アイテムが見つかりません。" };
    }

    const actualOldName = findChildKeyCaseInsensitive(parentNode, oldName, false);
    if (!actualOldName || !parentNode[actualOldName]) {
        return { ok: false, error: "対象アイテムが見つかりません。" };
    }

    const cleanParent = parentResolved.canonicalPath === "C:/"
        ? "C:"
        : parentResolved.canonicalPath.replace(/\/+$/, "");

    const newName = (rawNewName || "").trim();
    if (!newName || newName === actualOldName) {
        return { ok: true, unchanged: true };
    }

    const validationError = validateName(newName);
    if (validationError) {
        return { ok: false, error: validationError };
    }

    const rawItem = parentNode[actualOldName];
    if (rawItem.system === true) {
        return { ok: false, error: `「${actualOldName}」はシステム保護されているため名前を変更できません。` };
    }

    const hasConflict = Object.keys(parentNode).some(
        k => !isSystemMetaKey(k) && isChildNodeObject(parentNode[k]) && k !== actualOldName && k.toLowerCase() === newName.toLowerCase()
    );
    if (hasConflict) {
        return { ok: false, error: `同じ名前の項目「${newName}」が既に存在します。` };
    }

    const oldFullPath = `${cleanParent}/${actualOldName}`;
    const newFullPath = `${cleanParent}/${newName}`;
    const lowerOldFullPath = oldFullPath.toLowerCase();

    const { forceSave, markDefaultDeleted, unmarkDefaultDeleted, setBulkUpdating, isFileLocked } = await import("./fs.js");
    const { moveFileContent } = await import("./fs-db.js");

    if (isFileLocked(oldFullPath)) {
        return { ok: false, error: `「${actualOldName}」または配下のファイルが使用中のため名前を変更できません。` };
    }

    const clonedNode = cloneFSNode(rawItem);
    clonedNode.lastModified = Date.now();

    const updateLinksRecursively = (node, visited = new WeakSet()) => {
        if (!node || typeof node !== "object" || visited.has(node)) return;
        visited.add(node);
        for (const key of Object.keys(node)) {
            if (isSystemMetaKey(key)) continue;
            const child = node[key];
            if (!isChildNodeObject(child)) continue;
            if (child.type === "link" && typeof child.target === "string") {
                const normTarget = normalizePath(child.target).replace(/\/+$/, "");
                const lowerTarget = normTarget.toLowerCase();
                if (lowerTarget === lowerOldFullPath) {
                    child.target = newFullPath;
                } else if (lowerTarget.startsWith(lowerOldFullPath + "/")) {
                    child.target = newFullPath + normTarget.slice(oldFullPath.length);
                }
            } else if (child.type === "folder") {
                updateLinksRecursively(child, visited);
            }
        }
    };

    setBulkUpdating(true);
    try {
        if (clonedNode.type === "file" || clonedNode.type === "app") {
            await moveFileContent(oldFullPath, newFullPath);
        } else if (clonedNode.type === "folder") {
            await processStorageRecursively(rawItem, oldFullPath, newFullPath, false);
        }

        let deleted = false;
        try {
            deleted = delete parentNode[actualOldName];
        } catch (_) {
            deleted = false;
        }

        if (!deleted) {
            try {
                if (clonedNode.type === "file" || clonedNode.type === "app") {
                    await moveFileContent(newFullPath, oldFullPath);
                } else if (clonedNode.type === "folder") {
                    await processStorageRecursively(rawItem, newFullPath, oldFullPath, false);
                }
            } catch (rollbackErr) {
                console.error(`[FS-Utils] ロールバックに失敗しました。実データは '${newFullPath}' に保全されています:`, rollbackErr);
            }
            return { ok: false, error: `「${actualOldName}」は使用中または保護されているため名前を変更できません。` };
        }

        parentNode[newName] = clonedNode;
        updateLinksRecursively(FS["C:"]);
        await markDefaultDeleted(oldFullPath);
        await unmarkDefaultDeleted(newFullPath);
        await forceSave();
    } catch (err) {
        return { ok: false, error: `名前の変更中にエラーが発生しました: ${err.message}` };
    } finally {
        setBulkUpdating(false);
    }

    window.dispatchEvent(new CustomEvent("fs-renamed", {
        detail: { oldPath: oldFullPath, newPath: newFullPath, oldName: actualOldName, newName }
    }));
    window.dispatchEvent(new Event("fs-updated"));
    return { ok: true, newName };
}