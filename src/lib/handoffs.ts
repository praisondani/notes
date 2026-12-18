import { createId } from "@/lib/notes";
import { McpServiceError } from "@/lib/mcp-errors";
import { detectSecret } from "@/lib/secrets-guard";
import { loadHandoffStore, updateHandoffStore } from "@/lib/handoff-store";
import type {
  Handoff,
  HandoffEvent,
  HandoffEventAction,
  HandoffKind,
  HandoffStatus,
  HandoffUpdateAction,
} from "@/lib/handoff-types";

export type HandoffClientContext = {
  source: "oauth" | "bearer" | "stdio" | "file" | "environment";
  clientId?: string;
  clientName?: string;
  label?: string;
};

const MAX_AGENT_LENGTH = 120;
const MAX_PROJECT_LENGTH = 120;
const MAX_REPO_LENGTH = 500;
const MAX_SUBJECT_LENGTH = 140;
const MAX_BODY_LENGTH = 8_000;
const MAX_LINK_LENGTH = 4_096;
const MAX_LINKS = 20;
const MAX_NOTE_LENGTH = 2_000;
const MAX_LIST_LIMIT = 100;
const DEFAULT_LIST_LIMIT = 20;
const DEFAULT_HANDOFFS_MAX = 5_000;
const CONTEXT_HANDOFF_LIMIT = 10;

const AGENT_ALIASES: Record<string, string> = {
  claude: "claude-code",
  "claude-code": "claude-code",
  grok: "grok-bot",
  "grok-bot": "grok-bot",
  grokbot: "grok-bot",
};

const KIND_VALUES = new Set<HandoffKind>(["ask", "info", "reply", "result"]);
const STATUS_VALUES = new Set<HandoffStatus>(["open", "claimed", "done", "cancelled"]);
const UPDATE_ACTIONS = new Set<HandoffUpdateAction>(["claim", "release", "done", "cancel", "reopen"]);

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

function normalizeLimit(value: unknown, fallback: number): number {
  return value === undefined ? fallback : boundedInteger(value, "Limit", 1, MAX_LIST_LIMIT);
}

export function normalizeAgentName(value: string): string {
  const normalized = value.trim().toLocaleLowerCase().replace(/\s+/g, "-");
  return AGENT_ALIASES[normalized] ?? normalized;
}

function agentsMatch(left: string, right: string): boolean {
  return normalizeAgentName(left) === normalizeAgentName(right);
}

export function normalizeRepo(value: string): string {
  let repo = value.trim().toLocaleLowerCase();
  repo = repo.replace(/^https?:\/\/github\.com\//, "");
  repo = repo.replace(/\.git$/, "");
  repo = repo.replace(/^\/+/, "").replace(/\/+$/, "");
  return repo;
}

export function normalizeProject(value: string): string {
  return value.trim().toLocaleLowerCase().replace(/\s+/g, "-");
}

function projectFromRepo(repo: string): string {
  const slug = repo.includes("/") ? repo.slice(repo.lastIndexOf("/") + 1) : repo;
  return normalizeProject(slug);
}

function clientLabel(context?: HandoffClientContext): string {
  if (context?.clientName?.trim()) return context.clientName.trim();
  if (context?.label?.trim()) return context.label.trim();
  return context?.source ?? "unknown";
}

function rejectSecrets(...values: Array<string | undefined>): void {
  for (const value of values) {
    if (!value) continue;
    const secret = detectSecret(value);
    if (secret.blocked) fail(secret.message ?? "Looks like a secret; not saved.");
  }
}

function handoffCap(): number {
  const raw = process.env.HANDOFFS_MAX?.trim();
  if (!raw) return DEFAULT_HANDOFFS_MAX;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) return DEFAULT_HANDOFFS_MAX;
  return parsed;
}

function normalizeLinks(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_LINKS) fail(`Links must contain no more than ${MAX_LINKS} items`);
  return value.map((link) => textValue(link, "Link", MAX_LINK_LENGTH).trim());
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function findHandoff(handoffs: Handoff[], id: string): Handoff {
  const match = handoffs.find((item) => item.id === id);
  if (!match) fail("Handoff not found");
  return match;
}

function findRoot(handoffs: Handoff[], id: string): Handoff {
  const item = findHandoff(handoffs, id);
  if (item.threadId === item.id) return item;
  return findHandoff(handoffs, item.threadId);
}

