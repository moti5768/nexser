// fs-db.js
import { openDB } from "./db.js";
import { isChildNodeObject } from "./fs-utils.js";

const STORE_KV = "kv";
const STORE_FILES = "files";
const NODE_PREFIX = "fs_node:";

export const LARGE_FILE_THRESHOLD = 100 * 1024; // 100KB以上を外部保存
const CHUNK_SIZE = 10 * 1024 * 1024;            // 10MBごとに分割

let isStorageHalted = false;
let dirtyJournalDetected = false;

export function setStorageHalted(flag) {
    isStorageHalted = Boolean(flag);
}
export function getStorageHalted() {
    return isStorageHalted;
}
export function consumeDirtyJournalFlag() {
    const detected = dirtyJournalDetected;
    dirtyJournalDetected = false;
    return detected;
}

let saveChain = Promise.resolve();

function enqueueSave(task) {
    const run = saveChain.then(() => {
        if (isStorageHalted) {
            throw new Error("FS_STORAGE_HALTED: ストレージ書き込みはカーネルにより停止されています。");
        }
        return task();
    });
    // 内部チェーンは常に resolved に保ち、1回の失敗で後続保存が永久停止するのを防ぐ
    saveChain = run.catch(() => { });
    return run.catch(async err => {
        await handleCriticalSaveError(err);
        throw err;
    });
}

/* =========================
   Low level API
========================= */

async function withStore(storeName, mode, callback) {
    if (isStorageHalted && mode === "readwrite") {
        throw new Error("FS_STORAGE_HALTED: ストレージ書き込みはカーネルにより停止されています。");
    }
    const db = await openDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        let requestResult;

        try {
            const req = callback(store);
            if (req && typeof req.onsuccess !== "undefined") {
                req.onsuccess = () => {
                    requestResult = req.result;
                };
            }
        } catch (e) {
            const msg = e?.message || String(e) || "Unknown error";
            reject(new Error(`Storage failed in ${storeName}: ${msg}`));
            return;
        }

        tx.oncomplete = () => resolve(requestResult);
        tx.onerror = (event) => reject(tx.error || event?.target?.error || new Error(`Transaction error in ${storeName}`));
        tx.onabort = (event) => reject(tx.error || event?.target?.error || new Error(`Transaction aborted in ${storeName}`));
    });
}

export async function dbDelete(key, storeName = STORE_KV) {
    return withStore(storeName, "readwrite", store => store.delete(key));
}

export async function dbSet(key, value, storeName = STORE_KV) {
    return withStore(storeName, "readwrite", store => store.put(value, key));
}

export async function dbGet(key, storeName = STORE_KV) {
    return withStore(storeName, "readonly", store => store.get(key));
}

/* =========================
   階層ノード分割・シリアライズユーティリティ
========================= */

function resolveNodeByPath(rootFS, path) {
    const parts = path.split("/").filter(Boolean);
    let cur = rootFS;
    for (const part of parts) {
        if (!cur || typeof cur !== "object") return null;
        cur = cur[part];
    }
    return cur || null;
}

/**
 * 1つの階層ノードを { meta, children } 形式へ変換
 * 100KB超またはBlob/Bufferの content は抽出し、メモリ上も "__EXTERNAL_DATA__" に置換して解放する
 */
function serializeSingleNode(node, path, largeFiles) {
    const meta = {};
    const children = [];

    for (const key of Object.keys(node)) {
        const val = node[key];

        if (isChildNodeObject(val)) {
            children.push(key);
        } else if (key === "content") {
            const isBlobOrBuffer =
                val instanceof Blob ||
                val instanceof ArrayBuffer ||
                ArrayBuffer.isView(val);
            const isLargeString =
                typeof val === "string" && val.length > LARGE_FILE_THRESHOLD;

            if ((isBlobOrBuffer || isLargeString) && val !== "__EXTERNAL_DATA__") {
                const byteSize = isBlobOrBuffer ? (val.size || val.byteLength || 0) : val.length;
                largeFiles.set(path, val);
                meta.content = "__EXTERNAL_DATA__";
                meta.size = byteSize;

                // メモリ上の生データも外部参照マーカーへ置換してメモリ肥大化を防止
                node.content = "__EXTERNAL_DATA__";
                node.size = byteSize;
            } else {
                meta.content = val;
            }
        } else {
            meta[key] = val;
        }
    }

    return { meta, children };
}

