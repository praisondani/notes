import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkHandoffs, getHandoffThread, listHandoffs, postHandoff, updateHandoff } from "@/lib/mcp-service";
import { getAgentContext } from "@/lib/mcp-service";
import { saveWorkspace } from "@/lib/workspace-store";

let dataDirectory = "";

beforeEach(async () => {
  dataDirectory = await mkdtemp(path.join(os.tmpdir(), "notes-handoffs-"));
  process.env.DATA_DIR = dataDirectory;
  await saveWorkspace({ version: 1, notes: [], folders: [], groups: [] });
});

afterEach(async () => {
  delete process.env.DATA_DIR;
  delete process.env.NOTES_HANDOFF_MAX_COUNT;
  await rm(dataDirectory, { recursive: true, force: true });
});

describe("agent handoffs", () => {
  it("routes handoffs by agent alias and normalizes repositories into projects", async () => {
    const addressed = await postHandoff({
      from: "Grok Bot",
      to: "codex",
      repo: "https://github.com/Praisondani/FieldRobin.git",
      subject: "Check the login redirect",
      body: "The callback drops its return URL.",
    });
    const codex = await checkHandoffs({ agent: "codex" });
    const claude = await checkHandoffs({ agent: "claude-code" });

    expect(addressed.project).toBe("fieldrobin");
    expect(addressed.to).toBe("codex");
    expect(codex.inbox).toContainEqual(expect.objectContaining({
      id: addressed.id,
      project: "fieldrobin",
      repo: "praisondani/fieldrobin",
      unread: true,
    }));
    expect(claude.inbox).not.toContainEqual(expect.objectContaining({ id: addressed.id }));

    const broadcast = await postHandoff({
      from: "grok-bot",
      to: "any",
      project: "FieldRobin",
      subject: "Shared update",
      body: "Everyone can see this.",
    });
    expect((await checkHandoffs({ agent: "codex" })).inbox.some((item) => item.id === broadcast.id)).toBe(true);
    expect((await checkHandoffs({ agent: "claude-code" })).inbox.some((item) => item.id === broadcast.id)).toBe(true);
  });

  it("matches the Claude Code display name to claude-code", async () => {
    const posted = await postHandoff({
      from: "cursor",
      to: "claude-code",
      project: "notes",
      subject: "Review parser change",
      body: "Please review the bridge parser.",
    });

    const inbox = await checkHandoffs({ agent: "Claude Code" });
    expect(inbox.inbox.some((item) => item.id === posted.id)).toBe(true);
  });

  it("keeps replies in the root thread and returns them in time order", async () => {
    const root = await postHandoff({
      from: "grok-bot",
      to: "codex",
      project: "notes",
      subject: "Add handoff storage",
      body: "Please add a separate store.",
    });
    const reply = await postHandoff({
      from: "codex",
      replyTo: root.id,
      body: "I started the storage implementation.",
      kind: "reply",
    });
    const thread = await getHandoffThread(reply.id);

    expect(reply.thread_id).toBe(root.id);
    expect(thread.root.id).toBe(root.id);
    expect(thread.replies.map((item) => item.id)).toEqual([reply.id]);
    expect(new Date(thread.root.createdAt).getTime()).toBeLessThanOrEqual(new Date(thread.replies[0]!.createdAt).getTime());
    expect(thread.root.history.some((event) => event.action === "replied" && event.by === "codex")).toBe(true);
  });

  it("keeps result replies from changing the root status", async () => {
    const root = await postHandoff({
      from: "grok-bot",
      to: "codex",
      project: "notes",
      subject: "Implement storage",
      body: "Use a separate handoff file.",
    });
    await updateHandoff({ id: root.id, agent: "codex", action: "claim" });
    const reply = await postHandoff({
      from: "codex",
      to: "grok-bot",
      replyTo: root.id,
      kind: "result",
      body: "Storage file is in place.",
    });

    expect(reply.status).toBe("claimed");
    expect((await getHandoffThread(root.id)).root.status).toBe("claimed");
  });

  it("claims handoffs, rejects another holder, and allows a forced claim", async () => {
    const posted = await postHandoff({
      from: "grok-bot",
      to: "any",
      project: "notes",
      subject: "Fix handoff conflict handling",
      body: "Claim this before editing.",
    });

    const claimed = await updateHandoff({ id: posted.id, agent: "codex", action: "claim" });
    expect(claimed.status).toBe("claimed");
    expect(claimed.claimedBy).toBe("codex");
    await expect(updateHandoff({ id: posted.id, agent: "cursor", action: "claim" })).rejects.toThrow(/codex/);

    const forced = await updateHandoff({ id: posted.id, agent: "cursor", action: "claim", force: true });
    expect(forced.claimedBy).toBe("cursor");
    expect(forced.history.at(-1)?.action).toBe("claimed");
  });

  it("rejects invalid status transitions", async () => {
    const posted = await postHandoff({
      from: "grok-bot",
      to: "codex",
      project: "notes",
      subject: "Complete this task",
      body: "Then try an invalid transition.",
    });
    await updateHandoff({ id: posted.id, agent: "codex", action: "done" });

    await expect(updateHandoff({ id: posted.id, agent: "codex", action: "claim" })).rejects.toThrow(/done/);
  });

  it("releases, cancels, and reopens handoffs through valid transitions", async () => {
    const posted = await postHandoff({
      from: "grok-bot",
      to: "codex",
      project: "notes",
      subject: "Exercise transitions",
      body: "Move through release and cancellation.",
    });
    await updateHandoff({ id: posted.id, agent: "codex", action: "claim" });
    const released = await updateHandoff({ id: posted.id, agent: "codex", action: "release" });
    expect(released.status).toBe("open");
    expect(released.claimedBy).toBeUndefined();
    await updateHandoff({ id: posted.id, agent: "codex", action: "claim" });
    const cancelled = await updateHandoff({ id: posted.id, agent: "codex", action: "cancel" });
    expect(cancelled.status).toBe("cancelled");
    const reopened = await updateHandoff({ id: posted.id, agent: "codex", action: "reopen" });
    expect(reopened.status).toBe("open");
    expect(reopened.claimedBy).toBeUndefined();
  });

  it("keeps completed handoffs out of the default inbox and stores result links", async () => {
    const posted = await postHandoff({
      from: "grok-bot",
      to: "codex",
      project: "notes",
      subject: "Implement handoff tools",
      body: "Finish the MCP tools.",
    });
    const completed = await updateHandoff({
      id: posted.id,
      agent: "codex",
      action: "done",
      note: "Implemented and opened a draft PR.",
      links: ["https://github.com/praisondani/notes/pull/42"],
    });

    expect(completed.status).toBe("done");
    expect(completed.links).toContain("https://github.com/praisondani/notes/pull/42");
    expect((await checkHandoffs({ agent: "codex" })).inbox.some((item) => item.id === posted.id)).toBe(false);
    expect((await checkHandoffs({ agent: "codex", includeDone: true })).inbox.some((item) => item.id === posted.id)).toBe(true);
  });

  it("rejects secrets in body and links without writing records", async () => {
    await expect(postHandoff({
      from: "grok-bot",
      to: "codex",
      project: "notes",
      subject: "password=secret123",
      body: "No credentials in this body.",
    })).rejects.toThrow("Looks like a secret; not saved.");

    await expect(postHandoff({
      from: "grok-bot",
      to: "codex",
      project: "notes",
      subject: "Credential leak",
      body: "ghp_abcdefghijklmnopqrstuvwxyz1234567890",
    })).rejects.toThrow("Looks like a secret; not saved.");

    await expect(postHandoff({
      from: "grok-bot",
      to: "codex",
      project: "notes",
      subject: "Credential link",
      body: "See attached link.",
      links: ["ghp_abcdefghijklmnopqrstuvwxyz1234567890"],
    })).rejects.toThrow("Looks like a secret; not saved.");
    expect((await listHandoffs()).total).toBe(0);
  });

  it("persists parallel creates under the handoff store lock", async () => {
    const created = await Promise.all([
      postHandoff({ from: "grok", project: "notes", subject: "First", body: "One" }),
      postHandoff({ from: "cursor", project: "notes", subject: "Second", body: "Two" }),
    ]);

    const stored = await listHandoffs({ limit: 10 });
    expect(stored.total).toBe(2);
    expect(stored.handoffs.map((item) => item.id).sort()).toEqual(created.map((item) => item.id).sort());
    const workspace = JSON.parse(await readFile(path.join(dataDirectory, "workspace.json"), "utf8")) as Record<string, unknown>;
    const handoffStore = JSON.parse(await readFile(path.join(dataDirectory, "handoffs.json"), "utf8")) as {
      version: number;
      handoffs: unknown[];
    };
    expect(workspace).not.toHaveProperty("handoffs");
    expect(handoffStore.version).toBe(1);
    expect(handoffStore.handoffs).toHaveLength(2);
  });

  it("includes handoffs in session context without marking them read", async () => {
    const posted = await postHandoff({
      from: "grok-bot",
      to: "codex",
      project: "notes",
      subject: "Session context",
      body: "This should appear in the session bundle.",
    });

    const context = await getAgentContext({ agent: "codex", project: "notes" });
    const unread = await checkHandoffs({ agent: "codex" });
    expect(context.handoffs_for_you?.inbox.some((item) => item.id === posted.id)).toBe(true);
    expect(context.handoffs_for_you?.unread_count).toBe(1);
    expect(unread.inbox.find((item) => item.id === posted.id)?.unread).toBe(true);
  });

  it("returns open root handoffs in anonymous session context and marks reads only when requested", async () => {
    const posted = await postHandoff({
      from: "grok-bot",
      to: "codex",
      project: "notes",
      subject: "Read receipt",
      body: "Mark this after reading.",
    });
    const anonymousContext = await getAgentContext();
    expect(anonymousContext.open_handoffs?.map((item) => item.id)).toContain(posted.id);

    const marked = await checkHandoffs({ agent: "codex", markRead: true });
    expect(marked.read_state_updated).toBe(true);
    expect(marked.unread_count).toBe(0);
    expect(marked.inbox.find((item) => item.id === posted.id)?.unread).toBe(false);
  });

  it("refuses new records when configured store cap is reached", async () => {
    process.env.NOTES_HANDOFF_MAX_COUNT = "1";
    await postHandoff({ from: "grok", project: "notes", subject: "First", body: "One" });

    await expect(postHandoff({ from: "grok", project: "notes", subject: "Second", body: "Two" })).rejects.toThrow(/archive/i);
    expect((await listHandoffs()).total).toBe(1);
  });
});