function isRoot(handoff: Handoff): boolean {
  return handoff.threadId === handoff.id && !handoff.replyTo;
}

function markRead(handoff: Handoff, agent: string): Handoff {
  const normalized = normalizeAgentName(agent);
  if (handoff.readBy.some((name) => agentsMatch(name, normalized))) return handoff;
  return { ...handoff, readBy: [...handoff.readBy, normalized] };
}

function appendHistory(
  handoff: Handoff,
  action: HandoffEventAction,
  by: string,
  byClient: string,
  note?: string,
  at = new Date().toISOString(),
): Handoff {
  const event: HandoffEvent = {
    at,
    by,
    byClient,
    action,
    ...(note ? { note } : {}),
  };
  return {
    ...handoff,
    updatedAt: at,
    history: [...handoff.history, event],
  };
}

function matchesProjectRepo(handoff: Handoff, project?: string, repo?: string): boolean {
  if (project && handoff.project !== project) return false;
  if (repo && (handoff.repo ?? "") !== repo) return false;
  return true;
}

function isUnread(handoff: Handoff, agent: string): boolean {
  return !handoff.readBy.some((name) => agentsMatch(name, agent));
}

function isAddressedTo(handoff: Handoff, agent: string): boolean {
  return handoff.to === "any" || agentsMatch(handoff.to, agent);
}

function sortNewestFirst(handoffs: Handoff[]): Handoff[] {
  return [...handoffs].sort((left, right) => {
    const byUpdated = new Date(right.updatedAt).getTime() - new Date(left.updatedAt).getTime();
    if (byUpdated) return byUpdated;
    return new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime();
  });
}

export type InboxItem = {
  id: string;
  thread_id: string;
  project: string;
  repo?: string;
  from: string;
  to: string;
  kind: HandoffKind;
  subject: string;
  status: HandoffStatus;
  links: string[];
  created_at: string;
  unread: boolean;
};

function toInboxItem(handoff: Handoff, agent: string): InboxItem {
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
    links: [...handoff.links],
    created_at: handoff.createdAt,
    unread: isUnread(handoff, agent),
  };
}

function summarizeInbox(agent: string, inbox: InboxItem[]): string {
  if (!inbox.length) return `No open handoffs for ${agent}.`;
  const first = inbox[0]!;
  const countLabel = inbox.length === 1 ? "1 open handoff" : `${inbox.length} open handoffs`;
  return `${countLabel} for ${agent} (${first.project}: ${first.subject}).`;
}

export type PostHandoffInput = {
  from: string;
  to?: string;
  project?: string;
  repo?: string;
  subject?: string;
  body: string;
  kind?: HandoffKind;
  links?: string[];
  reply_to?: string;
};

export type PostHandoffResult = {
  id: string;
  thread_id: string;
  project: string;
  to: string;
  status: HandoffStatus;
  created_at: string;
};