/**
 * 指定階層とその配下階層を再帰的に収集（新規フォルダ一括代入にも対応）
 */
function collectSubtreeRecords(node, path, recordsMap, largeFiles, visited = new WeakSet()) {
    if (!node || typeof node !== "object" || visited.has(node)) return;
    visited.add(node);

    const record = serializeSingleNode(node, path, largeFiles);
    recordsMap.set(path, record);

    for (const childName of record.children) {
        const childPath = path ? `${path}/${childName}` : childName;
        collectSubtreeRecords(node[childName], childPath, recordsMap, largeFiles, visited);
    }
}

function writeLargeFilesToStore(fileStore, largeFiles) {
    largeFiles.forEach((data, path) => {
        if (data === "__EXTERNAL_DATA__") return;

        const isBlob = data instanceof Blob;
        const isString = typeof data === "string";
        const dataSize = isBlob ? data.size : (isString ? data.length : (data.byteLength || 0));

        if (dataSize > CHUNK_SIZE) {
            const totalChunks = Math.ceil(dataSize / CHUNK_SIZE);
            for (let i = 0; i < totalChunks; i++) {
                const start = i * CHUNK_SIZE;
                const end = Math.min(start + CHUNK_SIZE, dataSize);
                const chunk = data.slice(start, end);
                fileStore.put(chunk, `${path}/__chunk_${i}`);
            }

            fileStore.put({
                __IS_CHUNKED__: true,
                totalChunks,
                dataType: isString ? "string" : "blob",
                mimeType: isBlob ? data.type : ""
            }, path);
        } else {
            fileStore.put(data, path);
        }
    });
}

function isProtectedStoreKey(key, protectedKeys, protectChunks) {
    if (!protectedKeys) return false;
    if (protectedKeys.has(key)) return true;
    if (protectChunks && typeof key === "string") {
        const chunkIdx = key.indexOf("/__chunk_");
        if (chunkIdx !== -1 && protectedKeys.has(key.substring(0, chunkIdx))) {
            return true;
        }
    }
    return false;
}

function deletePrefixFromStore(store, prefix, protectedKeys = null, protectChunks = false) {
    return new Promise((resolve, reject) => {
        if (!isProtectedStoreKey(prefix, protectedKeys, protectChunks)) {
            store.delete(prefix);
        }
        const range = IDBKeyRange.bound(`${prefix}/`, `${prefix}/\uffff`, false, false);
        const req = store.openCursor(range);
        req.onsuccess = (e) => {
            const cursor = e.target.result;
            if (cursor) {
                const key = cursor.primaryKey;
                if (!isProtectedStoreKey(key, protectedKeys, protectChunks)) {
                    store.delete(key);
                }
                cursor.continue();
            } else {
                resolve();
            }
        };
        req.onerror = () => reject(req.error || new Error(`Cursor delete failed for prefix: ${prefix}`));
    });
}

/* =========================
   FS API (Public)
========================= */

// 分割（チャンク）されたデータを復元して読み込む
export async function getFileContent(path) {
    const meta = await dbGet(path, STORE_FILES);
    if (!meta) return null;

    if (typeof meta === "object" && meta.__IS_CHUNKED__) {
        const chunkPromises = [];
        for (let i = 0; i < meta.totalChunks; i++) {
            chunkPromises.push(dbGet(`${path}/__chunk_${i}`, STORE_FILES));
        }
        const chunks = await Promise.all(chunkPromises);
        if (chunks.some(chunk => chunk === undefined || chunk === null)) {
            throw new Error(`Chunk data missing or corrupted: ${path}`);
        }

        if (meta.dataType === "string") {
            return chunks.join("");
        }
        return new Blob(chunks, { type: meta.mimeType || "" });
    }

    return meta;
}

/**
 * ファイル実データを別のパスにコピーする
 */
