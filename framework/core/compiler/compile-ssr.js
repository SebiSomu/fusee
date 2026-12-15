import { compile } from './main-compiler.js'

/**
 * Compiles a template for server rendering only: `{ code }` is the module that exports
 * `renderSSR(ctx, components)`. It goes through the Rust/WASM compiler like compile(), so
 * the server reads template expressions exactly as the client does; the JS SSR generator
 * and its regex expression rewriter it used before are gone (PERFORMANCE_PLAN_2,
 * correctness issue 5).
 */
export function compileSSR(source, options = {}) {
    const { ssrCode, warnings, ast } = compile(source, {
        filename: options.filename,
        components: options.components,
        scope: options.scope,
        runtimePath: options.runtimePath,
        ssrRuntimePath: options.ssrRuntimePath ?? options.runtimePath,
        throwOnWarning: options.throwOnWarning,
        target: 'ssr',
    })
    return { code: ssrCode, warnings, ast }
}
