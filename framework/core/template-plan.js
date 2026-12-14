import { parseInterpolation } from './evaluator.js'

// A row template is cloned and compiled once per row. Working out again, for every clone,
// what each of its nodes needs is most of that work: `hasAttribute` for a dozen directive
// names per element, a copy of its attribute list, and a `querySelectorAll` for f-link and
// f-cloak. Those answers follow from the template's markup, which never changes, so the
// template is scanned once into a plan and every clone follows it.
//
// A plan node is `{ flags, children, parts }`:
// - `flags` says which steps this node needs, and whether any descendant needs one
//   (NEEDS_DESCEND); flags of 0 means the node and its whole subtree can be skipped.
// - `children` is `null` (nothing below needs anything), PROBE (this node's own processing
//   can replace its children, so they are compiled the usual way), or one plan per child,
//   in the order the children have in the template.

export const NEEDS_FOR = 1 << 0
export const NEEDS_IF = 1 << 1
export const NEEDS_IS = 1 << 2
export const NEEDS_SHOW = 1 << 3
export const NEEDS_MODEL = 1 << 4
export const NEEDS_REF = 1 << 5
export const NEEDS_HTML = 1 << 6
export const NEEDS_TEXT = 1 << 7
export const NEEDS_EVENTS = 1 << 8
export const NEEDS_CUSTOM = 1 << 9
export const NEEDS_CLASSLIST = 1 << 10
export const NEEDS_LINK = 1 << 11
export const NEEDS_CLOAK = 1 << 12
export const NEEDS_ONCE = 1 << 13
export const NEEDS_ATTRS = 1 << 14
export const NEEDS_COMPONENT = 1 << 15
export const NEEDS_MUSTACHE = 1 << 16
export const NEEDS_DESCEND = 1 << 17
export const NEEDS_SNAPSHOT = 1 << 18

/** No plan: every step is tried, as before. */
export const NEEDS_ALL = -1

/** A node's children are compiled without a plan. */
export const PROBE = Symbol('probe')

// Attribute names in an HTML document are lowercased by the parser, and so are the names
// hasAttribute() is called with, which is why these are spelled in lower case.
const DIRECTIVE_FLAGS = new Map([
    ['f-for', NEEDS_FOR],
    ['f-if', NEEDS_IF],
    ['f-elif', NEEDS_IF],
    ['f-else-if', NEEDS_IF],
    ['f-else', NEEDS_IF],
    ['f-is', NEEDS_IS],
    ['f-keepalive', NEEDS_IS],
    ['f-show', NEEDS_SHOW],
    ['f-model', NEEDS_MODEL],
    ['f-ref', NEEDS_REF],
    ['f-html', NEEDS_HTML],
    ['f-text', NEEDS_TEXT],
    ['f-classlist', NEEDS_CLASSLIST],
    ['f-link', NEEDS_LINK],
    ['f-cloak', NEEDS_CLOAK],
    ['f-once', NEEDS_ONCE]
])

// Children compiled without a plan. A component renders into the node and a custom
// directive's mounted() hook may do anything to it, so the children a clone ends up with are
// not the template's; f-once compiles its subtree itself. A structural directive normally
// takes the node over and its children are never reached from here, but it declines a node
// with no parent (the root of a clone), and then they are, as before.
const PROBE_CHILDREN = NEEDS_COMPONENT | NEEDS_CUSTOM | NEEDS_ONCE | NEEDS_FOR | NEEDS_IF | NEEDS_IS
// f-text and f-html write the node's content from data: compileNode() always returns before
// reaching the children.
const OWNS_CONTENT = NEEDS_HTML | NEEDS_TEXT
// A child that can detach or insert siblings while it is compiled: an f-if group takes its
// following siblings with it, and a component or a custom directive may do anything. Its
// parent's children are read into an array first, so the walk still sees all of them.
const MOVES_SIBLINGS = NEEDS_IF | NEEDS_COMPONENT | NEEDS_CUSTOM | NEEDS_ONCE

/** What one element needs, from its attributes alone. */
function elementFlags(el) {
    let flags = 0
    const attributes = el.attributes
    for (let i = 0; i < attributes.length; i++) {
        const name = attributes[i].name
        if (name.charCodeAt(0) === 102 /* f */ && name.charCodeAt(1) === 45 /* - */) {
            // An f-* name that is not one of the framework's own, or one with an argument or
            // a modifier (`f-tooltip.top`), can be a registered custom directive.
            const known = DIRECTIVE_FLAGS.get(name)
            flags |= known === undefined ? NEEDS_CUSTOM : known
            continue
        }
        if (name.charCodeAt(0) === 64 /* @ */ || name.startsWith('on:')) {
            flags |= NEEDS_EVENTS
            continue
        }
        if (name === 'data-component' || name === 'data-slot' || name.startsWith('data-prop-') || name.startsWith('data-on-')) {
            flags |= NEEDS_COMPONENT
            continue
        }
        if (name === 'key' || name.startsWith('data-bind-')) {
            flags |= NEEDS_ATTRS
            continue
        }
        if (attributes[i].value.includes('{{')) flags |= NEEDS_ATTRS
    }
    return flags
}

/**
 * Scans a template node once. Returns its plan, or null for a node that needs nothing at
 * all, so a caller can skip the clone's subtree outright.
 */
export function buildPlan(node) {
    const type = node.nodeType
    if (type === 3) {
        if (!node.data.includes('{{')) return null
        // Splitting the text is the same work for every clone, so it is done here.
        const parts = parseInterpolation(node.data)
        return parts.some(part => part.type === 'dynamic')
            ? { flags: NEEDS_MUSTACHE, children: null, parts }
            : null
    }
    if (type !== 1) return null

    let flags = elementFlags(node)

    if (flags & PROBE_CHILDREN) return { flags, children: PROBE }
    if (flags & OWNS_CONTENT) return { flags, children: null }

    let children = null
    for (let child = node.firstChild, i = 0; child; child = child.nextSibling, i++) {
        const plan = buildPlan(child)
        if (plan === null) {
            if (children !== null) children[i] = null
            continue
        }
        if (children === null) children = new Array(i).fill(null)
        children[i] = plan
        flags |= NEEDS_DESCEND
        if (plan.flags & MOVES_SIBLINGS) flags |= NEEDS_SNAPSHOT
    }
    if (children !== null) children.length = node.childNodes.length

    return flags === 0 ? null : { flags, children }
}