export async function copyFileContent(oldPath, newPath) {
    if (oldPath === newPath) return;
    const meta = await dbGet(oldPath, STORE_FILES);
    if (!meta) return;

    if (typeof meta === "object" && meta.__IS_CHUNKED__) {
        const chunkPromises = [];
        for (let i = 0; i < meta.totalChunks; i++) {
            chunkPromises.push(dbGet(`${oldPath}/__chunk_${i}`, STORE_FILES));
        }
        const chunks = await Promise.all(chunkPromises);

        if (chunks.some(chunk => chunk === undefined || chunk === null)) {
            throw new Error(`Chunk data corrupted or missing while copying: ${oldPath}`);
        }

        await withStore(STORE_FILES, "readwrite", store => {
            store.put(meta, newPath);
            chunks.forEach((chunk, i) => {
                store.put(chunk, `${newPath}/__chunk_${i}`);
            });
        });
    } else {
        await withStore(STORE_FILES, "readwrite", store => {
            store.put(meta, newPath);
        });
    }
}

/**
 * ファイル実データを安全に別のパスに移動（リネーム）する
 */
export async function moveFileContent(oldPath, newPath) {
    if (oldPath === newPath) return;

    const srcMeta = await dbGet(oldPath, STORE_FILES);
    if (srcMeta === undefined || srcMeta === null) return;

    try {
        await copyFileContent(oldPath, newPath);
    } catch (err) {
        throw new Error(`Move failed during copy phase: ${err.message}`);
    }

    try {
        const verifyMeta = await dbGet(newPath, STORE_FILES);
        if (verifyMeta !== undefined && verifyMeta !== null) {
            await deleteFileContentRecursive(oldPath);
        } else {
            throw new Error("Copy verification failed. Aborting source deletion.");
        }
    } catch (err) {
        console.error("[FS-DB] Safe move failed, attempting rollback of new path:", err);
        try {
            await deleteFileContentRecursive(newPath);
        } catch (rollbackErr) {
            console.error("[FS-DB] Rollback cleanup failed:", rollbackErr);
        }
        throw err;
    }
}

/**
 * 指定パスおよび関連するチャンクデータを完全に削除する
 */
export async function deleteFileContentRecursive(path) {
    if (isStorageHalted) {
        throw new Error("FS_STORAGE_HALTED: ストレージ書き込みはカーネルにより停止されています。");
    }
    const db = await openDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_FILES], "readwrite");
        const store = tx.objectStore(STORE_FILES);

        tx.oncomplete = () => resolve();
        tx.onerror = (e) => reject(e?.target?.error || tx.error || new Error("Transaction error during file deletion"));
        tx.onabort = (e) => reject(e?.target?.error || tx.error || new Error("Transaction aborted during file deletion"));

        deletePrefixFromStore(store, path).catch(err => {
            try { tx.abort(); } catch (_) { }
            reject(err);
        });
    });
}

/**
 * 【ピンポイント差分保存】変更・削除された階層レコードだけをアトミックにコミット
 */
