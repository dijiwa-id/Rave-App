import { configDefaults, defineConfig } from 'vitest/config';

// Worktree agent (.claude/worktrees) berisi salinan repo lengkap — jangan ikut dijalankan sebagai tes.
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, '.claude/**'],
  },
});
