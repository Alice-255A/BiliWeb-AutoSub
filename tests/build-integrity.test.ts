import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const rootDir = path.resolve(import.meta.dirname, '..');
const distDir = path.join(rootDir, 'dist');

describe('MV3 dist build integrity', () => {
  it('outputs valid manifest.json with all referenced files and MV3 CSP', () => {
    const manifestPath = path.join(distDir, 'manifest.json');
    expect(fs.existsSync(manifestPath)).toBe(true);

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.content_security_policy?.extension_pages).toContain(
      "'wasm-unsafe-eval'"
    );

    const requiredFiles: string[] = [
      manifest.background.service_worker,
      manifest.action.default_popup,
      manifest.options_page,
      'offscreen.html',
      'offscreen.js',
      'asr.worker.js',
      'translate.worker.js',
      'audio-worklet.js',
      ...Object.values<string>(manifest.icons),
      ...manifest.content_scripts.flatMap(
        (cs: { js?: string[]; css?: string[] }) => [
          ...(cs.js ?? []),
          ...(cs.css ?? []),
        ]
      ),
    ];

    for (const rel of requiredFiles) {
      expect(
        fs.existsSync(path.join(distDir, rel)),
        `Missing required file in dist/: ${rel}`
      ).toBe(true);
    }
  });

  it('bundles content scripts and AudioWorklet as standalone IIFEs without ESM imports', () => {
    for (const file of ['content-main.js', 'content-ui.js', 'audio-worklet.js']) {
      const code = fs.readFileSync(path.join(distDir, file), 'utf8');
      expect(code.length).toBeGreaterThan(200);
      expect(code).not.toMatch(/^\s*import\s+[\s\S]*?\s+from\s+['"]/m);
      expect(code).not.toMatch(/^\s*export\s+/m);
    }
  });

  it('bundles local ONNX Runtime Web WASM and MJS binaries in dist/ort/', () => {
    const ortDir = path.join(distDir, 'ort');
    expect(fs.existsSync(ortDir)).toBe(true);

    const files = fs.readdirSync(ortDir);
    expect(files.some((f) => f.endsWith('.wasm'))).toBe(true);
    expect(files.some((f) => f.endsWith('.mjs'))).toBe(true);
    expect(files.some((f) => f.includes('jsep'))).toBe(true);
    expect(files.some((f) => f.includes('asyncify'))).toBe(true);
  });

  it('enforces explicit non-collapsing popup menu width and native bui-panel column stacking in dist/styles.css', () => {
    const css = fs.readFileSync(path.join(distDir, 'styles.css'), 'utf8');
    expect(css).toMatch(/\.bpx-player-ctrl-subtitle-menu[\s\S]*min-width:\s*272px\s*!important/);
    expect(css).toMatch(/\.bpx-player-ctrl-subtitle-menu-content[\s\S]*min-width:\s*272px\s*!important/);
    expect(css).toContain('overflow-x: hidden !important');
    expect(css).toMatch(/\.bpx-player-ctrl-subtitle-menu:has\(>\s*\.bili-autosub-panel\)[\s\S]*flex-direction:\s*column\s*!important/);
    expect(css).toMatch(/\.bili-autosub-synthetic[\s\S]*width:\s*36px\s*!important/);
  });
});
