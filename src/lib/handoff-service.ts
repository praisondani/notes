import { randomUUID } from "node:crypto";
import { detectSecret } from "@/lib/secrets-guard";
import { loadHandoffStore, updateHandoffStore } from "@/lib/handoff-store";
import type { Handoff, HandoffEvent, HandoffKind, HandoffStatus } from "@/lib/handoff-store";
import { McpServiceError } from "@/lib/mcp-service-error";

const MAX_LIST_LIMIT = 100;

function fail(message: string): never {
  throw new McpServiceError(message);
}

function textValue(value: unknown, label: string, maxLength: number, allowEmpty = false): string {
  if (typeof value !== "string") fail(`${label} must be text`);
  if (value.length > maxLength) fail(`${label} is too long`);
  if (!allowEmpty && value.trim().length === 0) fail(`${label} is required`);
  return value;
}

function boundedInteger(value: unknown, label: string, minimum: number, maximum: number): number {
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    fail(`${label} must be an integer between ${minimum} and ${maximum}`);
  }
  return value as number;
}

type HandoffOperationContext = {
  source: "oauth" | "bearer" | "stdio" | "file" | "environment";
  clientId?: string;
  clientName?: string;
  label?: string;
};

export type PostHandoffInput = {
  from: string;
  to?: string;
  project?: string;
  repo?: string;
  subject?: string;
  body: string;
  kind?: HandoffKind;
  links?: string[];
  replyTo?: string;
};

export type PostHandoffResult = {
  id: string;
  thread_id: string;
  project: string;
  to: string;
  status: HandoffStatus;
  created_at: string;
};

export type HandoffInboxEntry = {
  id: string;
  thread_id: string;
  project: string;
  repo?: string;
  from: string;
  to: string;
  kind: HandoffKind;
  subject: string;
  status: HandoffStatus;
  claimed_by?: string;
  links: string[];
  created_at: string;
  unread: boolean;
};

export type CheckHandoffsOptions = {
  agent: string;
  project?: string;
  repo?: string;
  includeDone?: boolean;
  markRead?: boolean;
  limit?: number;
};

export type CheckHandoffsResult = {
  unread_count: number;
  open_for_me_count: number;
  inbox: HandoffInboxEntry[];
  waiting_on_others: HandoffInboxEntry[];
  summary: string;
  read_state_updated?: boolean;
  notice?: string;
};

export type GetHandoffThreadOptions = {
  agent?: string;
  canMarkRead?: boolean;
};

export type UpdateHandoffInput = {
  id: string;
  agent: string;
  action: "claim" | "release" | "done" | "cancel" | "reopen";
  note?: string;
  links?: string[];
  force?: boolean;
};

export type ListHandoffsOptions = {
  project?: string;
  repo?: string;
  status?: HandoffStatus;
  agent?: string;
  from?: string;
  to?: string;
  since?: string;
  limit?: number;
};

type HandoffFilters = { project?: string; repo?: string };

const HANDOFF_KINDS: HandoffKind[] = ["ask", "info", "reply", "result"];
const HANDOFF_STATUSES: HandoffStatus[] = ["open", "claimed", "done", "cancelled"];
const AGENT_ALIASES = [
  new Set(["claude", "claude-code"]),
  new Set(["grok", "grok-bot", "grokbot"]),
];

function normalizeHandoffAgent(value: unknown): string {
  return textValue(value, "Agent", 120).trim().toLocaleLowerCase().replace(/\s+/g, "-");
}

function agentsMatch(left: string, right: string): boolean {
  const normalizedLeft = normalizeHandoffAgent(left);
  const normalizedRight = normalizeHandoffAgent(right);
  if (normalizedLeft === normalizedRight) return true;
  return AGENT_ALIASES.some((aliases) => aliases.has(normalizedLeft) && aliases.has(normalizedRight));
}

function normalizeHandoffProject(value: unknown): string {
  const project = textValue(value, "Project", 120)
    .trim()
    .toLocaleLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (!project) fail("Project is invalid");
  return project;
}

function normalizeHandoffRepo(value: unknown): string {
  const repo = textValue(value, "Repo", 500)
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/^git@github\.com:/i, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLocaleLowerCase();
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repo)) fail("Repo must be a GitHub owner/name pair");
  return repo;
}

