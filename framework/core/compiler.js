import { effect, batch, renderInRoot, disposeRoot } from './signal.js'
import { processDirectives } from './directives.js'
import { parseSlots } from './component-core.js'
import { resolveElementProperty } from './element-props.js'
import {
    NEEDS_ONCE, NEEDS_ATTRS, NEEDS_COMPONENT, NEEDS_MUSTACHE, NEEDS_HTML, NEEDS_TEXT,
    NEEDS_SNAPSHOT, NEEDS_ALL, PROBE
} from './template-plan.js'
import {
    evaluateExpression,
    prepareExpression,
    parseInterpolation,
    sanitizeAttr,
    MUSTACHE_RE
} from './evaluator.js'

export function mountTemplate(template, container, context, components) {
    const effects = []

    // Lower component tags before the browser parses the template as HTML.
    let processed = transformComponentTags(template, components)

    for (const name of Object.keys(components)) {
        const escapedName = escapeRegExp(name)
        const reWithSlot = new RegExp(
            `\\{\\{\\s*${escapedName}(\\s[^}]*?|\\s*)\\}\\}([\\s\\S]*?)\\{\\{\\s*\\/${escapedName}\\s*\\}\\}`,
            'g'
        )
        const reNoSlot = new RegExp(`\\{\\{\\s*${escapedName}(\\s+.*?|\\s*)\\}\\}`, 'g')

        processed = processed.replace(reWithSlot, (match, propsStr, slotContent) => {
            const attrs = parseComponentAttrs(propsStr || '')
            const encodedSlot = encodeURIComponent(slotContent.trim())
            return `<div data-component="${name}"${attrs} data-slot="${encodedSlot}"></div>`
        })

        processed = processed.replace(reNoSlot, (match, propsStr) => {
            const attrs = parseComponentAttrs(propsStr || '')
            return `<div data-component="${name}"${attrs}></div>`
        })
    }

    container.innerHTML = rewriteBindingAttrs(processed)
    condenseWhitespace(container)
    compileNode(container, context, components, effects)

    return { effects }
}

// --- Whitespace condensing -----------------------------------------------------------
// Same rule as the Rust compiler's transformer, so a string template renders the same nodes
// as the compiled .fusee version of it:
// - whitespace-only text is dropped when it is the first or last child, or when it sits
//   between two elements and contains a newline; otherwise it becomes a single space;
// - other text has each whitespace run collapsed to one space;
// - <pre>, <textarea>, <script>, <style> and <template> are left exactly as written.
// The compiler sees `{{ }}` as separate nodes and drops comments, merging the text around
// them; so text separated only by comments is handled as one run, split at its mustaches.

const KEEPS_WHITESPACE = new Set(['PRE', 'TEXTAREA', 'SCRIPT', 'STYLE', 'TEMPLATE'])
const WS_ONLY_RE = /^[ \t\n\r\f]*$/
const WS_RUN_RE = /[ \t\n\r\f]+/g
const NEWLINE_RE = /[\n\r]/
const MUSTACHE_SPLIT_RE = /(\{\{[\s\S]*?\}\})/

/** Neighbour of a text run: 'block' for an element, null for none. */
function runNeighbour(node, forward) {
    let n = forward ? node.nextSibling : node.previousSibling
    while (n && (n.nodeType === 8 || n.nodeType === 3)) n = forward ? n.nextSibling : n.previousSibling
    return n && n.nodeType === 1 ? 'block' : null
}

/** Condenses the text of one run (text nodes separated only by comments) between two neighbours. */
function condenseRunText(text, before, after) {
    // Pieces alternate text / mustache / text ...; mustaches are inline content.
    const pieces = text.split(MUSTACHE_SPLIT_RE)
    let out = ''
    for (let i = 0; i < pieces.length; i++) {
        const piece = pieces[i]
        if (i % 2 === 1) { out += piece; continue }
        if (piece === '') continue
        if (!WS_ONLY_RE.test(piece)) { out += piece.replace(WS_RUN_RE, ' '); continue }
        const prev = i === 0 ? before : 'inline'
        const next = i === pieces.length - 1 ? after : 'inline'
        const drop = prev === null || next === null ||
            (prev === 'block' && next === 'block' && NEWLINE_RE.test(piece))
        if (!drop) out += ' '
    }
    return out
}

