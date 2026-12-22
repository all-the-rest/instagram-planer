import type { DeliveryEntry } from "../../src/approval/delivery.ts";
import { PROFILE } from "../../src/app/ui-script-profile.ts";
import { PROFILE_GRID } from "../../src/app/ui-script-profile-grid.ts";
import { PROFILE_STAGE2 } from "../../src/app/ui-script-profile-stage2.ts";

interface SandboxDialog {
  order: string[];
  anchorId: string;
  slots: { days: number[]; time: string }[];
  preview: string[];
  manualTime: string;
  error: string | null;
  saving: boolean;
  slotTimes?: string | null;
  position?: string | number | null;
}

interface SandboxCompose {
  assetIds: string[];
  format: string;
  time: string;
  accountId: string;
  error: string | null;
  creating: boolean;
  createdId?: string;
  createdRevision?: number;
}

interface SandboxState {
  operator: { accounts: { id: string; username: string }[]; delivery: DeliveryEntry[] } | null;
  drafts: { id: string; revision: number }[];
  draft: { id: string; revision: number } | null;
  archiveLinks: unknown[];
  sheetOpen: boolean;
  profile: {
    account: string;
    format?: string;
    group?: boolean;
    dialog: SandboxDialog | null;
    compose: SandboxCompose | null;
    insights: { available: boolean; reason?: string; hours: unknown[]; best: number[] } | null;
    insightsLoaded: boolean;
    insightsLoading: boolean;
    lastRefresh: number;
  };
}

interface SandboxApi {
  profileCell: (entry: DeliveryEntry) => string;
  profilePosts: () => DeliveryEntry[];
  profileStories: () => DeliveryEntry[];
  renderProfile: () => void;
  allocateSlots: (start: string, slots: unknown, count: number) => string[];
  slotsLabel: (slots: unknown) => string;
  normalizeSlots: (slots: unknown) => { days: number[]; time: string }[];
  slotsFromHours: (hours: number[]) => { days: number[]; time: string }[];
  applyScheduleChanges: (changes: { id: string; scheduleLocal: string }[], slots: unknown) => Promise<void>;
  futureProfileEntries: () => DeliveryEntry[];
  closeProfileDialog: () => void;
  moveAnchorToPosition: (position: number) => void;
  createFromProfile: () => Promise<void>;
  useInsightSlots: () => void;
  beginReschedule: (anchorId: string, targetId: string | null) => void;
  openCompose: () => void;
  escapeDialog: (event: { key: string; preventDefault: () => void }) => boolean;
  draggableTile: (node: unknown) => unknown;
  trapDialogFocus: (event: { key: string; shiftKey: boolean; preventDefault: () => void }) => boolean;
  keepDialogFocus: (event: { target: unknown }) => void;
  profileTimeline: () => string;
  profileUpcoming: () => DeliveryEntry[];
  profileLastPublished: () => string;
  profilePublished: () => DeliveryEntry[];
  profileContactSheet: (entry: DeliveryEntry) => string;
  profileStepper: (draft: unknown) => string;
  profileStepperStages: (draft: unknown) => { key: string; text: string; state: string; detail: string }[];
  profileGridBody: (posts: DeliveryEntry[]) => string;
  profileFormatChips: () => string;
  profileAccountChips: (accounts: { id: string; username: string; avatarUrl?: string }[]) => string;
  profileGroupChip: (accounts: unknown[]) => string;
  profileInitials: (name: string) => string;
  selectProfileAccount: (id: string) => void;
  profileFocusSelector: (node: unknown) => string;
  profileAnnouncement: () => string;
  dispatch: (type: string, event: unknown) => void;
  PROFILE_STATES: Record<string, { symbol: string; text: string; tone: string }>;
}

const escapeHtml = (value: unknown): string =>
  String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char);