function normalizeHandoffFilters(options: HandoffFilters): HandoffFilters {
  return {
    project: options.project === undefined ? undefined : normalizeHandoffProject(options.project),
    repo: options.repo === undefined ? undefined : normalizeHandoffRepo(options.repo),
  };
}

function handoffMatchesFilters(handoff: Handoff, filters: HandoffFilters): boolean {
  return (!filters.project || handoff.project === filters.project)
    && (!filters.repo || handoff.repo === filters.repo);
}

function normalizeHandoffLinks(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20) fail("Links must contain no more than 20 items");
  return value.map((item) => textValue(item, "Link", 4_096).trim());
}

function rejectHandoffSecrets(values: Array<string | undefined>, links: string[]): void {
  for (const value of [...values.filter((item): item is string => item !== undefined), ...links]) {
    const detection = detectSecret(value);
    if (detection.blocked) fail(detection.message ?? "Looks like a secret; not saved.");
  }
}

function handoffClientName(context?: HandoffOperationContext): string {
  if (!context) return "Unknown agent";
  if (context.clientId && context.clientName) return context.clientName;
  if (context.label) return context.label;
  return {
    oauth: "OAuth Client",
    stdio: "Local stdio",
    file: "File Token",
    environment: "Environment Token",
    bearer: "Bearer Token",
  }[context.source];
}

function handoffStoreCap(): number {
  const configured = process.env.NOTES_HANDOFF_MAX_COUNT?.trim();
  if (!configured) return 5_000;
  const cap = Number(configured);
  if (!Number.isSafeInteger(cap) || cap < 1) fail("NOTES_HANDOFF_MAX_COUNT must be a positive integer");
  return cap;
}

function createHandoffEvent(
  action: HandoffEvent["action"],
  agent: string,
  clientName: string,
  at: string,
  note?: string,
): HandoffEvent {
  return { at, by: agent, byClient: clientName, action, ...(note ? { note } : {}) };
}

function handoffRoot(store: Awaited<ReturnType<typeof loadHandoffStore>>, handoff: Handoff): Handoff {
  const root = store.handoffs.find((item) => item.id === handoff.threadId && item.threadId === item.id);
  if (!root) fail("Handoff thread root not found");
  return root;
}

function inboxEntry(handoff: Handoff, agent: string): HandoffInboxEntry {
  return {
    id: handoff.id,
    thread_id: handoff.threadId,
    project: handoff.project,
    ...(handoff.repo ? { repo: handoff.repo } : {}),
    from: handoff.from,
    to: handoff.to,
    kind: handoff.kind,
    subject: handoff.subject,
    status: handoff.status,
    ...(handoff.claimedBy ? { claimed_by: handoff.claimedBy } : {}),
    links: [...handoff.links],
    created_at: handoff.createdAt,
    unread: !handoff.readBy.some((reader) => agentsMatch(reader, agent)),
  };
}

function sortHandoffsNewestFirst(handoffs: Handoff[]): Handoff[] {
  return [...handoffs].sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
}

function isActiveHandoff(handoff: Handoff): boolean {
  return handoff.status === "open" || handoff.status === "claimed";
}

