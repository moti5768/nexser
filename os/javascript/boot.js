// boot.js
import { initFS } from './fs.js';
import {
    resolveFS,
    normalizePath as fsNormalizePath,
    readFileContent,
    isSystemMetaKey,
    isChildNodeObject
} from './fs-utils.js';
import { loadSetting } from "./apps/settings.js";
import { initScreensaver } from "./screensaver.js";
import { showBSOD } from "./bsod.js";
import { resetWindowIdCounter } from './window.js';

// ===== Passive Event / Touch Defaults =====
document.addEventListener('wheel', e => { if (e.ctrlKey) e.preventDefault(); }, { passive: false });
document.addEventListener('touchmove', e => { if (e.touches.length > 1) e.preventDefault(); }, { passive: false });

let lastTouchEnd = 0;
document.addEventListener("touchend", e => {
    const now = Date.now();
    if (now - lastTouchEnd <= 300) e.preventDefault();
    lastTouchEnd = now;
}, { passive: false });

// ===== Screen / CLI State =====
const screen = document.getElementById('screen');
let cwd = 'C:/';
let history = [];
let hIndex = 0;
let isSystemVerified = false;
let isCliHalted = false;

// ===== Utility Functions =====
let isScrolling = false;
function scrollToBottom() {
    // requestAnimationFrameが大量にキューに積まれるのを防ぐ間引き処理
    if (!isScrolling) {
        isScrolling = true;
        requestAnimationFrame(() => {
            screen.scrollTop = screen.scrollHeight;
            isScrolling = false;
        });
    }
}

const MAX_LOG_LINES = 1000; // 画面に保持する最大ログ数（パフォーマンスに応じて調整してください）

export function print(text = '') {
    // 文字列の再代入（textContent +=）をやめ、新しいテキストノードだけを追加する
    const textNode = document.createTextNode(text + '\n');
    screen.appendChild(textNode);

    // ログが増えすぎた場合、古いノードから削除してメモリを解放する
    while (screen.childNodes.length > MAX_LOG_LINES) {
        screen.firstChild.remove();
    }

    scrollToBottom();
}

function commonPrefix(arr) { if (!arr.length) return ''; let prefix = arr[0]; for (let i = 1; i < arr.length; i++) { while (!arr[i].startsWith(prefix)) { prefix = prefix.slice(0, -1); if (!prefix) return ''; } } return prefix; }

// ===== Virtual File System Helpers (Integrated with fs-utils) =====
function normalizePath(path) {
    return fsNormalizePath(path, cwd);
}

