export type HandoffStatus = "open" | "claimed" | "done" | "cancelled";

export type HandoffEventAction = "created" | "claimed" | "replied" | "done" | "cancelled" | "reopened";

export type HandoffEvent = {
  at: string;
  by: string;
  byClient: string;
  action: HandoffEventAction;
  note?: string;
};

export type HandoffKind = "ask" | "info" | "reply" | "result";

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

export type HandoffUpdateAction = "claim" | "release" | "done" | "cancel" | "reopen";