/** Applies the whitespace rule to a parsed template, in place. */
export function condenseWhitespace(root) {
    // Decide every run against the original tree first, then apply: removing nodes while
    // walking would change the neighbours later runs are judged against.
    const updates = []
    const visit = (parent) => {
        let run = []
        const endRun = () => {
            if (run.length === 0) return
            const text = run.map(n => n.data).join('')
            const result = condenseRunText(text, runNeighbour(run[0], false), runNeighbour(run[run.length - 1], true))
            // The compiler merges text split by a comment, so the run's text goes in its first node.
            updates.push([run[0], result])
            for (let i = 1; i < run.length; i++) updates.push([run[i], ''])
            run = []
        }
        for (let n = parent.firstChild; n; n = n.nextSibling) {
            if (n.nodeType === 3) run.push(n)
            else if (n.nodeType === 8) continue
            else {
                endRun()
                if (n.nodeType === 1 && !KEEPS_WHITESPACE.has(n.nodeName.toUpperCase())) visit(n)
            }
        }
        endRun()
    }
    visit(root)
    for (const [node, text] of updates) {
        if (text === '') node.remove()
        else if (text !== node.data) node.data = text
    }
}

const TAG_RE = /<[a-zA-Z][a-zA-Z0-9-]*(?:"[^"]*"|'[^']*'|[^'">])*>/g
const BINDING_IN_TAG_RE = /("[^"]*"|'[^']*')|(\s):([a-zA-Z][a-zA-Z0-9-]*)=/g

/**
 * Rewrites every `:attr=` inside an element tag to `data-bind-attr=`, since `:` is not a
 * valid attribute name for the HTML parser. Quoted values are skipped, so expressions
 * containing ` :x=` or `>` are left intact. Runs after component tags are lowered, so
 * component props keep their own `data-bind-prop-` encoding.
 */
function rewriteBindingAttrs(template) {
    return template.replace(TAG_RE, tag => tag.replace(BINDING_IN_TAG_RE, (match, quoted, space, name) =>
        quoted ? quoted : `${space}data-bind-${name}=`
    ))
}

function transformComponentTags(template, components) {
    let processed = template
    const componentNames = Object.keys(components).sort((a, b) => b.length - a.length)

    for (const name of componentNames) {
        const escapedName = escapeRegExp(name)
        const withChildren = new RegExp(
            `<${escapedName}(\\s[^>]*)?>([\\s\\S]*?)<\\/${escapedName}\\s*>`,
            'gi'
        )
        const selfClosing = new RegExp(
            `<${escapedName}(\\s[^>]*?)?\\s*/>`,
            'gi'
        )

        processed = processed.replace(withChildren, (match, propsStr, slotContent) => {
            const attrs = parseComponentAttrs(propsStr || '')
            const encodedSlot = encodeURIComponent(slotContent.trim())
            return `<div data-component="${name}"${attrs} data-slot="${encodedSlot}"></div>`
        })

        processed = processed.replace(selfClosing, (match, propsStr) => {
            const attrs = parseComponentAttrs(propsStr || '')
            return `<div data-component="${name}"${attrs}></div>`
        })
    }

    return processed
}

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')
}

function parseComponentAttrs(propsStr) {
    let attrs = ''
    if (!propsStr || !propsStr.trim()) return attrs

    const attrRegex = /(@?:?[a-zA-Z0-9-]+)="([^"]*)"/g
    let attrMatch
    while ((attrMatch = attrRegex.exec(propsStr)) !== null) {
        const attrName = attrMatch[1]
        const attrValue = attrMatch[2]

        if (attrName.startsWith('@')) {
            attrs += ` data-on-${attrName.slice(1).toLowerCase()}="${attrValue}"`
        } else if (attrName.startsWith(':')) {
            attrs += ` data-bind-prop-${attrName.slice(1).toLowerCase()}="${attrValue}"`
        } else {
            attrs += ` data-prop-${attrName.toLowerCase()}="${attrValue}"`
        }
    }
    return attrs
}

/**
 * Compiles one node and its subtree. `plan` is the template's own plan for this node (see
 * template-plan.js), which says what it needs; without one, every step is tried, as before.
 */
// > 0 while an f-once subtree is compiled (see compileNode).
let onceDepth = 0

/** Whether an f-once subtree is being compiled (directives.js, compileOwned). */
export function isCompilingOnce() {
    return onceDepth > 0
}