export async function postHandoff(input: PostHandoffInput, context?: HandoffClientContext): Promise<PostHandoffResult> {
  const from = normalizeAgentName(textValue(input.from, "from", MAX_AGENT_LENGTH));
  const toRaw = input.to === undefined ? "any" : textValue(input.to, "to", MAX_AGENT_LENGTH);
  const to = toRaw === "any" || toRaw === "george" ? toRaw.trim().toLocaleLowerCase() : normalizeAgentName(toRaw);
  const body = textValue(input.body, "body", MAX_BODY_LENGTH).trim();
  const links = normalizeLinks(input.links);
  const replyTo = input.reply_to === undefined ? undefined : textValue(input.reply_to, "reply_to", 200);
  const kindInput = input.kind;
  if (kindInput !== undefined && !KIND_VALUES.has(kindInput)) fail("kind is invalid");

  let subject = input.subject === undefined ? undefined : textValue(input.subject, "subject", MAX_SUBJECT_LENGTH).trim();
  if (!replyTo && !subject) fail("subject is required");
  rejectSecrets(subject, body, ...links);

  const byClient = clientLabel(context);
  const now = new Date().toISOString();
  let created: Handoff | undefined;

  await updateHandoffStore((store) => {
    const cap = handoffCap();
    if (store.handoffs.length >= cap) {
      fail(`Handoff store is full (${cap}). Ask George to archive older handoffs before creating new ones.`);
    }

    let project: string;
    let repo: string | undefined;
    let threadId: string;
    let inheritedStatus: HandoffStatus = "open";
    let parent: Handoff | undefined;

    if (replyTo) {
      parent = findHandoff(store.handoffs, replyTo);
      const root = findRoot(store.handoffs, replyTo);
      threadId = root.id;
      project = root.project;
      repo = root.repo;
      inheritedStatus = root.status;
      if (!subject) subject = root.subject.startsWith("Re: ") ? root.subject : `Re: ${root.subject}`;
    } else {
      const repoInput = input.repo === undefined ? undefined : normalizeRepo(textValue(input.repo, "repo", MAX_REPO_LENGTH));
      const projectInput = input.project === undefined
        ? undefined
        : normalizeProject(textValue(input.project, "project", MAX_PROJECT_LENGTH));
      if (!repoInput && !projectInput) fail("project or repo is required");
      repo = repoInput;
      project = projectInput ?? projectFromRepo(repoInput!);
      threadId = "";
    }

    const kind: HandoffKind = kindInput ?? (replyTo ? "reply" : "ask");
    const id = createId("ho");
    if (!threadId) threadId = id;

    created = {
      id,
      threadId,
      ...(replyTo ? { replyTo } : {}),
      project,
      ...(repo ? { repo } : {}),
      from,
      fromClient: byClient,
      to,
      kind,
      subject: subject!,
      body,
      links,
      status: replyTo ? inheritedStatus : "open",
      createdAt: now,
      updatedAt: now,
      readBy: [from],
      history: [{
        at: now,
        by: from,
        byClient,
        action: replyTo ? "replied" : "created",
      }],
    };

    let handoffs = [...store.handoffs, created];
    if (parent) {
      const root = findRoot(store.handoffs, replyTo!);
      handoffs = handoffs.map((item) => {
        if (item.id !== root.id) return item;
        return appendHistory(item, "replied", from, byClient, undefined, now);
      });
    }

    return { version: 1, handoffs };
  });

  if (!created) fail("Failed to create handoff");
  return {
    id: created.id,
    thread_id: created.threadId,
    project: created.project,
    to: created.to,
    status: created.status,
    created_at: created.createdAt,
  };
}

export type CheckHandoffsInput = {
  agent: string;
  project?: string;
  repo?: string;
  include_done?: boolean;
  mark_read?: boolean;
  limit?: number;
  can_mark_read?: boolean;
};

export type CheckHandoffsResult = {
  unread_count: number;
  open_for_me_count: number;
  inbox: InboxItem[];
  waiting_on_others: InboxItem[];
  summary: string;
  read_state_updated: boolean;
  warning?: string;
};

export async function checkHandoffs(input: CheckHandoffsInput): Promise<CheckHandoffsResult> {
  const agent = normalizeAgentName(textValue(input.agent, "agent", MAX_AGENT_LENGTH));
  const project = input.project === undefined
    ? undefined
    : normalizeProject(textValue(input.project, "project", MAX_PROJECT_LENGTH));
  const repo = input.repo === undefined
    ? undefined
    : normalizeRepo(textValue(input.repo, "repo", MAX_REPO_LENGTH));
  const includeDone = input.include_done === true;
  const markReadRequested = input.mark_read === true;
  const canMarkRead = input.can_mark_read !== false && markReadRequested;
  const limit = normalizeLimit(input.limit, DEFAULT_LIST_LIMIT);

  let readStateUpdated = false;
  let warning: string | undefined;

  if (markReadRequested && input.can_mark_read === false) {
    warning = "Read state was not updated because this credential lacks notes:write.";
  }

  const store = markReadRequested && canMarkRead
    ? await updateHandoffStore((current) => {
      const next = current.handoffs.map((handoff) => {
        if (!isRoot(handoff)) return handoff;
        if (!matchesProjectRepo(handoff, project, repo)) return handoff;
        if (!isAddressedTo(handoff, agent)) return handoff;
        if (!includeDone && (handoff.status === "done" || handoff.status === "cancelled")) return handoff;
        return markRead(handoff, agent);
      });
      readStateUpdated = true;
      return { version: 1, handoffs: next };
    })
    : await loadHandoffStore();

  const roots = sortNewestFirst(store.handoffs.filter(isRoot));
  const inboxRoots = roots.filter((handoff) => {
    if (!matchesProjectRepo(handoff, project, repo)) return false;
    if (!isAddressedTo(handoff, agent)) return false;
    if (!includeDone && (handoff.status === "done" || handoff.status === "cancelled")) return false;
    return true;
  });
  const waitingRoots = roots.filter((handoff) => {
    if (!matchesProjectRepo(handoff, project, repo)) return false;
    if (!agentsMatch(handoff.from, agent)) return false;
    if (isAddressedTo(handoff, agent) && handoff.to !== "any") return false;
    if (handoff.status !== "open" && handoff.status !== "claimed") return false;
    return true;
  });

  const inbox = inboxRoots.slice(0, limit).map((handoff) => toInboxItem(handoff, agent));
  const waiting_on_others = waitingRoots.slice(0, limit).map((handoff) => toInboxItem(handoff, agent));
  const openForMe = inboxRoots.filter((handoff) => handoff.status === "open" || handoff.status === "claimed");
  const unread = inboxRoots.filter((handoff) => isUnread(handoff, agent));

  return {
    unread_count: unread.length,
    open_for_me_count: openForMe.length,
    inbox,
    waiting_on_others,
    summary: summarizeInbox(agent, inbox),
    read_state_updated: readStateUpdated,
    ...(warning ? { warning } : {}),
  };
}