export async function saveNodeDiff(rootFS, dirtyPaths = [], deletedPaths = [], metaOnlyPaths = []) {
    return enqueueSave(async () => {
        if (dirtyPaths.length === 0 && deletedPaths.length === 0 && metaOnlyPaths.length === 0) return;

        if (navigator.storage && navigator.storage.estimate) {
            const { usage, quota } = await navigator.storage.estimate();
            if (usage >= quota * 0.95) {
                const quotaGB = (quota / 1024 / 1024 / 1024).toFixed(2);
                console.error(`[FS-DB] Save aborted: Storage limit reached (${(usage / 1024 / 1024 / 1024).toFixed(2)}GB / ${quotaGB}GB)`);
                if (typeof window !== "undefined" && !window.nexser?.isLoggingOff && window.nexser?.windowAPI?.alertWindow) {
                    window.nexser.windowAPI.alertWindow(`ディスク領域不足: ブラウザの制限 (${quotaGB}GB) に達したため、保存できません。`, { title: "nexser" });
                }
                throw new Error("FS_QUOTA_EXCEEDED");
            }
        }

        const db = await openDB();

        try {
            await dbSet("fs_journal", { status: "DIRTY", timestamp: Date.now() }, STORE_KV);
        } catch (e) {
            console.warn("[FS-DB] Failed to write journal log:", e);
        }

        // トランザクション開始前にメモリ上の変更レコードを収集しておく
        const recordsMap = new Map();
        const largeFiles = new Map();

        for (const dPath of dirtyPaths) {
            const targetNode = resolveNodeByPath(rootFS, dPath);
            if (!targetNode) continue;
            collectSubtreeRecords(targetNode, dPath, recordsMap, largeFiles);
        }

        for (const mPath of metaOnlyPaths) {
            if (recordsMap.has(mPath)) continue;
            const targetNode = resolveNodeByPath(rootFS, mPath);
            if (!targetNode) continue;
            const record = serializeSingleNode(targetNode, mPath, largeFiles);
            recordsMap.set(mPath, record);
        }

        const protectedKvKeys = new Set(
            Array.from(recordsMap.keys()).map(p => `${NODE_PREFIX}${p}`)
        );
        const protectedFileKeys = new Set(largeFiles.keys());
        recordsMap.forEach((record, nodePath) => {
            if (record.meta && record.meta.content === "__EXTERNAL_DATA__") {
                protectedFileKeys.add(nodePath);
            }
        });

        // 1. 削除・旧チャンク掃除フェーズ（専用トランザクションで安全に完了させる）
        const hasDeletions =
            deletedPaths.length > 0 ||
            largeFiles.size > 0 ||
            Array.from(recordsMap.values()).some(r => r.meta.type === "file" && r.meta.content !== "__EXTERNAL_DATA__");

        if (hasDeletions) {
            await new Promise((resolve, reject) => {
                const delTx = db.transaction([STORE_FILES, STORE_KV], "readwrite");
                const delFileStore = delTx.objectStore(STORE_FILES);
                const delKvStore = delTx.objectStore(STORE_KV);

                delTx.oncomplete = () => resolve();
                delTx.onerror = (event) => reject(delTx.error || event?.target?.error || new Error("Diff delete transaction error"));
                delTx.onabort = (event) => reject(delTx.error || event?.target?.error || new Error("Diff delete transaction aborted"));

                const deleteTasks = [];
                for (const delPath of deletedPaths) {
                    deleteTasks.push(deletePrefixFromStore(delKvStore, `${NODE_PREFIX}${delPath}`, protectedKvKeys, false));
                    deleteTasks.push(deletePrefixFromStore(delFileStore, delPath, protectedFileKeys, true));
                }
                for (const lPath of largeFiles.keys()) {
                    deleteTasks.push(deletePrefixFromStore(delFileStore, lPath));
                }
                for (const [nodePath, record] of recordsMap.entries()) {
                    if (record.meta.type === "file" && record.meta.content !== "__EXTERNAL_DATA__") {
                        deleteTasks.push(deletePrefixFromStore(delFileStore, nodePath));
                    }
                }
                Promise.all(deleteTasks).catch(err => {
                    try { delTx.abort(); } catch (_) { }
                    reject(err);
                });
            });
        }

        // 2. 書き込みフェーズ（同期的・アトミックに一括コミットし TransactionInactiveError を防止）
        const tx = db.transaction([STORE_FILES, STORE_KV], "readwrite");
        const fileStore = tx.objectStore(STORE_FILES);
        const kvStore = tx.objectStore(STORE_KV);

        return new Promise((resolve, reject) => {
            tx.oncomplete = async () => {
                try {
                    await dbDelete("fs_journal", STORE_KV);
                } catch (_) { }
                resolve();
            };
            tx.onerror = (event) => reject(tx.error || event?.target?.error || new Error("Diff save transaction error"));
            tx.onabort = (event) => reject(tx.error || event?.target?.error || new Error("Diff save transaction aborted"));

            try {
                writeLargeFilesToStore(fileStore, largeFiles);
                for (const [nodePath, record] of recordsMap.entries()) {
                    kvStore.put(record, `${NODE_PREFIX}${nodePath}`);
                }
            } catch (err) {
                try { tx.abort(); } catch (_) { }
                reject(err || new Error("Unknown error during diff save"));
            }
        });
    });
}

/**
 * 【全体同期保存】初回起動・システム修復・旧形式からのマイグレーション用
 */