export async function postHandoff(input: PostHandoffInput, context?: HandoffOperationContext): Promise<PostHandoffResult> {
  const from = normalizeHandoffAgent(input.from);
  const to = input.to === undefined ? "any" : normalizeHandoffAgent(input.to);
  const replyTo = input.replyTo === undefined ? undefined : textValue(input.replyTo, "Reply to", 200).trim();
  const body = textValue(input.body, "Body", 8_000).trim();
  const links = normalizeHandoffLinks(input.links);
  const explicitSubject = input.subject === undefined ? undefined : textValue(input.subject, "Subject", 140).trim();
  if (!replyTo && !explicitSubject) fail("Subject is required unless this is a reply");
  if (input.kind !== undefined && !HANDOFF_KINDS.includes(input.kind)) fail("Handoff kind is invalid");
  rejectHandoffSecrets([explicitSubject, body], links);

  const id = `ho-${randomUUID()}`;
  const now = new Date().toISOString();
  const clientName = handoffClientName(context);
  let result: PostHandoffResult | undefined;

  await updateHandoffStore((store) => {
    if (store.handoffs.length >= handoffStoreCap()) {
      fail("Handoff store is full. Ask George to archive older handoffs before creating more.");
    }

    let root: Handoff | undefined;
    let project: string;
    let repo: string | undefined;
    if (replyTo) {
      const parent = store.handoffs.find((item) => item.id === replyTo);
      if (!parent) fail("Reply target not found");
      root = handoffRoot(store, parent);
      project = root.project;
      repo = root.repo;
    } else {
      repo = input.repo === undefined ? undefined : normalizeHandoffRepo(input.repo);
      project = input.project === undefined
        ? (repo ? normalizeHandoffProject(repo.split("/").at(-1)) : fail("Project or repo is required"))
        : normalizeHandoffProject(input.project);
    }

    const subject = explicitSubject || (root ? `Re: ${root.subject}`.slice(0, 140) : "");
    rejectHandoffSecrets([subject], links);
    const kind = input.kind ?? (replyTo ? "reply" : input.to === undefined ? "info" : "ask");
    const status = root?.status ?? "open";
    const event = createHandoffEvent(replyTo ? "replied" : "created", from, clientName, now, replyTo ? subject : undefined);
    const handoff: Handoff = {
      id,
      threadId: root?.id ?? id,
      ...(replyTo ? { replyTo } : {}),
      project,
      ...(repo ? { repo } : {}),
      from,
      fromClient: clientName,
      to,
      kind,
      subject,
      body,
      links,
      status,
      createdAt: now,
      updatedAt: now,
      readBy: [from],
      history: [event],
    };

    if (root) {
      root.updatedAt = now;
      root.history.push(event);
    }
    store.handoffs.push(handoff);
    result = { id, thread_id: handoff.threadId, project, to, status, created_at: now };
    return store;
  });

  return result!;
}

export async function checkHandoffs(
  options: CheckHandoffsOptions,
  permissions: { canMarkRead?: boolean } = {},
): Promise<CheckHandoffsResult> {
  const agent = normalizeHandoffAgent(options.agent);
  const filters = normalizeHandoffFilters(options);
  const includeDone = options.includeDone ?? false;
  const limit = options.limit === undefined ? 20 : boundedInteger(options.limit, "Limit", 1, MAX_LIST_LIMIT);
  if (typeof includeDone !== "boolean") fail("Include done must be a boolean");
  if (options.markRead !== undefined && typeof options.markRead !== "boolean") fail("Mark read must be a boolean");

  const canMarkRead = permissions.canMarkRead ?? true;
  let store = await loadHandoffStore();
  let candidates = store.handoffs
    .filter((handoff) => handoffMatchesFilters(handoff, filters))
    .filter((handoff) => agentsMatch(handoff.to, agent) || handoff.to === "any")
    .filter((handoff) => isActiveHandoff(handoff) || (includeDone && handoff.status === "done"));

  let readStateUpdated = false;
  const notice = options.markRead && !canMarkRead
    ? "Read state was not updated because this credential lacks notes:write."
    : undefined;
  if (options.markRead && canMarkRead) {
    const inboxIds = new Set(candidates.map((handoff) => handoff.id));
    store = await updateHandoffStore((current) => {
      for (const handoff of current.handoffs) {
        if (inboxIds.has(handoff.id) && !handoff.readBy.some((reader) => agentsMatch(reader, agent))) {
          handoff.readBy.push(agent);
        }
      }
      return current;
    });
    candidates = store.handoffs
      .filter((handoff) => handoffMatchesFilters(handoff, filters))
      .filter((handoff) => agentsMatch(handoff.to, agent) || handoff.to === "any")
      .filter((handoff) => isActiveHandoff(handoff) || (includeDone && handoff.status === "done"));
    readStateUpdated = true;
  }

  const inbox = sortHandoffsNewestFirst(candidates);
  const openForMe = inbox.filter((handoff) => isActiveHandoff(handoff)
    && !agentsMatch(handoff.from, agent)
    && (handoff.status === "open" || (handoff.status === "claimed" && !!handoff.claimedBy && agentsMatch(handoff.claimedBy, agent))));
  const waitingOnOthers = sortHandoffsNewestFirst(store.handoffs.filter((handoff) =>
    handoffMatchesFilters(handoff, filters)
    && isActiveHandoff(handoff)
    && agentsMatch(handoff.from, agent)
    && !agentsMatch(handoff.to, agent)));
  const summaries = openForMe.slice(0, 3).map((handoff) => `${handoff.project}: ${handoff.subject}`);
  const summary = openForMe.length === 0
    ? `No open handoffs for ${agent}.`
    : `${openForMe.length} open handoff${openForMe.length === 1 ? "" : "s"} for ${agent} (${summaries.join("; ")}${openForMe.length > summaries.length ? `; +${openForMe.length - summaries.length} more` : ""}).`;

  return {
    unread_count: inbox.filter((handoff) => !handoff.readBy.some((reader) => agentsMatch(reader, agent))).length,
    open_for_me_count: openForMe.length,
    inbox: inbox.slice(0, limit).map((handoff) => inboxEntry(handoff, agent)),
    waiting_on_others: waitingOnOthers.slice(0, limit).map((handoff) => inboxEntry(handoff, agent)),
    summary,
    ...(options.markRead ? { read_state_updated: readStateUpdated } : {}),
    ...(notice ? { notice } : {}),
  };
}

