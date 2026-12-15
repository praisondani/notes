import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export type HandoffStatus = "open" | "claimed" | "done" | "cancelled";
export type HandoffKind = "ask" | "info" | "reply" | "result";
export type HandoffEventAction = "created" | "claimed" | "replied" | "done" | "cancelled" | "reopened";

export type HandoffEvent = {
  at: string;
  by: string;
  byClient: string;
  action: HandoffEventAction;
  note?: string;
};

export type Handoff = {
  id: string;
  threadId: string;
  replyTo?: string;
  project: string;
  repo?: string;
  from: string;
  fromClient: string;
  to: string;
  kind: HandoffKind;
  subject: string;
  body: string;
  links: string[];
  status: HandoffStatus;
  claimedBy?: string;
  claimedAt?: string;
  createdAt: string;
  updatedAt: string;
  readBy: string[];
  history: HandoffEvent[];
};

export type HandoffStore = {
  version: 1;
  handoffs: Handoff[];
};

const LOCK_RETRY_MS = 25;
const LOCK_TIMEOUT_MS = 10_000;
const STALE_LOCK_MS = 30_000;

let queuedOperation: Promise<unknown> = Promise.resolve();

function dataPath(): string {
  const root = process.env.DATA_DIR?.trim() || path.join(process.cwd(), "data");
  return path.resolve(/* turbopackIgnore: true */ root, "handoffs.json");
}

function lockPath(): string {
  return `${dataPath()}.lock`;
}

function emptyHandoffStore(): HandoffStore {
  return { version: 1, handoffs: [] };
}

function ensureHandoffStore(value: unknown): HandoffStore {
  if (
    !value
    || typeof value !== "object"
    || (value as HandoffStore).version !== 1
    || !Array.isArray((value as HandoffStore).handoffs)
  ) {
    throw new Error("Handoff store is invalid.");
  }
  return value as HandoffStore;
}

async function readHandoffFile(): Promise<HandoffStore> {
  const raw = await readFile(dataPath(), "utf8");
  return ensureHandoffStore(JSON.parse(raw) as unknown);
}

async function writeHandoffFile(store: HandoffStore): Promise<void> {
  const filename = dataPath();
  await mkdir(path.dirname(filename), { recursive: true });
  const temporary = `${filename}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(ensureHandoffStore(store), null, 2)}\n`, "utf8");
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
    return structuredClone(await readHandoffFile());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return emptyHandoffStore();
  }
}

export async function updateHandoffStore(mutator: (store: HandoffStore) => HandoffStore | Promise<HandoffStore>): Promise<HandoffStore> {
  return withHandoffLock(async () => {
    let current: HandoffStore;
    try {
      current = await readHandoffFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      current = emptyHandoffStore();
    }
    const next = ensureHandoffStore(await mutator(current));
    await writeHandoffFile(next);
    return structuredClone(next);
  });
}
