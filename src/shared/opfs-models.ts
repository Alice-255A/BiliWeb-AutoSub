import type { ModelCacheEntry } from './types';

const OPFS_ROOT_DIR = 'bili-autosub-models';

export function isOpfsSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.storage?.getDirectory === 'function'
  );
}

function sanitizeModelDirName(modelId: string): string {
  return modelId.replace(/[^a-zA-Z0-9._-]/g, '__');
}

function unsanitizeModelDirName(dirName: string): string {
  return dirName.replace(/__/g, '/');
}

async function getModelsRootDir(
  create = false
): Promise<FileSystemDirectoryHandle | null> {
  if (!isOpfsSupported()) return null;
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_ROOT_DIR, { create });
  } catch {
    return null;
  }
}

async function writeNestedFile(
  baseDir: FileSystemDirectoryHandle,
  relativePath: string,
  data: ArrayBuffer
): Promise<void> {
  const parts = relativePath
    .replace(/\\/g, '/')
    .split('/')
    .filter((p) => p && p !== '.' && p !== '..');

  if (parts.length === 0) return;

  let current = baseDir;
  for (let i = 0; i < parts.length - 1; i++) {
    current = await current.getDirectoryHandle(parts[i], { create: true });
  }
  const fileName = parts[parts.length - 1];
  const fileHandle = await current.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(data);
  await writable.close();
}

async function readNestedFile(
  baseDir: FileSystemDirectoryHandle,
  relativePath: string
): Promise<Uint8Array | null> {
  const parts = relativePath
    .replace(/\\/g, '/')
    .split('/')
    .filter((p) => p && p !== '.' && p !== '..');

  if (parts.length === 0) return null;

  try {
    let current = baseDir;
    for (let i = 0; i < parts.length - 1; i++) {
      current = await current.getDirectoryHandle(parts[i], { create: false });
    }
    const fileHandle = await current.getFileHandle(parts[parts.length - 1], {
      create: false,
    });
    const file = await fileHandle.getFile();
    return new Uint8Array(await file.arrayBuffer());
  } catch {
    return null;
  }
}

async function measureDirectory(
  dir: FileSystemDirectoryHandle
): Promise<{
  fileCount: number;
  totalBytes: number;
  hasEncoder: boolean;
  hasDecoder: boolean;
  hasWeights: boolean;
}> {
  let fileCount = 0;
  let totalBytes = 0;
  let hasEncoder = false;
  let hasDecoder = false;
  let anyOnnx = false;

  const iterable = dir as unknown as {
    values(): AsyncIterableIterator<FileSystemHandle>;
  };

  for await (const handle of iterable.values()) {
    if (handle.kind === 'file') {
      const file = await (handle as FileSystemFileHandle).getFile();
      fileCount++;
      totalBytes += file.size;
      if (/\.(onnx|onnx_data)$/i.test(handle.name)) {
        anyOnnx = true;
        if (/encoder/i.test(handle.name)) hasEncoder = true;
        if (/decoder/i.test(handle.name)) hasDecoder = true;
      }
    } else if (handle.kind === 'directory') {
      const sub = await measureDirectory(handle as FileSystemDirectoryHandle);
      fileCount += sub.fileCount;
      totalBytes += sub.totalBytes;
      if (sub.hasEncoder) hasEncoder = true;
      if (sub.hasDecoder) hasDecoder = true;
      if (sub.hasWeights) anyOnnx = true;
    }
  }
  const hasWeights = hasEncoder && hasDecoder ? true : !hasEncoder && !hasDecoder && anyOnnx;
  return { fileCount, totalBytes, hasEncoder, hasDecoder, hasWeights };
}

export async function clearLocalModelDir(modelId: string): Promise<void> {
  const root = await getModelsRootDir(false);
  if (!root) return;
  try {
    await root.removeEntry(sanitizeModelDirName(modelId), { recursive: true });
  } catch {
    // Ignore if absent
  }
}

export async function saveLocalModelFile(
  modelId: string,
  relativePath: string,
  data: ArrayBuffer
): Promise<number> {
  const root = await getModelsRootDir(true);
  if (!root) {
    throw new Error('当前浏览器环境不支持 OPFS 本地文件存储');
  }
  const modelDir = await root.getDirectoryHandle(sanitizeModelDirName(modelId), {
    create: true,
  });
  await writeNestedFile(modelDir, relativePath, data);
  return data.byteLength;
}

export async function saveLocalModelFiles(
  modelId: string,
  files: Array<{ relativePath: string; data: ArrayBuffer }>
): Promise<{ fileCount: number; totalBytes: number }> {
  const root = await getModelsRootDir(true);
  if (!root) {
    throw new Error('当前浏览器环境不支持 OPFS 本地文件存储');
  }
  await clearLocalModelDir(modelId);
  const modelDir = await root.getDirectoryHandle(sanitizeModelDirName(modelId), {
    create: true,
  });

  let totalBytes = 0;
  for (const file of files) {
    await writeNestedFile(modelDir, file.relativePath, file.data);
    totalBytes += file.data.byteLength;
  }
  return { fileCount: files.length, totalBytes };
}

export async function readLocalModelFile(
  modelId: string,
  relativePath: string
): Promise<Uint8Array | null> {
  const root = await getModelsRootDir(false);
  if (!root) return null;
  try {
    const modelDir = await root.getDirectoryHandle(
      sanitizeModelDirName(modelId),
      { create: false }
    );
    return await readNestedFile(modelDir, relativePath);
  } catch {
    return null;
  }
}

export async function listLocalOpfsModels(): Promise<ModelCacheEntry[]> {
  const root = await getModelsRootDir(false);
  if (!root) return [];

  const entries: ModelCacheEntry[] = [];
  const iterable = root as unknown as {
    values(): AsyncIterableIterator<FileSystemHandle>;
  };

  for await (const handle of iterable.values()) {
    if (handle.kind === 'directory') {
      const stats = await measureDirectory(handle as FileSystemDirectoryHandle);
      entries.push({
        modelId: unsanitizeModelDirName(handle.name),
        cached: stats.hasWeights,
        fileCount: stats.fileCount,
        totalBytes: stats.totalBytes,
        source: 'opfs',
      });
    }
  }

  return entries;
}

export async function deleteLocalOpfsModel(modelId?: string): Promise<void> {
  const root = await getModelsRootDir(false);
  if (!root) return;

  if (modelId) {
    try {
      await root.removeEntry(sanitizeModelDirName(modelId), { recursive: true });
    } catch {
      // Ignore if absent
    }
    return;
  }

  const iterable = root as unknown as {
    values(): AsyncIterableIterator<FileSystemHandle>;
  };
  for await (const handle of iterable.values()) {
    await root.removeEntry(handle.name, { recursive: true });
  }
}