export async function getHandoffThread(id: string, options: GetHandoffThreadOptions = {}): Promise<{
  root: Handoff;
  replies: Handoff[];
  read_state_updated: boolean;
  notice?: string;
}> {
  const handoffId = textValue(id, "Handoff id", 200).trim();
  let store = await loadHandoffStore();
  const target = store.handoffs.find((handoff) => handoff.id === handoffId);
  if (!target) fail("Handoff not found");
  const root = handoffRoot(store, target);
  const agent = options.agent === undefined ? undefined : normalizeHandoffAgent(options.agent);
  const canMarkRead = options.canMarkRead ?? true;
  let readStateUpdated = false;
  if (agent && canMarkRead) {
    store = await updateHandoffStore((current) => {
      for (const handoff of current.handoffs) {
        if (handoff.threadId === root.id && !handoff.readBy.some((reader) => agentsMatch(reader, agent))) {
          handoff.readBy.push(agent);
        }
      }
      return current;
    });
    readStateUpdated = true;
  }

  const updatedRoot = store.handoffs.find((handoff) => handoff.id === root.id);
  if (!updatedRoot) fail("Handoff thread root not found");
  const replies = store.handoffs
    .filter((handoff) => handoff.threadId === root.id && handoff.id !== root.id)
    .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
  return {
    root: updatedRoot,
    replies,
    read_state_updated: readStateUpdated,
    ...(agent && !canMarkRead ? { notice: "Read state was not updated because this credential lacks notes:write." } : {}),
  };
}