export async function saveFS(fs) {
    return enqueueSave(async () => {
        if (navigator.storage && navigator.storage.estimate) {
            const { usage, quota } = await navigator.storage.estimate();
            if (usage >= quota * 0.95) {
                const quotaGB = (quota / 1024 / 1024 / 1024).toFixed(2);
                console.error(`[FS-DB] Save aborted: Storage limit reached (${(usage / 1024 / 1024 / 1024).toFixed(2)}GB / ${quotaGB}GB)`);
                if (typeof window !== "undefined" && !window.nexser?.isLoggingOff && window.nexser?.windowAPI?.alertWindow) {
                    window.nexser.windowAPI.alertWindow(`ディスク領域不足: ブラウザの制限 (${quotaGB}GB) に達したため、保存できません。`, { title: "nexser" });
                }
                throw new Error("FS_QUOTA_EXCEEDED");
            }
        }

        const db = await openDB();

        try {
            await dbSet("fs_journal", { status: "DIRTY", timestamp: Date.now() }, STORE_KV);
        } catch (e) {
            console.warn("[FS-DB] Failed to write journal log:", e);
        }

        if (!fs?.["C:"]?.System) throw new Error("FS corruption detected.");

        // 事前にメモリ上で全レコードを収集
        const recordsMap = new Map();
        const largeFiles = new Map();
        for (const topKey of Object.keys(fs)) {
            collectSubtreeRecords(fs[topKey], topKey, recordsMap, largeFiles);
        }

        // 1. 不要キーの掃除フェーズ（専用トランザクション）
        await new Promise((resolve, reject) => {
            const cleanTx = db.transaction([STORE_FILES, STORE_KV], "readwrite");
            const cleanFileStore = cleanTx.objectStore(STORE_FILES);
            const cleanKvStore = cleanTx.objectStore(STORE_KV);

            cleanTx.oncomplete = () => resolve();
            cleanTx.onerror = (event) => reject(cleanTx.error || event?.target?.error || new Error("Full sync clean transaction error"));
            cleanTx.onabort = (event) => reject(cleanTx.error || event?.target?.error || new Error("Full sync clean transaction aborted"));

            const kvCursor = cleanKvStore.openCursor(IDBKeyRange.bound(NODE_PREFIX, `${NODE_PREFIX}\uffff`));
            kvCursor.onsuccess = (e) => {
                const cursor = e.target.result;
                if (cursor) {
                    const nodePath = cursor.primaryKey.slice(NODE_PREFIX.length);
                    if (!recordsMap.has(nodePath)) {
                        cleanKvStore.delete(cursor.primaryKey);
                    }
                    cursor.continue();
                }
            };

            const fileCursor = cleanFileStore.openCursor();
            fileCursor.onsuccess = (e) => {
                const cursor = e.target.result;
                if (cursor) {
                    const key = cursor.primaryKey;
                    const chunkIndex = key.indexOf("/__chunk_");
                    const basePath = chunkIndex !== -1 ? key.substring(0, chunkIndex) : key;
                    const rec = recordsMap.get(basePath);

                    if (!rec || rec.meta.content !== "__EXTERNAL_DATA__") {
                        cleanFileStore.delete(key);
                    }
                    cursor.continue();
                }
            };
        });

        // 2. 書き込みフェーズ（同期的・アトミックにコミット）
        const tx = db.transaction([STORE_FILES, STORE_KV], "readwrite");
        const fileStore = tx.objectStore(STORE_FILES);
        const kvStore = tx.objectStore(STORE_KV);

        return new Promise((resolve, reject) => {
            tx.oncomplete = async () => {
                try {
                    await dbDelete("fs_journal", STORE_KV);
                } catch (_) { }
                console.log("[FS-DB] Hierarchical full sync and Journal committed successfully.");
                resolve();
            };
            tx.onerror = (event) => reject(tx.error || event?.target?.error || new Error("Save transaction error"));
            tx.onabort = (event) => reject(tx.error || event?.target?.error || new Error("Save transaction aborted"));

            try {
                writeLargeFilesToStore(fileStore, largeFiles);

                recordsMap.forEach((record, nodePath) => {
                    kvStore.put(record, `${NODE_PREFIX}${nodePath}`);
                });

                // 旧モノリシック形式のキーが存在すれば削除して移行完了
                kvStore.delete("fs_C:");
                kvStore.delete("fs");
            } catch (err) {
                try { tx.abort(); } catch (_) { }
                reject(err || new Error("Unknown error during FS save"));
            }
        });
    });
}

