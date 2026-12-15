import { disposeEffect } from './signal.js'

/**
 * Keyed list reconciliation shared by compiled templates (hFor), string templates
 * (directives.js processFor) and the public reconcile().
 *
 * Vue's algorithm with Fusée's fast paths:
 * 1. empty -> N: rows are built in a DocumentFragment and inserted once;
 * 2. the common prefix and suffix are matched by key and only updated;
 * 3. if only additions are left (append, insert), they are built in a fragment and inserted once;
 * 4. if only removals are left, just those rows are removed;
 * 5. two rows that traded places are swapped directly;
 * 6. if no old row is reused (replace), the old rows are cleared in bulk and the new ones built
 *    in a fragment;
 * 7. otherwise a Map is built for the middle only, and the longest increasing subsequence
 *    (on Int32Arrays) decides which rows stay put; the others are moved or created.
 *
 * `ops` adapts it to each caller's row objects (entries):
 *   create(item, index) -> entry      build a row (not inserted yet)
 *   update(entry, item, index)        a kept row receives its new item and index
 *   insert(parent, entry, ref)        insert or move a row before ref (null = at the end)
 *   remove(entry)                     dispose a row and take it out of the DOM
 *   node(entry) -> Node               the row's DOM node, used as a reference point
 *   clearAll?(parent, entries)        optional: dispose and remove all rows at once
 * `oldItems` (optional) are the items the old rows last got: a kept row whose item is the
 * same object is not updated at all, so an unchanged row costs one comparison.
 * Returns the new entries, in the order of `newKeys`.
 */
export function reconcileKeyed(parent, anchor, oldEntries, oldKeys, newKeys, items, ops, oldItems = null) {
    const oldLen = oldEntries.length
    const newLen = newKeys.length

    if (newLen === 0) {
        if (oldLen > 0) clearAll(parent, oldEntries, ops)
        return []
    }
    if (oldLen === 0) {
        return createRange(parent, anchor, items, 0, newLen - 1, new Array(newLen), ops)
    }

    // Common prefix and suffix: same key, same row.
    let start = 0
    while (start < oldLen && start < newLen && oldKeys[start] === newKeys[start]) {
        if (oldItems === null || oldItems[start] !== items[start]) ops.update(oldEntries[start], items[start], start)
        start++
    }
    let oldEnd = oldLen - 1
    let newEnd = newLen - 1
    while (oldEnd >= start && newEnd >= start && oldKeys[oldEnd] === newKeys[newEnd]) {
        if (oldItems === null || oldItems[oldEnd] !== items[newEnd]) ops.update(oldEntries[oldEnd], items[newEnd], newEnd)
        oldEnd--
        newEnd--
    }

    const result = new Array(newLen)
    for (let i = 0; i < start; i++) result[i] = oldEntries[i]
    for (let i = newEnd + 1, j = oldEnd + 1; i < newLen; i++, j++) result[i] = oldEntries[j]

    if (start > oldEnd) {
        // Only additions left.
        if (start <= newEnd) {
            const ref = newEnd + 1 < newLen ? ops.node(result[newEnd + 1]) : anchor
            createRange(parent, ref, items, start, newEnd, result, ops)
        }
        return result
    }
    if (start > newEnd) {
        // Only removals left.
        for (let i = start; i <= oldEnd; i++) ops.remove(oldEntries[i])
        return result
    }

    // Two rows that traded places, everything between them unchanged.
    if (oldEnd - start === newEnd - start && oldEnd > start &&
        oldKeys[start] === newKeys[newEnd] && oldKeys[oldEnd] === newKeys[start]) {
        let same = true
        for (let i = start + 1; i < oldEnd; i++) {
            if (oldKeys[i] !== newKeys[i]) { same = false; break }
        }
        if (same) {
            const first = oldEntries[start]
            const last = oldEntries[oldEnd]
            const afterLast = ops.node(last).nextSibling
            ops.insert(parent, last, ops.node(first))
            ops.insert(parent, first, afterLast)
            ops.update(last, items[start], start)
            ops.update(first, items[newEnd], newEnd)
            result[start] = last
            result[newEnd] = first
            for (let i = start + 1; i < oldEnd; i++) {
                if (oldItems === null || oldItems[i] !== items[i]) ops.update(oldEntries[i], items[i], i)
                result[i] = oldEntries[i]
            }
            return result
        }
    }

    // Middle: map the new keys, then find each old row's new position.
    const count = newEnd - start + 1
    const newIndexOfKey = new Map()
    for (let i = start; i <= newEnd; i++) newIndexOfKey.set(newKeys[i], i)

    // newToOld[i] = old index + 1 of the row reused at new index start + i; 0 = create it.
    const newToOld = new Int32Array(count)
    let moved = false
    let maxNewIndex = 0
    let reused = 0
    const removed = []
    for (let i = start; i <= oldEnd; i++) {
        const j = reused < count ? newIndexOfKey.get(oldKeys[i]) : undefined
        // A duplicate old key whose slot is already taken is removed, not leaked.
        if (j === undefined || newToOld[j - start] !== 0) {
            removed.push(oldEntries[i])
            continue
        }
        newToOld[j - start] = i + 1
        if (j >= maxNewIndex) maxNewIndex = j
        else moved = true
        ops.update(oldEntries[i], items[j], j)
        result[j] = oldEntries[i]
        reused++
    }

    if (reused === 0) {
        // Nothing reused (replace): clear the middle, then build it in one fragment.
        if (start === 0 && oldEnd === oldLen - 1) clearAll(parent, removed, ops)
        else for (const entry of removed) ops.remove(entry)
        const ref = newEnd + 1 < newLen ? ops.node(result[newEnd + 1]) : anchor
        return createRange(parent, ref, items, start, newEnd, result, ops)
    }

    for (const entry of removed) ops.remove(entry)

    const stable = moved ? longestIncreasingSubsequence(newToOld) : null
    let s = stable ? stable.length - 1 : -1
    for (let i = count - 1; i >= 0; i--) {
        const index = start + i
        const ref = index + 1 < newLen ? ops.node(result[index + 1]) : anchor
        if (newToOld[i] === 0) {
            const entry = ops.create(items[index], index)
            result[index] = entry
            ops.insert(parent, entry, ref)
        } else if (moved) {
            if (s >= 0 && stable[s] === i) s--
            else ops.insert(parent, result[index], ref)
        }
    }
    return result
}

