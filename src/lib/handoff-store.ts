import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { HandoffStore } from "@/lib/handoff-types";

const LOCK_RETRY_MS = 25;
const LOCK_TIMEOUT_MS = 10_000;
const STALE_LOCK_MS = 30_000;

let queuedOperation: Promise<unknown> = Promise.resolve();

const EMPTY_STORE: HandoffStore = { version: 1, handoffs: [] };

function dataPath(): string {
  const root = process.env.DATA_DIR?.trim() || path.join(process.cwd(), "data");
  return path.resolve(/* turbopackIgnore: true */ root, "handoffs.json");
}

function lockPath(): string {
  return `${dataPath()}.lock`;
}

function cloneStore(store: HandoffStore): HandoffStore {
  return structuredClone(store);
}

function ensureStore(value: HandoffStore): HandoffStore {
  if (!value || value.version !== 1 || !Array.isArray(value.handoffs)) {
    return cloneStore(EMPTY_STORE);
  }
  return { version: 1, handoffs: value.handoffs };
}

async function readStoreFile(): Promise<HandoffStore> {
  const raw = await readFile(dataPath(), "utf8");
  return ensureStore(JSON.parse(raw) as HandoffStore);
}

async function writeStoreFile(store: HandoffStore): Promise<void> {
  const filename = dataPath();
  const directory = path.dirname(filename);
  await mkdir(directory, { recursive: true });
  const temporary = `${filename}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(ensureStore(store), null, 2)}\n`, "utf8");
  await rename(temporary, filename);
}

async function waitForLock(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
}

async function acquireLock(): Promise<() => Promise<void>> {
  const filename = lockPath();
  const startedAt = Date.now();
  await mkdir(path.dirname(filename), { recursive: true });

  while (Date.now() - startedAt < LOCK_TIMEOUT_MS) {
    try {
      const handle = await open(filename, "wx");
      await handle.writeFile(`${process.pid}\n`);
      await handle.close();
      return async () => {
        await unlink(filename).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const details = await stat(filename);
        if (Date.now() - details.mtimeMs > STALE_LOCK_MS) {
          await unlink(filename).catch(() => undefined);
          continue;
        }
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code !== "ENOENT") throw statError;
      }
      await waitForLock();
    }
  }

  throw new Error("Handoff store is busy. Try again shortly.");
}

async function withHandoffLock<T>(operation: () => Promise<T>): Promise<T> {
  const next = queuedOperation.then(async () => {
    const release = await acquireLock();
    try {
      return await operation();
    } finally {
      await release();
    }
  });
  queuedOperation = next.then(() => undefined, () => undefined);
  return next as Promise<T>;
}

export async function loadHandoffStore(): Promise<HandoffStore> {
  try {
    return await readStoreFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return withHandoffLock(async () => {
      try {
        return await readStoreFile();
      } catch (retryError) {
        if ((retryError as NodeJS.ErrnoException).code !== "ENOENT") throw retryError;
        const initial = cloneStore(EMPTY_STORE);
        await writeStoreFile(initial);
        return initial;
      }
    });
  }
}

export async function updateHandoffStore(
  mutator: (store: HandoffStore) => HandoffStore | Promise<HandoffStore>,
): Promise<HandoffStore> {
  return withHandoffLock(async () => {
    let current: HandoffStore;
    try {
      current = await readStoreFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      current = cloneStore(EMPTY_STORE);
    }
    const next = ensureStore(await mutator(current));
    await writeStoreFile(next);
    return next;
  });
}