export async function updateHandoff(input: UpdateHandoffInput, context?: HandoffOperationContext): Promise<Handoff> {
  const handoffId = textValue(input.id, "Handoff id", 200).trim();
  const agent = normalizeHandoffAgent(input.agent);
  const note = input.note === undefined ? undefined : textValue(input.note, "Note", 2_000).trim();
  const links = normalizeHandoffLinks(input.links);
  if (typeof input.force !== "undefined" && typeof input.force !== "boolean") fail("Force must be a boolean");
  rejectHandoffSecrets([note], links);
  const clientName = handoffClientName(context);
  const now = new Date().toISOString();
  let updated: Handoff | undefined;

  await updateHandoffStore((store) => {
    const target = store.handoffs.find((handoff) => handoff.id === handoffId);
    if (!target) fail("Handoff not found");
    const root = handoffRoot(store, target);
    const currentStatus = root.status;
    let eventAction: HandoffEvent["action"];
    let eventNote = note;

    if (input.action === "claim") {
      if (currentStatus === "claimed" && root.claimedBy && !agentsMatch(root.claimedBy, agent) && !input.force) {
        fail(`Handoff is already claimed by ${root.claimedBy}. Use force: true to take over.`);
      }
      if (currentStatus === "claimed" && root.claimedBy && agentsMatch(root.claimedBy, agent)) {
        updated = structuredClone(root);
        return store;
      }
      if (currentStatus !== "open" && currentStatus !== "claimed") fail(`Cannot claim a ${currentStatus} handoff`);
      root.status = "claimed";
      root.claimedBy = agent;
      root.claimedAt = now;
      eventAction = "claimed";
    } else if (input.action === "release") {
      if (currentStatus !== "claimed") fail(`Cannot release a ${currentStatus} handoff`);
      if (root.claimedBy && !agentsMatch(root.claimedBy, agent) && !input.force) {
        fail(`Handoff is claimed by ${root.claimedBy}; only the holder can release it without force: true.`);
      }
      root.status = "open";
      delete root.claimedBy;
      delete root.claimedAt;
      eventAction = "reopened";
      eventNote = note ? `Released: ${note}` : "Released the handoff.";
    } else if (input.action === "done") {
      if (!isActiveHandoff(root)) fail(`Cannot complete a ${currentStatus} handoff`);
      root.status = "done";
      eventAction = "done";
    } else if (input.action === "cancel") {
      if (!isActiveHandoff(root)) fail(`Cannot cancel a ${currentStatus} handoff`);
      root.status = "cancelled";
      eventAction = "cancelled";
    } else if (input.action === "reopen") {
      if (currentStatus !== "done" && currentStatus !== "cancelled") fail(`Cannot reopen a ${currentStatus} handoff`);
      root.status = "open";
      delete root.claimedBy;
      delete root.claimedAt;
      eventAction = "reopened";
    } else {
      fail("Handoff action is invalid");
    }

    if (links.length) root.links = [...new Set([...root.links, ...links])];
    root.updatedAt = now;
    root.history.push(createHandoffEvent(eventAction, agent, clientName, now, eventNote));
    for (const handoff of store.handoffs) {
      if (handoff.threadId === root.id) handoff.status = root.status;
    }
    updated = structuredClone(root);
    return store;
  });

  if (!updated) fail("Handoff update failed");
  return updated;
}

export async function listHandoffs(options: ListHandoffsOptions = {}): Promise<{ handoffs: Handoff[]; total: number }> {
  const filters = normalizeHandoffFilters(options);
  const limit = options.limit === undefined ? 50 : boundedInteger(options.limit, "Limit", 1, MAX_LIST_LIMIT);
  if (options.status !== undefined && !HANDOFF_STATUSES.includes(options.status)) fail("Handoff status is invalid");
  const from = options.from === undefined ? undefined : normalizeHandoffAgent(options.from);
  const to = options.to === undefined ? undefined : normalizeHandoffAgent(options.to);
  const agent = options.agent === undefined ? undefined : normalizeHandoffAgent(options.agent);
  const since = options.since === undefined ? undefined : textValue(options.since, "Since", 64).trim();
  const sinceTime = since === undefined ? undefined : Date.parse(since);
  if (sinceTime !== undefined && !Number.isFinite(sinceTime)) fail("Since must be a valid date");

  const store = await loadHandoffStore();
  const handoffs = sortHandoffsNewestFirst(store.handoffs.filter((handoff) =>
    handoffMatchesFilters(handoff, filters)
    && (options.status === undefined || handoff.status === options.status)
    && (!agent || agentsMatch(handoff.from, agent) || agentsMatch(handoff.to, agent))
    && (!from || agentsMatch(handoff.from, from))
    && (!to || agentsMatch(handoff.to, to))
    && (sinceTime === undefined || Date.parse(handoff.createdAt) >= sinceTime)));
  return { handoffs: handoffs.slice(0, limit), total: handoffs.length };
}

export type HandoffSessionContextOptions = { agent?: string; project?: string; repo?: string };

export type HandoffSessionContext = {
  handoffs_for_you?: CheckHandoffsResult;
  open_handoffs?: Handoff[];
};

export async function getSessionHandoffContext(options: HandoffSessionContextOptions): Promise<HandoffSessionContext> {
  const filters = normalizeHandoffFilters(options);
  if (options.agent !== undefined) {
    return {
      handoffs_for_you: await checkHandoffs({
        agent: options.agent,
        ...filters,
        limit: 10,
      }, { canMarkRead: false }),
    };
  }
  const store = await loadHandoffStore();
  return {
    open_handoffs: sortHandoffsNewestFirst(store.handoffs.filter((handoff) =>
      handoff.id === handoff.threadId
      && isActiveHandoff(handoff)
      && handoffMatchesFilters(handoff, filters))).slice(0, 10),
  };
}