export function entry(patch: Partial<DeliveryEntry> = {}): DeliveryEntry {
  return {
    draftId: "dr_1", kind: "post", format: "feed", accountId: "acc", state: "scheduled",
    scheduledUtc: "2099-01-02T10:00:00.000Z", dueAt: null, publishedAt: null,
    thumbnailAssetId: "as_1", mediaId: null, title: "Beitrag A",
    permalink: null, seriesRef: null, contactAssetIds: [], imageCount: 1,
    ...patch,
  };
}

export function sandbox(overrides: Record<string, unknown> = {}): SandboxApi & { host: { innerHTML: string }; state: SandboxState } {
  const host = { innerHTML: "" };
  const listeners = new Map<string, ((event: unknown) => void)[]>();
  const listen = (type: string, handler: (event: unknown) => void) => {
    const list = listeners.get(type) ?? [];
    list.push(handler);
    listeners.set(type, list);
  };
  const documentStub = {
    hidden: false,
    addEventListener: listen,
    querySelector: (selector: string) => (selector === "#profile-content" ? host : null),
    querySelectorAll: () => [],
  };
  const state: SandboxState = {
    operator: { accounts: [], delivery: [] },
    drafts: [],
    draft: null,
    archiveLinks: [],
    sheetOpen: false,
    profile: {
      account: "all", dialog: null, compose: null,
      insights: { available: false, reason: "not_configured", hours: [], best: [] },
      insightsLoaded: true, insightsLoading: false, lastRefresh: 0,
    },
  };
  const base: Record<string, unknown> = {
    state,
    esc: escapeHtml,
    label: (map: Record<string, string>, value: string) => map[value] ?? String(value ?? ""),
    LABELS: { format: { feed: "Feed", story: "Story", carousel: "Karussell", reel: "Reel" } },
    fmtDateTime: (iso: string) => "DT:" + iso,
    previewUrl: (assetId: string) => "/api/v1/media/" + assetId + "/preview",
    archiveThumbUrl: (mediaId: string) => "/api/v1/archive/media/" + mediaId + "/thumbnail",
    avatarUrl: (account: { avatarUrl?: string } | null) =>
      (account && typeof account.avatarUrl === "string" && /^https?:\/\//i.test(account.avatarUrl) ? account.avatarUrl : ""),
    ensureAvatar: () => {},
    accountById: (id: string | null) => state.operator?.accounts.find((account) => account.id === id) ?? null,
    canEdit: true,
    $: (selector: string) => documentStub.querySelector(selector),
    $$: () => [],
    document: documentStub,
    window: { addEventListener: () => {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    api: async () => ({}),
    loadOperator: async () => {},
    loadDrafts: async () => {},
    reloadDraft: async () => {},
    openDraft: async () => {},
    renderProfile: () => {},
    renderEditor: () => {},
    switchView: () => {},
    availableAssetIds: () => [],
    toast: () => {},
    setStatus: () => {},
  };
  const merged = { ...base, ...overrides };
  const names = Object.keys(merged);
  const factory = new Function(
    ...names,
    PROFILE + PROFILE_GRID + PROFILE_STAGE2 + `; return { profileCell, profilePosts, profileStories, renderProfile, allocateSlots,
      slotsLabel, normalizeSlots, slotsFromHours, applyScheduleChanges, futureProfileEntries,
      closeProfileDialog, moveAnchorToPosition, createFromProfile, PROFILE_STATES,
      useInsightSlots, beginReschedule, openCompose, escapeDialog, draggableTile, trapDialogFocus,
      keepDialogFocus, profileTimeline, profileUpcoming, profileLastPublished, profilePublished,
      profileContactSheet, profileStepper, profileStepperStages, profileGridBody, profileFormatChips,
      profileAccountChips, profileGroupChip, profileInitials, selectProfileAccount, profileFocusSelector,
      profileAnnouncement };`,
  ) as (...args: unknown[]) => SandboxApi;
  const api = factory(...Object.values(merged));
  return {
    ...api,
    host,
    state,
    dispatch: (type: string, event: unknown) => {
      for (const handler of listeners.get(type) ?? []) handler(event);
    },
  };
}