export type GetHandoffThreadInput = {
  id: string;
  agent?: string;
  can_mark_read?: boolean;
};

export type GetHandoffThreadResult = {
  root: Handoff;
  replies: Handoff[];
  read_state_updated: boolean;
  warning?: string;
};

export async function getHandoffThread(input: GetHandoffThreadInput): Promise<GetHandoffThreadResult> {
  const id = textValue(input.id, "id", 200);
  const agent = input.agent === undefined
    ? undefined
    : normalizeAgentName(textValue(input.agent, "agent", MAX_AGENT_LENGTH));
  const wantsMarkRead = Boolean(agent);
  const canMarkRead = input.can_mark_read !== false && wantsMarkRead;
  let readStateUpdated = false;
  let warning: string | undefined;

  if (wantsMarkRead && input.can_mark_read === false) {
    warning = "Read state was not updated because this credential lacks notes:write.";
  }

  const store = wantsMarkRead && canMarkRead && agent
    ? await updateHandoffStore((current) => {
      const root = findRoot(current.handoffs, id);
      const threadIds = new Set(
        current.handoffs.filter((item) => item.threadId === root.id || item.id === root.id).map((item) => item.id),
      );
      readStateUpdated = true;
      return {
        version: 1,
        handoffs: current.handoffs.map((item) => (threadIds.has(item.id) ? markRead(item, agent) : item)),
      };
    })
    : await loadHandoffStore();

  const root = clone(findRoot(store.handoffs, id));
  const replies = store.handoffs
    .filter((item) => item.threadId === root.id && item.id !== root.id)
    .sort((left, right) => new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime())
    .map((item) => clone(item));

  return {
    root,
    replies,
    read_state_updated: readStateUpdated,
    ...(warning ? { warning } : {}),
  };
}

function transitionStatus(
  current: HandoffStatus,
  action: HandoffUpdateAction,
): HandoffStatus {
  switch (action) {
    case "claim":
      if (current === "open" || current === "claimed") return "claimed";
      fail(`Cannot claim a handoff with status ${current}`);
      break;
    case "release":
      if (current === "claimed") return "open";
      fail(`Cannot release a handoff with status ${current}`);
      break;
    case "done":
      if (current === "open" || current === "claimed") return "done";
      fail(`Cannot mark done a handoff with status ${current}`);
      break;
    case "cancel":
      if (current === "open" || current === "claimed") return "cancelled";
      fail(`Cannot cancel a handoff with status ${current}`);
      break;
    case "reopen":
      if (current === "done" || current === "cancelled") return "open";
      fail(`Cannot reopen a handoff with status ${current}`);
      break;
    default: {
      const _exhaustive: never = action;
      fail(`Unsupported action: ${_exhaustive}`);
    }
  }
}

export type UpdateHandoffInput = {
  id: string;
  agent: string;
  action: HandoffUpdateAction;
  note?: string;
  links?: string[];
  force?: boolean;
};

