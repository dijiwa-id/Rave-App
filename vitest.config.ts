import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

// Worktree agent (.claude/worktrees) berisi salinan repo lengkap — jangan ikut dijalankan sebagai tes.
export default defineConfig({
  // Alias '@' sama dengan apps/web/vite.config.ts — tes komponen web mengimpor '@/lib/...'.
  resolve: { alias: { '@': fileURLToPath(new URL('./apps/web/src', import.meta.url)) } },
  test: {
    setupFiles: ['./vitest.setup.ts'],
    exclude: [...configDefaults.exclude, '.claude/**'],
  },
});