async function handleCriticalSaveError(err) {
    const errorMsg = err?.message || String(err) || "Critical save error";
    console.error("[FS-DB] Save chain failed critically (Journal state: DIRTY):", errorMsg);

    if (
        errorMsg.includes("Storage failed") ||
        errorMsg.includes("NotFoundError") ||
        errorMsg.includes("not found") ||
        errorMsg.includes("aborted") ||
        errorMsg.includes("Versionchange")
    ) {
        try {
            const { showBSOD } = await import("./bsod.js");
            showBSOD("UNMOUNTABLE_BOOT_VOLUME", new Error("Runtime boot volume storage has been deleted or corrupted."));
        } catch (bsodErr) {
            console.error("Failed to trigger BSOD:", bsodErr);
        }
    }
}

/**
 * 各階層レコード（fs_node:*）からメモリツリーを再構築（旧形式からの自動マイグレーション付き）
 */
export async function loadFS() {
    try {
        const journal = await dbGet("fs_journal", STORE_KV);
        if (journal) {
            dirtyJournalDetected = true;
            console.warn("[FS-DB] Recovery: Uncommitted journal detected from previous session. Scheduling full sync recovery.");
            await dbDelete("fs_journal", STORE_KV);
        }

        const db = await openDB();

        // 1. 新形式（各階層ごとの fs_node:* レコード）の読み込み
        const nodeEntries = await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_KV, "readonly");
            const store = tx.objectStore(STORE_KV);
            const entries = [];
            const req = store.openCursor(IDBKeyRange.bound(NODE_PREFIX, `${NODE_PREFIX}\uffff`));
            req.onsuccess = (e) => {
                const cursor = e.target.result;
                if (cursor) {
                    entries.push([cursor.primaryKey.slice(NODE_PREFIX.length), cursor.value]);
                    cursor.continue();
                } else {
                    resolve(entries);
                }
            };
            req.onerror = () => reject(req.error);
        });

        if (nodeEntries.length > 0) {
            const nodeMap = new Map(nodeEntries);
            const buildTree = (path) => {
                const rec = nodeMap.get(path);
                if (!rec || !rec.meta) return null;

                const obj = { ...rec.meta };
                if (Array.isArray(rec.children)) {
                    for (const childName of rec.children) {
                        const childPath = `${path}/${childName}`;
                        const childObj = buildTree(childPath);
                        if (childObj) {
                            obj[childName] = childObj;
                        }
                    }
                }
                return obj;
            };

            const rootC = buildTree("C:");
            if (rootC) {
                return { "C:": rootC };
            }
        }

        // 2. フォールバック：旧モノリシック形式（fs / fs_*）が検出された場合は新形式へ安全に移行
        const legacyData = await dbGet("fs", STORE_KV);
        if (legacyData) {
            const normalized = legacyData["C:"] ? legacyData : { "C:": legacyData };
            console.info("[FS-DB] Migrating legacy 'fs' key to per-node hierarchical records...");
            await saveFS(normalized);
            return normalized;
        }

        const keys = await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_KV, "readonly");
            const store = tx.objectStore(STORE_KV);
            const req = store.getAllKeys();
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });

        const loadedFS = {};
        let hasLegacySplitData = false;

        for (const key of keys) {
            if (typeof key === "string" && key.startsWith("fs_") && !key.startsWith(NODE_PREFIX) && key !== "fs_journal") {
                const topKey = key.substring(3);
                const subData = await dbGet(key, STORE_KV);
                if (subData) {
                    loadedFS[topKey] = subData;
                    hasLegacySplitData = true;
                }
            }
        }

        if (hasLegacySplitData) {
            if (!loadedFS["C:"] && (loadedFS["System"] || loadedFS["Programs"] || loadedFS["Desktop"])) {
                const cDriveContent = {};
                for (const k of Object.keys(loadedFS)) {
                    if (k === "journal" || k === "fs_journal") continue;
                    cDriveContent[k] = loadedFS[k];
                    delete loadedFS[k];
                }
                loadedFS["C:"] = cDriveContent;
            }
            console.info("[FS-DB] Migrating legacy split-key FS to per-node hierarchical records...");
            await saveFS(loadedFS);
            return loadedFS;
        }

        return null;
    } catch (err) {
        console.error("[FS-DB] Load failed:", err?.message || err);
        throw err;
    }
}

/**
 * 単体ファイルの実データ保存（直列キュー統合版）
 */
