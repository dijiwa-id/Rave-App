// Dipanggil Dockerfile.web setelah build: hash skrip inline index.html (preload LCP/bahasa) → map nginx untuk CSP.
// Usage: node csp-hash.cjs <dist/index.html> <keluaran.conf>
const fs = require('fs');
const { createHash } = require('crypto');
const [, , html, out] = process.argv;
const m = /<script>([\s\S]*?)<\/script>/.exec(fs.readFileSync(html, 'utf8'));
const h = m ? 'sha256-' + createHash('sha256').update(m[1]).digest('base64') : 'sha256-tidak-ada-skrip-inline';
fs.writeFileSync(out, `# Dibuat saat build (Dockerfile.web): hash skrip inline index.html untuk CSP.\nmap $uri $rave_csp_inline { default "'${h}'"; }\n`);
console.log('csp inline hash:', m ? h : '(tidak ada skrip inline)');