export function compileNode(node, context, components, effects, plan = null) {
    const flags = plan === null ? NEEDS_ALL : plan.flags
    if (flags === 0) return

    if (node.nodeType === 1 && (flags & NEEDS_ONCE) && node.hasAttribute('f-once')) {
        node.removeAttribute('f-once')
        // Rendered once: the effects it creates belong to their own owner, disposed right after
        // they first ran, so nothing updates. Event listeners and component cleanups are not
        // effects and stay in `effects` (disposing every cleanup also removed the listeners).
        // Rows and branches inside get no owner of their own (compileOwned), so they go too.
        const holder = { root: null }
        onceDepth++
        try {
            renderInRoot(() => {
                const ownsContent = setsOwnContent(node)
                // A structural directive (f-for, f-if) replaced the element: nothing left here.
                if (processDirectives(node, context, components, effects)) return
                processBindingAttrs(node, context, effects)
                processMustaches(node, context, effects)
                bindComponents(node, components, context, effects)
                if (!ownsContent) forEachChild(node, child => compileOnce(child, context, components, effects))
            }, holder)
        } finally {
            onceDepth--
        }
        disposeRoot(holder.root)
        return
    }

    if (node.nodeType === 1) {
        const ownsContent = (flags & (NEEDS_HTML | NEEDS_TEXT)) !== 0 && setsOwnContent(node)
        if (processDirectives(node, context, components, effects, flags)) return
        if (flags & NEEDS_ATTRS) processBindingAttrs(node, context, effects)
        if (flags & NEEDS_COMPONENT) bindComponents(node, components, context, effects)
        if (ownsContent) return
    } else if (node.nodeType === 3) {
        if (flags & NEEDS_MUSTACHE) processMustaches(node, context, effects, plan === null ? null : plan.parts)
        return
    }

    compileChildren(node, context, components, effects, plan, flags)
}

/**
 * Visits the children, as forEachChild() below does. The snapshot also keeps the template's
 * child order, which is what a plan's children are indexed by; a clone whose children do not
 * line up with it is compiled without one.
 */
function compileChildren(node, context, components, effects, plan, flags) {
    const children = plan === null ? PROBE : plan.children
    if (children === null) return

    // With a plan whose children line up and none of which can move its siblings, the walk
    // follows nextSibling, read before the child is compiled: no array per element.
    if (children !== PROBE && !(flags & NEEDS_SNAPSHOT) && children.length === node.childNodes.length) {
        let i = 0
        for (let child = node.firstChild; child; i++) {
            const next = child.nextSibling
            const childPlan = children[i]
            if (childPlan) compileNode(child, context, components, effects, childPlan)
            child = next
        }
        return
    }

    const nodes = Array.from(node.childNodes)
    const plans = children !== PROBE && children.length === nodes.length ? children : null

    for (let i = 0; i < nodes.length; i++) {
        const child = nodes[i]
        if (child.parentNode !== node) continue
        if (plans === null) compileNode(child, context, components, effects)
        else if (plans[i]) compileNode(child, context, components, effects, plans[i])
    }
}

/**
 * f-text / f-html write the element's content from data. That content is output, not
 * template: compiling it would evaluate any {{ }} or directives a value happens to contain.
 */
function setsOwnContent(node) {
    return node.hasAttribute('f-text') || node.hasAttribute('f-html')
}

/**
 * Visits the children present when the walk starts. Compiling a child can replace it
 * (interpolated text becomes a fragment) or detach later siblings (an f-if group), so
 * following child.nextSibling would stop early or visit detached nodes.
 */
function forEachChild(node, visit) {
    for (const child of Array.from(node.childNodes)) {
        if (child.parentNode === node) visit(child)
    }
}

function compileOnce(node, context, components, effects) {
    if (node.nodeType === 1) {
        const ownsContent = setsOwnContent(node)
        if (processDirectives(node, context, components, effects)) return
        processBindingAttrs(node, context, effects)
        bindComponents(node, components, context, effects)
        if (ownsContent) return
    } else if (node.nodeType === 3) {
        processMustaches(node, context, effects)
    }

    forEachChild(node, child => compileOnce(child, context, components, effects))
}

function processMustaches(node, context, effects, knownParts = null) {
    if (node.nodeType !== 3) return
    let parts = knownParts
    if (parts === null) {
        const text = node.textContent
        if (!MUSTACHE_RE.test(text)) return
        parts = parseInterpolation(text)
    }

    const fragment = document.createDocumentFragment()

    for (const part of parts) {
        if (part.type === 'static') {
            fragment.appendChild(document.createTextNode(part.value))
        } else {
            const reactiveNode = document.createTextNode('')
            fragment.appendChild(reactiveNode)
            const evaluate = prepareExpression(part.key)
            const e = effect(() => {
                const resolved = evaluate(context)
                reactiveNode.textContent = String(resolved ?? '')
            })
            effects.push(e)
        }
    }
    node.parentNode.replaceChild(fragment, node)
}

