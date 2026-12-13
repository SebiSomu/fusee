import type { ComponentResult, ComponentFactory } from './component'

export function mountTemplate(
    template: string,
    container: HTMLElement,
    context: ComponentResult,
    components: Record<string, ComponentFactory>
): { effects: (() => void)[] }

export function compileNode(
    node: Node,
    context: ComponentResult,
    components: Record<string, ComponentFactory>,
    effects: (() => void)[]
): void

/** Applies the template whitespace rule (same as the compiler) to parsed DOM, in place. */
export function condenseWhitespace(root: Node): void
