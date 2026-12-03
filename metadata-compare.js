const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function equalJson(left, right) {
    if (left === right) return true;
    if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
    if (Array.isArray(left) !== Array.isArray(right)) return false;
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length
        && keys.every(key => Object.hasOwn(right, key) && equalJson(left[key], right[key]));
}

// Compare JSON data only; key order is irrelevant, array order and missing keys
// remain meaningful. No values or metadata key names are returned to diagnostics.
export function metadataRelation(incoming, stored) {
    if (!object(incoming) || !object(stored)) return 'unavailable';
    try {
        const keys = Object.keys(incoming);
        if (!keys.every(key => Object.hasOwn(stored, key) && equalJson(incoming[key], stored[key]))) return 'different';
        return keys.length === Object.keys(stored).length ? 'same' : 'subset';
    } catch (_) { return 'unavailable'; }
}

export function copyMetadata(chat, group = false) {
    if (group || !object(chat?.[0]?.chat_metadata)) return null;
    try { return JSON.parse(JSON.stringify(chat[0].chat_metadata)); }
    catch (_) { return null; }
}
