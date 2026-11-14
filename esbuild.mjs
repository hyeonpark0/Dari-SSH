import * as esbuild from 'esbuild'

const production = process.argv.includes('--production')
const watch = process.argv.includes('--watch')

const ctx = await esbuild.context({
    entryPoints: ['src/extension.ts'],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node18',
    outfile: 'dist/extension.js',
    external: [
        'vscode',
        // Optional native modules pulled in by ssh2. They are loaded inside try/catch
        // and ssh2 falls back to pure JS, so the bundle stays platform independent.
        'cpu-features',
        './crypto/build/Release/sshcrypto.node',
    ],
    sourcemap: !production,
    minify: production,
    logLevel: 'info',
})

if (watch) {
    await ctx.watch()
} else {
    await ctx.rebuild()
    await ctx.dispose()
}
