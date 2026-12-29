import fs from 'node:fs';
import path from 'node:path';
import { build } from 'vite';

const rootDir = path.resolve(import.meta.dirname, '..');
const distDir = path.join(rootDir, 'dist');

function cleanDist() {
  fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(distDir, { recursive: true });
}

function copyFile(srcRel, destRel) {
  const src = path.join(rootDir, srcRel);
  const dest = path.join(distDir, destRel);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required static asset: ${srcRel}`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function copyDirFiles(srcDirAbs, destDirAbs, filterFn = () => true) {
  if (!fs.existsSync(srcDirAbs)) return 0;
  fs.mkdirSync(destDirAbs, { recursive: true });
  let count = 0;
  for (const entry of fs.readdirSync(srcDirAbs, { withFileTypes: true })) {
    if (entry.isFile() && filterFn(entry.name)) {
      fs.copyFileSync(
        path.join(srcDirAbs, entry.name),
        path.join(destDirAbs, entry.name)
      );
      count++;
    }
  }
  return count;
}

const commonResolve = {
  alias: {
    '@': path.join(rootDir, 'src'),
  },
};

async function buildIifeEntry(entryRel, outputName) {
  await build({
    configFile: false,
    root: rootDir,
    resolve: commonResolve,
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
    },
    build: {
      outDir: distDir,
      emptyOutDir: false,
      sourcemap: false,
      minify: true,
      target: 'es2022',
      lib: {
        entry: path.join(rootDir, entryRel),
        name: outputName.replace(/[^a-zA-Z0-9_]/g, '_'),
        formats: ['iife'],
        fileName: () => outputName,
      },
      rollupOptions: {
        output: {
          extend: false,
        },
      },
    },
    logLevel: 'warn',
  });
}

async function buildEsmEntries() {
  await build({
    configFile: false,
    root: rootDir,
    resolve: commonResolve,
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
    },
    build: {
      outDir: distDir,
      emptyOutDir: false,
      sourcemap: false,
      minify: true,
      target: 'es2022',
      rollupOptions: {
        input: {
          background: path.join(rootDir, 'src/background/index.ts'),
          offscreen: path.join(rootDir, 'src/offscreen/index.ts'),
          'asr.worker': path.join(rootDir, 'src/workers/asr.worker.ts'),
          'translate.worker': path.join(rootDir, 'src/workers/translate.worker.ts'),
          popup: path.join(rootDir, 'src/popup/popup.ts'),
          options: path.join(rootDir, 'src/options/options.ts'),
        },
        output: {
          format: 'es',
          entryFileNames: '[name].js',
          chunkFileNames: 'chunks/[name]-[hash].js',
          assetFileNames: 'assets/[name]-[hash][extname]',
        },
      },
    },
    logLevel: 'warn',
  });
}

function copyStaticAndOrtAssets() {
  copyFile('public/manifest.json', 'manifest.json');
  copyDirFiles(path.join(rootDir, 'public/icons'), path.join(distDir, 'icons'), (n) =>
    n.endsWith('.png')
  );

  copyFile('src/content/styles.css', 'styles.css');
  copyFile('src/offscreen/offscreen.html', 'offscreen.html');
  copyFile('src/popup/popup.html', 'popup.html');
  copyFile('src/popup/popup.css', 'popup.css');
  copyFile('src/options/options.html', 'options.html');
  copyFile('src/options/options.css', 'options.css');

  // Copy local ONNX Runtime Web WASM and JS worker files to dist/ort/ for MV3 CSP compliance
  const ortDest = path.join(distDir, 'ort');
  const ortCandidates = [
    path.join(rootDir, 'node_modules/onnxruntime-web/dist'),
    path.join(rootDir, 'node_modules/@huggingface/transformers/dist'),
  ];

  let ortCount = 0;
  for (const dir of ortCandidates) {
    ortCount += copyDirFiles(dir, ortDest, (name) =>
      /^ort-wasm.*\.(wasm|mjs|js)$/.test(name)
    );
  }
  if (ortCount === 0) {
    throw new Error('Failed to find onnxruntime-web ort-wasm*.wasm/.mjs binaries in node_modules');
  }
  console.log(`[build] Copied ${ortCount} local ONNX Runtime binaries to dist/ort/`);
}

function verifyManifestIntegrity() {
  const manifestPath = path.join(distDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  const requiredFiles = [
    manifest.background?.service_worker,
    manifest.action?.default_popup,
    manifest.options_page,
    'offscreen.html',
    'offscreen.js',
    'asr.worker.js',
    'translate.worker.js',
    'audio-worklet.js',
    ...Object.values(manifest.icons ?? {}),
    ...(manifest.content_scripts ?? []).flatMap((cs) => [
      ...(cs.js ?? []),
      ...(cs.css ?? []),
    ]),
  ].filter(Boolean);

  const missing = requiredFiles.filter((rel) => !fs.existsSync(path.join(distDir, rel)));
  if (missing.length > 0) {
    throw new Error(`Manifest integrity check failed. Missing files in dist/: ${missing.join(', ')}`);
  }

  const ortFiles = fs.readdirSync(path.join(distDir, 'ort'));
  const hasWasm = ortFiles.some((f) => f.endsWith('.wasm'));
  if (!hasWasm) {
    throw new Error('Manifest integrity check failed: no .wasm files found in dist/ort/');
  }

  if (!manifest.content_security_policy?.extension_pages?.includes("'wasm-unsafe-eval'")) {
    throw new Error("Manifest CSP must include 'wasm-unsafe-eval'");
  }

  console.log(`[build] Verified dist/ manifest integrity (${requiredFiles.length} entry files + ${ortFiles.length} ORT assets).`);
}

async function main() {
  const t0 = Date.now();
  cleanDist();

  console.log('[build] Building MV3 IIFE bundles (content-main, content-ui, audio-worklet)...');
  await buildIifeEntry('src/content/main-hook.ts', 'content-main.js');
  await buildIifeEntry('src/content/index.ts', 'content-ui.js');
  await buildIifeEntry('src/worklet/pcm-capture-worklet.ts', 'audio-worklet.js');

  console.log('[build] Building MV3 ESM bundles (background, offscreen, workers, popup, options)...');
  await buildEsmEntries();

  console.log('[build] Copying static assets and local ONNX Runtime Web WASM binaries...');
  copyStaticAndOrtAssets();

  verifyManifestIntegrity();
  console.log(`[build] Done in ${((Date.now() - t0) / 1000).toFixed(2)}s -> ${distDir}`);
}

main().catch((err) => {
  console.error('[build] Failed:', err);
  process.exit(1);
});