function processBindingAttrs(el, context, effects) {
    if (el.nodeType !== 1) return
    // `key` only identifies f-for rows; it is never rendered (as in compiled templates).
    if (el.hasAttribute('key')) el.removeAttribute('key')
    if (el.hasAttribute('data-bind-key')) el.removeAttribute('data-bind-key')
    for (const attr of [...el.attributes]) {
        if (attr.name.startsWith('data-bind-') && !attr.name.startsWith('data-bind-prop-')) {
            const realAttr = attr.name.slice(10)
            const expr = attr.value
            el.removeAttribute(attr.name)

            const evaluate = prepareExpression(expr)
            const e = effect(() => {
                let resolved = evaluate(context)
                const elementProp = realAttr !== 'class' && realAttr !== 'style'
                    ? resolveElementProperty(el, realAttr, resolved)
                    : null
                if (elementProp) {
                    el[elementProp] = resolved
                } else if (realAttr === 'class') {
                    // Captured once, before this binding writes className: `!el._staticClass`
                    // read it again on the next run and took the class it had just written
                    // as static, so a class never cleared.
                    if (el._staticClass === undefined) el._staticClass = el.getAttribute('class') || ''
                    let dynamicClass = ''
                    if (Array.isArray(resolved)) dynamicClass = resolved.filter(Boolean).join(' ')
                    else if (resolved !== null && typeof resolved === 'object') {
                        dynamicClass = Object.entries(resolved).filter(([_, v]) => !!v).map(([k]) => k).join(' ')
                    } else dynamicClass = String(resolved ?? '')
                    el.className = (el._staticClass + ' ' + dynamicClass).trim()
                } else if (realAttr === 'style') {
                    if (resolved !== null && typeof resolved === 'object') {
                        for (const k in resolved) el.style[k] = resolved[k]
                    } else el.style.cssText = String(resolved ?? '')
                } else {
                    if (typeof resolved === 'boolean') {
                        resolved ? el.setAttribute(realAttr, '') : el.removeAttribute(realAttr)
                    } else el.setAttribute(realAttr, sanitizeAttr(realAttr, String(resolved)))
                }
            })
            effects.push(e)
            continue
        }

        if (MUSTACHE_RE.test(attr.value)) {
            const attrName = attr.name
            const parts = parseInterpolation(attr.value)
            for (const part of parts) {
                if (part.type === 'dynamic') part.evaluate = prepareExpression(part.key)
            }
            el.removeAttribute(attrName)
            const e = effect(() => {
                let result = ''
                for (const part of parts) {
                    result += part.type === 'static' ? part.value : String(part.evaluate(context) ?? '')
                }
                el.setAttribute(attrName, sanitizeAttr(attrName, result))
            })
            effects.push(e)
        }
    }
}

function bindComponents(el, components, context, effects) {
    if (el.nodeType !== 1) return
    const name = el.getAttribute('data-component')
    if (!name) return

    el.removeAttribute('data-component')

    const ComponentFn = components[name]
    if (!ComponentFn) return

    const props = {}
    const listeners = {}

    for (const attr of [...el.attributes]) {
        const attrName = attr.name.toLowerCase()

        if (attrName.startsWith('data-prop-')) {
            props[attrName.slice(10)] = attr.value

        } else if (attrName.startsWith('data-bind-prop-')) {
            const propName = attrName.slice(15)
            const expression = attr.value.trim()

            if (expression in context) {
                Object.defineProperty(props, propName, {
                    get() {
                        const val = context[expression]
                        return typeof val === 'function' && val.isSignal ? val() : val
                    },
                    enumerable: true,
                    configurable: true
                })
            } else {
                Object.defineProperty(props, propName, {
                    get() { return evaluateExpression(expression, context) },
                    enumerable: true,
                    configurable: true
                })
            }

        } else if (attrName.startsWith('data-on-')) {
            const eventName = attrName.slice(8)
            const handlerExpr = attr.value.trim()

            listeners[eventName] = (...args) => {
                const handler = context[handlerExpr]
                if (typeof handler === 'function') {
                    handler(...args)
                } else {
                    evaluateExpression(handlerExpr, context)
                }
            }
        }
    }

    const rawSlot = el.getAttribute('data-slot')
    const slots = rawSlot ? parseSlots(decodeURIComponent(rawSlot)) : {}
    el.removeAttribute('data-slot')

    const childComponent = ComponentFn(props, { listeners, slots, parent: context._instance })
    childComponent.render(el)

    if (effects) {
        effects.push(() => childComponent.unmount())
    }
}