function getNodeByPath(path) {
    // terminal.js と統一し、resolveFS には 'C:/' を除外した相対パスを渡す
    const fullPath = normalizePath(path);
    return resolveFS(fullPath.replace(/^C:\//, ""));
}

// ===== Commands =====
const commands = {
    help: { desc: 'Show available commands', run() { Object.entries(commands).forEach(([n, c]) => print(`${n.padEnd(12)} - ${c.desc}`)); } },
    cls: { desc: 'Clear screen', run() { screen.textContent = ''; } },
    system: {
        desc: 'Verify file system integrity and hardware state',
        async run() {
            print("Checking hardware resources...");
            print(`  Logical Cores: ${navigator.hardwareConcurrency || 'unknown'}`);
            print(`  Approx. Memory: ${navigator.deviceMemory || 'unknown'} GB`);

            print("Verifying file system integrity...");
            const { diagnoseAndCleanFS } = await import('./fs.js');
            const report = await diagnoseAndCleanFS(false);

            if (report.corruptionDetected) {
                print("  [ERROR] Core system data is missing or corrupted!");
                report.logs.forEach(log => print(`    ${log}`));
                print("  Run 'scanfilesystem' command to repair before booting.");
                isSystemVerified = false;
                return;
            }

            print(`  FS Status: OK. (Garbage items in Trash: ${report.garbageItems})`);

            const sysFolder = resolveFS("System");
            const hasConfig = sysFolder && sysFolder["Config.json"];
            const hasSound = sysFolder && sysFolder["SoundConfig.json"];
            print(`  Configurations: ${hasConfig ? 'Found' : 'Default'} / Audio: ${hasSound ? 'Found' : 'Default'}`);

            print("System actual data verified. Ready to boot.");
            isSystemVerified = true;
        }
    },

    boot: {
        desc: 'Verify system and boot OS',
        async run() {
            isSystemVerified = true;
            print("Booting OS...");
            await bootOS();
        }
    },

    version: { desc: 'Show version', run() { print('NEXSER CLI v1.0.0 (Stable)'); } },
    time: { desc: 'Show time', run() { print(new Date().toLocaleString()); } },
    whoami: { desc: 'Current user', run() { print('user'); } },
    mem: { desc: 'System memory info', run() { print(`Approx. Memory: ${navigator.deviceMemory || 'unknown'} GB`); print(`Logical Cores: ${navigator.hardwareConcurrency || 'unknown'}`); } },
    pwd: { desc: 'Show current directory', run() { print(cwd); } },

    // --- MS-DOS スタイルのコマンド ---

    dir: {
        desc: 'List directory contents (MS-DOS style)',
        run(args) {
            const targetPath = normalizePath(args[0] || ".");
            const fsSearchPath = targetPath === "C:/" ? "" : targetPath.replace(/^C:\//, "");
            const node = resolveFS(fsSearchPath);

            if (!node) return print('File Not Found');
            if (node.type === 'file') return print(args[0]);

            let fileCount = 0, dirCount = 0, totalSize = 0;
            print(` Directory of ${targetPath}\n`);

            Object.entries(node).forEach(([name, val]) => {
                if (isSystemMetaKey(name) || !isChildNodeObject(val)) return;

                if (val.type === 'folder') {
                    print(`<DIR>          ${name}`);
                    dirCount++;
                } else if (val.type === 'file') {
                    const size = typeof val.size === "number"
                        ? val.size
                        : (val.content instanceof Blob
                            ? val.content.size
                            : (typeof val.content === "string" && val.content !== "__EXTERNAL_DATA__" ? val.content.length : 0));
                    print(`${String(size).padStart(14)} ${name}`);
                    totalSize += size;
                    fileCount++;
                } else if (val.type === 'link') {
                    print(`<SYMLINK>      ${name}`);
                    fileCount++;
                } else if (val.type === 'app') {
                    print(`<APP>          ${name}`);
                    fileCount++;
                }
            });
            print(`${String(fileCount).padStart(14)} File(s) ${String(totalSize).padStart(14)} bytes`);
            print(`${String(dirCount).padStart(14)} Dir(s)`);
        }
    },

    type: {
        desc: 'Displays the contents of a text file (Alias for cat)',
        run(args) { return commands.cat.run(args); }
    },

    md: {
        desc: 'Creates a directory (Alias for mkdir)',
        run(args) { return commands.mkdir.run(args); }
    },

    rd: {
        desc: 'Removes a directory (MS-DOS style rmdir)',
        async run(args) {
            if (!args[0]) return print("Usage: rd <directory>");
            const fullPath = normalizePath(args[0]).replace(/\/+$/, "");
            if (!fullPath || fullPath === "C:") return print("Access is denied.");

            const node = resolveFS(fullPath);
            if (!node) return print("The system cannot find the path specified.");
            if (node.type !== 'folder') return print("The directory name is invalid.");
            if (node.system === true) return print("Access is denied. (System protected directory)");

            const { isSystemMetaKey, isChildNodeObject, deleteFSNode } = await import('./fs-utils.js');
            const { markDefaultDeleted, forceSave } = await import('./fs.js');

            // メタデータ（lastModified等）を除外して本当に空かどうかを正確に判定
            const isEmpty = Object.keys(node).filter(k => !isSystemMetaKey(k) && isChildNodeObject(node[k])).length === 0;
            if (!isEmpty) return print("The directory is not empty.");

            try {
                await deleteFSNode(fullPath);
                await markDefaultDeleted(fullPath);
                await forceSave();
                print(`Directory removed: ${fullPath.split("/").pop()}`);
                window.dispatchEvent(new Event("fs-updated"));
            } catch (err) {
                print(`Error: ${err.message}`);
            }
        }
    },

    del: {
        desc: 'Deletes one or more files',
        async run(args) {
            if (!args[0]) return print("Usage: del <file>");
            const fullPath = normalizePath(args[0]).replace(/\/+$/, "");
            const node = resolveFS(fullPath);

            if (!node) return print("Could Not Find " + fullPath);
            if (node.type === 'folder') return print("Access is denied. (Use 'rd' to remove directories)");
            if (node.system === true) return print("Access is denied. (System protected item)");

            const { deleteFSNode } = await import('./fs-utils.js');
            const { markDefaultDeleted, forceSave } = await import('./fs.js');

            try {
                await deleteFSNode(fullPath);
                await markDefaultDeleted(fullPath);
                await forceSave();
                window.dispatchEvent(new Event("fs-updated"));
            } catch (err) {
                print(`Error: ${err.message}`);
            }
        }
    },

    copy: {
        desc: 'Copy one or more files to another location',
        async run(args) {
            if (args.length < 2) return print("Usage: copy <source> <destination>");
            const srcPath = normalizePath(args[0]);
            const srcNode = resolveFS(srcPath === "C:/" ? "" : srcPath.replace(/^C:\//, ""));

            if (!srcNode || srcNode.type !== 'file') return print("The system cannot find the file specified, or it is a directory.");

            let destPath = normalizePath(args[1]);
            let destNode = resolveFS(destPath === "C:/" ? "" : destPath.replace(/^C:\//, ""));
            let destParent, finalName, destFullPath;

            if (destNode && destNode.type === 'folder') {
                destParent = destNode;
                const srcParts = srcPath.replace(/^C:\//, "").split("/");
                finalName = srcParts.pop();
                destFullPath = destPath === "C:/" ? `C:/${finalName}` : `${destPath.replace(/\/$/, "")}/${finalName}`;
            } else {
                const destParts = destPath.replace(/^C:\//, "").split("/");
                finalName = destParts.pop();
                const parentPath = destParts.join("/");
                destParent = parentPath === "" ? resolveFS("") : resolveFS(parentPath);

                if (!destParent || destParent.type === 'file') return print("Invalid destination path.");
                destFullPath = parentPath === "" ? `C:/${finalName}` : `C:/${parentPath}/${finalName}`;
            }

            if (srcPath === destFullPath) {
                return print("The file cannot be copied onto itself.");
            }

            const { cloneFSNode, clearSystemProtection } = await import('./fs-utils.js');
            const { copyFileContent } = await import('./fs-db.js');
            const { forceSave } = await import('./fs.js');
            const cloned = cloneFSNode(srcNode);
            clearSystemProtection(cloned);
            await copyFileContent(srcPath, destFullPath);
            destParent[finalName] = cloned;
            await forceSave();
            print(`        1 file(s) copied.`);
            window.dispatchEvent(new Event("fs-updated"));
        }
    },

    rren: {
        desc: 'Renames a file or files (Alias for rename)',
        run(args) { return commands.rename.run(args); }
    },

    echo: {
        desc: 'Displays messages or writes to a file (e.g. echo text > file.txt)',
        async run(args) {
            if (args.length === 0) return print("ECHO is on.");

            const redirIdx = args.indexOf(">");
            const appendIdx = args.indexOf(">>");

            if (redirIdx !== -1 || appendIdx !== -1) {
                const isAppend = appendIdx !== -1;
                const splitIdx = isAppend ? appendIdx : redirIdx;
                const text = args.slice(0, splitIdx).join(" ");
                const targetFilePath = args.slice(splitIdx + 1).join(" ");

                if (!targetFilePath) return print("The syntax of the command is incorrect.");

                const fullPath = normalizePath(targetFilePath);
                const parts = fullPath.replace(/^C:\//, "").split("/");
                const name = parts.pop();
                const parentPath = parts.join("/");
                const parent = parentPath === "" ? resolveFS("") : resolveFS(parentPath);

                if (!parent || parent.type === "file") return print("The system cannot find the path specified.");

                if (!parent[name]) {
                    parent[name] = { type: "file", content: text, size: text.length, lastModified: Date.now() };
                } else if (parent[name].type === "file") {
                    let base = "";
                    if (isAppend) {
                        const raw = await readFileContent(fullPath);
                        base = typeof raw === "string" ? raw : "";
                    }
                    const nextContent = isAppend ? (base ? `${base}\n${text}` : text) : text;
                    parent[name].content = nextContent;
                    parent[name].size = nextContent.length;
                    parent[name].lastModified = Date.now();
                } else {
                    return print("Access is denied.");
                }

                const { forceSave } = await import('./fs.js');
                await forceSave();
                window.dispatchEvent(new Event("fs-updated"));
            } else {
                print(args.join(" "));
            }
        }
    },

    find: {
        desc: 'Searches for a text string in a file',
        async run(args) {
            if (args.length < 2) return print("Usage: find <string> <file>");
            const searchStr = args[0];
            const targetPath = normalizePath(args[1]);
            const node = resolveFS(targetPath.replace(/^C:\//, ""));

            if (!node) return print("File not found");
            if (node.type !== 'file') return print("Access denied");

            print(`---------- ${args[1].toUpperCase()}`);
            const raw = await readFileContent(targetPath);
            const lines = (typeof raw === "string" ? raw : "").split("\n");
            lines.forEach(line => {
                if (line.includes(searchStr)) print(line);
            });
        }
    },

    // --- UNIX・システム系のコマンド ---

    ls: {
        desc: 'List directory contents',
        run(args) {
            const targetPath = normalizePath(args[0] || ".");
            const fsSearchPath = targetPath === "C:/" ? "" : targetPath.replace(/^C:\//, "");
            const node = resolveFS(fsSearchPath);
            if (!node) return print('Path not found');
            if (node.type === 'file') return print(args[0]);
            Object.keys(node)
                .filter(k => !isSystemMetaKey(k) && isChildNodeObject(node[k]))
                .forEach(name => print(name));
        }
    },

    cd: {
        desc: 'Change directory',
        run(args) {
            if (!args[0]) return;
            const targetPath = normalizePath(args[0]);
            const fsSearchPath = targetPath === "C:/" ? "" : targetPath.replace(/^C:\//, "");
            const node = resolveFS(fsSearchPath);
            if (!node || node.type === 'file') return print('Not a directory');
            cwd = targetPath === 'C:/' ? 'C:/' : targetPath.replace(/\/$/, '');
        }
    },

    cat: {
        desc: 'Show file content',
        async run(args) {
            if (!args[0]) return print('Usage: cat <file>');
            const targetPath = normalizePath(args[0]);
            const fsSearchPath = targetPath.replace(/^C:\//, "");
            const node = resolveFS(fsSearchPath);
            if (!node) return print('File not found');
            if (node.type !== 'file') return print('Not a file');
            const raw = await readFileContent(targetPath);
            print(typeof raw === "string" ? raw : "[Binary Data]");
        }
    },

    touch: {
        desc: 'Create an empty file',
        async run(args) {
            if (!args[0]) return print("Usage: touch <file>");
            const fullPath = normalizePath(args[0]);
            const parts = fullPath.replace(/^C:\//, "").split("/");
            const name = parts.pop();
            const parentPath = parts.join("/");
            const parent = parentPath === "" ? resolveFS("") : resolveFS(parentPath);
            if (!parent || parent.type === "file") return print("Invalid parent path");
            if (parent[name]) return print("Already exists");
            parent[name] = { type: "file", content: "", size: 0, lastModified: Date.now() };
            const { forceSave } = await import('./fs.js');
            await forceSave();
            print(`File created: ${name}`);
            window.dispatchEvent(new Event("fs-updated"));
        }
    },

    mkdir: {
        desc: 'Create a new directory',
        async run(args) {
            if (!args[0]) return print("Usage: mkdir <folder>");
            const fullPath = normalizePath(args[0]);
            const parts = fullPath.replace(/^C:\//, "").split("/");
            const name = parts.pop();
            const parentPath = parts.join("/");
            const parent = parentPath === "" ? resolveFS("") : resolveFS(parentPath);
            if (!parent || parent.type === "file") return print("Invalid parent path");
            if (parent[name]) return print("Already exists");
            parent[name] = { type: "folder", lastModified: Date.now() };
            const { forceSave } = await import('./fs.js');
            await forceSave();
            print(`Directory created: ${name}`);
            window.dispatchEvent(new Event("fs-updated"));
        }
    },

    rm: {
        desc: 'Remove a file or directory',
        async run(args) {
            if (!args[0]) return print("Usage: rm <path>");
            const fullPath = normalizePath(args[0]).replace(/\/+$/, "");
            if (!fullPath || fullPath === "C:") return print("Cannot remove root directory");

            const node = resolveFS(fullPath);
            if (!node) return print("File or directory not found");
            if (node.system === true) return print("Access denied: system protected item");

            const { deleteFSNode } = await import('./fs-utils.js');
            const { markDefaultDeleted, forceSave } = await import('./fs.js');

            try {
                await deleteFSNode(fullPath);
                await markDefaultDeleted(fullPath);
                await forceSave();
                print(`Removed: ${fullPath.split("/").pop()}`);
                window.dispatchEvent(new Event("fs-updated"));
            } catch (err) {
                print(`Error: ${err.message}`);
            }
        }
    },

    rename: {
        desc: 'Rename or move a file/directory',
        async run(args) {
            if (args.length < 2) return print("Usage: rename <old_path> <new_path>");

            const srcPath = normalizePath(args[0]);
            if (srcPath === "C:/") return print("Cannot rename root directory");

            const srcParts = srcPath.replace(/^C:\//, "").split("/");
            const srcName = srcParts.pop();
            const srcParentPath = srcParts.join("/");
            const srcParent = srcParentPath === "" ? resolveFS("") : resolveFS(srcParentPath);

            if (!srcParent || !srcParent[srcName]) return print("Source not found");

            const destPath = normalizePath(args[1]);
            const existingDestNode = resolveFS(destPath === "C:/" ? "" : destPath.replace(/^C:\//, ""));

            let destParent, destName, destFullPath;
            if (existingDestNode && existingDestNode.type === "folder") {
                // 移動先に既存フォルダが指定された場合はその配下へ移動
                destParent = existingDestNode;
                destName = srcName;
                destFullPath = destPath === "C:/" ? `C:/${destName}` : `${destPath.replace(/\/$/, "")}/${destName}`;
            } else {
                if (destPath === "C:/") return print("Cannot overwrite root directory");
                const destParts = destPath.replace(/^C:\//, "").split("/");
                destName = destParts.pop();
                const destParentPath = destParts.join("/");
                destParent = destParentPath === "" ? resolveFS("") : resolveFS(destParentPath);
                destFullPath = destParentPath === "" ? `C:/${destName}` : `C:/${destParentPath}/${destName}`;
            }

            if (!destParent || destParent.type === "file") return print("Invalid destination path");
            if (srcPath === destFullPath) return;
            if (destParent[destName]) return print("Destination already exists");

            const targetNode = srcParent[srcName];
            if (targetNode.system === true) return print("Cannot rename or move a system protected item");

            const { cloneFSNode, isDescendantOrSelf, processStorageRecursively } = await import('./fs-utils.js');
            const { moveFileContent } = await import('./fs-db.js');
            const { setBulkUpdating, forceSave, markDefaultDeleted, unmarkDefaultDeleted } = await import('./fs.js');

            if (targetNode.type === "folder" && isDescendantOrSelf(srcPath, destFullPath)) {
                return print("Cannot move a folder into itself or its subfolder");
            }

            const clonedNode = cloneFSNode(targetNode);
            clonedNode.lastModified = Date.now();

            setBulkUpdating(true);
            try {
                if (clonedNode.type === "file" || clonedNode.type === "app") {
                    await moveFileContent(srcPath, destFullPath);
                } else if (clonedNode.type === "folder") {
                    await processStorageRecursively(targetNode, srcPath, destFullPath, false);
                }

                const removed = delete srcParent[srcName];
                if (!removed) {
                    // 削除できなかった場合は実データを元のパスへロールバック
                    if (clonedNode.type === "file" || clonedNode.type === "app") {
                        await moveFileContent(destFullPath, srcPath).catch(() => { });
                    } else if (clonedNode.type === "folder") {
                        await processStorageRecursively(targetNode, destFullPath, srcPath, false).catch(() => { });
                    }
                    return print("Rename failed: source is locked or protected");
                }

                destParent[destName] = clonedNode;
                await markDefaultDeleted(srcPath);
                await unmarkDefaultDeleted(destFullPath);
                await forceSave();
            } finally {
                setBulkUpdating(false);
            }

            print(`Renamed: ${srcName} -> ${destName}`);
            window.dispatchEvent(new Event("fs-updated"));
        }
    },

    mv: {
        desc: 'Move or rename a file/directory (Alias for rename)',
        run(args) { return commands.rename.run(args); }
    },

    tree: {
        desc: 'Show directory tree (Usage: tree [path] [/d: folders only])',
        run(args) {
            // /d または -d オプションが含まれているかを判定し、パスの引数から除外する
            const hasDirFlag = args.includes('/d') || args.includes('-d');
            const cleanArgs = args.filter(arg => arg !== '/d' && arg !== '-d');

            const targetPath = normalizePath(cleanArgs[0] || ".");
            const fsSearchPath = targetPath === "C:/" ? "" : targetPath.replace(/^C:\//, "");
            const root = resolveFS(fsSearchPath);
            if (!root) return print('Path not found');

            function walk(n, depth = 0, ind = '', visited = new WeakSet()) {
                if (!n || typeof n !== "object" || visited.has(n)) return;
                visited.add(n);

                try {
                    Object.entries(n).forEach(([name, val]) => {
                        if (isSystemMetaKey(name) || !isChildNodeObject(val)) return;

                        const isFolder = val.type === 'folder';

                        // フォルダのみ表示フラグが有効な場合で、かつフォルダでない場合はスキップ
                        if (hasDirFlag && !isFolder) return;

                        print(ind + '├─ ' + name);

                        // 子要素がフォルダの場合のみ再帰的に走査
                        if (isFolder) {
                            walk(val, depth + 1, ind + '│  ', visited);
                        }
                    });
                } finally {
                    visited.delete(n);
                }
            }

            print(targetPath);
            walk(root);
        }
    },

    calc: {
        desc: 'Calculate (Safe)',
        run(args) {
            try {
                const expr = args.join('').replace(/[^0-9+\-*/().]/g, '');
                if (!expr) return;
                print(new Function(`return (${expr})`)());
            } catch { print('Invalid expression'); }
        }
    },

    crash: { desc: 'Simulate crash', run() { showBSOD("MANUALLY_INITIATED_CRASH", new Error("User initiated")); } },

    truncate: {
        desc: 'Clear file content',
        async run(args) {
            if (!args[0]) return print("Usage: truncate <file>");
            const targetPath = normalizePath(args[0]);
            const fsSearchPath = targetPath.replace(/^C:\//, "");
            const node = resolveFS(fsSearchPath);
            if (!node) return print("File not found");
            if (node.type !== "file") return print("Not a file");
            node.content = "";
            node.size = 0;
            node.lastModified = Date.now();
            const { forceSave } = await import('./fs.js');
            await forceSave();
            print(`File ${args[0]} cleared.`);
            window.dispatchEvent(new Event("fs-updated"));
        }
    },

    // --- インストール・エディタ系 ---

    install: {
        desc: 'Install an app package folder (Usage: install)',
        async run() {
            const resolvePackageIcon = (rawIcon, fileMap, sanitizeIconFn) => {
                if (typeof rawIcon !== "string" || !rawIcon.trim()) return null;
                const trimmed = rawIcon.trim();

                const normalizedRel = trimmed.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
                const matchedContent = fileMap.get(normalizedRel.toLowerCase());
                if (typeof matchedContent === "string") {
                    if (matchedContent.startsWith("data:image/")) {
                        const cleanImg = sanitizeIconFn(matchedContent);
                        if (!cleanImg) {
                            print(`  [Warn] Icon image '${trimmed}' exceeds 512KB or uses an unsupported format.`);
                        }
                        return cleanImg;
                    }
                    if (normalizedRel.toLowerCase().endsWith(".svg") && matchedContent.trim().startsWith("<")) {
                        try {
                            const bytes = new TextEncoder().encode(matchedContent);
                            let binary = "";
                            bytes.forEach(b => { binary += String.fromCharCode(b); });
                            return sanitizeIconFn(`data:image/svg+xml;base64,${btoa(binary)}`);
                        } catch (_) {
                            return null;
                        }
                    }
                }
                return sanitizeIconFn(trimmed);
            };

            const registerPackageMetadata = async (appName, meta, appIcon, fileMap) => {
                const { registerFileAssociation, sanitizeIcon, exportCustomAssociations } = await import('./file-associations.js');
                const appNodeName = `${appName}.app`;
                const installedAppPath = `C:/Programs/Applications/${appNodeName}`;

                if (meta.fileAssociations && typeof meta.fileAssociations === "object") {
                    for (const [ext, extIconRaw] of Object.entries(meta.fileAssociations)) {
                        try {
                            const resolvedExtIcon = typeof extIconRaw === "string"
                                ? (resolvePackageIcon(extIconRaw, fileMap, sanitizeIcon) || appIcon)
                                : appIcon;
                            registerFileAssociation(ext, installedAppPath, resolvedExtIcon);
                            print(`  [Assoc] ${ext} -> ${appNodeName}`);
                        } catch (assocErr) {
                            print(`  [Warn] Skipped association ${ext}: ${assocErr.message}`);
                        }
                    }
                    const systemFolder = resolveFS("System");
                    if (systemFolder) {
                        const serialized = JSON.stringify(exportCustomAssociations(), null, 2);
                        if (!systemFolder["FileAssociations.json"]) {
                            systemFolder["FileAssociations.json"] = { type: "file", system: true, content: serialized };
                        } else {
                            systemFolder["FileAssociations.json"].content = serialized;
                        }
                    }
                }

                if (meta.desktopShortcut === true) {
                    const desktopFolder = resolveFS("Desktop");
                    if (desktopFolder && !desktopFolder[appNodeName]) {
                        desktopFolder[appNodeName] = {
                            type: "link",
                            target: installedAppPath,
                            ...(appIcon ? { icon: appIcon } : {}),
                            lastModified: Date.now()
                        };
                        print(`  [Shortcut] Desktop/${appNodeName}`);
                    }
                }

                if (meta.settings && typeof meta.settings === "object") {
                    const systemFolder = resolveFS("System");
                    if (systemFolder) {
                        if (!systemFolder["Config.json"]) {
                            systemFolder["Config.json"] = { type: "file", content: "{}" };
                        }
                        const currentConfig = JSON.parse(systemFolder["Config.json"].content || "{}");
                        systemFolder["Config.json"].content = JSON.stringify({ ...currentConfig, ...meta.settings }, null, 2);
                        print("  [System] Global settings updated.");
                    }
                }
            };

            // ★ インストール必須条件ポリシー（必要に応じて配列を増減可能）
            const PACKAGE_INSTALL_POLICY = {
                requiredFiles: ["manifest.json"],
                requiredDirs: ["assets"], // 必須フォルダを増やす例: ["assets", "core"] / 不要なら []
                requirePermissions: true, // false にすると permissions 未記載パッケージも許可
                allowedPermissions: new Set([
                    "fs:read",
                    "fs:write",
                    "settings",
                    "app:launch",
                    "ipc",
                    "window:preview",
                    "system:assoc",
                    "fs:icon",
                    "log",
                    "*"
                ])
            };

            const isRelativeAssetPath = (val) => {
                if (typeof val !== "string" || !val.trim()) return false;
                const trimmed = val.trim();
                if (trimmed.startsWith("data:") || /^https?:\/\//i.test(trimmed)) return false;
                return trimmed.includes("/") || trimmed.includes("\\") || /\.(png|svg|webp|ico|jpg|jpeg|gif)$/i.test(trimmed);
            };

            const normalizePackageRelPath = (rawPath) => {
                return String(rawPath || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
            };

            const validateInstallPackage = (fileEntries, manifestRawText, validateNameFn, targetAppsFolder) => {
                const errors = [];
                const filePathSet = new Set();
                const dirPathSet = new Set();

                // 1. パス安全性とファイル・フォルダ集合の構築
                for (const entry of fileEntries) {
                    const rel = normalizePackageRelPath(entry.relPath);
                    if (!rel || rel.split("/").some(seg => seg === ".." || seg === ".")) {
                        errors.push(`不正な相対パスが含まれています: '${entry.relPath}'`);
                        continue;
                    }
                    const lowerRel = rel.toLowerCase();
                    filePathSet.add(lowerRel);

                    const parts = lowerRel.split("/");
                    for (let i = 1; i < parts.length; i++) {
                        dirPathSet.add(parts.slice(0, i).join("/"));
                    }
                }

                // 2. OS共通の必須ファイルチェック
                for (const reqFile of PACKAGE_INSTALL_POLICY.requiredFiles) {
                    const normReq = normalizePackageRelPath(reqFile).toLowerCase();
                    if (!filePathSet.has(normReq)) {
                        errors.push(`必須ファイルが見つかりません: '${reqFile}'`);
                    }
                }

                // 3. OS共通の必須フォルダチェック
                for (const reqDir of PACKAGE_INSTALL_POLICY.requiredDirs) {
                    const normDir = normalizePackageRelPath(reqDir).toLowerCase();
                    if (!dirPathSet.has(normDir)) {
                        errors.push(`必須フォルダ（配下に1つ以上のファイル）が見つかりません: '${reqDir}/'`);
                    }
                }

                // 4. manifest.json のパースと必須スキーマ検証
                let manifestData = null;
                if (typeof manifestRawText !== "string" || !manifestRawText.trim()) {
                    errors.push("manifest.json が存在しないか内容が空です。");
                } else {
                    try {
                        const parsed = JSON.parse(manifestRawText);
                        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                            errors.push("manifest.json のルートは JSON オブジェクトである必要があります。");
                        } else {
                            manifestData = parsed;
                        }
                    } catch (jsonErr) {
                        errors.push(`manifest.json の構文エラー: ${jsonErr.message}`);
                    }
                }

                let safeAppName = "";
                let mainEntry = "";

                if (manifestData) {
                    // name 必須
                    if (typeof manifestData.name !== "string" || !manifestData.name.trim()) {
                        errors.push("manifest.json に必須項目 'name' がありません。");
                    } else {
                        safeAppName = manifestData.name.trim().replace(/\.app$/i, "");
                        const nameErr = validateNameFn(safeAppName);
                        if (nameErr) {
                            errors.push(`manifest.json の 'name' が不正です ('${safeAppName}'): ${nameErr}`);
                        } else if (targetAppsFolder?.[`${safeAppName}.app`]?.system === true) {
                            errors.push(`システム標準アプリ '${safeAppName}.app' と同名のパッケージはインストールできません。`);
                        }
                    }

                    // version 必須（x.y.z 形式）
                    if (typeof manifestData.version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(manifestData.version.trim())) {
                        errors.push("manifest.json に有効な必須項目 'version'（例: 1.0.0）がありません。");
                    }

                    // main 必須＆実ファイル存在確認
                    if (typeof manifestData.main !== "string" || !manifestData.main.trim()) {
                        errors.push("manifest.json に必須項目 'main' がありません。");
                    } else {
                        mainEntry = normalizePackageRelPath(manifestData.main);
                        if (!mainEntry || mainEntry.split("/").some(seg => seg === ".." || seg === ".") || !mainEntry.toLowerCase().endsWith(".js")) {
                            errors.push(`manifest.json の 'main' はパッケージ内の .js ファイルを指定してください: '${manifestData.main}'`);
                        } else if (!filePathSet.has(mainEntry.toLowerCase())) {
                            errors.push(`manifest.json で指定されたエントリファイルが見つかりません: '${mainEntry}'`);
                        }
                    }

                    // permissions 検証
                    if (PACKAGE_INSTALL_POLICY.requirePermissions) {
                        if (!Array.isArray(manifestData.permissions)) {
                            errors.push("manifest.json に必須項目 'permissions'（配列）がありません。");
                        }
                    }
                    if (Array.isArray(manifestData.permissions)) {
                        for (const p of manifestData.permissions) {
                            const perm = String(p || "").trim();
                            if (!PACKAGE_INSTALL_POLICY.allowedPermissions.has(perm)) {
                                errors.push(`manifest.json に不明な権限が指定されています: '${p}'`);
                            }
                        }
                    }

                    // styles で宣言された全CSSの実在確認
                    if (manifestData.styles !== undefined) {
                        const stylesArr = Array.isArray(manifestData.styles)
                            ? manifestData.styles
                            : (typeof manifestData.styles === "string" ? [manifestData.styles] : null);
                        if (!stylesArr) {
                            errors.push("manifest.json の 'styles' は文字列または配列で指定してください。");
                        } else {
                            for (const st of stylesArr) {
                                const normStyle = normalizePackageRelPath(st);
                                if (!normStyle || !filePathSet.has(normStyle.toLowerCase())) {
                                    errors.push(`manifest.json の 'styles' で指定されたファイルが見つかりません: '${st}'`);
                                }
                            }
                        }
                    }

                    // icon がファイルパス指定の場合の実在確認
                    if (isRelativeAssetPath(manifestData.icon)) {
                        const normIcon = normalizePackageRelPath(manifestData.icon);
                        if (!filePathSet.has(normIcon.toLowerCase())) {
                            errors.push(`manifest.json の 'icon' で指定されたファイルが見つかりません: '${manifestData.icon}'`);
                        }
                    }

                    // アプリ独自宣言の必須ファイル・必須フォルダ確認
                    if (Array.isArray(manifestData.requiredFiles)) {
                        for (const rf of manifestData.requiredFiles) {
                            const normRf = normalizePackageRelPath(rf);
                            if (!normRf || !filePathSet.has(normRf.toLowerCase())) {
                                errors.push(`manifest.json の requiredFiles で指定された必須ファイルがありません: '${rf}'`);
                            }
                        }
                    }
                    if (Array.isArray(manifestData.requiredDirs)) {
                        for (const rd of manifestData.requiredDirs) {
                            const normRd = normalizePackageRelPath(rd);
                            if (!normRd || !dirPathSet.has(normRd.toLowerCase())) {
                                errors.push(`manifest.json の requiredDirs で指定された必須フォルダがありません: '${rd}/'`);
                            }
                        }
                    }
                }

                return {
                    ok: errors.length === 0,
                    errors,
                    manifestData,
                    safeAppName,
                    mainEntry
                };
            };

            print("フォルダ選択ダイアログを開いています...");

            return new Promise((resolve) => {
                const input = document.createElement("input");
                input.type = "file";
                input.webkitdirectory = true;
                input.directory = true;
                input.multiple = true;
                input.style.display = "none";
                document.body.appendChild(input);

                let isFinished = false;
                let isHandlingChange = false;
                let fallbackCancelTimer = null;
                const supportsNativeCancel = "oncancel" in input;

                const cleanup = () => {
                    if (fallbackCancelTimer) {
                        clearTimeout(fallbackCancelTimer);
                        fallbackCancelTimer = null;
                    }
                    window.removeEventListener("focus", handleLegacyFocus);
                    if (input.parentNode) {
                        input.parentNode.removeChild(input);
                    }
                };

                const finish = () => {
                    if (isFinished) return;
                    isFinished = true;
                    cleanup();
                    resolve();
                };

                // モダンブラウザはネイティブ cancel イベントで正確にキャンセル検知（誤爆ゼロ）
                input.addEventListener("cancel", () => {
                    if (isHandlingChange || isFinished) return;
                    print("インストールをキャンセルしました。");
                    finish();
                });

                // cancel イベント非対応ブラウザ専用フォールバック
                const handleLegacyFocus = () => {
                    if (supportsNativeCancel || isHandlingChange || isFinished) return;
                    if (fallbackCancelTimer) clearTimeout(fallbackCancelTimer);
                    fallbackCancelTimer = setTimeout(() => {
                        if (!isHandlingChange && !isFinished && (!input.files || input.files.length === 0)) {
                            print("インストールをキャンセルしました。");
                            finish();
                        }
                    }, 1500);
                };
                if (!supportsNativeCancel) {
                    window.addEventListener("focus", handleLegacyFocus);
                }

                input.addEventListener("change", async (e) => {
                    if (isFinished || isHandlingChange) return;
                    isHandlingChange = true;
                    if (fallbackCancelTimer) {
                        clearTimeout(fallbackCancelTimer);
                        fallbackCancelTimer = null;
                    }

                    const files = Array.from(e.target.files || []);
                    if (files.length === 0) {
                        print("インストールをキャンセルしました。");
                        finish();
                        return;
                    }

                    const { setBulkUpdating, forceSave } = await import('./fs.js');
                    const { ensureDirectory, writeFileContent, deleteFSNode, validateName, importFileSmart } = await import('./fs-utils.js');
                    const { sanitizeIcon } = await import('./file-associations.js');

                    let installedAppLabel = "";

                    setBulkUpdating(true);
                    try {
                        // --- [1/4] パッケージ読み込み＆必須条件の事前検証（FSへ書き込む前に全チェック） ---
                        print(`[1/4] パッケージを読み込み・検証中... (${files.length} ファイル)`);
                        const firstRel = (files[0].webkitRelativePath || files[0].name).replace(/\\/g, "/");
                        const rootFolderName = firstRel.includes("/") ? firstRel.split("/")[0] : "CustomApp";

                        let manifestRawText = null;
                        const fileEntries = [];

                        for (const file of files) {
                            const rawRel = (file.webkitRelativePath || file.name).replace(/\\/g, "/");
                            const relPath = rawRel.startsWith(rootFolderName + "/")
                                ? rawRel.slice(rootFolderName.length + 1)
                                : rawRel;
                            if (!relPath) continue;

                            const content = await importFileSmart(file);
                            fileEntries.push({ relPath, content });

                            if (relPath.toLowerCase() === "manifest.json" && typeof content === "string") {
                                manifestRawText = content;
                            }
                        }

                        const targetFolder = resolveFS("Programs/Applications");
                        if (!targetFolder) throw new Error("C:/Programs/Applications が見つかりません。");

                        const validation = validateInstallPackage(fileEntries, manifestRawText, validateName, targetFolder);
                        if (!validation.ok) {
                            print("[Validation Failed] 必須条件を満たしていないため、インストールを中止しました:");
                            validation.errors.forEach(errMsg => print(`  - ${errMsg}`));
                            throw new Error(`パッケージ必須条件エラー (${validation.errors.length}件)`);
                        }

                        const { manifestData, safeAppName, mainEntry } = validation;

                        // --- [2/4] 仮想FSへの展開（検証通過後のみ実行） ---
                        ensureDirectory("C:/Programs/Packages");
                        const packageRoot = `C:/Programs/Packages/${safeAppName}`;
                        print(`[2/4] 検証完了。ファイルを展開中: ${packageRoot}`);

                        if (resolveFS(packageRoot)) {
                            await deleteFSNode(packageRoot);
                        }
                        ensureDirectory(packageRoot);

                        const fileMap = new Map();

                        for (const entry of fileEntries) {
                            const relPath = normalizePackageRelPath(entry.relPath);
                            const fullFilePath = `${packageRoot}/${relPath}`;
                            const parentDir = fullFilePath.slice(0, fullFilePath.lastIndexOf("/"));
                            ensureDirectory(parentDir);

                            writeFileContent(fullFilePath, entry.content);
                            fileMap.set(relPath.toLowerCase(), entry.content);
                            print(`  + ${relPath}`);
                        }

                        // --- [3/4] ランチャー・アイコン・関連付け登録 ---
                        print(`[3/4] アプリを登録中: ${safeAppName}.app`);
                        let iconCandidate = manifestData.icon || "";
                        if (!iconCandidate) {
                            const autoIconNames = ["icon.png", "icon.svg", "icon.webp", "icon.ico", "assets/icon.png", "assets/icon.svg"];
                            iconCandidate = autoIconNames.find(name => fileMap.has(name)) || "";
                        }

                        const appNodeName = `${safeAppName}.app`;
                        const appIcon = iconCandidate ? resolvePackageIcon(iconCandidate, fileMap, sanitizeIcon) : null;
                        const stylesList = Array.isArray(manifestData.styles)
                            ? manifestData.styles
                            : (typeof manifestData.styles === "string" ? [manifestData.styles] : []);

                        const permissionsList = Array.isArray(manifestData.permissions)
                            ? manifestData.permissions.map(p => String(p).trim()).filter(Boolean)
                            : null;

                        targetFolder[appNodeName] = {
                            type: "app",
                            name: safeAppName,
                            version: manifestData.version || "1.0.0",
                            packageRoot,
                            main: mainEntry,
                            ...(stylesList.length > 0 ? { styles: stylesList } : {}),
                            ...(appIcon ? { icon: appIcon } : {}),
                            ...(manifestData.singleton ? { singleton: true } : {}),
                            ...(manifestData.frameless ? { frameless: true } : {}),
                            ...(permissionsList ? { permissions: permissionsList } : {}),
                            windowOptions: manifestData.windowOptions || {},
                            lastModified: Date.now()
                        };

                        await registerPackageMetadata(safeAppName, manifestData, appIcon, fileMap);
                        installedAppLabel = `${appNodeName} (v${manifestData.version || "1.0.0"})`;
                    } catch (fatalErr) {
                        print(`[Error] インストールに失敗しました: ${fatalErr.message}`);
                    } finally {
                        setBulkUpdating(false);
                    }

                    // --- [4/4] IndexedDB へ保存 ---
                    if (installedAppLabel) {
                        print("[4/4] データベースへ保存中...");
                        window.dispatchEvent(new Event("fs-updated"));
                        try {
                            await forceSave();
                            print(`完了: ${installedAppLabel} をインストールしました。'boot' で起動して利用できます。`);
                        } catch (saveErr) {
                            print(`[Error] 保存に失敗しました: ${saveErr.message}`);
                        }
                    }

                    finish();
                });

                input.click();
            });
        }
    },

    apps: {
        desc: 'List installed package apps (Usage: apps)',
        run() {
            const appsFolder = resolveFS("Programs/Applications");
            if (!appsFolder) return print("Programs/Applications not found.");

            const pkgs = Object.entries(appsFolder).filter(
                ([, val]) => val && typeof val === "object" && val.type === "app" && val.packageRoot
            );

            if (pkgs.length === 0) {
                return print("インストール済みのパッケージアプリはありません。('install' で追加できます)");
            }

            print(`Installed Packages (${pkgs.length}):`);
            pkgs.forEach(([name, node]) => {
                const ver = node.version || "1.0.0";
                print(`  ${name.padEnd(24)} v${ver.padEnd(8)} ${node.packageRoot}`);
            });
        }
    },

    uninstall: {
        desc: 'Uninstall a package app (Usage: uninstall <AppName>)',
        async run(args) {
            const rawName = args.join(" ").trim();
            if (!rawName) return print("Usage: uninstall <AppName>");

            const baseName = rawName.replace(/\.app$/i, "");
            const appNodeName = `${baseName}.app`;
            const appsFolder = resolveFS("Programs/Applications");
            const appNode = appsFolder?.[appNodeName];

            if (!appNode || appNode.type !== "app") {
                return print(`アプリ '${appNodeName}' が見つかりません。'apps' で名前を確認してください。`);
            }
            if (appNode.system === true) {
                return print(`'${appNodeName}' はシステム標準アプリのためアンインストールできません。`);
            }

            const { setBulkUpdating, forceSave } = await import('./fs.js');
            const { deleteFSNode } = await import('./fs-utils.js');
            const packageRoot = appNode.packageRoot;

            setBulkUpdating(true);
            try {
                print(`[1/3] ランチャーを削除中: C:/Programs/Applications/${appNodeName}`);
                delete appsFolder[appNodeName];

                if (packageRoot && resolveFS(packageRoot)) {
                    print(`[2/3] パッケージフォルダを削除中: ${packageRoot}`);
                    await deleteFSNode(packageRoot);
                }

                const desktop = resolveFS("Desktop");
                if (desktop?.[appNodeName]?.type === "link") {
                    delete desktop[appNodeName];
                    print(`  - デスクトップショートカットを削除しました: ${appNodeName}`);
                }
            } finally {
                setBulkUpdating(false);
            }

            print("[3/3] データベースへ保存中...");
            await forceSave();
            window.dispatchEvent(new Event("fs-updated"));
            print(`完了: '${appNodeName}' をアンインストールしました。`);
        }
    },

    add: {
        desc: 'Alias for install (Usage: add Programs)',
        async run(args) {
            const target = (args[0] || "").toLowerCase();
            if (target && target !== "programs") {
                return print("Usage: install  (または add Programs)");
            }
            return await commands.install.run();
        }
    },

    edit: {
        desc: 'Edit text file (:wq to save, :e <line> <text> to edit)',
        async run(args) {
            const file = args[0];
            if (!file) return print("Usage: edit <file>");

            const targetPath = normalizePath(file);
            const fsSearchPath = targetPath.replace(/^C:\//, "");
            let node = resolveFS(fsSearchPath);

            if (!node) {
                print("File not found, creating...");
                const parts = fsSearchPath.split("/");
                const fileName = parts.pop();
                const parentPath = parts.join("/");

                const parent = parentPath === "" ? resolveFS("") : resolveFS(parentPath);

                if (!parent || parent.type === "file") {
                    return print(`Error: Directory not found.`);
                }

                parent[fileName] = { type: "file", content: "" };
                node = parent[fileName];
                window.dispatchEvent(new Event("fs-updated"));
            }

            if (node.type !== "file") return print("Not a file");

            print("---- Editor (type :wq to save, :e <line> <text> to edit) ----");
            const rawContent = await readFileContent(targetPath);
            let editorBuffer = typeof rawContent === "string" && rawContent ? rawContent.split("\n") : [];
            editorBuffer.forEach(line => print(line));

            return new Promise(resolve => {
                function editorPrompt() {
                    const lineDiv = document.createElement('div');
                    lineDiv.innerHTML = `<input class="edit-cmd" autocomplete="off" style="background:transparent; color:inherit; border:none; outline:none; width:90%; font-family:inherit; font-size:inherit;">`;
                    screen.appendChild(lineDiv);
                    scrollToBottom();

                    const input = lineDiv.querySelector('.edit-cmd');
                    input.focus();

                    input.onkeydown = async e => {
                        if (e.key === 'Enter') {
                            const line = input.value;
                            screen.removeChild(lineDiv);

                            if (line === ":wq") {
                                node.content = editorBuffer.join("\n");
                                node.lastModified = Date.now();
                                const { forceSave } = await import('./fs.js');
                                await forceSave();
                                print("Saved.");
                                window.dispatchEvent(new Event("fs-updated"));
                                resolve();
                                return;
                            }

                            const editMatch = line.match(/^:e\s+(\d+)\s+(.+)$/);
                            if (editMatch) {
                                const num = Number(editMatch[1]) - 1;
                                const newText = editMatch[2];
                                if (num < 0 || num >= editorBuffer.length) {
                                    print("Invalid line number");
                                } else {
                                    editorBuffer[num] = newText;
                                    print(`Line ${num + 1} updated: ${newText}`);
                                }
                            } else {
                                editorBuffer.push(line);
                                print(line);
                            }
                            editorPrompt();
                        }
                    };

                    lineDiv.onclick = e => {
                        e.stopPropagation();
                        input.focus();
                    };
                }

                editorPrompt();
            });
        }
    },




    scanfilesystem: {
        desc: 'Check the file system & DB key structure for errors (Usage: scanfilesystem [path])',
        async run(args) {
            print("Nexser Corp for Nexser OS v0.2.0 - Fast Structure Scanner");

            const targetPathArg = args[0] || "C:/";
            const targetPath = normalizePath(targetPathArg);
            const targetPrefix = targetPath === "C:/" ? "C:" : targetPath.replace(/\/$/, "");
            const fsSearchPath = targetPath === "C:/" ? "" : targetPath.replace(/^C:\//, "");
            const targetNode = resolveFS(fsSearchPath);

            if (!targetNode) {
                return print(`Error: The system cannot find the path specified: ${targetPathArg}`);
            }

            print(`Target: ${targetPath}\n`);

            // 全工程を統合表示するテキスト進捗バーノード
            const progressNode = document.createTextNode('');
            screen.appendChild(progressNode);
            scrollToBottom();

            const BAR_WIDTH = 24;
            const updateProgress = (percent, statusText) => {
                const clamped = Math.max(0, Math.min(100, Math.round(percent)));
                const filled = Math.round((clamped / 100) * BAR_WIDTH);
                const bar = '█'.repeat(filled) + '░'.repeat(BAR_WIDTH - filled);
                progressNode.nodeValue = `[${bar}] ${String(clamped).padStart(3)}% | ${statusText}\n`;
                scrollToBottom();
            };

            const repairLogs = [];
            let errorCount = 0;
            let fixedCount = 0;
            let needsFullSync = false;

            // 1. コアディレクトリ構造チェック (0% -> 15%)
            updateProgress(5, "Checking core directory structure...");
            const { FS, forceSave } = await import('./fs.js');
            const { openDB } = await import('./db.js');

            if (!FS["C:"] || FS["C:"].type !== "folder") {
                FS["C:"] = { type: "folder", system: true };
                errorCount++;
                fixedCount++;
                needsFullSync = true;
                repairLogs.push("[Repaired] Recreated root drive C:");
            }
            for (const dir of ["System", "Desktop", "Programs", "StartMenu", "Trash"]) {
                if (!FS["C:"][dir] || FS["C:"][dir].type !== "folder") {
                    FS["C:"][dir] = { type: "folder", system: true };
                    errorCount++;
                    fixedCount++;
                    needsFullSync = true;
                    repairLogs.push(`[Repaired] Recreated missing system folder: C:/${dir}`);
                }
            }
            updateProgress(15, "Core directory structure verified.");

            // 2. IndexedDB キー一覧の取得・実データは一切読み込まない (15% -> 35%)
            updateProgress(20, "Reading IndexedDB key index (kv / files)...");
            const db = await openDB();
            const { kvKeys, fileKeys } = await new Promise((resolve, reject) => {
                const tx = db.transaction(["kv", "files"], "readonly");
                const kvReq = tx.objectStore("kv").getAllKeys();
                const fileReq = tx.objectStore("files").getAllKeys();
                let k = [], f = [];
                kvReq.onsuccess = () => { k = kvReq.result; };
                fileReq.onsuccess = () => { f = fileReq.result; };
                tx.oncomplete = () => resolve({ kvKeys: k, fileKeys: f });
                tx.onerror = () => reject(tx.error);
            });

            const kvNodeSet = new Set(
                kvKeys
                    .filter(k => typeof k === "string" && k.startsWith("fs_node:"))
                    .map(k => k.slice("fs_node:".length))
            );
            const fileKeySet = new Set(fileKeys.filter(k => typeof k === "string"));
            updateProgress(35, `IndexedDB keys loaded (kv: ${kvNodeSet.size}, files: ${fileKeySet.size})`);

            // 3. 対象ノード一覧の収集 (35% -> 45%)
            updateProgress(40, `Collecting nodes under ${targetPath}...`);
            const items = [];
            const stats = { folders: 0, files: 0, externalFiles: 0, apps: 0, links: 0, brokenLinks: 0, unsyncedKv: 0 };

            const collectItems = (node, currentPath, visited = new WeakSet()) => {
                if (!node || typeof node !== "object" || visited.has(node)) return;
                visited.add(node);

                if (!kvNodeSet.has(currentPath)) {
                    stats.unsyncedKv++;
                }

                for (const [name, val] of Object.entries(node)) {
                    if (!val || typeof val !== "object" || Array.isArray(val) || val instanceof Blob || val instanceof ArrayBuffer) continue;
                    if (typeof val.type !== "string") continue;

                    const itemPath = `${currentPath}/${name}`;
                    items.push({ path: itemPath, node: val });
                    if (val.type === "folder") {
                        collectItems(val, itemPath, visited);
                    } else if (!kvNodeSet.has(itemPath)) {
                        stats.unsyncedKv++;
                    }
                }
            };

            if (targetNode.type && targetNode.type !== "folder") {
                items.push({ path: targetPrefix, node: targetNode });
                if (!kvNodeSet.has(targetPrefix)) stats.unsyncedKv++;
            } else {
                collectItems(targetNode, targetPrefix);
            }

            // 4. ノード構造・リンク整合性スキャン (45% -> 90%)
            const totalItems = items.length;
            const yieldInterval = Math.max(50, Math.floor(totalItems / 20));

            for (let i = 0; i < totalItems; i++) {
                const { path: itemPath, node: item } = items[i];

                if (item.type === "folder") {
                    stats.folders++;
                } else if (item.type === "file") {
                    stats.files++;
                    if (item.content === "__EXTERNAL_DATA__") {
                        stats.externalFiles++;
                        if (!fileKeySet.has(itemPath)) {
                            errorCount++;
                            item.content = "";
                            item.size = 0;
                            fixedCount++;
                            repairLogs.push(`[Repaired] Missing DB key for external file: ${itemPath}`);
                        }
                    } else if (typeof item.content !== "string") {
                        item.content = "";
                        item.size = 0;
                        fixedCount++;
                        repairLogs.push(`[Repaired] Normalized invalid content: ${itemPath}`);
                    }
                } else if (item.type === "app") {
                    stats.apps++;
                    if (item.content === "__EXTERNAL_DATA__") {
                        stats.externalFiles++;
                        if (!fileKeySet.has(itemPath)) {
                            errorCount++;
                            item.content = "";
                            item.size = 0;
                            fixedCount++;
                            repairLogs.push(`[Repaired] Missing DB key for external app: ${itemPath}`);
                        }
                    }
                    if (item.packageRoot) {
                        const pkgRelRoot = item.packageRoot.replace(/^C:\//, "");
                        const pkgNode = resolveFS(pkgRelRoot);
                        const manifestNode = pkgNode ? resolveFS(`${pkgRelRoot}/manifest.json`) : null;
                        const mainRel = (item.main || "main.js").replace(/^\/+/, "");
                        const mainNode = pkgNode ? resolveFS(`${pkgRelRoot}/${mainRel}`) : null;
                        if (!pkgNode || pkgNode.type !== "folder") {
                            errorCount++;
                            repairLogs.push(`[Error] Missing package folder for app: ${itemPath} -> ${item.packageRoot}`);
                        } else {
                            if (!manifestNode || manifestNode.type !== "file") {
                                errorCount++;
                                repairLogs.push(`[Error] Missing manifest.json for package app: ${item.packageRoot}/manifest.json`);
                            }
                            if (!mainNode || mainNode.type !== "file") {
                                errorCount++;
                                repairLogs.push(`[Error] Missing package main file: ${item.packageRoot}/${mainRel}`);
                            }
                        }
                    } else if (!item.entry) {
                        errorCount++;
                        repairLogs.push(`[Error] Deprecated single-file app or missing packageRoot/entry: ${itemPath}`);
                    }
                } else if (item.type === "link") {
                    stats.links++;
                    const linkTarget = typeof item.target === "string" ? item.target.replace(/^C:\//, "") : "";
                    if (!item.target || !resolveFS(linkTarget)) {
                        stats.brokenLinks++;
                        repairLogs.push(`[Notice] Broken link: ${itemPath} -> ${item.target || "(none)"}`);
                    }
                }

                if (i % yieldInterval === 0 || i === totalItems - 1) {
                    const scanPct = 45 + Math.round(((i + 1) / Math.max(1, totalItems)) * 45);
                    updateProgress(scanPct, `Scanning nodes (${i + 1}/${totalItems}): ${itemPath}`);
                    await new Promise(r => requestAnimationFrame(r));
                }
            }

            if (stats.unsyncedKv > 0) {
                needsFullSync = true;
                fixedCount += stats.unsyncedKv;
                repairLogs.push(`[Repaired] Re-queued ${stats.unsyncedKv} unsynced KV node(s).`);
            }

            // 5. 修復内容のDB保存 (90% -> 100%)
            if (fixedCount > 0 || needsFullSync) {
                updateProgress(95, "Committing structure repairs to IndexedDB...");
                window.dispatchEvent(new Event("fs-updated"));
                try {
                    await forceSave(needsFullSync);
                    repairLogs.push("[System] Structure changes saved to IndexedDB.");
                } catch (e) {
                    console.warn("Failed to auto-save after scanfilesystem:", e);
                    repairLogs.push(`[Error] Auto-save failed: ${e.message}`);
                }
            }

            updateProgress(100, `Completed (${totalItems}/${totalItems} nodes checked)`);

            if (repairLogs.length > 0) {
                print("");
                repairLogs.forEach(log => print(`  ${log}`));
            }

            print("\n----------------------------------------");
            print(`Scan completed on ${targetPath}:`);
            print(`Folders       : ${stats.folders}`);
            print(`Files         : ${stats.files} (External DB: ${stats.externalFiles})`);
            print(`Apps / Links  : ${stats.apps} apps / ${stats.links} links${stats.brokenLinks > 0 ? ` (Broken: ${stats.brokenLinks})` : ""}`);
            print(`DB Keys       : kv=${kvNodeSet.size} nodes / files=${fileKeySet.size} keys`);
            print(`Total Checked : ${totalItems} nodes`);
            print(`Errors Found  : ${errorCount}`);
            print(`Repaired      : ${fixedCount}`);
            print(`Target status : ${errorCount === 0 ? "Healthy" : (fixedCount >= errorCount ? "Repaired" : "Needs Attention")}`);
            print("----------------------------------------\n");
        }
    }

};

// ===== Prompt & Executor =====
// ===== Prompt & Executor =====
function focusCmdInput() {
    if (!screen || screen.style.display === 'none') return;
    const input = screen.querySelector('#cmd');
    if (input) {
        input.disabled = false;
        input.readOnly = false;
        input.focus();
    }
}

export function prompt() {
    if (!screen || screen.style.display === 'none') return;
    // 古い入力行やID重複を完全に除去
    screen.querySelectorAll('#input-line').forEach(el => el.remove());

    const line = document.createElement('div');
    line.id = 'input-line';
    line.appendChild(document.createTextNode(`${cwd}> `));

    const cmdInput = document.createElement('input');
    cmdInput.id = 'cmd';
    cmdInput.autocomplete = 'off';
    cmdInput.spellcheck = false;
    cmdInput.style.cssText = 'background:transparent; color:inherit; border:none; outline:none; font:inherit; width:calc(100% - 80px); min-width:120px;';
    line.appendChild(cmdInput);

    screen.appendChild(line);
    scrollToBottom();
    const input = line.querySelector('#cmd');
    focusCmdInput();
    requestAnimationFrame(focusCmdInput);

    input.onkeydown = e => {
        if (e.key === 'Enter') {
            const cmd = input.value.trim();
            if (cmd) { history.push(cmd); hIndex = history.length; }
            if (line.parentNode === screen) screen.removeChild(line);
            print(`${cwd}> ${cmd}`);
            exec(cmd);
        }
        if (e.key === 'ArrowUp') { hIndex = Math.max(0, hIndex - 1); input.value = history[hIndex] || ''; }
        if (e.key === 'ArrowDown') { hIndex = Math.min(history.length, hIndex + 1); input.value = history[hIndex] || ''; }
        if (e.key === 'Tab') {
            e.preventDefault();
            const value = input.value.trim().toLowerCase();
            if (!value) return;
            const hits = Object.keys(commands).filter(c => c.startsWith(value));
            if (hits.length === 1) input.value = hits[0] + ' ';
            else if (hits.length > 1) { const prefix = commonPrefix(hits); if (prefix.length > value.length) input.value = prefix; }
        }
    };
}

async function runSilent(cmdLine) {
    if (!cmdLine || cmdLine.startsWith('//')) return;
    const tokens = cmdLine.match(/"[^"]+"|\S+/g) || [];
    const name = (tokens.shift() || '').toLowerCase();
    const args = tokens.map(t => t.replace(/^"|"$/g, ''));
    if (commands[name]) {
        try { await commands[name].run(args); } catch (err) { print(`Error: ${err.message}`); }
    } else if (name) { print(`Command not found: ${name}`); }
}

async function exec(cmdLine) {
    await runSilent(cmdLine);
    if (screen && screen.style.display !== 'none') prompt();
}

// ===== Screen Control =====
export function showPromptScreen(logoffMessage = '') {
    document.getElementById('boot-input-shield')?.remove();
    document.getElementById('logoff-input-shield')?.remove();
    document.getElementById('screensaver-layer')?.remove();
    document.querySelectorAll('.modal-overlay').forEach(el => el.remove());
    screen.style.display = 'block';
    const root = document.getElementById('os-root');
    if (root) {
        root.style.display = 'none';
        root.innerHTML = '';
    }
    document.querySelectorAll('.window').forEach(w => w.remove());
    resetWindowIdCounter();
    window.nexser = window.nexser || {};
    window.nexser.isLoggingOff = false;
    window.nexser.isBooting = false;
    if (logoffMessage) print(logoffMessage);
    prompt();
    setTimeout(focusCmdInput, 50);
}

// ===== Boot Sequence =====
let isBootingOS = false;

export async function bootOS() {
    if (isBootingOS || isCliHalted) return;
    isBootingOS = true;

    try {
        print("\nBoot sequence started...\n");
        const kernel = await import('./kernel.js');
        await kernel.bootKernelSequenceAsync({
            screen,
            initFS,
            loadSetting,
            initScreensaver,
            print
        });
    } catch (e) {
        if (screen) screen.style.display = 'block';
        let root = document.getElementById('os-root');
        if (!root) {
            root = document.createElement('div');
            root.id = 'os-root';
            document.body.appendChild(root);
        }
        root.style.display = 'none';
        print(`\n[Boot Error] ${e.message}`);
        print("Type 'scanfilesystem' to repair, or 'boot' to retry.\n");
        prompt();
    } finally {
        isBootingOS = false;
    }
}

// ===== 単一インスタンス起動ロック（複数タブ同時書き込みによるDB破損防止） =====
function acquireSingleInstanceLock() {
    if (typeof navigator === "undefined" || !navigator.locks || typeof navigator.locks.request !== "function") {
        return Promise.resolve(true);
    }
    return new Promise((resolve) => {
        let settled = false;
        navigator.locks.request("nexser_os_single_instance", { ifAvailable: true }, (lock) => {
            if (!lock) {
                if (!settled) {
                    settled = true;
                    resolve(false);
                }
                return;
            }
            if (!settled) {
                settled = true;
                resolve(true);
            }
            // タブが閉じられるかリロードされるまでロックを保持し続ける
            return new Promise(() => { });
        }).catch(() => {
            if (!settled) {
                settled = true;
                resolve(true);
            }
        });
    });
}

// ===== BIOS (ページロード時) =====
(async function initBIOS() {
    // 1. BIOS起動メッセージ表示
    const lines = [document.title, "Copyright (C) 2026 Nexser Corp.", ""];
    for (const line of lines) {
        print(line);
    }

    // 1.5. 別タブでの二重起動を検知した場合はストレージ保護のためブートを遮断
    const hasInstanceLock = await acquireSingleInstanceLock();
    if (!hasInstanceLock) {
        isCliHalted = true;
        try {
            const [{ setFSReadOnly }, { setStorageHalted }] = await Promise.all([
                import('./fs.js'),
                import('./fs-db.js')
            ]);
            setFSReadOnly(true);
            setStorageHalted(true);
        } catch (_) { }

        print("[Protection] Nexser OS はすでに別のタブまたはウィンドウで実行中です。");
        print("データ破損を防ぐため、このタブからの起動とストレージ書き込みを停止しました。");
        print("元のタブを閉じてから、下のボタンで再試行してください。\n");

        const retryBtn = document.createElement("button");
        retryBtn.textContent = "再試行 (リロード)";
        retryBtn.style.cssText = "margin-top:8px; padding:4px 12px; font-family:inherit; font-size:13px; cursor:pointer;";
        retryBtn.addEventListener("click", () => location.reload());
        screen?.appendChild(retryBtn);
        return;
    }

    // 2. 全DBロード(initFS)より先に AUTOBOOT.CFG の1キーだけを最優先チェック
    const { fastCheckAutoBoot } = await import('./fs-db.js');
    const autoBootContent = await fastCheckAutoBoot();
    const script = autoBootContent
        ? autoBootContent
            .split('\n')
            .map(s => s.trim())
            .filter(line => line && !line.startsWith('//') && !line.startsWith('#'))
        : [];
    const isBootCmd = line => {
        const trimmed = line.toLowerCase();
        return trimmed === 'boot' || trimmed.startsWith('boot ');
    };
    const hasBoot = script.some(isBootCmd);

    if (hasBoot) {
        print("Booting Nexser OS...");
        try {
            const preBootCommands = script.filter(line => !isBootCmd(line));
            if (preBootCommands.length > 0) {
                await initFS();
                for (const line of preBootCommands) {
                    if (line.toLowerCase().includes('crash')) {
                        print(`[Security] Blocked suspicious command in AUTOBOOT.CFG: ${line}`);
                        continue;
                    }
                    print(`${cwd}> ${line}`);
                    await runSilent(line);
                }
            }

            // boot を最優先実行し、残りのDB読み込みと初期化はプログレスバーウィンドウ内で進行
            isSystemVerified = true;
            await bootOS();
            return;
        } catch (e) {
            screen.style.display = 'block';
            const root = document.getElementById('os-root');
            if (root) root.style.display = 'none';
            print(`\n[Boot Error] Failed to start: ${e.message}`);
            print("Type 'scanfilesystem' to repair, or 'boot' to retry.\n");
            prompt();
        }
    } else {
        // 既存インストール環境であれば、CUIコマンド操作による上書き消失を防ぐため先にFSをマウントする
        if (localStorage.getItem("nexser_installed") === "true") {
            try {
                await initFS();
            } catch (e) {
                print(`[Warning] Failed to mount existing FS: ${e.message}`);
            }
        }
        prompt();
    }
})();

window.addEventListener('nexser-bsod', () => {
    isCliHalted = true;
    const input = screen?.querySelector('#cmd');
    if (input) {
        input.disabled = true;
        input.blur();
    }
});

function bindScreenFocus() {
    if (!screen) return;

    // #screen だけでなく、CUI表示中の画面全体のクリック・タップで #cmd へフォーカスを復元する
    document.addEventListener('click', () => {
        if (isCliHalted || screen.style.display === 'none') return;
        const selection = window.getSelection();
        if (selection && selection.toString().length > 0) return;
        focusCmdInput();
    });

    // フォーカスが外れた状態でキーが押された場合も自動フォーカスして入力を取りこぼさない
    document.addEventListener('keydown', (e) => {
        if (isCliHalted || screen.style.display === 'none') return;
        const active = document.activeElement;
        if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) return;
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        focusCmdInput();
    });
}
bindScreenFocus();

export function resetSystemVerification() {
    isSystemVerified = false;
}