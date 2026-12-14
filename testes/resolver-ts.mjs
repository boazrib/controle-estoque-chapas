// Permite ao Node (type stripping) carregar o código do app, que importa arquivos .ts sem extensão
// (ex.: '../../core', '../../../lib/db'). Uso: node --import ./testes/resolver-ts.mjs ...
import { registerHooks } from 'node:module';
import { existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

registerHooks({
  resolve(specifier, context, next) {
    if (/^\.\.?\//.test(specifier) && !/\.[cm]?[jt]sx?$/.test(specifier) && context.parentURL?.startsWith('file:')) {
      for (const sufixo of ['.ts', '.tsx', '/index.ts']) {
        const u = new URL(specifier + sufixo, context.parentURL);
        const p = fileURLToPath(u);
        if (existsSync(p) && statSync(p).isFile()) return next(u.href, context);
      }
    }
    // 'next/headers' e 'next/navigation' (importados por app/chatgpt-auth.ts) só existem como .js no pacote.
    if (/^next\/(headers|navigation)$/.test(specifier)) return next(specifier + '.js', context);
    return next(specifier, context);
  },
});
