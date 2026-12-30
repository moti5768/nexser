// explorer.worker.js
const IGNORED_METADATA_KEYS = new Set([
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

function calcNodeSizeWorker(node, path = "", visited = new WeakSet()) {
    if (!node || typeof node !== "object" || visited.has(node)) return 0;
    visited.add(node);

    try {
        if (node.type === "file" || node.type === "app") {
            if (node.content instanceof Blob) {
                return node.content.size;
            }
            if (node.content instanceof ArrayBuffer || ArrayBuffer.isView(node.content)) {
                return node.content.byteLength || 0;
            }
            if (typeof node.content === "string" && node.content !== "__EXTERNAL_DATA__") {
                return node.content.length;
            }
            if (typeof node.size === "number" && Number.isFinite(node.size) && node.size >= 0) {
                return node.size;
            }
            return 0;
        }
        if (node.type === "link") {
            return typeof node.target === "string" ? node.target.length : 0;
        }
        if (node.type === "folder") {
            let total = 0;
            for (const key of Object.keys(node)) {
                if (IGNORED_METADATA_KEYS.has(key)) continue;
                const childNode = node[key];
                if (childNode && typeof childNode === "object") {
                    total += calcNodeSizeWorker(childNode, path ? `${path}/${key}` : key, visited);
                }
            }
            return total;
        }
    } catch (e) {
        return typeof node?.size === "number" ? node.size : 0;
    } finally {
        visited.delete(node);
    }
    return 0;
}

self.onmessage = (e) => {
    const { type, payload, id } = e.data || {};
    if (type === "CALC_SIZE") {
        const size = calcNodeSizeWorker(payload?.node, payload?.path, new WeakSet());
        self.postMessage({ id, size });
    }
};