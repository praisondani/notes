import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getAgentContext } from "@/lib/mcp-service";
import {
  checkHandoffs,
  getHandoffThread,
  listHandoffs,
  postHandoff,
  updateHandoff,
} from "@/lib/handoffs";
import { saveWorkspace } from "@/lib/workspace-store";

let dataDirectory = "";

const client = { source: "oauth" as const, clientId: "notes_client_test", clientName: "Cursor" };

beforeEach(async () => {
  dataDirectory = await mkdtemp(path.join(os.tmpdir(), "notes-handoffs-"));
  process.env.DATA_DIR = dataDirectory;
  delete process.env.HANDOFFS_MAX;
  await saveWorkspace({ version: 1, notes: [], folders: [], groups: [] });
});

afterEach(async () => {
  delete process.env.DATA_DIR;
  delete process.env.HANDOFFS_MAX;
  await rm(dataDirectory, { recursive: true, force: true });
});

describe("handoff layer", () => {
  it("posts then checks with repo normalization, unread inbox, and any matching", async () => {
    const posted = await postHandoff({
      from: "codex",
      to: "any",
      repo: "https://github.com/PraisonDani/FieldRobin.git",
      subject: "Need review",
      body: "Please review the draft PR.",
      links: ["https://github.com/praisondani/fieldrobin/pull/1"],
    }, client);

    expect(posted.project).toBe("fieldrobin");
    expect(posted.to).toBe("any");
    expect(posted.status).toBe("open");
    expect(posted.id).toMatch(/^ho-/);

    const forCursor = await checkHandoffs({ agent: "cursor", repo: "praisondani/fieldrobin" });
    expect(forCursor.unread_count).toBe(1);
    expect(forCursor.open_for_me_count).toBe(1);
    expect(forCursor.inbox).toHaveLength(1);
    expect(forCursor.inbox[0]?.unread).toBe(true);
    expect(forCursor.inbox[0]?.project).toBe("fieldrobin");
    expect(forCursor.inbox[0]?.repo).toBe("praisondani/fieldrobin");
    expect(forCursor.summary).toMatch(/fieldrobin/i);

    const filteredOut = await checkHandoffs({ agent: "cursor", project: "notes" });
    expect(filteredOut.inbox).toHaveLength(0);
    expect(filteredOut.open_for_me_count).toBe(0);
  });

  it("matches agent aliases such as Claude Code to claude-code", async () => {
    await postHandoff({
      from: "grok",
      to: "Claude Code",
      project: "notes",
      subject: "Please take this",
      body: "Alias matching should work both ways.",
    }, client);

    const asClaude = await checkHandoffs({ agent: "claude" });
    const asClaudeCode = await checkHandoffs({ agent: "claude-code" });
    expect(asClaude.open_for_me_count).toBe(1);
    expect(asClaudeCode.open_for_me_count).toBe(1);
    expect(asClaude.inbox[0]?.to).toBe("claude-code");

    const waiting = await checkHandoffs({ agent: "grok-bot" });
    expect(waiting.waiting_on_others).toHaveLength(1);
    expect(waiting.waiting_on_others[0]?.from).toBe("grok-bot");
  });

  it("joins replies into a thread and returns root plus replies in time order", async () => {
    const root = await postHandoff({
      from: "cursor",
      to: "codex",
      project: "notes",
      subject: "Ship handoffs",
      body: "Please implement the handoff store.",
    }, client);

    const reply = await postHandoff({
      from: "codex",
      reply_to: root.id,
      kind: "result",
      body: "Draft PR opened.",
      links: ["https://github.com/praisondani/notes/pull/99"],
    }, client);

    expect(reply.thread_id).toBe(root.id);
    expect(reply.project).toBe("notes");

    const thread = await getHandoffThread({ id: reply.id });
    expect(thread.root.id).toBe(root.id);
    expect(thread.root.status).toBe("open");
    expect(thread.replies).toHaveLength(1);
    expect(thread.replies[0]?.id).toBe(reply.id);
    expect(thread.replies[0]?.kind).toBe("result");
    expect(thread.root.history.some((event) => event.action === "created")).toBe(true);
  });

  it("names the claim holder on conflict and allows force override", async () => {
    const posted = await postHandoff({
      from: "cursor",
      to: "any",
      project: "notes",
      subject: "Claim me",
      body: "Race condition test.",
    }, client);

    await updateHandoff({ id: posted.id, agent: "codex", action: "claim" }, client);
    await expect(updateHandoff({ id: posted.id, agent: "claude-code", action: "claim" }, client))
      .rejects.toThrow(/codex/i);

    const forced = await updateHandoff({
      id: posted.id,
      agent: "claude-code",
      action: "claim",
      force: true,
    }, client);
    expect(forced.claimedBy).toBe("claude-code");
    expect(forced.status).toBe("claimed");
  });

  it("rejects invalid status transitions such as done to claimed", async () => {
    const posted = await postHandoff({
      from: "cursor",
      to: "codex",
      project: "notes",
      subject: "Finish then claim",
      body: "Should not allow done -> claimed.",
    }, client);

    await updateHandoff({ id: posted.id, agent: "codex", action: "done", note: "Finished" }, client);
    await expect(updateHandoff({ id: posted.id, agent: "claude-code", action: "claim" }, client))
      .rejects.toThrow(/transition|cannot|invalid/i);
  });

  it("removes done handoffs from the open inbox unless include_done", async () => {
    const posted = await postHandoff({
      from: "cursor",
      to: "codex",
      project: "notes",
      subject: "Close me",
      body: "Mark done with a PR link.",
    }, client);

    await updateHandoff({
      id: posted.id,
      agent: "codex",
      action: "done",
      links: ["https://github.com/praisondani/notes/pull/42"],
    }, client);

    const openInbox = await checkHandoffs({ agent: "codex", project: "notes" });
    expect(openInbox.inbox).toHaveLength(0);
    expect(openInbox.open_for_me_count).toBe(0);

    const withDone = await checkHandoffs({ agent: "codex", project: "notes", include_done: true });
    expect(withDone.inbox).toHaveLength(1);
    expect(withDone.inbox[0]?.status).toBe("done");
    expect(withDone.inbox[0]?.links).toContain("https://github.com/praisondani/notes/pull/42");
  });

  it("rejects secret content without persisting the handoff", async () => {
    await expect(postHandoff({
      from: "cursor",
      to: "any",
      project: "notes",
      subject: "Secret dump",
      body: "password: hunter2-secret",
    }, client)).rejects.toThrow(/Looks like a secret/);

    await expect(postHandoff({
      from: "cursor",
      to: "any",
      project: "notes",
      subject: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      body: "safe body",
    }, client)).rejects.toThrow(/Looks like a secret/);

    await expect(postHandoff({
      from: "cursor",
      to: "any",
      project: "notes",
      subject: "Link secret",
      body: "see link",
      links: ["https://example.com/?token=ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
    }, client)).rejects.toThrow(/Looks like a secret/);

    const listed = await listHandoffs({ project: "notes" });
    expect(listed.handoffs).toHaveLength(0);
  });

  it("persists two parallel post_handoff calls", async () => {
    const [first, second] = await Promise.all([
      postHandoff({
        from: "cursor",
        to: "codex",
        project: "notes",
        subject: "Parallel A",
        body: "First parallel handoff.",
      }, client),
      postHandoff({
        from: "claude-code",
        to: "any",
        project: "notes",
        subject: "Parallel B",
        body: "Second parallel handoff.",
      }, client),
    ]);

    expect(first.id).not.toBe(second.id);
    const listed = await listHandoffs({ project: "notes", limit: 10 });
    expect(listed.handoffs).toHaveLength(2);
    expect(listed.handoffs.map((item) => item.subject).sort()).toEqual(["Parallel A", "Parallel B"]);
  });

  it("includes handoffs_for_you from get_agent_context without marking read", async () => {
    const posted = await postHandoff({
      from: "codex",
      to: "cursor",
      repo: "praisondani/notes",
      subject: "Context bundle",
      body: "Should appear unread in get_agent_context.",
    }, client);

    const context = await getAgentContext({
      agent: "cursor",
      repo: "praisondani/notes",
    });

    expect(context.handoffs_for_you).toBeTruthy();
    expect(context.handoffs_for_you?.open_for_me_count).toBe(1);
    expect(context.handoffs_for_you?.inbox[0]?.id).toBe(posted.id);
    expect(context.handoffs_for_you?.inbox[0]?.unread).toBe(true);
    expect(context.open_handoffs).toBeUndefined();

    const again = await checkHandoffs({ agent: "cursor", repo: "praisondani/notes" });
    expect(again.inbox[0]?.unread).toBe(true);

    const withoutAgent = await getAgentContext({});
    expect(withoutAgent.open_handoffs?.some((item) => item.id === posted.id)).toBe(true);
    expect(withoutAgent.handoffs_for_you).toBeUndefined();
  });
});
