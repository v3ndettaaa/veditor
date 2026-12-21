import { defineConfig } from 'vite';
import { dirname, resolve, sep } from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';

const rootDir = import.meta.dirname ?? dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(resolve(rootDir, 'package.json'), 'utf-8'));

// PDF.js dynamically imports the JS decoders when WebAssembly is blocked
// by the host's content security policy. Ship both paths, without QuickJS.
const pdfDecoders = [
  'openjpeg.wasm', 'openjpeg_nowasm_fallback.js',
  'jbig2.wasm', 'jbig2_nowasm_fallback.js', 'qcms_bg.wasm',
  'LICENSE_OPENJPEG', 'LICENSE_PDFJS_OPENJPEG',
  'LICENSE_JBIG2', 'LICENSE_PDFJS_JBIG2', 'LICENSE_QCMS'
];
const decoderDir = resolve(rootDir, 'node_modules/pdfjs-dist/wasm');

process.env.CI = 'true';

export default defineConfig(({ command, mode }) => {
  const benchmark = mode === 'save-benchmark' && command === 'build';
  const scratch = benchmark ? process.env.VEDITOR_BENCH_DIR : undefined;
  if (benchmark && !scratch) throw new Error('Missing benchmark directory');
  const outDir = scratch ? resolve(scratch, 'dist/desktop') : 'dist/desktop';

  return {
    base: './',
    server: {
      port: 3000,
      host: '0.0.0.0',
      allowedHosts: true
    },
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
      __SAVE_BENCH_DIR__: JSON.stringify(scratch ? resolve(scratch, 'trial') + sep : '')
    },
    build: {
      outDir,
      emptyOutDir: true,
      target: 'esnext',
      rollupOptions: {
        input: { main: resolve(rootDir, 'index.html') },
        output: {
          entryFileNames: 'assets/[name]-[hash].js',
          chunkFileNames: 'assets/[name]-[hash].js',
          assetFileNames: 'assets/[name]-[hash].[ext]'
        }
      }
    },
    resolve: {
      alias: {
        '@': resolve(rootDir, 'src'),
        ...(benchmark ? { '@tauri-apps/plugin-dialog': resolve(rootDir, 'scripts/benchmark-picker.ts') } : {})
      }
    },
    plugins: [
      {
        name: 'desktop-pdf-assets',
        buildStart() {
          // Keep public/pdf.worker.min.mjs synchronized with installed pdfjs-dist version
          const distWorker = resolve(rootDir, 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs');
          const publicWorker = resolve(rootDir, 'public/pdf.worker.min.mjs');
          if (fs.existsSync(distWorker)) {
            const needsCopy =
              !fs.existsSync(publicWorker) ||
              fs.statSync(distWorker).size !== fs.statSync(publicWorker).size;
            if (needsCopy) {
              fs.mkdirSync(dirname(publicWorker), { recursive: true });
              fs.copyFileSync(distWorker, publicWorker);
            }
          }
        },
        configureServer(server) {
          process.stdin.removeAllListeners('end');
          server.middlewares.use((req, res, next) => {
            const url = req.url?.split('?')[0] || '';
            if (url === '/pdf.worker.min.mjs') {
              const workerPath = resolve(rootDir, 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs');
              if (fs.existsSync(workerPath) && fs.statSync(workerPath).isFile()) {
                res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
                res.end(fs.readFileSync(workerPath));
                return;
              }
            }
            if (url.startsWith('/wasm/') && pdfDecoders.includes(url.slice(6))) {
              const name = url.slice(6);
              res.setHeader('Content-Type', name.endsWith('.wasm') ? 'application/wasm' : 'text/javascript');
              res.end(fs.readFileSync(resolve(decoderDir, name)));
              return;
            }
            if (url.startsWith('/cmaps/') || url.startsWith('/standard_fonts/')) {
              const rel = url.slice(1);
              const filePath = resolve(rootDir, 'node_modules/pdfjs-dist', rel);
              if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
                res.end(fs.readFileSync(filePath));
                return;
              }
            }
            next();
          });
        },
        closeBundle() {
          // Only copy desktop resources during actual production builds,
          // never during dev dependency pre-bundling or Vitest runs.
          if (command !== 'build' || process.env.VITEST) return;

          const outDirPath = resolve(rootDir, outDir);
          fs.mkdirSync(outDirPath, { recursive: true });

          // Ensure icons directory is copied
          const iconsSrc = resolve(rootDir, 'public/icons');
          const iconsDest = resolve(outDirPath, 'icons');
          if (fs.existsSync(iconsSrc)) {
            fs.mkdirSync(iconsDest, { recursive: true });
            fs.readdirSync(iconsSrc).forEach(file => {
              fs.copyFileSync(resolve(iconsSrc, file), resolve(iconsDest, file));
            });
            console.log(`Copied icons to ${iconsDest}`);
          }

          // Copy PDF.js worker
          const workerSrc = resolve(rootDir, 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs');
          const fallbackWorkerSrc = resolve(rootDir, 'public/pdf.worker.min.mjs');
          const actualWorkerSrc = fs.existsSync(workerSrc) ? workerSrc : fallbackWorkerSrc;
          if (fs.existsSync(actualWorkerSrc)) {
            fs.copyFileSync(actualWorkerSrc, resolve(outDirPath, 'pdf.worker.min.mjs'));
            console.log(`Copied PDF.js worker to ${outDir}/pdf.worker.min.mjs`);
          }

          const decoderDest = resolve(outDirPath, 'wasm');
          fs.mkdirSync(decoderDest, { recursive: true });
          for (const name of pdfDecoders) {
            fs.copyFileSync(resolve(decoderDir, name), resolve(decoderDest, name));
          }

          // Copy PDF.js cMaps + standard fonts for 100% offline rendering.
          // Keep CJK and standard-font PDFs independent of the network.
          const copyDirRecursive = (src: string, dest: string) => {
            if (!fs.existsSync(src)) return;
            fs.mkdirSync(dest, { recursive: true });
            for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
              const s = resolve(src, entry.name);
              const d = resolve(dest, entry.name);
              if (entry.isDirectory()) copyDirRecursive(s, d);
              else fs.copyFileSync(s, d);
            }
          };
          copyDirRecursive(
            resolve(rootDir, 'node_modules/pdfjs-dist/cmaps'),
            resolve(outDirPath, 'cmaps')
          );
          copyDirRecursive(
            resolve(rootDir, 'node_modules/pdfjs-dist/standard_fonts'),
            resolve(outDirPath, 'standard_fonts')
          );
        }
      }
    ],
    test: {
      globals: true,
      environment: 'node'
    }
  };
});