export async function saveSingleFile(path, data) {
    return enqueueSave(async () => {
        const db = await openDB();

        // 1. 削除フェーズ（専用トランザクションで完了させて TransactionInactiveError を防止）
        await new Promise((resolve, reject) => {
            const delTx = db.transaction([STORE_FILES], "readwrite");
            const delStore = delTx.objectStore(STORE_FILES);
            delTx.oncomplete = () => resolve();
            delTx.onerror = (e) => reject(e?.target?.error || delTx.error || new Error("Single file delete phase error"));
            delTx.onabort = (e) => reject(e?.target?.error || delTx.error || new Error("Single file delete phase aborted"));

            deletePrefixFromStore(delStore, path).catch(err => {
                try { delTx.abort(); } catch (_) { }
                reject(err);
            });
        });

        // 2. 書き込みフェーズ（同期的・アトミックにコミット）
        const tx = db.transaction([STORE_FILES], "readwrite");
        const fileStore = tx.objectStore(STORE_FILES);

        return new Promise((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e?.target?.error || tx.error || new Error("Single file save error"));
            tx.onabort = (e) => reject(e?.target?.error || tx.error || new Error("Single file save aborted"));

            try {
                writeLargeFilesToStore(fileStore, new Map([[path, data]]));
            } catch (err) {
                try { tx.abort(); } catch (_) { }
                reject(err);
            }
        });
    });
}

export async function saveFolderNode(topKey, folderData) {
    console.warn(`[FS-DB] saveFolderNode('${topKey}') is deprecated. Redirecting to hierarchical diff save.`);
    return saveNodeDiff({ [topKey]: folderData }, [topKey], []);
}

/**
 * 全DBロード前に AUTOBOOT.CFG の内容だけを高速取得する
 */
export async function fastCheckAutoBoot() {
    try {
        const rec = await dbGet(`${NODE_PREFIX}C:/System/AUTOBOOT.CFG`, STORE_KV);
        if (rec && rec.meta && typeof rec.meta.content === "string") {
            return rec.meta.content;
        }
        return null;
    } catch {
        return null;
    }
}

/**
 * files ストア内の未参照（孤立）キー・孤立チャンクを検出し、必要に応じて安全にパージする
 */
export async function findAndPurgeOrphanFiles(validExternalPaths, executePurge = false) {
    const validSet = validExternalPaths instanceof Set ? validExternalPaths : new Set(validExternalPaths || []);

    const scanOrphans = async () => {
        const db = await openDB();
        const allKeys = await new Promise((resolve, reject) => {
            const tx = db.transaction([STORE_FILES], "readonly");
            const req = tx.objectStore(STORE_FILES).getAllKeys();
            req.onsuccess = () => resolve(req.result || []);
            tx.onerror = () => reject(tx.error || new Error("Failed to list file keys"));
            tx.onabort = () => reject(tx.error || new Error("File key scan aborted"));
        });

        const orphanKeys = [];
        for (const key of allKeys) {
            if (typeof key !== "string") continue;
            const chunkIdx = key.indexOf("/__chunk_");
            const basePath = chunkIdx !== -1 ? key.substring(0, chunkIdx) : key;
            if (!validSet.has(basePath)) {
                orphanKeys.push(key);
            }
        }
        return orphanKeys;
    };

    if (!executePurge) {
        const orphanKeys = await scanOrphans();
        return { orphanCount: orphanKeys.length, purgedCount: 0, orphanKeys };
    }

    return enqueueSave(async () => {
        const orphanKeys = await scanOrphans();
        if (orphanKeys.length === 0) {
            return { orphanCount: 0, purgedCount: 0, orphanKeys: [] };
        }

        const db = await openDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction([STORE_FILES], "readwrite");
            const store = tx.objectStore(STORE_FILES);
            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(tx.error || e?.target?.error || new Error("Orphan purge transaction error"));
            tx.onabort = (e) => reject(tx.error || e?.target?.error || new Error("Orphan purge transaction aborted"));

            try {
                for (const key of orphanKeys) {
                    store.delete(key);
                }
            } catch (err) {
                try { tx.abort(); } catch (_) { }
                reject(err);
            }
        });

        return { orphanCount: orphanKeys.length, purgedCount: orphanKeys.length, orphanKeys };
    });
}