export async function updateHandoff(input: UpdateHandoffInput, context?: HandoffClientContext): Promise<Handoff> {
  const id = textValue(input.id, "id", 200);
  const agent = normalizeAgentName(textValue(input.agent, "agent", MAX_AGENT_LENGTH));
  if (!UPDATE_ACTIONS.has(input.action)) fail("action is invalid");
  const action = input.action;
  const note = input.note === undefined ? undefined : textValue(input.note, "note", MAX_NOTE_LENGTH, true).trim();
  const links = normalizeLinks(input.links);
  const force = input.force === true;
  rejectSecrets(note, ...links);

  const byClient = clientLabel(context);
  const now = new Date().toISOString();
  let updated: Handoff | undefined;

  await updateHandoffStore((store) => {
    const root = findRoot(store.handoffs, id);
    const nextStatus = transitionStatus(root.status, action);

    if (action === "claim") {
      if (root.claimedBy && !agentsMatch(root.claimedBy, agent) && !force) {
        fail(`Handoff is already claimed by ${root.claimedBy}`);
      }
    }

    let historyAction: HandoffEventAction;
    switch (action) {
      case "claim":
        historyAction = "claimed";
        break;
      case "done":
        historyAction = "done";
        break;
      case "cancel":
        historyAction = "cancelled";
        break;
      case "reopen":
      case "release":
        historyAction = "reopened";
        break;
      default: {
        const _exhaustive: never = action;
        fail(`Unsupported action: ${_exhaustive}`);
      }
    }

    let next: Handoff = appendHistory(root, historyAction, agent, byClient, note || undefined, now);
    next = {
      ...next,
      status: nextStatus,
      links: links.length ? [...new Set([...next.links, ...links])] : next.links,
      readBy: markRead(next, agent).readBy,
    };

    if (action === "claim") {
      next = { ...next, claimedBy: agent, claimedAt: now };
    } else if (action === "release" || action === "reopen") {
      next = { ...next };
      delete next.claimedBy;
      delete next.claimedAt;
    }

    updated = next;
    return {
      version: 1,
      handoffs: store.handoffs.map((item) => {
        if (item.id === root.id) return next;
        if (item.threadId === root.id) return { ...item, status: nextStatus, updatedAt: now };
        return item;
      }),
    };
  });

  if (!updated) fail("Failed to update handoff");
  return clone(updated);
}

export type ListHandoffsInput = {
  project?: string;
  repo?: string;
  status?: HandoffStatus;
  agent?: string;
  since?: string;
  limit?: number;
};

export type ListHandoffsResult = {
  handoffs: Handoff[];
  total: number;
  limit: number;
};

export async function listHandoffs(input: ListHandoffsInput = {}): Promise<ListHandoffsResult> {
  const project = input.project === undefined
    ? undefined
    : normalizeProject(textValue(input.project, "project", MAX_PROJECT_LENGTH));
  const repo = input.repo === undefined
    ? undefined
    : normalizeRepo(textValue(input.repo, "repo", MAX_REPO_LENGTH));
  const status = input.status;
  if (status !== undefined && !STATUS_VALUES.has(status)) fail("status is invalid");
  const agent = input.agent === undefined
    ? undefined
    : normalizeAgentName(textValue(input.agent, "agent", MAX_AGENT_LENGTH));
  const since = input.since === undefined ? undefined : textValue(input.since, "since", 64).trim();
  if (since && Number.isNaN(Date.parse(since))) fail("since must be a valid ISO timestamp");
  const limit = normalizeLimit(input.limit, DEFAULT_LIST_LIMIT);

  const store = await loadHandoffStore();
  const filtered = sortNewestFirst(store.handoffs.filter((handoff) => {
    if (!isRoot(handoff)) return false;
    if (!matchesProjectRepo(handoff, project, repo)) return false;
    if (status && handoff.status !== status) return false;
    if (agent && !agentsMatch(handoff.from, agent) && !agentsMatch(handoff.to, agent)) return false;
    if (since && new Date(handoff.updatedAt).getTime() < Date.parse(since)) return false;
    return true;
  }));

  return {
    handoffs: filtered.slice(0, limit).map((item) => clone(item)),
    total: filtered.length,
    limit,
  };
}

export async function openHandoffsForContext(limit = CONTEXT_HANDOFF_LIMIT): Promise<Handoff[]> {
  const store = await loadHandoffStore();
  return sortNewestFirst(store.handoffs.filter((handoff) =>
    isRoot(handoff) && (handoff.status === "open" || handoff.status === "claimed"),
  )).slice(0, limit).map((item) => clone(item));
}

export async function handoffsForAgentContext(options: {
  agent: string;
  project?: string;
  repo?: string;
}): Promise<CheckHandoffsResult> {
  return checkHandoffs({
    agent: options.agent,
    project: options.project,
    repo: options.repo,
    mark_read: false,
    limit: CONTEXT_HANDOFF_LIMIT,
  });
}