/** Builds rows from..to into a fragment, inserts it before ref once, and fills `result`. */
function createRange(parent, ref, items, from, to, result, ops) {
    const fragment = document.createDocumentFragment()
    for (let i = from; i <= to; i++) {
        const entry = ops.create(items[i], i)
        result[i] = entry
        ops.insert(fragment, entry, null)
    }
    parent.insertBefore(fragment, ref)
    return result
}

function clearAll(parent, entries, ops) {
    if (ops.clearAll) ops.clearAll(parent, entries)
    else for (const entry of entries) ops.remove(entry)
}

/**
 * Indexes (into `arr`) of a longest strictly increasing subsequence of its non-zero values.
 * Zeros (rows to create) are skipped. O(n log n), Int32Arrays only.
 */
export function longestIncreasingSubsequence(arr) {
    const n = arr.length
    const prev = new Int32Array(n)
    const tails = new Int32Array(n)
    let length = 0
    for (let i = 0; i < n; i++) {
        const value = arr[i]
        if (value === 0) continue
        if (length === 0 || arr[tails[length - 1]] < value) {
            if (length > 0) prev[i] = tails[length - 1]
            tails[length++] = i
            continue
        }
        let lo = 0
        let hi = length - 1
        while (lo < hi) {
            const mid = (lo + hi) >> 1
            if (arr[tails[mid]] < value) lo = mid + 1
            else hi = mid
        }
        if (value < arr[tails[lo]]) {
            if (lo > 0) prev[i] = tails[lo - 1]
            tails[lo] = i
        }
    }
    const out = new Int32Array(length)
    let k = length > 0 ? tails[length - 1] : 0
    for (let i = length - 1; i >= 0; i--) {
        out[i] = k
        k = prev[k]
    }
    return out
}

/** Disposes a row's effects in order, as the previous reconciler did. */
function disposeEntry(entry) {
    if (entry.effects) entry.effects.forEach(disposeEffect)
}

/**
 * Reconciles keyed DOM entries while preserving reusable nodes and cleanups.
 * Entries are `{ node, effects, ... }`; `keyFn` reads the key of an old entry and of a new
 * item. Returns the entries in their new order. Runs on reconcileKeyed().
 */
export function reconcileArrays(parentNode, anchor, oldList, newList, keyFn, createFn, updateFn) {
    const oldEntries = oldList.filter(Boolean)
    return reconcileKeyed(
        parentNode,
        anchor ?? null,
        oldEntries,
        oldEntries.map(keyFn),
        newList.map(keyFn),
        newList,
        {
            create: (item, index) => createFn(item, index),
            update: (entry, item, index) => updateFn(entry, item, index),
            insert: (parent, entry, ref) => parent.insertBefore(entry.node, ref),
            remove: (entry) => {
                entry.node.remove()
                disposeEntry(entry)
            },
            node: (entry) => entry.node,
        }
    )
}

/** Reconciles a container's rendered list using its stored node mapping. */
export function reconcile(container, oldList, newList, keyFn, createFn) {
    if (!container._renderedNodes) {
        container._renderedNodes = [];
    }

    const mappedOldList = container._renderedNodes;
    const mappedNewList = newList.map((item, index) => ({
        item: item,
        key: keyFn(item),
        rawIndex: index
    }));

    const nextOrder = reconcileArrays(
        container,
        null,
        mappedOldList,
        mappedNewList,
        (x) => x.key,
        (newItem) => {
            const domNode = createFn(newItem.item);
            return {
                node: domNode,
                item: newItem.item,
                key: newItem.key
            };
        },
        (oldNode, newItem) => {
            oldNode.item = newItem.item;
        }
    );

    container._renderedNodes = nextOrder;
}
