const SNAPSHOT_POLL_INTERVAL_MS = 2500;
const SESSION_WORKSPACE_POLL_INTERVAL_MS = 2500;
const SESSION_FOCUS_TRACE_POLL_INTERVAL_MS = 5000;
const TTS_PLAYBACK_POLL_INTERVAL_MS = 1800;
const TTS_PREVIEW_PRIME_SRC =
  "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQQAAAAAAA==";
const VIEW_STATE_POLL_INTERVAL_MS = 1000;
const CHAT_LIST_RESOLVE_INTERVAL_MS = 2500;
const MESSAGE_CHIP_REFRESH_INTERVAL_MS = 2500;
const DOM_COMMAND_POLL_INTERVAL_MS = 1500;
const LAYOUT_SYNC_INTERVAL_MS = 500;
const VIEW_STATE_REPUBLISH_MS = 2500;
const HUMAN_CHAT_NAV_INTENT_TTL_MS = 4000;
const ROOT_ID = "ravi-wa-overlay-root";
const DRAWER_ID = "ravi-wa-overlay-drawer";
const PROFILE_BUTTON_ID = "ravi-wa-profile-toggle";
const PROFILE_MENU_ID = "ravi-wa-profile-menu";
const VIBES_BUTTON_ID = "ravi-wa-vibes-toggle";
const VIBES_MENU_ID = "ravi-wa-vibes-menu";
const SESSION_SEARCH_BUTTON_ID = "ravi-wa-session-search-toggle";
const SESSION_SEARCH_FORM_ID = "ravi-wa-session-search";
const SESSION_SEARCH_INPUT_ID = "ravi-wa-session-search-input";
const VIBES_COMPOSER_DRAFT_MIN_INTERVAL_MS = 120;
const PANEL_TOGGLE_ID = "ravi-wa-panel-toggle";
const PANEL_RAIL_TOGGLE_ID = "ravi-wa-panel-rail-toggle";
const NATIVE_SIDEBAR_RESIZE_HANDLE_ID = "ravi-wa-native-sidebar-resize-handle";
const SESSION_MAIN_HOST_ID = "ravi-wa-session-main-host";
const LAYOUT_CLASS = "ravi-wa-layout-active";
const LAYOUT_HOST_CLASS = "ravi-wa-layout-host";
const MAIN_PANE_CLASS = "ravi-wa-main-pane";
const MAIN_PANE_HIDDEN_CLASS = "ravi-wa-main-pane-hidden";
const LAYOUT_BRANCH_HIDDEN_CLASS = "ravi-wa-layout-branch-hidden";
const INLINE_PROBE_ID = "ravi-wa-inline-probe";
const CHAT_ROW_SELECTOR = "div[role='grid'] [role='row']";
const CHAT_ROW_BADGE_ATTR = "data-ravi-chat-chip";
const CHAT_SESSION_EDITOR_ID = "ravi-wa-chat-session-editor";
const MESSAGE_CHIP_ATTR = "data-ravi-message-chip";
const CHAT_ARTIFACT_ATTR = "data-ravi-chat-artifact";
const CHAT_ARTIFACT_KEY_ATTR = "data-ravi-chat-artifact-key";
const CHAT_ARTIFACT_STACK_ATTR = "data-ravi-chat-artifact-stack";
const CHAT_ARTIFACT_ANCHOR_ATTR = "data-ravi-chat-artifact-anchor";
const expandedConversationToolGroups = new Set();
const expandedSessionWorkspaceTools = new Set();
const MESSAGE_POPOVER_ID = "ravi-wa-message-popover";
const ARTIFACT_MODAL_ID = "ravi-wa-artifact-modal";
const ARTIFACT_NOTIFICATION_STACK_ID = "ravi-wa-artifact-notification-stack";
const RECENT_STACK_ID = "ravi-wa-overlay-recent";
const PAGE_BRIDGE_SCRIPT_ID = "ravi-wa-page-bridge";
const PAGE_CHAT_REQUEST_EVENT = "ravi-wa-request-active-chat";
const PAGE_CHAT_RESPONSE_EVENT = "ravi-wa-active-chat";
const LOG_LIMIT = 12;
const CLIENT_ID_KEY = "ravi-wa-overlay-client-id";
const ACTIVE_WORKSPACE_KEY_STORAGE = "ravi-wa-overlay-workspace";
const WORKSPACE_SESSION_KEY_STORAGE = "ravi-wa-overlay-workspace-session";
const OMNI_INSTANCE_KEY_STORAGE = "ravi-wa-overlay-instance";
const OVERLAY_PANEL_VISIBLE_KEY_STORAGE = "ravi-wa-overlay-panel-visible";
const NATIVE_SIDEBAR_WIDTH_KEY_STORAGE = "ravi-wa-native-sidebar-width";
const NATIVE_SIDEBAR_COLLAPSED_KEY_STORAGE = "ravi-wa-native-sidebar-collapsed";
const NATIVE_SIDEBAR_COLLAPSE_TOGGLE_ID = "ravi-wa-native-sidebar-collapse-toggle";
const V3_PLACEHOLDERS_KEY_STORAGE = "ravi-wa-overlay-v3-placeholders";
const OMNI_POLL_INTERVAL_MS = 6000;
const V3_PLACEHOLDER_POLL_INTERVAL_MS = 5000;
const TASKS_POLL_INTERVAL_MS = 5000;
const INSIGHTS_POLL_INTERVAL_MS = 10000;
const ARTIFACTS_POLL_INTERVAL_MS = 10000;
const ARTIFACT_NOTIFICATIONS_POLL_INTERVAL_MS = 4500;
const CRM_POLL_INTERVAL_MS = 10000;
const TASKS_EVENTS_LIMIT = 20;
const SESSION_FOCUS_TRACE_EVENT_LIMIT = 16;
const SESSION_FOCUS_TRACE_SINCE = "30m";
const SESSION_FOCUS_EVENT_STAGGER_MS = 85;
const TTS_VOICE_LIST_TTL_MS = 10 * 60 * 1000;
const TTS_PREVIEW_POLL_DELAYS_MS = [450, 900, 1400, 2200, 3400, 5200, 7600];
const TASK_SESSION_CREATION_WINDOW_MS = 30 * 60 * 1000;
const WORKSPACE_NAV_ID = "ravi-wa-workspace-launcher";
const V3_PLACEHOLDER_LAYER_ID = "ravi-wa-v3-placeholder-layer";
const TASK_SELECTED_ID_STORAGE = "ravi-wa-overlay-task";
const WORKSPACE_NAV_ITEMS = [
  { id: "ravi", label: "Ravi", glyph: "R" },
  { id: "crm", label: "CRM", glyph: "C" },
  { id: "artifacts", label: "Artifacts", glyph: "A" },
  { id: "tasks", label: "Tasks", glyph: "T" },
];
const VIBES_SCENES = [
  { id: "cinematic", label: "cin" },
  { id: "techno", label: "tech" },
  { id: "lofi", label: "lofi" },
  { id: "chiptune", label: "chip" },
  { id: "piano", label: "piano" },
  { id: "jazz", label: "jazz" },
];
const TASK_KANBAN_COLUMNS = [
  { id: "waiting", label: "waiting" },
  { id: "ready", label: "ready" },
  { id: "queued", label: "queued" },
  { id: "working", label: "working" },
  { id: "blocked", label: "blocked" },
  { id: "done", label: "done" },
  { id: "failed", label: "failed" },
];
const RUNTIME_CLAUDE_ALIAS_MODELS = new Set(["sonnet", "haiku", "opus"]);
const NATIVE_SIDEBAR_SEARCH_SELECTOR =
  "input[role='textbox'][aria-label*='Pesquisar ou começar'], input[placeholder*='Pesquisar ou começar'], input[role='textbox'][aria-label*='Search'], input[placeholder*='Search']";
const NATIVE_SIDEBAR_MIN_WIDTH = 260;
const NATIVE_SIDEBAR_MAX_WIDTH = 640;
const NATIVE_SIDEBAR_MIN_MAIN_WIDTH = 420;
const NATIVE_SIDEBAR_COLLAPSED_WIDTH = 150;
const NATIVE_SIDEBAR_WIDTH_TRANSITION =
  "flex-basis 260ms cubic-bezier(0.22, 1, 0.36, 1)," +
  " width 260ms cubic-bezier(0.22, 1, 0.36, 1)," +
  " min-width 260ms cubic-bezier(0.22, 1, 0.36, 1)," +
  " max-width 260ms cubic-bezier(0.22, 1, 0.36, 1)";
const taskDrawerStateApi = globalThis.__RAVI_WA_TASK_DRAWER_STATE__ || null;
if (!taskDrawerStateApi) {
  throw new Error("[ravi-wa-overlay] task drawer state helpers unavailable");
}
const { resolveTaskDetailDrawerState, syncTaskDetailDrawerState } =
  taskDrawerStateApi;
const SELECTOR_PROBE_DEFS = [
  ["app-root-main", "div#main, main"],
  ["app-root-role-application", "[role='application']"],
  ["chat-list-testid", "[data-testid='chat-list']"],
  ["chat-grid", "div[role='grid']"],
  ["selected-row", "[aria-selected='true']"],
  ["conversation-panel-body", "[data-testid='conversation-panel-body']"],
  ["message-list", "[aria-label='Message list']"],
  ["main-header-title", "div#main header [title], main header [title]"],
  ["main-header-auto", "div#main header span[dir='auto'], main header span[dir='auto']"],
  ["composer-footer", "footer [contenteditable='true']"],
  ["composer-textbox", "div[contenteditable='true'][role='textbox']"],
  ["drawer-aside", "div#main aside, main aside"],
  ["modal-dialog", "[role='dialog']"],
  ["message-container", "[data-testid='msg-container']"],
  ["message-data-id", "div[data-id]"],
];

let latestSnapshot = null;
let latestSessionWorkspace = null;
const sessionFocusTraceCache = new Map();
let latestTasksSnapshot = null;
let latestViewState = null;
let latestTimelineDebug = null;
let latestChatListItems = [];
let latestChatListSessions = [];
let latestChatListAgents = [];
let latestPageChat = null;
let latestOmniPanel = null;
let latestV3Placeholders = null;
let latestInsightsSnapshot = null;
let latestArtifactsSnapshot = null;
let latestCrmSnapshot = null;
let v3CommandNotice = null;
const messageMetaCache = new Map();
const taskSelectionCache = new Map();
const taskSelectionInFlight = new Set();
const taskDispatchDraftByTaskId = new Map();
const PINNED_SESSION_KEY_STORAGE = "ravi-wa-overlay-pinned-session";
const SESSION_FOCUS_DEBUG_OPEN_STORAGE =
  "ravi-wa-overlay-session-focus-debug-open";
const TTS_LAST_SEEN_STORAGE = "ravi-wa-overlay-tts-last-seen-at";
const TTS_SEEN_IDS_STORAGE = "ravi-wa-overlay-tts-seen-ids";
const ARTIFACT_NOTIFICATION_SEEN_STORAGE =
  "ravi-wa-overlay-artifact-notification-seen";
const ARTIFACT_NOTIFICATION_LAST_SEEN_STORAGE =
  "ravi-wa-overlay-artifact-notification-last-seen";
let lastPublishedAt = 0;
const detectionLogs = [];
let bridgeError = null;
let pollingStopped = false;
let domCommandInFlight = false;
let snapshotRefreshInFlight = false;
let sessionWorkspaceRefreshInFlight = false;
let sessionFocusTraceRefreshInFlight = false;
let chatListRefreshInFlight = false;
let openMessageChip = null;
let openMessageId = null;
let openMessageData = null;
let openArtifactModalData = null;
const artifactComponentPreviewStateByArtifactId = new Map();
let sidebarFilter = "";
let sidebarSearchOpen = false;
let sessionFocusDebugOpen = loadSessionFocusDebugOpen();
let insightsFilter = "";
let artifactsFilter = "";
let artifactsLifecycleFilter = "all";
let artifactsKindFilter = "all";
let crmFilter = "";
let crmLifecycleFilter = "all";
let taskSearchFilter = "";
let taskStatusFilter = "all";
let taskAgentFilter = "all";
let taskProjectFilter = "all";
const activeTaskQuickFilters = new Set();
let omniFilter = "";
let omniSessionFilter = "";
let sidebarNotice = null;
let sidebarNoticeTimer = null;
let pinnedSessionKey = loadPinnedSessionKey();
let activeWorkspace = loadActiveWorkspace();
let selectedWorkspaceSessionKey = loadWorkspaceSessionKey();
let sessionWorkspaceMainVisible = Boolean(selectedWorkspaceSessionKey);
let selectedWorkspaceChatFocusKey = null;
let selectedTaskId = loadSelectedTaskId();
let taskDetailDrawerOpen = false;
let taskDetailDrawerShouldAnimate = false;
let chatSessionEditor = null;
let chatSessionEditorFilter = "";
let chatSessionEditorSelectedAgentId = null;
let chatSessionEditorDraftSessionName = null;
let chatSessionEditorNotice = null;
let chatSessionEditorInFlight = false;
let preferredOmniInstance = loadPreferredOmniInstance();
let profileMenuOpen = false;
let vibesMenuOpen = false;
let overlayPanelVisible = loadOverlayPanelVisible();
let nativeSidebarWidth = loadNativeSidebarWidth();
let nativeSidebarCollapsed = loadNativeSidebarCollapsed();
let v3PlaceholdersEnabled = false;
let selectedOmniChatId = null;
let selectedOmniSessionKey = null;
let selectedOmniRouteAgentId = null;
let omniDraftSessionName = "";
let omniDraftNewAgentId = "";
let omniDraftNewAgentSessionName = "";
let vibesStatus = null;
let lastVibesComposerDraftAt = 0;
let lastVibesComposerDraftLength = 0;
let currentLayoutHost = null;
let currentLayoutMain = null;
let currentLayoutSideBranch = null;
let currentLayoutMainBranch = null;
let currentNativeSidebarBranch = null;
let currentSessionMainHost = null;
let nativeSidebarResizeState = null;
let sessionWorkspaceDraft = "";
let sessionWorkspaceSubmitting = false;
let sessionWorkspaceShouldScrollToEnd = false;
let lastSessionWorkspaceRenderSessionKey = null;
let pendingHumanChatListIntent = null;
let pendingDetectedChatFocus = null;
let lastSnapshotChatFocusKey = null;
const intervalIds = [];
const clientId = getOrCreateClientId();
let ttsLastSeenAt = loadTtsLastSeenAt();
let ttsPollInFlight = false;
let ttsSettingsSaving = false;
let ttsPreviewInFlight = false;
let ttsPreviewAudio = null;
let ttsPreviewAudioContext = null;
let ttsPreviewAudioSource = null;
const ttsSeenIds = loadTtsSeenIds();
const ttsQueuedIds = new Set();
const ttsBlockedItems = new Map();
let ttsPlaybackChain = Promise.resolve();
let ttsVoiceList = [];
let ttsVoiceListLoadedAt = 0;
let ttsVoiceListLoading = false;
let ttsVoiceListError = null;
let ttsVoiceQuery = "";
let ttsConfigOpen = false;
let ttsVoiceListScrollTop = 0;
const ttsDraftsByAgentId = new Map();
let omniPanelInFlight = false;
let omniRouteActionInFlight = false;
let v3PlaceholderInFlight = false;
let tasksInFlight = false;
let insightsInFlight = false;
let artifactsInFlight = false;
let artifactNotificationsInFlight = false;
let artifactNotificationError = null;
let crmInFlight = false;
let taskDispatchInFlightTaskId = null;
let v3PlaceholderRenderScheduled = false;
let v3CommandNoticeTimer = null;
const renderSignatures = new Map();
const sessionFocusAnimatedEventSignatures = new Map();
const artifactNotificationSeenSignatures = loadArtifactNotificationSeenSignatures();
const artifactNotificationBootEpochMs = Date.now();
let artifactNotificationsBootstrapped = artifactNotificationSeenSignatures.size > 0;
let artifactNotificationLastSeenAt = loadArtifactNotificationLastSeenAt();
let artifactNotificationCards = [];
let artifactNotificationSeq = 0;
const taskDetailPaneScrollTopByTaskId = new Map();
const TASK_WORKSPACE_DEFAULT_SECTION_STATE = Object.freeze({
  instructions: true,
  activity: true,
  details: false,
});
const taskWorkspaceSectionStateByTaskId = new Map();
let lastTaskSessionLookupSnapshot = null;
let lastTaskSessionLookup = new Map();
let lastTaskHierarchySnapshot = null;
let lastTaskHierarchyState = {
  roots: [],
  nodes: new Map(),
  parentByTaskId: new Map(),
};
let shellKeydownListenerAttached = false;
let focusedSessionTraceKey = null;
let lastSessionFocusTraceRequestAt = 0;

const ARTIFACT_LIFECYCLE_OPTIONS = [
  { id: "all", label: "all" },
  { id: "running", label: "running" },
  { id: "pending", label: "pending" },
  { id: "completed", label: "completed" },
  { id: "failed", label: "failed" },
  { id: "archived", label: "archived" },
];

const ARTIFACT_IMAGE_EXTENSION_RE = /\.(jpe?g|png|webp|gif|avif|bmp|svg)$/i;
const ARTIFACT_BLOB_LOADABLE_EXTENSION_RE = /\.(jpe?g|png|webp|gif|avif|svg)$/i;

const ARTIFACT_BLOB_CACHE = new Map();
const ARTIFACT_BLOB_INFLIGHT = new Map();

const ARTIFACT_GLYPHS = {
  image: "▦",
  "image.crop": "▣",
  audio: "♪",
  video: "▶",
  log: "≣",
  json: "{ }",
  doc: "¶",
  "task-doc": "¶",
  "devin.session": "◆",
  code: "</>",
};

boot();

function boot() {
  ensurePageBridge();
  document.addEventListener(PAGE_CHAT_RESPONSE_EVENT, handlePageChatEvent);
  document.addEventListener("pointerdown", handleHumanChatListPointerDown, true);
  document.addEventListener("keydown", handleHumanChatListKeydown, true);
  document.addEventListener("pointerdown", handleChatSessionEditorOutsidePointerDown, true);
  document.addEventListener("keydown", handleChatSessionEditorKeydown, true);
  document.addEventListener("pointerdown", handleVibesMenuOutsidePointerDown, true);
  document.addEventListener("keydown", handleVibesMenuKeydown, true);
  document.addEventListener("pointerdown", handleProfileMenuOutsidePointerDown, true);
  document.addEventListener("keydown", handleProfileMenuKeydown, true);
  document.addEventListener("pointerdown", retryBlockedTtsPlayback, true);
  ensureShell();
  initVibesControls();
  initVibesComposerBridge();
  syncLayoutChrome();
  syncWorkspaceLauncher();
  ensureMessagePopover();
  ensureArtifactNotificationStack();
  refreshAll();
  intervalIds.push(setInterval(refreshSnapshot, SNAPSHOT_POLL_INTERVAL_MS));
  intervalIds.push(
    setInterval(refreshSessionWorkspace, SESSION_WORKSPACE_POLL_INTERVAL_MS),
  );
  intervalIds.push(
    setInterval(refreshCurrentSessionFocusTrace, SESSION_FOCUS_TRACE_POLL_INTERVAL_MS),
  );
  intervalIds.push(setInterval(pollTtsPlayback, TTS_PLAYBACK_POLL_INTERVAL_MS));
  intervalIds.push(setInterval(refreshViewState, VIEW_STATE_POLL_INTERVAL_MS));
  intervalIds.push(
    setInterval(refreshChatListOverlay, CHAT_LIST_RESOLVE_INTERVAL_MS),
  );
  intervalIds.push(
    setInterval(refreshMessageChips, MESSAGE_CHIP_REFRESH_INTERVAL_MS),
  );
  intervalIds.push(setInterval(refreshOmniPanel, OMNI_POLL_INTERVAL_MS));
  intervalIds.push(
    setInterval(refreshV3Placeholders, V3_PLACEHOLDER_POLL_INTERVAL_MS),
  );
  intervalIds.push(setInterval(refreshTasks, TASKS_POLL_INTERVAL_MS));
  intervalIds.push(setInterval(refreshInsights, INSIGHTS_POLL_INTERVAL_MS));
  intervalIds.push(setInterval(refreshArtifacts, ARTIFACTS_POLL_INTERVAL_MS));
  intervalIds.push(
    setInterval(refreshArtifactNotifications, ARTIFACT_NOTIFICATIONS_POLL_INTERVAL_MS),
  );
  intervalIds.push(setInterval(refreshCrm, CRM_POLL_INTERVAL_MS));
  intervalIds.push(setInterval(pollDomCommands, DOM_COMMAND_POLL_INTERVAL_MS));
  intervalIds.push(setInterval(syncLayoutChrome, LAYOUT_SYNC_INTERVAL_MS));
  window.addEventListener("resize", syncLayoutChrome);
  window.addEventListener("resize", syncMessagePopoverPosition);
  window.addEventListener("resize", scheduleV3PlaceholderRender);
  window.addEventListener("resize", renderChatSessionEditor);
  document.addEventListener("scroll", syncMessagePopoverPosition, true);
  document.addEventListener("scroll", scheduleV3PlaceholderRender, true);
}

function shouldDeferOmniRender() {
  if (activeWorkspace !== "omni") return false;
  if (omniRouteActionInFlight) return true;
  const root = document.getElementById(ROOT_ID);
  const active = document.activeElement;
  if (!root || !active || !root.contains(active)) return false;

  const tagName = active.tagName;
  if (tagName === "INPUT" || tagName === "SELECT" || tagName === "TEXTAREA") {
    return true;
  }

  return active.getAttribute?.("contenteditable") === "true";
}

function requestRender(
  snapshot = latestSnapshot,
  context = detectChatContext(),
) {
  if (shouldDeferOmniRender()) return;
  render(snapshot, context);
}

function shouldRenderSnapshot(key, payload, force = false) {
  const signature = buildStableSignature(payload);
  if (!force && renderSignatures.get(key) === signature) return false;
  renderSignatures.set(key, signature);
  return true;
}

function buildStableSignature(value) {
  return JSON.stringify(stripVolatileFields(value));
}

function stripVolatileFields(value) {
  if (Array.isArray(value)) {
    return value.map((item) => stripVolatileFields(item));
  }
  if (!value || typeof value !== "object") return value;

  const out = {};
  for (const [key, nested] of Object.entries(value)) {
    if (key === "generatedAt" || key === "postedAt") continue;
    out[key] = stripVolatileFields(nested);
  }
  return out;
}

function getWorkspaceScrollSelectors(workspace = activeWorkspace) {
  switch (workspace) {
    case "tasks":
      return [".ravi-wa-task-board-wrap", ".ravi-wa-task-column__list"];
    case "crm":
      return [".ravi-wa-crm-page", ".ravi-wa-crm-list", ".ravi-wa-crm-board"];
    case "insights":
      return [".ravi-wa-insights-page"];
    case "artifacts":
      return [".ravi-wa-artifacts-page"];
    case "omni":
      return [".ravi-wa-nav-list--tall"];
    case "ravi":
    default:
      return ["#ravi-wa-overlay-drawer"];
  }
}

function captureWorkspaceScrollState(workspace = activeWorkspace) {
  const captures = [];
  getWorkspaceScrollSelectors(workspace).forEach((selector) => {
    document.querySelectorAll(selector).forEach((element, index) => {
      if (!(element instanceof HTMLElement)) return;
      captures.push({
        selector,
        index,
        top: element.scrollTop,
        left: element.scrollLeft,
      });
    });
  });
  return captures;
}

function restoreWorkspaceScrollState(captures) {
  if (!Array.isArray(captures) || !captures.length) return;

  const apply = () => {
    captures.forEach(({ selector, index, top, left }) => {
      const element = document.querySelectorAll(selector).item(index);
      if (!(element instanceof HTMLElement)) return;

      const maxScrollTop = Math.max(0, element.scrollHeight - element.clientHeight);
      const maxScrollLeft = Math.max(0, element.scrollWidth - element.clientWidth);
      element.scrollTop = Math.min(Math.max(top || 0, 0), maxScrollTop);
      element.scrollLeft = Math.min(Math.max(left || 0, 0), maxScrollLeft);
    });
  };

  apply();
  requestAnimationFrame(apply);
}

async function refreshSnapshot() {
  if (pollingStopped) return;
  if (snapshotRefreshInFlight) return;
  const context = detectChatContext();
  snapshotRefreshInFlight = true;
  try {
    const snapshot = await chrome.runtime.sendMessage({
      type: "ravi:get-snapshot",
      payload: context,
    });
    if (!snapshot?.ok) {
      setBridgeErrorFromResponse(snapshot, "não consegui carregar o snapshot do Ravi");
      silenceVibes("snapshot-error");
      return;
    }
    bridgeError = null;
    latestSnapshot = snapshot;
    const didApplyDetectedChatFocus = applyDetectedChatFocus(snapshot);
    syncVibesFromSnapshot(snapshot, context);
    if (
      activeWorkspace === "ravi" &&
      shouldRenderSnapshot("snapshot:ravi", snapshot, didApplyDetectedChatFocus)
    ) {
      requestRender(snapshot, context);
    }
  } catch (error) {
    silenceVibes("snapshot-runtime-error");
    handleRuntimeError(error);
  } finally {
    snapshotRefreshInFlight = false;
  }
}

async function refreshSessionWorkspace(force = false) {
  if (pollingStopped) return;
  if (sessionWorkspaceRefreshInFlight) return;
  if (!selectedWorkspaceSessionKey) return;
  if (!force && activeWorkspace !== "ravi") return;
  const requestedSessionKey = selectedWorkspaceSessionKey;

  sessionWorkspaceRefreshInFlight = true;
  try {
    const workspace = await chrome.runtime.sendMessage({
      type: "ravi:get-session-workspace",
      payload: {
        session: requestedSessionKey,
      },
    });
    if (requestedSessionKey !== selectedWorkspaceSessionKey) return;
    if (!workspace?.ok) {
      setBridgeErrorFromResponse(workspace, "não consegui atualizar a timeline da sessão");
      return;
    }
    bridgeError = null;
    latestSessionWorkspace = workspace;
    if (
      shouldRenderSnapshot(
        `session-workspace:${requestedSessionKey}`,
        workspace,
        force,
      )
    ) {
      requestRender();
    }
  } catch (error) {
    handleRuntimeError(error);
  } finally {
    sessionWorkspaceRefreshInFlight = false;
  }
}

function refreshCurrentSessionFocusTrace(force = false) {
  if (!focusedSessionTraceKey) return;
  void refreshSessionFocusTrace(focusedSessionTraceKey, force);
}

async function pollTtsPlayback() {
  if (pollingStopped || ttsPollInFlight) return;
  const session = latestSnapshot?.session || null;
  const chatContext = detectChatContext();
  const chatId = chatContext?.chatId || session?.chatId || session?.lastTo || null;
  if (!session?.sessionKey && !chatId) return;

  ttsPollInFlight = true;
  try {
    const response = await chrome.runtime.sendMessage({
      type: "ravi:tts-poll",
      payload: {
        since: ttsLastSeenAt,
        sessionKey: session?.sessionKey || undefined,
        sessionName: session?.sessionName || session?.name || undefined,
        chatId: chatId || undefined,
        agentId: session?.agentId || undefined,
        limit: 6,
      },
    });
    if (!response?.ok || !Array.isArray(response.items)) return;
    for (const item of response.items) {
      const eventTime = Number(item?.readyAt || item?.failedAt || item?.createdAt || 0);
      if (Number.isFinite(eventTime) && eventTime > ttsLastSeenAt) {
        ttsLastSeenAt = eventTime;
      }
      if (!item?.id || item.status !== "ready" || !item.dataUri) continue;
      if (item.playback?.autoplay === false) {
        markTtsSeen(item.id);
        continue;
      }
      if (ttsSeenIds.has(item.id)) continue;
      queueTtsPlayback(item);
    }
    persistTtsLastSeenAt(ttsLastSeenAt);
  } catch (error) {
    // TTS playback should never destabilize the overlay polling loop.
    console.debug("[ravi-wa-overlay] tts poll failed", error);
  } finally {
    ttsPollInFlight = false;
  }
}

async function refreshTtsVoices(force = false) {
  if (ttsVoiceListLoading) return;
  if (!force && ttsVoiceList.length && Date.now() - ttsVoiceListLoadedAt < TTS_VOICE_LIST_TTL_MS) return;
  ttsVoiceListLoading = true;
  ttsVoiceListError = null;
  try {
    const response = await chrome.runtime.sendMessage({
      type: "ravi:tts-voices",
      payload: { limit: 60 },
    });
    if (!response?.ok || !Array.isArray(response.voices)) {
      ttsVoiceListError = response?.error || "não consegui listar vozes";
      return;
    }
    ttsVoiceList = response.voices
      .filter((voice) => voice?.voiceId)
      .sort((left, right) => String(left.name || left.voiceId).localeCompare(String(right.name || right.voiceId)));
    ttsVoiceListLoadedAt = Date.now();
  } catch (error) {
    ttsVoiceListError = error?.message || String(error);
  } finally {
    ttsVoiceListLoading = false;
    requestRender();
  }
}

function queueTtsPlayback(item, options = {}) {
  if (!item?.id) return;
  if (!options.force) {
    if (ttsSeenIds.has(item.id) || ttsQueuedIds.has(item.id) || ttsBlockedItems.has(item.id)) return;
  }
  ttsQueuedIds.add(item.id);
  ttsPlaybackChain = ttsPlaybackChain
    .catch(() => {})
    .then(async () => {
      try {
        const status = await playTtsItem(item);
        if (status === "blocked") {
          ttsBlockedItems.set(item.id, item);
          setSidebarNotice("warning", "o navegador bloqueou a voz; clica no WhatsApp para tocar.", 4200);
          return;
        }
        ttsBlockedItems.delete(item.id);
        markTtsSeen(item.id);
      } catch (error) {
        markTtsSeen(item.id);
        console.debug("[ravi-wa-overlay] tts playback failed", error);
      } finally {
        ttsQueuedIds.delete(item.id);
      }
    });
}

function scheduleTtsPlaybackPollBurst() {
  [450, 1200, 2400, 4200, 7000].forEach((delay) => {
    window.setTimeout(() => {
      void pollTtsPlayback();
    }, delay);
  });
}

async function waitForGeneratedTtsPreviewItem(input) {
  for (const delay of TTS_PREVIEW_POLL_DELAYS_MS) {
    await sleep(delay);
    const response = await chrome.runtime.sendMessage({
      type: "ravi:tts-poll",
      payload: {
        id: input.id,
        clientId,
        since: input.since,
        agentId: input.agentId || undefined,
        sessionKey: input.sessionKey || undefined,
        sessionName: input.sessionName || undefined,
        chatId: input.chatId || undefined,
        includeFailed: true,
        limit: 4,
      },
    });
    if (!response?.ok) {
      setBridgeErrorFromResponse(response, "não consegui buscar o preview gerado");
      return { status: "failed", response };
    }
    const items = Array.isArray(response.items) ? response.items : [];
    const item = items.find((candidate) => candidate?.id === input.id) || items[0] || null;
    if (!item) continue;
    if (item.status === "failed") {
      return { status: "failed", item };
    }
    if (item.status === "ready" && item.dataUri) {
      const status = await playTtsPreviewItem(item);
      return { status, item };
    }
  }
  return { status: "timeout" };
}

async function playTtsPreviewItem(item) {
  if (!item?.id || !item.dataUri) return "missing";
  if (ttsPreviewAudioContext && ttsPreviewAudioContext.state !== "closed") {
    const status = await playTtsAudioContextSource(item.dataUri, ttsPreviewAudioContext);
    if (status === "playing") {
      markTtsSeen(item.id);
      return "playing";
    }
    if (status === "blocked") return "blocked";
  }
  const status = await playTtsAudioSource(item.dataUri);
  if (status === "playing") {
    markTtsSeen(item.id);
  }
  return status;
}

function createTtsPreviewRequestId() {
  const random =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 12)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return `tts_preview_${random}`;
}

async function playTtsPreviewUrl(url) {
  const primedContext = primeTtsPreviewAudioContext();
  const primedAudio = primeTtsPreviewAudioElement();
  let source = url;
  if (/^https:\/\//i.test(url || "")) {
    const response = await chrome.runtime.sendMessage({
      type: "ravi:tts-preview-url",
      payload: { url },
    });
    if (!response?.ok || !response.dataUri) {
      console.debug("[ravi-wa-overlay] preview proxy failed", response);
      return "failed";
    }
    source = response.dataUri;
  }
  if (/^data:audio\//i.test(source || "") && primedContext) {
    const status = await playTtsAudioContextSource(source, primedContext);
    if (status === "playing") return status;
  }
  return await playTtsAudioSource(source, primedAudio);
}

function primeTtsPreviewAudioContext() {
  const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextCtor) return null;
  try {
    if (!ttsPreviewAudioContext || ttsPreviewAudioContext.state === "closed") {
      ttsPreviewAudioContext = new AudioContextCtor();
    }
    ttsPreviewAudioContext.resume().catch(() => {});
    return ttsPreviewAudioContext;
  } catch (error) {
    console.debug("[ravi-wa-overlay] tts preview AudioContext unavailable", error);
    return null;
  }
}

function primeTtsPreviewAudioElement() {
  try {
    if (ttsPreviewAudio) {
      ttsPreviewAudio.pause();
      ttsPreviewAudio.removeAttribute("src");
      ttsPreviewAudio.load();
    }
  } catch {}
  const audio = new Audio(TTS_PREVIEW_PRIME_SRC);
  audio.preload = "auto";
  audio.volume = 0;
  ttsPreviewAudio = audio;
  audio.play().catch(() => {});
  return audio;
}

async function playTtsAudioContextSource(source, audioContext) {
  if (!audioContext) return "failed";
  let buffer;
  try {
    buffer = decodeAudioDataUri(source);
  } catch (error) {
    console.debug("[ravi-wa-overlay] tts preview data URI decode failed", error);
    return "failed";
  }
  try {
    stopTtsPreviewAudioSource();
    if (audioContext.state === "suspended") {
      await audioContext.resume();
    }
    if (audioContext.state !== "running") {
      return "blocked";
    }
    const audioBuffer = await audioContext.decodeAudioData(buffer);
    const sourceNode = audioContext.createBufferSource();
    sourceNode.buffer = audioBuffer;
    sourceNode.connect(audioContext.destination);
    ttsPreviewAudioSource = sourceNode;
    sourceNode.onended = () => {
      if (ttsPreviewAudioSource === sourceNode) ttsPreviewAudioSource = null;
    };
    sourceNode.start(0);
    if (ttsPreviewAudio) {
      ttsPreviewAudio.pause();
      ttsPreviewAudio.removeAttribute("src");
      ttsPreviewAudio.load();
      ttsPreviewAudio = null;
    }
    return "playing";
  } catch (error) {
    console.debug("[ravi-wa-overlay] tts preview AudioContext playback failed", error);
    return error?.name === "NotAllowedError" ? "blocked" : "failed";
  }
}

function stopTtsPreviewAudioSource() {
  if (!ttsPreviewAudioSource) return;
  try {
    ttsPreviewAudioSource.stop(0);
  } catch {}
  try {
    ttsPreviewAudioSource.disconnect();
  } catch {}
  ttsPreviewAudioSource = null;
}

function decodeAudioDataUri(source) {
  const match = /^data:audio\/[^;,]+(?:;[^,]*)?;base64,(.+)$/i.exec(source || "");
  if (!match) throw new Error("invalid audio data URI");
  const binary = atob(match[1]);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes.buffer;
}

function playTtsAudioSource(source, audioElement = null) {
  return new Promise((resolve) => {
    if (!source) {
      resolve("missing");
      return;
    }
    const audio = audioElement || new Audio();
    if (ttsPreviewAudio !== audio) {
      try {
        if (ttsPreviewAudio) {
          ttsPreviewAudio.pause();
          ttsPreviewAudio.removeAttribute("src");
          ttsPreviewAudio.load();
        }
      } catch {}
      ttsPreviewAudio = audio;
    }
    audio.pause();
    audio.src = source;
    audio.volume = 1;
    audio.preload = "auto";
    let settled = false;
    const finish = (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      audio.removeEventListener("playing", onPlaying);
      audio.removeEventListener("error", onError);
      resolve(status);
    };
    const onPlaying = () => finish("playing");
    const onError = () => {
      if (ttsPreviewAudio === audio) ttsPreviewAudio = null;
      finish("failed");
    };
    const timeout = window.setTimeout(() => {
      if (ttsPreviewAudio === audio) ttsPreviewAudio = null;
      finish("timeout");
    }, 9000);
    audio.addEventListener("playing", onPlaying, { once: true });
    audio.addEventListener("error", onError, { once: true });
    audio.addEventListener(
      "ended",
      () => {
        if (ttsPreviewAudio === audio) ttsPreviewAudio = null;
      },
      { once: true },
    );
    audio.load();
    audio.play().catch((error) => {
      if (ttsPreviewAudio === audio) ttsPreviewAudio = null;
      finish(error?.name === "NotAllowedError" ? "blocked" : "failed");
    });
  });
}

function playTtsItem(item) {
  return new Promise((resolve) => {
    const audio = new Audio(item.dataUri);
    audio.preload = "auto";
    let started = false;
    let settled = false;
    const finish = (status) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(status);
    };
    const timeout = setTimeout(() => finish(started ? "played" : "failed"), 60_000);
    const cleanup = () => clearTimeout(timeout);
    audio.onended = () => {
      finish(started ? "played" : "failed");
    };
    audio.onerror = () => {
      finish(started ? "played" : "failed");
    };
    audio
      .play()
      .then(() => {
        started = true;
        markTtsSeen(item.id);
        ttsBlockedItems.delete(item.id);
      })
      .catch((error) => {
        finish(error?.name === "NotAllowedError" ? "blocked" : "failed");
      });
  });
}

function retryBlockedTtsPlayback() {
  if (!ttsBlockedItems.size) return;
  const [item] = ttsBlockedItems.values();
  if (!item?.id) return;
  ttsBlockedItems.delete(item.id);
  queueTtsPlayback(item, { force: true });
}

async function refreshSessionFocusTrace(sessionKey, force = false) {
  if (pollingStopped) return;
  if (!sessionKey) return;
  if (sessionFocusTraceRefreshInFlight) return;
  if (!force && activeWorkspace !== "ravi") return;

  const now = Date.now();
  if (
    !force &&
    sessionKey === focusedSessionTraceKey &&
    now - lastSessionFocusTraceRequestAt < SESSION_FOCUS_TRACE_POLL_INTERVAL_MS
  ) {
    return;
  }

  const requestedSessionKey = sessionKey;
  focusedSessionTraceKey = requestedSessionKey;
  lastSessionFocusTraceRequestAt = now;
  sessionFocusTraceRefreshInFlight = true;

  try {
    const trace = await chrome.runtime.sendMessage({
      type: "ravi:get-session-trace-summary",
      payload: {
        session: requestedSessionKey,
        since: SESSION_FOCUS_TRACE_SINCE,
        limit: SESSION_FOCUS_TRACE_EVENT_LIMIT,
      },
    });
    if (focusedSessionTraceKey !== requestedSessionKey) return;
    if (!trace?.ok) return;

    sessionFocusTraceCache.set(requestedSessionKey, trace);
    if (
      shouldRenderSnapshot(
        `session-focus-trace:${requestedSessionKey}`,
        {
          sessionKey: trace.sessionKey || requestedSessionKey,
          events: trace.events || [],
        },
        force,
      )
    ) {
      requestRender();
    }
  } catch (error) {
    console.warn("[RaviOverlay] session focus trace unavailable", error);
  } finally {
    sessionFocusTraceRefreshInFlight = false;
  }
}

async function refreshOmniPanel(force = false) {
  if (pollingStopped || omniPanelInFlight) return;
  if (!force && activeWorkspace !== "omni") return;

  omniPanelInFlight = true;
  try {
    const context = detectChatContext();
    const panel = await chrome.runtime.sendMessage({
      type: "ravi:get-omni-panel",
      payload: {
        chatId: context.chatId,
        title: context.title,
        session: context.session,
        instance: preferredOmniInstance,
      },
    });
    if (panel?.ok) {
      latestOmniPanel = panel;
      bridgeError = null;
      if (
        activeWorkspace === "omni" &&
        shouldRenderSnapshot("workspace:omni", panel, force)
      ) {
        requestRender();
      } else {
        syncHeaderConfigControls();
      }
    } else {
      setBridgeErrorFromResponse(panel, "não consegui carregar o painel Omni");
    }
  } catch (error) {
    handleRuntimeError(error);
  } finally {
    omniPanelInFlight = false;
  }
}

async function refreshV3Placeholders(force = false) {
  if (pollingStopped || v3PlaceholderInFlight) return;
  if (!v3PlaceholdersEnabled) {
    latestV3Placeholders = null;
    scheduleV3PlaceholderRender();
    return;
  }
  if (!force && activeWorkspace !== "ravi") {
    latestV3Placeholders = null;
    scheduleV3PlaceholderRender();
    return;
  }

  v3PlaceholderInFlight = true;
  try {
    const next = await chrome.runtime.sendMessage({
      type: "ravi:get-v3-placeholders",
    });
    if (next?.ok) {
      latestV3Placeholders = next;
      bridgeError = null;
      scheduleV3PlaceholderRender();
    }
  } catch (error) {
    handleRuntimeError(error);
  } finally {
    v3PlaceholderInFlight = false;
  }
}

function resolveOverlayTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

function buildOverlayTodayKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function buildTasksRequestPayload(taskId = selectedTaskId) {
  const timeZone = resolveOverlayTimeZone();
  const actorSession = getCurrentTaskActorSession();
  return {
    taskId,
    eventsLimit: TASKS_EVENTS_LIMIT,
    ...(actorSession ? { actorSession } : {}),
    ...(timeZone ? { timeZone } : {}),
    todayKey: buildOverlayTodayKey(),
  };
}

async function refreshTasks(force = false) {
  if (pollingStopped || tasksInFlight) return;
  if (!force && activeWorkspace !== "tasks") return;
  if (force && activeWorkspace !== "tasks" && !selectedTaskId) return;

  tasksInFlight = true;
  try {
    const next = await chrome.runtime.sendMessage({
      type: "ravi:get-tasks",
      payload: buildTasksRequestPayload(selectedTaskId),
    });
    if (next?.ok) {
      latestTasksSnapshot = next;
      rememberTaskSelection(next?.selectedTask);
      syncTaskDetailDrawerSnapshot(next);
      bridgeError = null;
      if (
        (activeWorkspace === "tasks" || activeWorkspace === "ravi") &&
        shouldRenderSnapshot(`workspace:tasks:${activeWorkspace}`, next, force)
      ) {
        requestRender();
      }
    } else {
      setBridgeErrorFromResponse(next, "não consegui carregar tasks");
    }
  } catch (error) {
    handleRuntimeError(error);
  } finally {
    tasksInFlight = false;
  }
}

async function refreshInsights(force = false) {
  if (pollingStopped || insightsInFlight) return;
  if (!force && activeWorkspace !== "insights") return;

  insightsInFlight = true;
  try {
    const next = await chrome.runtime.sendMessage({
      type: "ravi:get-insights",
      payload: {
        limit: 100,
      },
    });
    if (next?.ok) {
      latestInsightsSnapshot = next;
      bridgeError = null;
      if (
        activeWorkspace === "insights" &&
        shouldRenderSnapshot("workspace:insights", next, force)
      ) {
        requestRender();
      }
    } else {
      setBridgeErrorFromResponse(next, "não consegui carregar insights");
    }
  } catch (error) {
    handleRuntimeError(error);
  } finally {
    insightsInFlight = false;
  }
}

async function refreshArtifacts(force = false) {
  if (pollingStopped || artifactsInFlight) return;
  if (!force && activeWorkspace !== "artifacts") return;

  artifactsInFlight = true;
  try {
    const payload = { limit: 120 };
    if (artifactsLifecycleFilter && artifactsLifecycleFilter !== "all") {
      payload.lifecycle = artifactsLifecycleFilter;
    }
    if (artifactsKindFilter && artifactsKindFilter !== "all") {
      payload.kind = artifactsKindFilter;
    }
    const next = await chrome.runtime.sendMessage({
      type: "ravi:get-artifacts",
      payload,
    });
    if (next?.ok) {
      latestArtifactsSnapshot = next;
      bridgeError = null;
      if (
        activeWorkspace === "artifacts" &&
        shouldRenderSnapshot("workspace:artifacts", next, force)
      ) {
        requestRender();
      }
    } else {
      setBridgeErrorFromResponse(next, "não consegui carregar artifacts");
    }
  } catch (error) {
    handleRuntimeError(error);
  } finally {
    artifactsInFlight = false;
  }
}

async function refreshArtifactNotifications(force = false) {
  if (pollingStopped || artifactNotificationsInFlight) return;

  artifactNotificationsInFlight = true;
  try {
    const response = await chrome.runtime.sendMessage({
      type: "ravi:get-artifact-notifications",
      payload: {
        limit: 30,
        since: artifactNotificationLastSeenAt || undefined,
      },
    });
    if (!response?.ok || !Array.isArray(response.items)) {
      artifactNotificationError = buildArtifactNotificationErrorMessage(
        response,
        "não consegui carregar notificações de artifacts",
      );
      renderArtifactNotificationStack();
      return;
    }
    const hadError = Boolean(artifactNotificationError);
    artifactNotificationError = null;
    consumeArtifactNotificationItems(response.items, force || hadError);
  } catch (error) {
    console.debug("[ravi-wa-overlay] artifact notifications poll failed", error);
    artifactNotificationError = buildArtifactNotificationErrorMessage(
      error,
      "não consegui carregar notificações de artifacts",
    );
    renderArtifactNotificationStack();
  } finally {
    artifactNotificationsInFlight = false;
  }
}

function buildArtifactNotificationErrorMessage(value, fallbackMessage) {
  const status = typeof value?.status === "number" && value.status > 0 ? value.status : null;
  const code = typeof value?.code === "string" && value.code.trim() ? value.code.trim() : null;
  let message =
    typeof value?.error === "string" && value.error.trim()
      ? value.error.trim()
      : value instanceof Error
        ? value.message
        : typeof value?.message === "string" && value.message.trim()
          ? value.message.trim()
          : fallbackMessage;
  if (status || code) {
    message = `${message}${status ? ` (${status}` : " ("}${status && code ? `/${code}` : code || ""})`;
  }
  return message;
}

function consumeArtifactNotificationItems(items, force = false) {
  const normalized = items
    .map(normalizeArtifactNotificationItem)
    .filter(Boolean)
    .sort((left, right) => {
      const leftTime = Number(left.updatedAt || left.createdAt) || 0;
      const rightTime = Number(right.updatedAt || right.createdAt) || 0;
      return leftTime - rightTime || String(left.id).localeCompare(String(right.id));
  });
  if (!normalized.length) {
    artifactNotificationsBootstrapped = true;
    if (force) renderArtifactNotificationStack();
    return;
  }

  if (!artifactNotificationsBootstrapped && !artifactNotificationSeenSignatures.size) {
    const freshCards = [];
    for (const item of normalized) {
      const signature = buildArtifactNotificationSignature(item);
      const time = Number(item.updatedAt || item.createdAt) || 0;
      artifactNotificationSeenSignatures.add(signature);
      artifactNotificationLastSeenAt = Math.max(artifactNotificationLastSeenAt, time);
      if (time > artifactNotificationBootEpochMs) {
        freshCards.push(buildArtifactNotificationCardState(item, signature));
      }
    }
    artifactNotificationsBootstrapped = true;
    persistArtifactNotificationState();
    if (freshCards.length) {
      artifactNotificationCards = mergeArtifactNotificationCards(freshCards.reverse());
      renderArtifactNotificationStack();
      return;
    }
    if (force) renderArtifactNotificationStack();
    return;
  }

  const nextCards = [];
  for (const item of normalized) {
    const signature = buildArtifactNotificationSignature(item);
    const time = Number(item.updatedAt || item.createdAt) || 0;
    artifactNotificationLastSeenAt = Math.max(artifactNotificationLastSeenAt, time);
    if (artifactNotificationSeenSignatures.has(signature)) continue;
    artifactNotificationSeenSignatures.add(signature);
    nextCards.push(buildArtifactNotificationCardState(item, signature));
  }

  persistArtifactNotificationState();
  if (!nextCards.length && !force) return;

  if (nextCards.length) {
    artifactNotificationCards = mergeArtifactNotificationCards(nextCards.reverse());
  }
  renderArtifactNotificationStack();
}

function mergeArtifactNotificationCards(incomingCards) {
  const byArtifactId = new Map();
  for (const card of artifactNotificationCards) {
    const artifactId = getArtifactNotificationCardArtifactId(card);
    if (artifactId && !byArtifactId.has(artifactId)) byArtifactId.set(artifactId, card);
  }

  const nextCards = [...artifactNotificationCards];
  for (const incoming of incomingCards) {
    const artifactId = getArtifactNotificationCardArtifactId(incoming);
    const previous = artifactId ? byArtifactId.get(artifactId) : null;
    if (!previous) {
      nextCards.unshift(incoming);
      if (artifactId) byArtifactId.set(artifactId, incoming);
      continue;
    }

    const merged = buildArtifactNotificationCardState(
      incoming.item,
      incoming.signature,
      previous,
    );
    const index = nextCards.findIndex((card) => card.id === previous.id);
    if (index >= 0) nextCards[index] = merged;
    if (artifactId) byArtifactId.set(artifactId, merged);
  }

  return dedupeArtifactNotificationCards(nextCards).slice(0, 5);
}

function getArtifactNotificationCardArtifactId(card) {
  const artifactId = card?.item?.id;
  return typeof artifactId === "string" && artifactId.trim() ? artifactId.trim() : null;
}

function dedupeArtifactNotificationCards(cards) {
  const seenArtifactIds = new Set();
  const deduped = [];
  for (const card of cards) {
    const artifactId = getArtifactNotificationCardArtifactId(card);
    if (artifactId) {
      if (seenArtifactIds.has(artifactId)) continue;
      seenArtifactIds.add(artifactId);
    }
    deduped.push(card);
  }
  return deduped;
}

function buildArtifactNotificationCardState(item, signature, previous = null) {
  const previousLifecycle = previous?.item?.lifecycle || previous?.item?.status || null;
  const nextLifecycle = item?.lifecycle || item?.status || null;
  return {
    id: previous?.id || `artifact-notification-${++artifactNotificationSeq}`,
    signature,
    item,
    receivedAt: previous?.receivedAt || Date.now(),
    updatedAt: Date.now(),
    phaseChangedAt:
      previous && previousLifecycle !== nextLifecycle
        ? Date.now()
        : previous?.phaseChangedAt || Date.now(),
  };
}

async function refreshCrm(force = false) {
  if (pollingStopped || crmInFlight) return;
  if (!force && activeWorkspace !== "crm") return;

  crmInFlight = true;
  try {
    const next = await chrome.runtime.sendMessage({
      type: "ravi:get-crm",
      payload: {
        limit: 120,
      },
    });
    if (next?.ok) {
      latestCrmSnapshot = next;
      if (activeWorkspace === "crm") bridgeError = null;
      if (
        activeWorkspace === "crm" &&
        shouldRenderSnapshot("workspace:crm", next, force)
      ) {
        requestRender();
      }
    } else if (activeWorkspace === "crm") {
      setBridgeErrorFromResponse(next, "não consegui carregar CRM");
    }
  } catch (error) {
    if (activeWorkspace === "crm") handleRuntimeError(error);
  } finally {
    crmInFlight = false;
  }
}

function setBridgeErrorFromResponse(response, fallbackMessage) {
  const status =
    typeof response?.status === "number" && response.status > 0 ? response.status : null;
  const code = typeof response?.code === "string" ? response.code : null;
  let message =
    typeof response?.error === "string" && response.error.trim()
      ? response.error.trim()
      : fallbackMessage;

  if (
    status === 401 ||
    status === 403 ||
    code === "invalid_context_key" ||
    code === "no_active_server"
  ) {
    const alreadyActionable = /options|opções|rctx_/i.test(message);
    if (!alreadyActionable) {
      message = `${message}. Abra as opções da extensão e confira o server ativo e o context key rctx_*.`;
    }
  }

  bridgeError = { message, status, code };
  requestRender();
}

async function sendV3Command(name, args = {}) {
  return chrome.runtime.sendMessage({
    type: "ravi:v3-command",
    payload: { name, args },
  });
}

function refreshAll() {
  refreshViewState();
  refreshSnapshot();
  refreshSessionWorkspace(true);
  if (activeWorkspace === "tasks") refreshTasks(true);
  if (activeWorkspace === "artifacts") refreshArtifacts(true);
  if (activeWorkspace === "crm") refreshCrm(true);
  if (activeWorkspace === "omni") refreshOmniPanel(true);
  refreshArtifactNotifications(true);
  refreshChatListOverlay();
  refreshMessageChips();
  refreshV3Placeholders();
}

function refreshViewState() {
  if (pollingStopped) return;
  requestPageChatInfo();
  const previousNavigationKey = readViewNavigationKey(latestViewState);
  const next = detectViewState();
  reconcileHumanChatListIntent(next);
  const nextNavigationKey = readViewNavigationKey(next);
  if (!hasViewChanged(latestViewState, next)) {
    if (Date.now() - lastPublishedAt >= VIEW_STATE_REPUBLISH_MS) {
      publishViewState(next).catch(handleRuntimeError);
    }
    renderTimelineProbe();
    return;
  }

  latestViewState = next;
  detectionLogs.unshift({
    at: new Date().toLocaleTimeString(),
    summary: `${next.screen} · ${next.title || next.selectedChat || "sem título"}`,
    detail: `header=${flag(next.hasConversationHeader)} composer=${flag(next.hasComposer)} chatlist=${flag(next.hasChatList)} drawer=${flag(next.hasDrawer)} modal=${flag(next.hasModal)}`,
  });
  detectionLogs.splice(LOG_LIMIT);
  console.log("[RaviOverlay] view-state", next);
  publishViewState(next).catch(handleRuntimeError);
  renderTimelineProbe();
  if (previousNavigationKey !== nextNavigationKey) {
    void refreshSnapshot();
  }
  requestRender();
}

function detectChatContext() {
  const selectedChat =
    latestViewState?.selectedChat || detectSelectedChatLabel();
  const detectedTitle =
    detectChatTitle() ||
    latestPageChat?.title ||
    selectedChat ||
    detectSelectedChatLabel();
  const title = shouldPreferSelectedChatTitle(detectedTitle, selectedChat)
    ? selectedChat
    : detectedTitle;
  const url = new URL(window.location.href);
  const phone = url.searchParams.get("phone");
  const chatIdCandidate =
    latestPageChat?.chatId ||
    latestViewState?.chatIdCandidate ||
    detectChatIdCandidate();
  const text = url.searchParams.get("text");
  const session = new URLSearchParams(
    window.location.hash.replace(/^#/, ""),
  ).get("session");

  return {
    chatId: phone || chatIdCandidate || null,
    title,
    session: text ? null : session,
  };
}

function shouldPreferSelectedChatTitle(title, selectedChat) {
  if (!selectedChat) return false;
  const screen = latestViewState?.screen || "";
  if (!screen.startsWith("conversation")) return false;

  const normalizedTitle = String(title || "")
    .trim()
    .toLowerCase();
  const normalizedSelected = String(selectedChat || "")
    .trim()
    .toLowerCase();

  if (!normalizedTitle) return true;
  if (normalizedTitle === normalizedSelected) return false;
  if (normalizedTitle === "whatsapp" || normalizedTitle === "omni") return true;

  return activeWorkspace !== "ravi";
}

function detectChatTitle() {
  if (latestPageChat?.title) {
    return latestPageChat.title;
  }

  const candidates = [
    queryConversationPane("header [title]"),
    document.querySelector("header [title]"),
    queryConversationPane("header span[dir='auto']"),
    queryConversationPane("header h1"),
  ];
  const ignoredTitles = new Set([
    "dados do perfil",
    "profile details",
    "contact info",
    "group info",
    "media, links and docs",
  ]);

  for (const node of candidates) {
    const text = (
      node?.getAttribute?.("title") ||
      node?.textContent ||
      ""
    ).trim();
    if (
      text &&
      text.toLowerCase() !== "whatsapp" &&
      !ignoredTitles.has(text.toLowerCase())
    ) {
      return text;
    }
  }

  return null;
}

function detectViewState() {
  const title = detectChatTitle();
  const selectedChat = detectSelectedChatLabel();
  const chatIdCandidate = latestPageChat?.chatId || detectChatIdCandidate();
  const conversationHeader = detectConversationHeader();
  const composer = detectComposer();
  const modal = document.querySelector("[role='dialog']");
  const drawer = detectDrawer();
  const chatList = detectChatList();
  const main = getConversationPane();
  const timeline = detectTimelineContainer();
  const { nodes: messageAnchors } = detectMessageAnchors();
  const focus = document.activeElement;
  const focusText = (
    focus?.getAttribute?.("aria-label") ||
    focus?.getAttribute?.("title") ||
    focus?.textContent ||
    focus?.tagName ||
    ""
  )
    .trim()
    .slice(0, 60);

  let screen = "loading";
  if (modal) {
    screen = "modal";
  } else if (
    composer &&
    (conversationHeader ||
      selectedChat ||
      title ||
      (timeline && messageAnchors.length > 1))
  ) {
    screen = "conversation";
  } else if (chatList) {
    screen = "chat-list";
  } else if (main) {
    screen = "workspace";
  }

  if (drawer && screen !== "modal") {
    screen = `${screen}+drawer`;
  }

  const components = buildComponentMatches({
    main,
    chatList,
    drawer,
    modal,
    composer,
    conversationHeader,
    timeline,
    messageAnchors,
    selectedChat,
    title,
    chatIdCandidate,
  });
  const selectorProbes = collectSelectorProbes();

  return {
    screen,
    title: title || null,
    selectedChat: selectedChat || null,
    chatIdCandidate: chatIdCandidate || null,
    url: window.location.href,
    focus: focusText || null,
    hasConversationHeader: Boolean(conversationHeader),
    hasComposer: Boolean(composer),
    hasChatList: Boolean(chatList),
    hasDrawer: Boolean(drawer),
    hasModal: Boolean(modal),
    components,
    selectorProbes,
    chatRows: buildPublishedChatRows(),
  };
}

function buildComponentMatches(input) {
  const matches = [];
  const selectedRow = document.querySelector("[aria-selected='true']");

  if (input.main) {
    matches.push(
      createComponentMatch(
        "app-root",
        "app-shell",
        input.main.id === "main" ? "div#main" : "main",
        100,
        ["visible", "workspace-root"],
        {
          tag: input.main.tagName.toLowerCase(),
        },
      ),
    );
  }

  if (input.chatList) {
    matches.push(
      createComponentMatch(
        "chat-list",
        "chat-list-pane",
        detectWinningSelector(input.chatList, [
          "[data-testid='chat-list']",
          "div[role='grid']",
          "[aria-label*='Chat']",
        ]),
        90,
        ["scrollable", "left-pane"],
      ),
    );
  }

  if (selectedRow) {
    matches.push(
      createComponentMatch(
        "selected-chat-row",
        "chat-list-pane",
        "[aria-selected='true']",
        100,
        ["selected", "visible"],
        {
          selectedChatLabel: input.selectedChat || null,
          chatIdCandidate: input.chatIdCandidate || null,
        },
      ),
    );
  }

  if (input.timeline?.node) {
    matches.push(
      createComponentMatch(
        "conversation-root",
        "conversation-pane",
        input.timeline.selector || "main",
        input.composer ? 92 : 72,
        input.composer
          ? ["center-pane", "timeline", "composer"]
          : ["center-pane", "timeline"],
      ),
    );

    matches.push(
      createComponentMatch(
        "timeline",
        "conversation-pane",
        input.timeline.selector,
        95,
        ["scrollable", "center-pane"],
        {
          anchorCount: input.messageAnchors.length,
        },
      ),
    );
  }

  if (input.conversationHeader) {
    matches.push(
      createComponentMatch(
        "conversation-header",
        "conversation-pane",
        detectWinningSelector(input.conversationHeader, [
          "div#main header [title]",
          "main header [title]",
          "div#main header span[dir='auto']",
          "main header span[dir='auto']",
          "div#main header h1",
          "main header h1",
        ]),
        88,
        ["visible", "top-of-conversation"],
        {
          chatTitle: input.title || null,
        },
      ),
    );
  }

  if (input.messageAnchors.length > 0) {
    matches.push(
      createComponentMatch(
        "message-anchor",
        "conversation-pane",
        detectWinningSelector(input.messageAnchors[0], [
          "div#main [data-testid='msg-container']",
          "main [data-testid='msg-container']",
          "div#main div[data-id]",
          "main div[data-id]",
          "div#main [data-testid^='msg-']",
          "main [data-testid^='msg-']",
        ]),
        input.messageAnchors.length > 1 ? 90 : 60,
        ["visible", "repeated-vertically"],
        {
          count: input.messageAnchors.length,
        },
      ),
    );
  }

  if (input.composer) {
    matches.push(
      createComponentMatch(
        "composer",
        "conversation-pane",
        detectWinningSelector(input.composer, [
          "footer [contenteditable='true']",
          "div[contenteditable='true'][role='textbox']",
          "footer div[contenteditable='true']",
        ]),
        96,
        ["contenteditable", "bottom-of-conversation"],
      ),
    );
  }

  if (input.drawer) {
    matches.push(
      createComponentMatch(
        "drawer",
        "right-drawer",
        detectWinningSelector(input.drawer, [
          "div#main aside",
          "main aside",
          "[data-animate-drawer='true']",
          "div[role='button'][aria-label='Close']",
        ]),
        86,
        ["visible", "right-pane"],
      ),
    );
  }

  if (input.modal) {
    matches.push(
      createComponentMatch("modal", "modal-layer", "[role='dialog']", 100, [
        "visible",
        "overlay",
        "blocking",
      ]),
    );
  }

  return matches;
}

function createComponentMatch(
  id,
  surface,
  selector,
  score,
  signals,
  extracted = null,
) {
  return {
    id,
    surface,
    selector: selector || null,
    score,
    confidence: score >= 90 ? "high" : score >= 70 ? "medium" : "low",
    signals,
    extracted,
    count:
      extracted && typeof extracted.count === "number"
        ? extracted.count
        : extracted && typeof extracted.anchorCount === "number"
          ? extracted.anchorCount
          : undefined,
  };
}

function detectWinningSelector(node, selectors) {
  if (!(node instanceof Element)) return null;

  for (const selector of selectors) {
    try {
      if (node.matches(selector)) return selector;
      if (node.closest(selector)) return selector;
    } catch {}
  }

  return selectors[0] || null;
}

function collectSelectorProbes() {
  return SELECTOR_PROBE_DEFS.map(([name, selector]) => {
    let nodes = [];
    try {
      nodes = Array.from(document.querySelectorAll(selector));
    } catch {
      nodes = [];
    }

    const visible = nodes.filter(isVisibleElement);
    const sampleNode = visible[0] || nodes[0] || null;
    const sampleText =
      sampleNode && typeof sampleNode.textContent === "string"
        ? sampleNode.textContent.trim().replace(/\s+/g, " ").slice(0, 80)
        : null;

    return {
      name,
      selector,
      count: nodes.length,
      visibleCount: visible.length,
      sampleText: sampleText || null,
      samplePath: sampleNode ? buildNodePath(sampleNode) : [],
    };
  });
}

function buildNodePath(node) {
  const parts = [];
  let current = node instanceof Element ? node : null;
  let depth = 0;

  while (current && depth < 6) {
    parts.push(describeNode(current));
    current = current.parentElement;
    depth += 1;
  }

  return parts;
}

function describeNode(node) {
  const attrs = [
    node.id ? `#${node.id}` : null,
    node.getAttribute("role") ? `[role=${node.getAttribute("role")}]` : null,
    node.getAttribute("data-testid")
      ? `[data-testid=${node.getAttribute("data-testid")}]`
      : null,
    node.getAttribute("aria-label")
      ? `[aria-label=${truncateAttr(node.getAttribute("aria-label"))}]`
      : null,
    node.getAttribute("contenteditable")
      ? `[contenteditable=${node.getAttribute("contenteditable")}]`
      : null,
    node.getAttribute("title")
      ? `[title=${truncateAttr(node.getAttribute("title"))}]`
      : null,
  ].filter(Boolean);

  return `${node.tagName.toLowerCase()}${attrs.length ? attrs.join("") : ""}`;
}

function truncateAttr(value) {
  if (!value) return value;
  return value.length > 32 ? `${value.slice(0, 29)}...` : value;
}

function detectConversationHeader() {
  return (
    queryConversationPane("header [title]") ||
    queryConversationPane("header span[dir='auto']") ||
    queryConversationPane("header h1")
  );
}

function detectComposer() {
  return (
    document.querySelector("footer [contenteditable='true']") ||
    document.querySelector("div[contenteditable='true'][role='textbox']") ||
    document.querySelector("footer div[contenteditable='true']")
  );
}

function detectChatList() {
  return (
    document.querySelector("[aria-label*='Chat']") ||
    document.querySelector("[data-testid='chat-list']") ||
    document.querySelector("div[role='grid']")
  );
}

function detectDrawer() {
  return (
    queryConversationPane("aside") ||
    document.querySelector("[data-animate-drawer='true']") ||
    document.querySelector("div[role='button'][aria-label='Close']")
  );
}

function detectVisibleChatRows() {
  return Array.from(document.querySelectorAll(CHAT_ROW_SELECTOR))
    .filter(isVisibleElement)
    .map((row, index) => {
      const titleNode = extractChatRowTitleNode(row);
      const title = (
        titleNode?.getAttribute?.("title") ||
        titleNode?.textContent ||
        ""
      ).trim();
      const titleContainer = titleNode?.parentElement || null;
      if (!title || !titleContainer) return null;

      const selectedNode = row.querySelector("[aria-selected]");
      const selected = selectedNode?.getAttribute?.("aria-selected") === "true";
      const chatIdCandidate = resolveChatRowChatIdCandidate(row, { selected });
      return {
        id: buildChatRowId(title, chatIdCandidate, index),
        row,
        title,
        titleContainer,
        chatIdCandidate,
        selected,
      };
    })
    .filter(Boolean);
}

function handleHumanChatListPointerDown(event) {
  if (!event.isTrusted) return;
  rememberHumanChatListIntent(event.target);
}

function handleHumanChatListKeydown(event) {
  if (!event.isTrusted) return;
  if (event.key !== "Enter" && event.key !== " ") return;
  rememberHumanChatListIntent(event.target);
}

function rememberHumanChatListIntent(target) {
  if (!selectedWorkspaceSessionKey && !pinnedSessionKey) return;
  const element = resolveEventElement(target);
  if (!(element instanceof Element)) return;
  if (element.closest(`[${CHAT_ROW_BADGE_ATTR}], #${CHAT_SESSION_EDITOR_ID}`)) return;

  const row = element.closest(CHAT_ROW_SELECTOR);
  const chatList = detectChatList();
  if (!(row instanceof Element) || !(chatList instanceof Element)) return;
  if (!chatList.contains(row)) return;

  pendingHumanChatListIntent = {
    startedAt: Date.now(),
    from: readActiveChatNavigationState(latestViewState || detectViewState()),
  };
}

function resolveEventElement(target) {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

function readActiveChatNavigationState(view = latestViewState) {
  const selectedRow = Array.isArray(view?.chatRows)
    ? view.chatRows.find((row) => row?.selected) || null
    : null;
  const chatId = normalizeLookupToken(
    view?.chatIdCandidate || latestPageChat?.chatId || detectChatIdCandidate(),
  );
  const selectedRowKey = normalizeLookupToken(
    selectedRow?.chatIdCandidate || selectedRow?.title,
  );
  const title = normalizeLookupToken(
    latestPageChat?.title ||
      view?.selectedChat ||
      view?.title ||
      detectSelectedChatLabel() ||
      detectChatTitle(),
  );
  const key = chatId
    ? `chat:${chatId}`
    : selectedRowKey
      ? `selected:${selectedRowKey}`
      : title
        ? `title:${title}`
        : null;

  return {
    key,
    chatId: chatId || null,
    selectedRowKey: selectedRowKey || null,
    title: title || null,
    hasCanonicalSignal: Boolean(chatId || selectedRowKey),
  };
}

function readViewNavigationKey(view) {
  if (!view) return null;
  const selectedRow = Array.isArray(view.chatRows)
    ? view.chatRows.find((row) => row?.selected) || null
    : null;
  const chatId = normalizeLookupToken(view.chatIdCandidate);
  const selectedRowKey = normalizeLookupToken(
    selectedRow?.chatIdCandidate || selectedRow?.title,
  );
  const title = normalizeLookupToken(view.selectedChat || view.title);
  return chatId
    ? `chat:${chatId}`
    : selectedRowKey
      ? `selected:${selectedRowKey}`
      : title
        ? `title:${title}`
        : null;
}

function reconcileHumanChatListIntent(view = latestViewState) {
  const pending = pendingHumanChatListIntent;
  if (!pending) return;
  if (!selectedWorkspaceSessionKey && !pinnedSessionKey) {
    pendingHumanChatListIntent = null;
    return;
  }
  if (Date.now() - pending.startedAt > HUMAN_CHAT_NAV_INTENT_TTL_MS) {
    pendingHumanChatListIntent = null;
    return;
  }

  const current = readActiveChatNavigationState(view);
  if (!current.hasCanonicalSignal) return;

  const previousKey = pending.from?.key || null;
  if (previousKey && previousKey === current.key) return;
  if (!previousKey && !current.key) return;

  pendingHumanChatListIntent = null;
  queueDetectedChatFocus(current);
}

function queueDetectedChatFocus(current) {
  pendingDetectedChatFocus = {
    key: current.key || null,
    chatId: current.chatId || null,
    selectedRowKey: current.selectedRowKey || null,
    title: current.title || null,
    startedAt: Date.now(),
  };
  sessionWorkspaceMainVisible = false;
  sessionWorkspaceShouldScrollToEnd = false;
  hideSessionWorkspaceMain();
  setTimeout(() => {
    void refreshSnapshot();
  }, 0);
}

function applyDetectedChatFocus(snapshot) {
  const snapshotFocusKey = buildSnapshotChatFocusKey(snapshot);
  const previousSnapshotFocusKey = lastSnapshotChatFocusKey;
  if (snapshotFocusKey) {
    lastSnapshotChatFocusKey = snapshotFocusKey;
  }

  const pending = pendingDetectedChatFocus;
  const pendingExpired =
    pending && Date.now() - pending.startedAt > HUMAN_CHAT_NAV_INTENT_TTL_MS;
  if (pendingExpired) {
    pendingDetectedChatFocus = null;
  }

  const detectedSession = snapshot?.session || null;
  if (!detectedSession?.sessionKey) return false;
  const pendingMatches =
    pending &&
    !pendingExpired &&
    snapshotMatchesPendingDetectedChatFocus(snapshot, pending);
  const chatChanged =
    Boolean(
      snapshotFocusKey &&
        previousSnapshotFocusKey &&
        previousSnapshotFocusKey !== snapshotFocusKey,
    ) ||
    Boolean(
      snapshotFocusKey &&
        !previousSnapshotFocusKey &&
        (selectedWorkspaceSessionKey || pinnedSessionKey),
    );

  if (!pendingMatches && !chatChanged) return false;

  pendingDetectedChatFocus = null;
  selectedWorkspaceSessionKey = null;
  persistWorkspaceSessionKey(null);
  pinnedSessionKey = null;
  persistPinnedSessionKey(null);
  sessionWorkspaceMainVisible = false;
  selectedWorkspaceChatFocusKey = null;
  latestSessionWorkspace = null;
  pendingHumanChatListIntent = null;
  expandedSessionWorkspaceTools.clear();
  swNodeMap.clear();
  sessionWorkspaceDraft = "";
  sessionWorkspaceSubmitting = false;
  sessionWorkspaceShouldScrollToEnd = false;
  hideSessionWorkspaceMain();
  return true;
}

function buildSnapshotChatFocusKey(snapshot) {
  const chatId = normalizeLookupToken(snapshot?.query?.chatId);
  if (chatId) return `chat:${canonicalChatNavigationToken(chatId)}`;

  const title = normalizeLookupToken(snapshot?.query?.title);
  return title ? `title:${title}` : null;
}

function canonicalChatNavigationToken(value) {
  const variants = buildChatIdVariants(value);
  if (!variants.length) return normalizeLookupToken(value);
  return (
    variants.find((variant) => variant.endsWith("@g.us")) ||
    variants.find((variant) => variant.endsWith("@s.whatsapp.net")) ||
    variants[0]
  );
}

function snapshotMatchesPendingDetectedChatFocus(snapshot, pending) {
  const queryChatId = normalizeLookupToken(snapshot?.query?.chatId);
  const queryTitle = normalizeLookupToken(snapshot?.query?.title);
  const pendingChatId = normalizeLookupToken(pending?.chatId);
  const pendingSelectedRowKey = normalizeLookupToken(pending?.selectedRowKey);
  const pendingTitle = normalizeLookupToken(pending?.title);

  if (pendingChatId) {
    return (
      chatNavigationTokenMatches(queryChatId, pendingChatId) ||
      Boolean(!queryChatId && queryTitle && queryTitle === pendingTitle)
    );
  }

  if (pendingSelectedRowKey) {
    return (
      chatNavigationTokenMatches(queryChatId, pendingSelectedRowKey) ||
      queryTitle === pendingSelectedRowKey ||
      Boolean(pendingTitle && queryTitle === pendingTitle)
    );
  }

  return Boolean(!pendingTitle || queryTitle === pendingTitle);
}

function chatNavigationTokenMatches(left, right) {
  const leftToken = normalizeLookupToken(left);
  const rightToken = normalizeLookupToken(right);
  if (!leftToken || !rightToken) return false;
  if (leftToken === rightToken) return true;

  const leftVariants = new Set(buildChatIdVariants(leftToken));
  return buildChatIdVariants(rightToken).some((variant) => leftVariants.has(variant));
}

function resolveChatRowChatIdCandidate(row, { selected }) {
  if (selected && latestPageChat?.chatId) {
    return latestPageChat.chatId;
  }

  const fromMarkup =
    extractChatIdCandidates(row, { includeAncestors: false })[0] || null;
  if (fromMarkup) {
    return fromMarkup;
  }

  if (selected && latestViewState?.chatIdCandidate) {
    return latestViewState.chatIdCandidate;
  }

  return null;
}

function buildPublishedChatRows(limit = 20) {
  return detectVisibleChatRows()
    .slice(0, limit)
    .map((row) => {
      const unreadCount = extractChatRowUnreadCount(row.row);
      const timeLabel = extractChatRowTimeLabel(row.row);
      const preview = extractChatRowPreview(row.row, row.title, timeLabel);
      return {
        id: row.id,
        title: row.title,
        chatIdCandidate: row.chatIdCandidate || null,
        selected: row.selected === true,
        unreadCount,
        preview,
        timeLabel,
        text: extractChatRowText(row.row),
      };
    });
}

function extractChatRowUnreadCount(row) {
  if (!(row instanceof Element)) return null;
  const text = row.textContent?.replace(/\s+/g, " ").trim() || "";
  const match =
    text.match(/(\d+)\s*mensagens?\s+n[aã]o\s+lidas?/i) ||
    text.match(/(\d+)\s*unread/i) ||
    text.match(/(\d+)\s*new message/i);
  if (!match?.[1]) {
    return null;
  }
  const value = Number.parseInt(match[1], 10);
  return Number.isFinite(value) ? value : null;
}

function extractChatRowTimeLabel(row) {
  const texts = extractChatRowLeafTexts(row).map((entry) => entry.text);
  for (let index = texts.length - 1; index >= 0; index -= 1) {
    const text = texts[index];
    if (looksLikeChatRowTimeLabel(text)) {
      return text;
    }
  }
  return null;
}

function extractChatRowPreview(row, title, timeLabel) {
  const preview = extractChatRowLeafTexts(row)
    .map((entry) => entry.text)
    .filter((text) => text && text !== title && text !== timeLabel)
    .filter((text) => !looksLikeUnreadLabel(text))
    .filter((text) => !looksLikeChatRowTimeLabel(text))
    .sort((a, b) => b.length - a.length)[0];
  return preview || null;
}

function extractChatRowText(row) {
  if (!(row instanceof Element)) return null;
  const clone = row.cloneNode(true);
  clone
    .querySelectorAll(`[${CHAT_ROW_BADGE_ATTR}]`)
    .forEach((node) => node.remove());
  return clone.textContent?.trim()?.replace(/\s+/g, " ").slice(0, 240) || null;
}

function extractChatRowLeafTexts(row) {
  if (!(row instanceof Element)) return [];
  const source = row.cloneNode(true);
  if (!(source instanceof Element)) return [];
  source
    .querySelectorAll(`[${CHAT_ROW_BADGE_ATTR}]`)
    .forEach((node) => node.remove());
  const seen = new Set();
  return Array.from(source.querySelectorAll("span, div, p"))
    .map((element) => ({
      element,
      text: (element.textContent || "").trim().replace(/\s+/g, " "),
    }))
    .filter(({ text }) => text.length > 0)
    .filter(({ element, text }) => {
      return !Array.from(element.children).some((child) => {
        const childText = (child.textContent || "").trim().replace(/\s+/g, " ");
        return childText === text;
      });
    })
    .filter(({ text }) => {
      const key = text.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function looksLikeUnreadLabel(text) {
  return /mensagens?\s+n[aã]o\s+lidas?|unread|new message/i.test(text || "");
}

function looksLikeChatRowTimeLabel(text) {
  if (!text) return false;
  const normalized = text.trim().toLowerCase().replace(/\./g, "");
  return (
    /^\d{1,2}:\d{2}$/.test(normalized) ||
    /^\d{1,2}\/\d{1,2}(\/\d{2,4})?$/.test(normalized) ||
    /^(hoje|ontem|today|yesterday)$/.test(normalized) ||
    /^(seg|ter|qua|qui|sex|sab|dom|mon|tue|wed|thu|fri|sat|sun)$/.test(
      normalized,
    )
  );
}

function extractChatRowTitleNode(row) {
  const candidates = Array.from(
    row.querySelectorAll("span[title][dir='auto']"),
  ).filter(isVisibleElement);
  return candidates[0] || null;
}

function buildChatRowId(title, chatIdCandidate, index) {
  const base = (chatIdCandidate || title || `row-${index}`)
    .toLowerCase()
    .replace(/\s+/g, "-")
    .slice(0, 48);
  return `row-${index}-${base}`;
}

function detectSelectedChatLabel() {
  const candidates = [
    document.querySelector("[aria-selected='true'] [title]"),
    document.querySelector("[aria-selected='true'] span[dir='auto']"),
    document.querySelector("nav [aria-selected='true'] [title]"),
  ];

  for (const node of candidates) {
    const text = (
      node?.getAttribute?.("title") ||
      node?.textContent ||
      ""
    ).trim();
    if (text) return text;
  }

  return null;
}

function detectChatIdCandidate() {
  if (latestPageChat?.chatId) {
    return latestPageChat.chatId;
  }

  const nodes = [
    queryConversationPane("header"),
    document.querySelector("[aria-selected='true']"),
    queryConversationPane("[data-testid='conversation-panel-body']"),
    getConversationPane(),
  ];

  for (const node of nodes) {
    const candidates = extractChatIdCandidates(node);
    if (candidates.length > 0) {
      return candidates[0];
    }
  }

  return null;
}

function extractChatIdCandidates(node, options = {}) {
  if (!(node instanceof Element)) return [];
  const includeAncestors = options.includeAncestors !== false;

  const snippets = [];
  const addSnippet = (value) => {
    if (typeof value === "string" && value.trim()) {
      snippets.push(value);
    }
  };

  if (
    node !== getConversationPane() &&
    node.outerHTML.length <= 20_000
  ) {
    addSnippet(node.outerHTML);
  }
  for (const attr of node.attributes) {
    addSnippet(attr.value);
  }

  if (includeAncestors) {
    let parent = node.parentElement;
    let depth = 0;
    while (parent && depth < 2) {
      if (parent.outerHTML.length <= 20_000) {
        addSnippet(parent.outerHTML);
      }
      parent = parent.parentElement;
      depth += 1;
    }
  }

  const matches = new Set();
  const patterns = [
    /\b\d{10,}@g\.us\b/g,
    /\b\d{8,}@s\.whatsapp\.net\b/g,
    /\bgroup:\d+\b/g,
    /\b120363\d{6,}\b/g,
  ];

  for (const snippet of snippets) {
    for (const pattern of patterns) {
      for (const match of snippet.matchAll(pattern)) {
        if (match[0]) {
          matches.add(match[0]);
        }
      }
    }
  }

  return [...matches].sort(compareChatIdCandidatePriority);
}

function compareChatIdCandidatePriority(a, b) {
  return scoreChatIdCandidate(b) - scoreChatIdCandidate(a);
}

function scoreChatIdCandidate(value) {
  if (value.includes("@g.us")) return 5;
  if (value.startsWith("group:")) return 4;
  if (/^120363\d+$/.test(value)) return 3;
  if (value.includes("@s.whatsapp.net")) return 2;
  return 1;
}

function detectTimelineContainer() {
  const candidates = [
    [
      "conversation-panel-body",
      queryConversationPane("[data-testid='conversation-panel-body']"),
    ],
    [
      "message-list",
      queryConversationPane("[aria-label='Message list']"),
    ],
    ["application", queryConversationPane("[role='application']")],
    ["conversation-pane", getConversationPane()],
  ];

  for (const [selector, node] of candidates) {
    if (node) return { selector, node };
  }

  return { selector: null, node: null };
}

function detectTimelineInsertionPoint() {
  const candidates = [
    [
      "conversation-panel-body>div",
      queryConversationPane("[data-testid='conversation-panel-body'] > div"),
    ],
    [
      "conversation-panel-body",
      queryConversationPane("[data-testid='conversation-panel-body']"),
    ],
    [
      "message-list",
      queryConversationPane("[aria-label='Message list']"),
    ],
    ["conversation-pane", getConversationPane()],
  ];

  for (const [selector, node] of candidates) {
    if (node) return { selector, node };
  }

  return { selector: null, node: null };
}

function detectMessageAnchors() {
  const selectors = [
    "div#main [data-testid='msg-container']",
    "main [data-testid='msg-container']",
    "[data-testid='msg-container']",
    "div#main div[data-id]",
    "main div[data-id]",
    "div[data-id]",
    "div#main [data-testid^='msg-']",
    "main [data-testid^='msg-']",
    "[data-testid^='msg-']",
  ];

  for (const selector of selectors) {
    const nodes = Array.from(document.querySelectorAll(selector)).filter(
      isVisibleElement,
    );
    if (nodes.length > 1) {
      return { selector, nodes };
    }
  }

  return { selector: null, nodes: [] };
}

function renderTimelineProbe() {
  const existing = document.getElementById(INLINE_PROBE_ID);
  const { selector, nodes } = detectMessageAnchors();
  existing?.remove();
  latestTimelineDebug = {
    timeline: null,
    insertionPoint: null,
    anchorSelector: selector,
    anchorCount: nodes.length,
    mode: "cli-preview-only",
  };
}

async function refreshChatListOverlay() {
  if (pollingStopped || chatListRefreshInFlight) return;

  const rows = detectVisibleChatRows();
  if (rows.length === 0) {
    latestChatListItems = [];
    latestChatListSessions = [];
    latestChatListAgents = [];
    closeChatSessionEditor();
    clearChatListBadges();
    return;
  }

  chatListRefreshInFlight = true;
  try {
    const response = await chrome.runtime.sendMessage({
      type: "ravi:chat-list-resolve",
      payload: {
        entries: rows.map((row) => ({
          id: row.id,
          chatId: row.chatIdCandidate,
          title: row.title,
          preview: extractChatRowPreview(
            row.row,
            row.title,
            extractChatRowTimeLabel(row.row),
          ),
          timeLabel: extractChatRowTimeLabel(row.row),
        })),
      },
    });

    latestChatListItems = Array.isArray(response?.items) ? response.items : [];
    latestChatListSessions = Array.isArray(response?.sessions)
      ? response.sessions
      : latestChatListSessions;
    latestChatListAgents = Array.isArray(response?.agents)
      ? response.agents
      : latestChatListAgents;
    renderChatListBadges(rows, latestChatListItems);
  } catch (error) {
    handleRuntimeError(error);
  } finally {
    chatListRefreshInFlight = false;
  }
}

function renderChatListBadges(rows, items) {
  const visibleIds = new Set(rows.map((row) => row.id));
  const byId = new Map(items.map((item) => [item.id, item]));

  document.querySelectorAll(`[${CHAT_ROW_BADGE_ATTR}]`).forEach((node) => {
    const rowId = node.getAttribute("data-ravi-chat-row-id");
    if (!rowId || !visibleIds.has(rowId)) {
      node.remove();
    }
  });

  for (const row of rows) {
    const item = byId.get(row.id);
    const existing = row.titleContainer.querySelector(
      `[${CHAT_ROW_BADGE_ATTR}]`,
    );
    if (!item?.resolved || !item.session) {
      existing?.remove();
      continue;
    }

    const chip = existing || createChatListBadge();
    chip.__raviChatSessionEditorContext = { row, item };
    chip.setAttribute("data-ravi-chat-row-id", row.id);
    chip.className = `ravi-wa-chat-chip ravi-wa-chat-chip--${chipActivityClass(item.session.live?.activity)}`;
    chip.setAttribute("aria-expanded", chatSessionEditor?.rowId === row.id ? "true" : "false");
    chip.textContent = formatChatListBadge(item.session);
    chip.title = `${item.session.sessionName} · ${item.session.live?.summary || item.session.live?.activity || "idle"}`;
    row.titleContainer.appendChild(chip);
  }
  renderChatSessionEditor();
}

function createChatListBadge() {
  const chip = document.createElement("button");
  chip.type = "button";
  chip.setAttribute(CHAT_ROW_BADGE_ATTR, "true");
  chip.setAttribute("aria-haspopup", "dialog");
  ["pointerdown", "mousedown", "mouseup"].forEach((eventName) => {
    chip.addEventListener(eventName, stopChatListBadgeEvent);
  });
  chip.addEventListener("click", (event) => {
    stopChatListBadgeEvent(event);
    const context = chip.__raviChatSessionEditorContext;
    if (!context?.row || !context?.item) return;
    openChatSessionEditor(chip, context.row, context.item);
  });
  chip.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    stopChatListBadgeEvent(event);
    const context = chip.__raviChatSessionEditorContext;
    if (!context?.row || !context?.item) return;
    openChatSessionEditor(chip, context.row, context.item);
  });
  return chip;
}

function clearChatListBadges() {
  closeChatSessionEditor();
  document
    .querySelectorAll(`[${CHAT_ROW_BADGE_ATTR}]`)
    .forEach((node) => node.remove());
}

function stopChatListBadgeEvent(event) {
  event.preventDefault();
  event.stopPropagation();
}

function openChatSessionEditor(anchor, row, item) {
  const currentSession = normalizeChatSessionOption(item?.session);
  chatSessionEditor = {
    rowId: row.id,
    title: row.title || item?.query?.title || null,
    chatId: row.chatIdCandidate || item?.query?.chatId || null,
    item,
  };
  chatSessionEditorFilter = "";
  chatSessionEditorSelectedAgentId = currentSession?.agentId || null;
  chatSessionEditorDraftSessionName = null;
  chatSessionEditorNotice = null;
  renderChatListBadges(detectVisibleChatRows(), latestChatListItems);
  renderChatSessionEditor();
  requestAnimationFrame(() => {
    const input = document.querySelector(`#${CHAT_SESSION_EDITOR_ID} input`);
    if (input instanceof HTMLInputElement) {
      input.focus();
      input.select();
    } else if (anchor instanceof HTMLElement) {
      anchor.focus();
    }
  });
}

function closeChatSessionEditor() {
  chatSessionEditor = null;
  chatSessionEditorFilter = "";
  chatSessionEditorSelectedAgentId = null;
  chatSessionEditorDraftSessionName = null;
  chatSessionEditorNotice = null;
  chatSessionEditorInFlight = false;
  document.getElementById(CHAT_SESSION_EDITOR_ID)?.remove();
  document.querySelectorAll(`[${CHAT_ROW_BADGE_ATTR}]`).forEach((node) => {
    node.setAttribute("aria-expanded", "false");
  });
}

function handleChatSessionEditorOutsidePointerDown(event) {
  if (!chatSessionEditor) return;
  const element = resolveEventElement(event.target);
  if (!(element instanceof Element)) return;
  if (element.closest(`#${CHAT_SESSION_EDITOR_ID}, [${CHAT_ROW_BADGE_ATTR}]`)) return;
  closeChatSessionEditor();
}

function handleChatSessionEditorKeydown(event) {
  if (!chatSessionEditor || event.key !== "Escape") return;
  closeChatSessionEditor();
}

function ensureChatSessionEditorContainer() {
  let container = document.getElementById(CHAT_SESSION_EDITOR_ID);
  if (container) return container;
  container = document.createElement("div");
  container.id = CHAT_SESSION_EDITOR_ID;
  container.setAttribute("role", "dialog");
  container.setAttribute("aria-label", "Editar sessão do chat");
  ["pointerdown", "mousedown", "mouseup", "click", "keydown"].forEach((eventName) => {
    container.addEventListener(eventName, (event) => event.stopPropagation());
  });
  document.body.appendChild(container);
  return container;
}

function renderChatSessionEditor() {
  if (!chatSessionEditor) return;
  const anchor = findChatSessionEditorAnchor(chatSessionEditor.rowId);
  if (!(anchor instanceof HTMLElement)) {
    closeChatSessionEditor();
    return;
  }

  const container = ensureChatSessionEditorContainer();
  const focusState = captureChatSessionEditorFocus(container);
  const item =
    latestChatListItems.find((entry) => entry?.id === chatSessionEditor.rowId) ||
    chatSessionEditor.item ||
    null;
  chatSessionEditor.item = item;
  const currentSession = normalizeChatSessionOption(item?.session);
  const options = getChatSessionEditorSessionOptions(item, currentSession);
  const agents = getChatSessionEditorAgentOptions(options, currentSession);
  const agentIds = new Set(agents.map((agent) => agent.id));
  if (chatSessionEditorSelectedAgentId && !agentIds.has(chatSessionEditorSelectedAgentId)) {
    chatSessionEditorSelectedAgentId = currentSession?.agentId || agents[0]?.id || null;
  }
  const selectedAgent =
    agents.find((agent) => agent.id === chatSessionEditorSelectedAgentId) ||
    (chatSessionEditorSelectedAgentId
      ? { id: chatSessionEditorSelectedAgentId, name: chatSessionEditorSelectedAgentId }
      : null);
  const filteredAgents = filterChatSessionEditorAgentOptions(agents, chatSessionEditorFilter).slice(0, 7);
  const filteredOptions = filterChatSessionEditorOptions(options, chatSessionEditorFilter, currentSession);
  const visibleSessions = (selectedAgent
    ? filteredOptions.filter((session) => session.agentId === selectedAgent.id)
    : filteredOptions
  ).slice(0, selectedAgent ? 5 : 6);
  const query = getChatSessionEditorQuery(item);
  const manualBinding = Boolean(item?.session?.boundChatId || item?.session?.boundTitle);
  const currentActivity = chipActivityClass(currentSession?.live?.activity);
  const currentLabel = currentSession
    ? `${currentSession.sessionName} · ${chipActivityLabel(currentSession.live?.activity)}`
    : "sem sessão";
  const currentRuntimeLabel = currentSession
    ? formatSessionRuntimeLabel(resolveSessionProviderProfile(currentSession))
    : null;
  const defaultDraftSessionName = selectedAgent
    ? buildChatSessionEditorDraftSessionName(query, selectedAgent.id)
    : "";
  if (selectedAgent && chatSessionEditorDraftSessionName === null) {
    chatSessionEditorDraftSessionName = defaultDraftSessionName;
  }
  const draftSessionName = selectedAgent
    ? (chatSessionEditorDraftSessionName ?? defaultDraftSessionName)
    : "";
  const notice = chatSessionEditorNotice
    ? `<div class="ravi-wa-chat-session-editor__notice ravi-wa-chat-session-editor__notice--${escapeAttribute(chatSessionEditorNotice.kind)}">${escapeHtml(chatSessionEditorNotice.text)}</div>`
    : "";

  positionChatSessionEditor(container, anchor);
  container.className = "ravi-wa-chat-session-editor";
  container.innerHTML = `
    <div class="ravi-wa-chat-session-editor__head">
      <div>
        <span>${escapeHtml(shorten(query.title || query.chatId || "chat", 34))}</span>
        <strong>${escapeHtml(currentLabel)}</strong>
      </div>
      <button type="button" data-ravi-chat-session-editor-close title="Fechar">x</button>
    </div>
    <div class="ravi-wa-chat-session-editor__current">
      <span class="ravi-wa-chat-session-editor__dot ravi-wa-chat-session-editor__dot--${currentActivity}"></span>
      <span>${escapeHtml([currentSession?.agentId ? `agent ${currentSession.agentId}` : "agent -", currentRuntimeLabel].filter(Boolean).join(" · "))}</span>
      <em>${escapeHtml(manualBinding ? "manual" : "auto")}</em>
    </div>
    <label class="ravi-wa-chat-session-editor__search">
      <input type="text" placeholder="filtrar sessão ou agent" value="${escapeAttribute(chatSessionEditorFilter)}" data-ravi-chat-session-editor-input="search" />
    </label>
    <div class="ravi-wa-chat-session-editor__agents" aria-label="Agentes">
      ${
        filteredAgents.length
          ? filteredAgents.map((agent) => renderChatSessionEditorAgentOption(agent, selectedAgent, currentSession)).join("")
          : `<p class="ravi-wa-chat-session-editor__empty">nenhum agent</p>`
      }
    </div>
    ${
      selectedAgent
        ? renderChatSessionEditorCreateControl(selectedAgent, draftSessionName)
        : ""
    }
    <div class="ravi-wa-chat-session-editor__list">
      ${
        visibleSessions.length
          ? visibleSessions.map((session) => renderChatSessionEditorSessionOption(session, currentSession)).join("")
          : `<p class="ravi-wa-chat-session-editor__empty">${escapeHtml(selectedAgent ? "sem sessões desse agent" : "nenhuma sessão")}</p>`
      }
    </div>
    <div class="ravi-wa-chat-session-editor__foot">
      <button type="button" data-ravi-chat-session-editor-unbind${manualBinding && !chatSessionEditorInFlight ? "" : " disabled"}>limpar</button>
      <span>${escapeHtml(`${agents.length} agents · ${options.length} sessões`)}</span>
    </div>
    ${notice}
  `;

  container
    .querySelector("[data-ravi-chat-session-editor-close]")
    ?.addEventListener("click", closeChatSessionEditor);
  const input = container.querySelector(".ravi-wa-chat-session-editor__search input");
  input?.addEventListener("input", (event) => {
    chatSessionEditorFilter = event.target.value || "";
    renderChatSessionEditor();
  });
  container.querySelectorAll("[data-ravi-chat-session-editor-agent]").forEach((button) => {
    button.addEventListener("click", () => {
      const agentId = button.getAttribute("data-ravi-chat-session-editor-agent");
      if (!agentId || chatSessionEditorInFlight) return;
      chatSessionEditorSelectedAgentId =
        chatSessionEditorSelectedAgentId === agentId ? null : agentId;
      chatSessionEditorDraftSessionName = null;
      renderChatSessionEditor();
    });
  });
  const draftInput = container.querySelector("[data-ravi-chat-session-editor-input='draft']");
  draftInput?.addEventListener("input", (event) => {
    chatSessionEditorDraftSessionName = event.target.value || "";
    const createButton = container.querySelector("[data-ravi-chat-session-editor-create]");
    if (createButton instanceof HTMLButtonElement) {
      createButton.disabled =
        chatSessionEditorInFlight ||
        !normalizeTaskSessionName(chatSessionEditorDraftSessionName);
    }
  });
  container.querySelectorAll("[data-ravi-chat-session-editor-create]").forEach((button) => {
    button.addEventListener("click", async () => {
      const agentId = button.getAttribute("data-ravi-chat-session-editor-create");
      if (!agentId) return;
      await createChatSessionEditorSession(agentId);
    });
  });
  container.querySelectorAll("[data-ravi-chat-session-editor-choice]").forEach((button) => {
    button.addEventListener("click", async () => {
      const sessionKey = button.getAttribute("data-ravi-chat-session-editor-choice");
      if (!sessionKey) return;
      await bindChatSessionEditorChoice(sessionKey);
    });
  });
  container
    .querySelector("[data-ravi-chat-session-editor-unbind]")
    ?.addEventListener("click", unbindChatSessionEditorChoice);
  restoreChatSessionEditorFocus(container, focusState);
}

function captureChatSessionEditorFocus(container) {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !container.contains(active)) return null;
  if (active instanceof HTMLInputElement) {
    const inputId = active.getAttribute("data-ravi-chat-session-editor-input");
    return {
      kind: "input",
      selector: inputId
        ? `[data-ravi-chat-session-editor-input="${escapeCssIdentifier(inputId)}"]`
        : ".ravi-wa-chat-session-editor__search input",
      selectionStart: active.selectionStart,
      selectionEnd: active.selectionEnd,
    };
  }
  const selector = [
    "data-ravi-chat-session-editor-agent",
    "data-ravi-chat-session-editor-create",
    "data-ravi-chat-session-editor-choice",
  ]
    .map((attr) => {
      const value = active.getAttribute(attr);
      return value ? `[${attr}="${escapeCssIdentifier(value)}"]` : null;
    })
    .find(Boolean);
  return selector ? { kind: "button", selector } : null;
}

function restoreChatSessionEditorFocus(container, focusState) {
  if (!focusState) return;
  requestAnimationFrame(() => {
    if (!chatSessionEditor || !document.body.contains(container)) return;
    if (focusState.kind === "input") {
      const input = container.querySelector(focusState.selector);
      if (!(input instanceof HTMLInputElement)) return;
      input.focus({ preventScroll: true });
      const start = focusState.selectionStart ?? input.value.length;
      const end = focusState.selectionEnd ?? start;
      input.setSelectionRange(start, end);
      return;
    }
    if (focusState.kind === "button") {
      const button = container.querySelector(focusState.selector);
      if (button instanceof HTMLElement) button.focus({ preventScroll: true });
    }
  });
}

function findChatSessionEditorAnchor(rowId) {
  if (!rowId) return null;
  return Array.from(document.querySelectorAll(`[${CHAT_ROW_BADGE_ATTR}]`)).find(
    (node) => node.getAttribute("data-ravi-chat-row-id") === rowId,
  );
}

function positionChatSessionEditor(container, anchor) {
  const rect = anchor.getBoundingClientRect();
  const width = 278;
  const height = 320;
  const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8));
  const below = rect.bottom + 8;
  const top = below + height <= window.innerHeight ? below : Math.max(8, rect.top - height - 8);
  container.style.left = `${Math.round(left)}px`;
  container.style.top = `${Math.round(top)}px`;
}

function escapeCssIdentifier(value) {
  if (globalThis.CSS?.escape) return CSS.escape(value);
  return String(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function renderChatSessionEditorAgentOption(agent, selectedAgent, currentSession) {
  const selected = selectedAgent?.id === agent.id;
  const current = currentSession?.agentId === agent.id;
  const label = agent.name || agent.displayName || agent.id;
  const profile = resolveSessionProviderProfile(null, agent);
  const runtimeLabel = formatSessionRuntimeLabel(profile);
  const detail = [
    current ? "atual" : null,
    runtimeLabel,
    agent.description || null,
  ]
    .filter(Boolean)
    .join(" · ");
  return `
    <button
      type="button"
      class="ravi-wa-chat-session-editor__agent${selected ? " ravi-wa-chat-session-editor__agent--selected" : ""}"
      data-ravi-chat-session-editor-agent="${escapeAttribute(agent.id)}"
      ${chatSessionEditorInFlight ? " disabled" : ""}
      title="${escapeAttribute(agent.id)}"
    >
      <span class="ravi-wa-chat-session-editor__agent-main">
        ${renderProviderAvatar("ravi-wa-chat-session-editor__agent-avatar", profile)}
        <span class="ravi-wa-chat-session-editor__agent-copy">
          <strong>${escapeHtml(shorten(label, 18))}</strong>
          ${detail ? `<small>${escapeHtml(shorten(detail, 22))}</small>` : ""}
        </span>
      </span>
    </button>
  `;
}

function renderChatSessionEditorCreateControl(agent, draftSessionName) {
  const normalizedDraft = normalizeTaskSessionName(draftSessionName);
  return `
    <div class="ravi-wa-chat-session-editor__create">
      <span class="ravi-wa-chat-session-editor__avatar">+</span>
      <input
        type="text"
        value="${escapeAttribute(draftSessionName)}"
        placeholder="nome da sessão"
        spellcheck="false"
        aria-label="Nome da nova sessão"
        data-ravi-chat-session-editor-input="draft"
      />
      <button
        type="button"
        data-ravi-chat-session-editor-create="${escapeAttribute(agent.id)}"
        ${chatSessionEditorInFlight || !normalizedDraft ? " disabled" : ""}
        title="${escapeAttribute(`criar sessão para ${agent.id}`)}"
      >criar</button>
    </div>
  `;
}

function renderChatSessionEditorSessionOption(session, currentSession) {
  const selected = isSameChatSessionOption(session, currentSession);
  const activityClass = chipActivityClass(session.live?.activity);
  const activityLabel = chipActivityLabel(session.live?.activity);
  const elapsed = formatSessionElapsedCompact(session);
  const agent = getChatSessionAgentById(session.agentId);
  const profile = resolveSessionProviderProfile(session, agent);
  const runtimeLabel = formatSessionRuntimeLabel(profile);
  const detail = [
    runtimeLabel,
    session.agentId ? `agent ${session.agentId}` : null,
    session.displayName || session.chatId || session.channel || null,
  ]
    .filter(Boolean)
    .join(" · ");
  return `
    <button
      type="button"
      class="ravi-wa-chat-session-editor__option${selected ? " ravi-wa-chat-session-editor__option--selected" : ""}"
      data-ravi-chat-session-editor-choice="${escapeAttribute(session.sessionKey)}"
      ${selected || chatSessionEditorInFlight ? " disabled" : ""}
      title="${escapeAttribute([session.sessionName, profile.title].filter(Boolean).join(" · "))}"
    >
      ${renderProviderAvatar("ravi-wa-chat-session-editor__avatar", profile)}
      <span class="ravi-wa-chat-session-editor__body">
        <strong>${escapeHtml(shorten(session.sessionName, 26))}</strong>
        <small>${escapeHtml(shorten(detail || "sem detalhe", 36))}</small>
      </span>
      <span class="ravi-wa-chat-session-editor__state ravi-wa-chat-session-editor__state--${activityClass}">
        ${escapeHtml(elapsed ? `${activityLabel} ${elapsed}` : activityLabel)}
      </span>
    </button>
  `;
}

function getChatSessionEditorQuery(item) {
  const session = item?.session || null;
  const chatId = item?.query?.chatId || chatSessionEditor?.chatId || null;
  const title = item?.query?.title || chatSessionEditor?.title || null;
  const snapshotSession = latestSnapshot?.session || null;
  const snapshotChatId = snapshotSession?.boundChatId || snapshotSession?.chatId || null;
  const snapshotTitle = snapshotSession?.boundTitle || latestSnapshot?.query?.title || null;
  const snapshotMatches =
    Boolean(snapshotSession) &&
    ((chatId && snapshotChatId === chatId) || (!chatId && title && snapshotTitle === title));
  return {
    chatId,
    title,
    accountId:
      session?.accountId ||
      session?.lastAccountId ||
      session?.instance ||
      (snapshotMatches ? snapshotSession.accountId : null) ||
      null,
  };
}

function buildChatSessionEditorDraftSessionName(query, agentId) {
  const agentStem = slugifyOmniToken(agentId || "agent") || "agent";
  const chatStem = slugifyOmniToken(query?.title || query?.chatId || "chat") || "chat";
  return `${agentStem}-${chatStem}`.slice(0, 48);
}

function getChatSessionEditorSessionOptions(item, currentSession) {
  const byKey = new Map();
  const add = (session) => {
    const normalized = normalizeChatSessionOption(session);
    if (!normalized) return;
    const key = normalized.sessionKey || normalized.sessionName;
    if (!key || byKey.has(key)) return;
    byKey.set(key, normalized);
  };

  add(currentSession);
  add(item?.session);
  add(latestSnapshot?.session);
  (latestSnapshot?.activeSessions || []).forEach(add);
  (latestSnapshot?.recentSessions || []).forEach(add);
  (latestChatListSessions || []).forEach(add);
  (latestOmniPanel?.sessions || []).forEach(add);

  const currentKey = currentSession?.sessionKey || currentSession?.sessionName || null;
  return [...byKey.values()].sort((left, right) => compareChatSessionEditorOptions(left, right, currentKey));
}

function getChatSessionEditorAgentOptions(sessionOptions, currentSession) {
  const byId = new Map();
  const add = (agent) => {
    const normalized = normalizeChatSessionAgentOption(agent);
    if (!normalized) return;
    if (byId.has(normalized.id)) {
      const existing = byId.get(normalized.id);
      byId.set(normalized.id, {
        ...normalized,
        ...existing,
        provider: existing.provider || normalized.provider,
        effectiveProvider: existing.effectiveProvider || normalized.effectiveProvider,
        model: existing.model || normalized.model,
        description: existing.description || normalized.description,
      });
      return;
    }
    byId.set(normalized.id, normalized);
  };

  (latestChatListAgents || []).forEach(add);
  (latestOmniPanel?.agents || []).forEach(add);
  if (currentSession?.agentId) {
    add({
      id: currentSession.agentId,
      name: currentSession.agentId,
      provider: currentSession.agentProvider || currentSession.provider || currentSession.runtimeProvider,
      effectiveProvider: currentSession.agentEffectiveProvider || currentSession.effectiveProvider,
      model: currentSession.agentModel || currentSession.model || currentSession.modelOverride,
    });
  }
  (sessionOptions || []).forEach((session) => {
    if (session?.agentId) {
      add({
        id: session.agentId,
        name: session.agentId,
        provider: session.agentProvider || session.provider || session.runtimeProvider,
        effectiveProvider: session.agentEffectiveProvider || session.effectiveProvider,
        model: session.agentModel || session.model || session.modelOverride,
      });
    }
  });

  const currentAgentId = currentSession?.agentId || null;
  return [...byId.values()].sort((left, right) => {
    if (currentAgentId && left.id === currentAgentId && right.id !== currentAgentId) return -1;
    if (currentAgentId && right.id === currentAgentId && left.id !== currentAgentId) return 1;
    return left.id.localeCompare(right.id);
  });
}

function normalizeChatSessionAgentOption(agent) {
  if (!agent || typeof agent !== "object") return null;
  const id = normalizeTaskAgentId(agent.id || agent.agentId || agent.name);
  if (!id) return null;
  return {
    ...agent,
    id,
    name: normalizeTaskAgentId(agent.name || agent.displayName || id) || id,
    displayName: normalizeTaskAgentId(agent.displayName || agent.name || id) || id,
    description: normalizeTaskSessionName(agent.description || agent.summary),
    provider: normalizeTaskAgentId(agent.provider),
    effectiveProvider: normalizeTaskAgentId(agent.effectiveProvider || agent.provider),
    model: normalizeTaskSessionName(agent.model),
  };
}

function getChatSessionAgentById(agentId) {
  const id = normalizeTaskAgentId(agentId);
  if (!id) return null;
  const sources = [latestChatListAgents, latestOmniPanel?.agents];
  for (const source of sources) {
    const match = (Array.isArray(source) ? source : []).find((agent) => {
      const candidate = normalizeTaskAgentId(agent?.id || agent?.agentId || agent?.name);
      return candidate === id;
    });
    const normalized = normalizeChatSessionAgentOption(match);
    if (normalized) return normalized;
  }
  return null;
}

function resolveSessionProviderProfile(session, agent = null) {
  const provider = normalizeRuntimeProviderKey(
    session?.runtimeProvider ||
      session?.effectiveProvider ||
      session?.provider ||
      session?.agentProvider ||
      session?.agentEffectiveProvider ||
      agent?.effectiveProvider ||
      agent?.provider ||
      inferProviderFromModel(session?.model || session?.modelOverride || session?.agentModel || agent?.model),
  ) || "claude";
  const model = normalizeTaskSessionName(
    session?.model || session?.modelOverride || session?.agentModel || agent?.model,
  );
  const cssKey = normalizeProviderCssKey(provider);
  const providerLabel = formatRuntimeProviderLabel(provider);
  const modelLabel = resolveRuntimeModelDisplayLabel(provider, model);
  const avatarLabel = buildProviderAvatarLabel(provider, model);
  const title = [providerLabel, modelLabel].filter(Boolean).join(" · ") || "Provider desconhecido";
  return {
    key: provider,
    cssKey,
    providerLabel,
    model,
    modelLabel,
    avatarLabel,
    title,
  };
}

function normalizeRuntimeProviderKey(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized.includes("codex")) return "codex";
  if (normalized.includes("claude") || normalized.includes("anthropic")) return "claude";
  if (normalized.includes("openai") || normalized === "gpt") return "openai";
  if (normalized.includes("gemini") || normalized.includes("google")) return "gemini";
  if (normalized === "pi" || normalized.includes("inflection")) return "pi";
  return normalized.replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || null;
}

function normalizeProviderCssKey(provider) {
  const normalized = normalizeRuntimeProviderKey(provider);
  if (["codex", "claude", "openai", "gemini", "pi"].includes(normalized)) return normalized;
  return "unknown";
}

function inferProviderFromModel(model) {
  if (typeof model !== "string") return null;
  const normalized = model.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized.includes("claude") || normalized.includes("sonnet") || normalized.includes("opus") || normalized.includes("haiku")) {
    return "claude";
  }
  if (normalized.includes("gpt") || /^o\d/.test(normalized)) return "openai";
  if (normalized.includes("gemini")) return "gemini";
  return null;
}

function formatRuntimeProviderLabel(provider) {
  switch (normalizeRuntimeProviderKey(provider)) {
    case "codex":
      return "Codex";
    case "claude":
      return "Claude";
    case "openai":
      return "GPT";
    case "gemini":
      return "Gemini";
    case "pi":
      return "Pi";
    default:
      return provider ? titleCaseProvider(provider) : null;
  }
}

function titleCaseProvider(value) {
  return String(value)
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function resolveRuntimeModelDisplayLabel(provider, model) {
  const normalized = normalizeTaskSessionName(model);
  if (!normalized) return "default";

  const providerKey = normalizeRuntimeProviderKey(provider);
  const lower = normalized.toLowerCase();
  if (
    providerKey === "codex" &&
    (lower.startsWith("claude") || RUNTIME_CLAUDE_ALIAS_MODELS.has(lower) || lower === "gpt-5")
  ) {
    return "default";
  }

  return formatRuntimeModelLabel(normalized);
}

function formatRuntimeModelLabel(model) {
  const normalized = normalizeTaskSessionName(model);
  if (!normalized) return null;
  const compact = normalized.replace(/_/g, "-");
  const lower = compact.toLowerCase();
  if (lower.startsWith("gpt-")) {
    return compact.replace(/^gpt/i, "GPT").replace(/-mini$/i, " mini");
  }
  if (/^o\d/i.test(compact)) return compact.toUpperCase();
  if (lower.startsWith("claude-")) {
    return titleCaseProvider(compact.replace(/^claude-/i, "")).replace(/ 4 5$/, " 4.5").replace(/ 4 6$/, " 4.6");
  }
  if (RUNTIME_CLAUDE_ALIAS_MODELS.has(lower)) return titleCaseProvider(compact);
  if (lower.startsWith("gemini-")) return titleCaseProvider(compact);
  return compact;
}

function buildProviderAvatarLabel(provider, model) {
  switch (normalizeRuntimeProviderKey(provider)) {
    case "codex":
      return "Cx";
    case "claude":
      return "Cl";
    case "openai":
      return buildOpenAiModelAvatarLabel(model) || "GPT";
    case "gemini":
      return "Ge";
    case "pi":
      return "Pi";
    default: {
      const label = formatRuntimeProviderLabel(provider);
      return label ? label.replace(/[^a-z0-9]/gi, "").slice(0, 3).toUpperCase() || "AI" : "AI";
    }
  }
}

function buildOpenAiModelAvatarLabel(model) {
  if (typeof model !== "string") return null;
  const normalized = model.trim().toLowerCase();
  const gpt = normalized.match(/\bgpt[-_ ]?(\d+(?:\.\d+)?)/);
  if (gpt?.[1]) return gpt[1];
  const oModel = normalized.match(/\b(o\d(?:[-_ ]?mini)?)\b/);
  if (oModel?.[1]) return oModel[1].replace(/[-_ ]+/g, "").toUpperCase();
  return null;
}

function formatSessionRuntimeLabel(profile) {
  if (!profile) return null;
  return [profile.providerLabel, profile.modelLabel].filter(Boolean).join(" · ") || null;
}

function buildProviderAvatarClassName(baseClass, profile) {
  const resolved = profile || resolveSessionProviderProfile(null, null);
  return `${baseClass} ravi-wa-provider-avatar ravi-wa-provider-avatar--${resolved.cssKey}`;
}

function renderProviderAvatar(baseClass, profile) {
  const resolved = profile || resolveSessionProviderProfile(null, null);
  return `<span class="${escapeAttribute(buildProviderAvatarClassName(baseClass, resolved))}" title="${escapeAttribute(resolved.title)}" aria-label="${escapeAttribute(resolved.title)}">${escapeHtml(resolved.avatarLabel)}</span>`;
}

function filterChatSessionEditorAgentOptions(agents, filter) {
  const token = normalizeLookupToken(filter);
  if (!token) return agents;
  return agents.filter((agent) => {
    const haystack = [
      agent.id,
      agent.name,
      agent.displayName,
      agent.description,
      agent.provider,
      agent.effectiveProvider,
      agent.model,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return haystack.includes(token);
  });
}

function filterChatSessionEditorOptions(options, filter, currentSession) {
  const token = normalizeLookupToken(filter);
  if (!token) return options;
  const currentKey = currentSession?.sessionKey || currentSession?.sessionName || null;
  return options
    .filter((session) => {
      const haystack = [
        session.sessionName,
        session.sessionKey,
        session.agentId,
        session.provider,
        session.effectiveProvider,
        session.runtimeProvider,
        session.model,
        session.modelOverride,
        session.agentProvider,
        session.agentModel,
        session.displayName,
        session.chatId,
        session.channel,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return haystack.includes(token);
    })
    .sort((left, right) => compareChatSessionEditorOptions(left, right, currentKey));
}

function compareChatSessionEditorOptions(left, right, currentKey) {
  const leftKey = left.sessionKey || left.sessionName;
  const rightKey = right.sessionKey || right.sessionName;
  if (currentKey && leftKey === currentKey && rightKey !== currentKey) return -1;
  if (currentKey && rightKey === currentKey && leftKey !== currentKey) return 1;
  const leftBusy = isBusyChatSessionActivity(left.live?.activity);
  const rightBusy = isBusyChatSessionActivity(right.live?.activity);
  if (leftBusy !== rightBusy) return leftBusy ? -1 : 1;
  const leftUpdated = Number(left.live?.updatedAt || left.updatedAt || 0);
  const rightUpdated = Number(right.live?.updatedAt || right.updatedAt || 0);
  if (leftUpdated !== rightUpdated) return rightUpdated - leftUpdated;
  return left.sessionName.localeCompare(right.sessionName);
}

function normalizeChatSessionOption(session) {
  if (!session || typeof session !== "object") return null;
  const sessionKey = normalizeTaskSessionName(
    session.sessionKey || session.key || session.id || session.sessionName || session.name,
  );
  const sessionName = normalizeTaskSessionName(
    session.sessionName || session.name || session.label || sessionKey,
  );
  if (!sessionName && !sessionKey) return null;
  const agentId = normalizeTaskAgentId(session.agentId || session.agent) || null;
  const live = normalizeChatSessionLive(session);
  return {
    ...session,
    sessionKey: sessionKey || sessionName,
    sessionName: sessionName || sessionKey,
    agentId,
    displayName: normalizeTaskSessionName(session.displayName || session.subject),
    chatId: normalizeTaskSessionName(session.chatId || session.lastTo || session.boundChatId),
    channel: normalizeTaskSessionName(session.channel || session.lastChannel),
    accountId: normalizeTaskSessionName(session.accountId || session.lastAccountId || session.instance),
    runtimeProvider: normalizeTaskAgentId(session.runtimeProvider),
    effectiveProvider: normalizeTaskAgentId(session.effectiveProvider || session.provider || session.runtimeProvider || session.agentProvider),
    provider: normalizeTaskAgentId(session.provider || session.runtimeProvider || session.effectiveProvider || session.agentProvider),
    model: normalizeTaskSessionName(session.model || session.modelOverride || session.agentModel),
    agentProvider: normalizeTaskAgentId(session.agentProvider),
    agentEffectiveProvider: normalizeTaskAgentId(session.agentEffectiveProvider || session.agentProvider),
    agentModel: normalizeTaskSessionName(session.agentModel),
    modelOverride: normalizeTaskSessionName(session.modelOverride),
    updatedAt: Number(session.updatedAt || live?.updatedAt || 0),
    live,
  };
}

function normalizeChatSessionLive(session) {
  const live = session?.live && typeof session.live === "object" ? session.live : null;
  return {
    ...(live || {}),
    activity: live?.activity || session?.activity || "idle",
    summary: live?.summary || session?.summary || null,
    updatedAt: Number(live?.updatedAt || session?.updatedAt || Date.now()),
    busySince: live?.busySince || session?.busySince || undefined,
  };
}

function isSameChatSessionOption(left, right) {
  if (!left || !right) return false;
  const leftKeys = new Set([left.sessionKey, left.sessionName].filter(Boolean));
  return [right.sessionKey, right.sessionName].filter(Boolean).some((key) => leftKeys.has(key));
}

function isBusyChatSessionActivity(activity) {
  return Boolean(activity && activity !== "idle" && activity !== "unknown");
}

async function createChatSessionEditorSession(agentId) {
  if (chatSessionEditorInFlight || !chatSessionEditor) return;
  const normalizedAgentId = normalizeTaskAgentId(agentId);
  const item =
    latestChatListItems.find((entry) => entry?.id === chatSessionEditor.rowId) ||
    chatSessionEditor.item ||
    null;
  const query = getChatSessionEditorQuery(item);
  if (!normalizedAgentId || !query.chatId || !query.accountId) {
    chatSessionEditorNotice = { kind: "error", text: "agent, chatId e instância obrigatórios" };
    renderChatSessionEditor();
    return;
  }
  const sessionName = normalizeTaskSessionName(chatSessionEditorDraftSessionName);
  if (!sessionName) {
    chatSessionEditorNotice = { kind: "error", text: "nome da sessão obrigatório" };
    renderChatSessionEditor();
    return;
  }
  chatSessionEditorInFlight = true;
  chatSessionEditorNotice = { kind: "info", text: "criando..." };
  renderChatSessionEditor();
  try {
    const response = await chrome.runtime.sendMessage({
      type: "ravi:v3-command",
      payload: {
        name: "chat.createSession",
        args: {
          agentId: normalizedAgentId,
          session: sessionName,
          chatId: query.chatId,
          title: query.title,
          chatName: query.title,
          instance: query.accountId,
          channel: "whatsapp",
        },
      },
    });
    const result = response?.ack?.body?.result || response;
    if (response?.ok === false || result?.ok === false) {
      throw new Error(formatOmniRouteError(result || response, "falha ao criar"));
    }
    const session = normalizeChatSessionOption(
      result?.snapshot?.session || {
        sessionKey: sessionName,
        sessionName,
        agentId: normalizedAgentId,
        live: { activity: "idle", summary: "local binding", updatedAt: Date.now() },
      },
    );
    applyChatSessionEditorOptimisticSession(session, query);
    chatSessionEditorInFlight = false;
    closeChatSessionEditor();
    renderChatListBadges(detectVisibleChatRows(), latestChatListItems);
    await refreshChatListOverlay();
  } catch (error) {
    chatSessionEditorInFlight = false;
    chatSessionEditorNotice = { kind: "error", text: error?.message || String(error) };
    renderChatSessionEditor();
  }
}

async function bindChatSessionEditorChoice(sessionKey) {
  if (chatSessionEditorInFlight || !chatSessionEditor) return;
  const item =
    latestChatListItems.find((entry) => entry?.id === chatSessionEditor.rowId) ||
    chatSessionEditor.item ||
    null;
  const currentSession = normalizeChatSessionOption(item?.session);
  const session = getChatSessionEditorSessionOptions(item, currentSession).find(
    (entry) => entry.sessionKey === sessionKey || entry.sessionName === sessionKey,
  );
  if (!session) return;
  const query = getChatSessionEditorQuery(item);
  if (!session.agentId) {
    chatSessionEditorNotice = { kind: "error", text: "sessão sem agent" };
    renderChatSessionEditor();
    return;
  }
  if (!query.chatId || !(query.accountId || session.accountId || session.lastAccountId)) {
    chatSessionEditorNotice = { kind: "error", text: "chat sem id/instância" };
    renderChatSessionEditor();
    return;
  }

  chatSessionEditorInFlight = true;
  chatSessionEditorNotice = { kind: "info", text: "salvando..." };
  renderChatSessionEditor();
  try {
    const response = await chrome.runtime.sendMessage({
      type: "ravi:v3-command",
      payload: {
        name: "chat.bindSession",
        args: {
          session: session.sessionName,
          agentId: session.agentId,
          chatId: query.chatId,
          title: query.title,
          chatName: query.title,
          instance: query.accountId || session.accountId || session.lastAccountId,
          channel: "whatsapp",
        },
      },
    });
    const result = response?.ack?.body?.result || response;
    if (response?.ok === false || result?.ok === false) {
      throw new Error(formatOmniRouteError(result || response, "falha ao vincular"));
    }
    applyChatSessionEditorOptimisticSession(session, query);
    chatSessionEditorInFlight = false;
    closeChatSessionEditor();
    renderChatListBadges(detectVisibleChatRows(), latestChatListItems);
    await refreshChatListOverlay();
  } catch (error) {
    chatSessionEditorInFlight = false;
    chatSessionEditorNotice = { kind: "error", text: error?.message || String(error) };
    renderChatSessionEditor();
  }
}

async function unbindChatSessionEditorChoice() {
  if (chatSessionEditorInFlight || !chatSessionEditor) return;
  const item =
    latestChatListItems.find((entry) => entry?.id === chatSessionEditor.rowId) ||
    chatSessionEditor.item ||
    null;
  const query = getChatSessionEditorQuery(item);
  if (!query.chatId && !query.title) return;
  chatSessionEditorInFlight = true;
  chatSessionEditorNotice = { kind: "info", text: "limpando..." };
  renderChatSessionEditor();
  try {
    const response = await chrome.runtime.sendMessage({
      type: "ravi:v3-command",
      payload: {
        name: "chat.unbindSession",
        args: {
          chatId: query.chatId,
          title: query.title,
          instance: query.accountId,
          channel: "whatsapp",
        },
      },
    });
    const result = response?.ack?.body?.result || response;
    if (result?.ok === false) {
      throw new Error(formatOmniRouteError(result, "falha ao limpar"));
    }
    chatSessionEditorInFlight = false;
    closeChatSessionEditor();
    await refreshChatListOverlay();
  } catch (error) {
    chatSessionEditorInFlight = false;
    chatSessionEditorNotice = { kind: "error", text: error?.message || String(error) };
    renderChatSessionEditor();
  }
}

function applyChatSessionEditorOptimisticSession(session, query) {
  const item = latestChatListItems.find((entry) => entry?.id === chatSessionEditor?.rowId);
  if (!item) return;
  item.resolved = true;
  item.session = {
    ...session,
    boundChatId: query.chatId,
    boundTitle: query.title,
    accountId: query.accountId || session.accountId || session.lastAccountId,
  };
}

function refreshMessageChips() {
  if (pollingStopped) return;

  const view = latestViewState || detectViewState();
  if (!view?.screen?.startsWith("conversation")) {
    clearMessageChips();
    clearConversationArtifacts();
    return;
  }

  const messages = detectVisibleMessages();
  const visibleIds = new Set(messages.map((message) => message.id));

  if (openMessageId && !visibleIds.has(openMessageId)) {
    closeMessagePopover();
  }

  document.querySelectorAll(`[${MESSAGE_CHIP_ATTR}]`).forEach((node) => {
    const messageId = node.getAttribute("data-ravi-message-id");
    if (!messageId || !visibleIds.has(messageId)) {
      if (node === openMessageChip && messageId !== openMessageId) {
        closeMessagePopover();
      }
      node.remove();
    }
  });

  for (const message of messages) {
    if (!message.chipHost) continue;

    const duplicates = Array.from(
      document.querySelectorAll(
        `[${MESSAGE_CHIP_ATTR}][data-ravi-message-id="${message.id}"]`,
      ),
    );
    const existing =
      duplicates.find((node) => node.parentElement === message.chipHost) ||
      message.chipHost.querySelector(`[${MESSAGE_CHIP_ATTR}]`);

    duplicates.forEach((node) => {
      if (node !== existing) {
        node.remove();
      }
    });

    const chip = existing || createMessageChip();
    chip.setAttribute("data-ravi-message-id", message.id);
    updateMessageChip(chip, message);
    if (openMessageId === message.id) {
      openMessageChip = chip;
    }
    if (
      message.insertAfterNode instanceof Element &&
      message.insertAfterNode.parentElement === message.chipHost
    ) {
      message.insertAfterNode.insertAdjacentElement("afterend", chip);
    } else {
      message.chipHost.appendChild(chip);
    }
  }

  syncMessagePopoverPosition();
  refreshConversationArtifacts();
}

function refreshConversationArtifacts() {
  if (pollingStopped) return;

  const view = latestViewState || detectViewState();
  if (!view?.screen?.startsWith("conversation")) {
    clearConversationArtifacts();
    return;
  }

  const session = latestSnapshot?.session;
  const artifacts = normalizeConversationArtifacts(
    session?.live?.artifacts || [],
  );
  if (artifacts.length === 0) {
    clearConversationArtifacts();
    return;
  }

  const messages = detectVisibleMessages();
  const grouped = groupConversationArtifactsByAnchor(artifacts, messages);

  clearConversationArtifacts();

  if (grouped.length === 0) {
    return;
  }

  for (const group of grouped) {
    const stack = createConversationArtifactStack(group.anchorKey);
    for (const item of buildConversationArtifactRenderItems(
      group.artifacts,
      group.anchorKey,
    )) {
      if (item.type === "tool-summary") {
        const row = createConversationToolSummaryRow();
        updateConversationToolSummaryRow(row, item);
        stack.appendChild(row);
        continue;
      }

      const row = createConversationArtifactRow();
      updateConversationArtifactRow(row, item.artifact);
      stack.appendChild(row);
    }
    group.anchorNode.insertAdjacentElement("afterend", stack);
  }
}

function buildConversationArtifactRenderItems(artifacts, anchorKey) {
  const sorted = [...artifacts].sort((left, right) => {
    const leftTime = left.updatedAt || left.createdAt || 0;
    const rightTime = right.updatedAt || right.createdAt || 0;
    return leftTime - rightTime;
  });

  const toolArtifacts = sorted.filter((artifact) => artifact.kind === "tool");
  const items = sorted
    .filter((artifact) => artifact.kind !== "tool")
    .map((artifact) => ({
      type: "artifact",
      artifact,
      sortAt: artifact.updatedAt || artifact.createdAt || 0,
    }));

  if (toolArtifacts.length > 0) {
    const latestTimestamp = toolArtifacts.reduce(
      (latest, artifact) =>
        Math.max(latest, artifact.updatedAt || artifact.createdAt || 0),
      0,
    );
    items.push({
      type: "tool-summary",
      key: `tool-summary:${anchorKey}`,
      artifacts: toolArtifacts,
      sortAt: toolArtifacts[0]?.createdAt || latestTimestamp,
      latestTimestamp,
    });
  }

  return items.sort((left, right) => left.sortAt - right.sortAt);
}

function normalizeConversationArtifacts(artifacts) {
  const seen = new Set();
  const next = [];

  for (const artifact of Array.isArray(artifacts) ? artifacts : []) {
    if (!artifact) continue;
    const anchor = normalizeArtifactAnchor(artifact.anchor);
    if (!anchor) continue;
    const key = artifact.dedupeKey || artifact.id;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    next.push({ ...artifact, anchor });
  }

  return next;
}

function normalizeArtifactAnchor(anchor) {
  if (!anchor || typeof anchor !== "object") return null;
  if (anchor.placement === "after-last-message") {
    return { placement: "after-last-message" };
  }
  if (anchor.placement === "after-message-id") {
    const messageId = extractExternalMessageId(
      typeof anchor.messageId === "string" ? anchor.messageId : null,
    );
    if (!messageId) return null;
    return { placement: "after-message-id", messageId };
  }
  return null;
}

function groupConversationArtifactsByAnchor(artifacts, messages) {
  const lastMessage = messages[messages.length - 1] || null;
  const messageNodesByExternalId = new Map();
  for (const message of messages) {
    if (message?.externalMessageId && message?.node instanceof HTMLElement) {
      messageNodesByExternalId.set(message.externalMessageId, message.node);
    }
  }

  const groups = new Map();
  for (const artifact of artifacts) {
    const anchor = artifact.anchor || null;
    let anchorNode = null;
    let anchorKey = null;

    if (anchor?.placement === "after-message-id") {
      anchorNode = messageNodesByExternalId.get(anchor.messageId) || null;
      anchorKey = anchorNode ? `message:${anchor.messageId}` : null;
    } else if (anchor?.placement === "after-last-message") {
      anchorNode = lastMessage?.node || null;
      anchorKey = anchorNode ? "after-last-message" : null;
    }

    if (!(anchorNode instanceof HTMLElement) || !anchorKey) continue;

    const current = groups.get(anchorKey);
    if (current) {
      current.artifacts.push(artifact);
    } else {
      groups.set(anchorKey, {
        anchorKey,
        anchorNode,
        artifacts: [artifact],
      });
    }
  }

  return [...groups.values()];
}

function createConversationArtifactStack(anchorKey) {
  const stack = document.createElement("div");
  stack.className = "ravi-wa-chat-artifact-stack";
  stack.setAttribute(CHAT_ARTIFACT_STACK_ATTR, "true");
  stack.setAttribute(CHAT_ARTIFACT_ANCHOR_ATTR, anchorKey);
  return stack;
}

function createConversationArtifactRow() {
  const root = document.createElement("article");
  root.setAttribute(CHAT_ARTIFACT_ATTR, "true");
  root.className = "ravi-wa-chat-artifact";

  const dot = document.createElement("span");
  dot.className = "ravi-wa-chat-artifact__dot";

  const body = document.createElement("div");
  body.className = "ravi-wa-chat-artifact__body";

  const label = document.createElement("strong");
  label.className = "ravi-wa-chat-artifact__label";

  const kind = document.createElement("span");
  kind.className = "ravi-wa-chat-artifact__kind";

  const detail = document.createElement("span");
  detail.className = "ravi-wa-chat-artifact__detail";

  const time = document.createElement("span");
  time.className = "ravi-wa-chat-artifact__time";

  body.append(label, kind, detail, time);
  root.append(dot, body);

  root.__raviArtifactRefs = { dot, label, kind, detail, time };
  return root;
}

function createConversationToolSummaryRow() {
  const root = document.createElement("article");
  root.setAttribute(CHAT_ARTIFACT_ATTR, "true");
  root.className = "ravi-wa-chat-artifact ravi-wa-chat-artifact--tool-group";

  const button = document.createElement("button");
  button.type = "button";
  button.className = "ravi-wa-chat-artifact__toggle";

  const dot = document.createElement("span");
  dot.className = "ravi-wa-chat-artifact__dot";

  const body = document.createElement("div");
  body.className = "ravi-wa-chat-artifact__body";

  const label = document.createElement("strong");
  label.className = "ravi-wa-chat-artifact__label";

  const detail = document.createElement("span");
  detail.className = "ravi-wa-chat-artifact__detail";

  const time = document.createElement("span");
  time.className = "ravi-wa-chat-artifact__time";

  const chevron = document.createElement("span");
  chevron.className = "ravi-wa-chat-artifact__chevron";
  chevron.textContent = "▾";

  const list = document.createElement("div");
  list.className = "ravi-wa-chat-artifact__list";
  list.hidden = true;

  body.append(label, detail);
  button.append(dot, body, time, chevron);
  root.append(button, list);

  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    const key = root.getAttribute(CHAT_ARTIFACT_KEY_ATTR);
    if (!key) return;
    const nextExpanded = !root.classList.contains("is-expanded");
    if (nextExpanded) {
      expandedConversationToolGroups.add(key);
    } else {
      expandedConversationToolGroups.delete(key);
    }
    applyConversationToolSummaryExpanded(root, nextExpanded);
  });

  root.__raviToolSummaryRefs = {
    button,
    dot,
    label,
    detail,
    time,
    chevron,
    list,
  };
  return root;
}

function updateConversationArtifactRow(root, artifact) {
  if (!root.__raviArtifactRefs) {
    root.__raviArtifactRefs =
      createConversationArtifactRow().__raviArtifactRefs;
  }
  const refs = root.__raviArtifactRefs;
  const key = artifact.dedupeKey || artifact.id;
  const kindClass = normalizeArtifactKindClass(artifact.kind || "artifact");

  root.className = `ravi-wa-chat-artifact ravi-wa-chat-artifact--${kindClass}`;
  root.setAttribute(CHAT_ARTIFACT_KEY_ATTR, key);
  root.title = `${artifact.label || artifact.kind || "artifact"} · ${artifact.detail || "sem detalhe"}`;

  if (refs?.label)
    refs.label.textContent = artifact.label || artifact.kind || "artifact";
  if (refs?.kind) {
    refs.kind.textContent = artifact.kind || "artifact";
    refs.kind.hidden = !artifact.kind || artifact.kind === artifact.label;
  }
  if (refs?.detail) {
    refs.detail.textContent = artifact.detail || "";
    refs.detail.hidden = !artifact.detail;
  }
  if (refs?.time) {
    refs.time.textContent =
      formatElapsedCompact(artifact.updatedAt ?? artifact.createdAt) || "agora";
  }
}

function updateConversationToolSummaryRow(root, item) {
  if (!root.__raviToolSummaryRefs) {
    root.__raviToolSummaryRefs =
      createConversationToolSummaryRow().__raviToolSummaryRefs;
  }

  const refs = root.__raviToolSummaryRefs;
  const artifacts = Array.isArray(item.artifacts) ? item.artifacts : [];
  const key = item.key;
  const active = artifacts.some(isConversationToolArtifactActive);
  const latestTimestamp =
    item.latestTimestamp ||
    artifacts.reduce(
      (latest, artifact) =>
        Math.max(latest, artifact.updatedAt || artifact.createdAt || 0),
      0,
    );

  root.className = "ravi-wa-chat-artifact ravi-wa-chat-artifact--tool-group";
  root.setAttribute(CHAT_ARTIFACT_KEY_ATTR, key);
  root.title = artifacts
    .map(
      (artifact) =>
        `${artifact.label || "tool"} · ${artifact.detail || "sem detalhe"}`,
    )
    .join("\n");

  if (refs?.label) {
    refs.label.textContent = active ? "trabalhando..." : "tools";
  }
  if (refs?.detail) {
    refs.detail.textContent = `${artifacts.length} ${artifacts.length === 1 ? "tool" : "tools"}`;
  }
  if (refs?.time) {
    refs.time.textContent = formatElapsedCompact(latestTimestamp) || "agora";
  }
  if (refs?.list) {
    refs.list.replaceChildren(
      ...artifacts
        .slice()
        .sort((left, right) => (left.createdAt || 0) - (right.createdAt || 0))
        .map((artifact) => createConversationToolSummaryItem(artifact)),
    );
  }

  applyConversationToolSummaryExpanded(
    root,
    expandedConversationToolGroups.has(key),
  );
}

function createConversationToolSummaryItem(artifact) {
  const row = document.createElement("div");
  row.className = "ravi-wa-chat-artifact__list-item";

  const label = document.createElement("span");
  label.className = "ravi-wa-chat-artifact__list-label";
  label.textContent = artifact.label || "tool";

  const detail = document.createElement("span");
  detail.className = "ravi-wa-chat-artifact__list-detail";
  detail.textContent = artifact.detail || "sem detalhe";

  row.append(label, detail);
  return row;
}

function applyConversationToolSummaryExpanded(root, expanded) {
  root.classList.toggle("is-expanded", expanded);
  if (root.__raviToolSummaryRefs?.button) {
    root.__raviToolSummaryRefs.button.setAttribute(
      "aria-expanded",
      expanded ? "true" : "false",
    );
  }
  if (root.__raviToolSummaryRefs?.list) {
    root.__raviToolSummaryRefs.list.hidden = !expanded;
  }
}

function isConversationToolArtifactActive(artifact) {
  const detail = String(artifact?.detail || "")
    .trim()
    .toLowerCase();
  if (!detail) return true;
  return !(detail.startsWith("ok") || detail.startsWith("erro"));
}

function normalizeArtifactKindClass(kind) {
  return (
    String(kind || "artifact")
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "artifact"
  );
}

function clearConversationArtifacts() {
  document
    .querySelectorAll(`[${CHAT_ARTIFACT_ATTR}]`)
    .forEach((node) => node.remove());
  document
    .querySelectorAll(`[${CHAT_ARTIFACT_STACK_ATTR}]`)
    .forEach((node) => node.remove());
}

function detectVisibleMessages() {
  const { nodes } = detectMessageAnchors();
  return nodes
    .map((node, index) => describeVisibleMessage(node, index))
    .filter(Boolean);
}

function describeVisibleMessage(node, index) {
  if (!(node instanceof HTMLElement)) return null;

  const messageId = node.getAttribute("data-id") || `message-${index}`;
  const copyable = findPrimaryMessageCopyable(node);
  const mediaType = detectMessageMediaType(node);
  if (!copyable && !mediaType) return null;

  const meta = copyable
    ? parseMessagePrePlainText(
        copyable.getAttribute("data-pre-plain-text") || "",
      )
    : null;
  const direction = detectMessageDirection(node, messageId);
  const timestampShort =
    shortenMessageTimestamp(meta?.timestampLabel) ||
    detectMessageTimestamp(node);
  const authorAnchor = copyable
    ? findMessageAuthorAnchor(node, copyable)
    : findMediaAuthorAnchor(node, direction);
  const timeAnchor = findMessageTimeAnchor(node, timestampShort);
  const author =
    authorAnchor?.author ||
    meta?.author ||
    (direction === "out" ? "você" : null);

  const chipHost = timeAnchor?.chipHost || authorAnchor?.chipHost || null;
  const chipVariant = timeAnchor?.chipHost ? "timestamp" : "author";

  if (!chipHost) {
    return null;
  }

  return {
    id: messageId,
    node,
    direction,
    author,
    timestampLabel: meta?.timestampLabel || timestampShort,
    timestampShort,
    messageKey: extractMessageKey(messageId),
    externalMessageId: extractExternalMessageId(messageId),
    mediaType,
    chipHost,
    insertAfterNode: timeAnchor?.insertAfterNode || null,
    chipVariant,
  };
}

function findPrimaryMessageCopyable(node) {
  const candidates = Array.from(node.querySelectorAll("[data-pre-plain-text]"));
  return (
    candidates.find((candidate) =>
      candidate.getAttribute("data-pre-plain-text")?.startsWith("["),
    ) || null
  );
}

function parseMessagePrePlainText(value) {
  const source = (value || "").trim();
  const match = source.match(/^\[(.+?)\]\s(.+?):\s*$/);
  if (!match) {
    return {
      timestampLabel: source || null,
      author: null,
    };
  }

  return {
    timestampLabel: match[1] || null,
    author: match[2] || null,
  };
}

function shortenMessageTimestamp(value) {
  if (!value) return "";
  const [time] = value.split(",");
  return (time || value).trim();
}

function detectMessageTimestamp(node) {
  const candidates = Array.from(node.querySelectorAll("span, div")).filter(
    (element) => {
      if (!(element instanceof HTMLElement)) return false;
      if (!isVisibleElement(element)) return false;
      const text = (element.textContent || "").trim();
      if (!/^\d{1,2}:\d{2}$/.test(text)) return false;
      return !Array.from(element.children).some((child) =>
        /^\d{1,2}:\d{2}$/.test((child.textContent || "").trim()),
      );
    },
  );

  const leaf = candidates[candidates.length - 1] || null;
  return leaf ? (leaf.textContent || "").trim() : "";
}

function detectMessageDirection(node, messageId) {
  if (node.querySelector(".message-out")) return "out";
  if (node.querySelector(".message-in")) return "in";
  if (messageId.startsWith("true_")) return "out";
  if (messageId.startsWith("false_")) return "in";
  return "unknown";
}

function detectMessageMediaType(node) {
  if (
    node.querySelector(
      "[data-icon='ptt-status'], [aria-label*='voz'], [aria-label*='voice']",
    )
  ) {
    return "audio";
  }
  if (node.querySelector("video")) return "video";
  if (node.querySelector("img")) return "image";
  return null;
}

function findMessageAuthorAnchor(node, copyable) {
  const contentRow = copyable.parentElement;
  if (!(contentRow instanceof Element)) return null;

  const siblings = Array.from(contentRow.children);
  const authorBlock = siblings.find((child) => {
    if (child === copyable) return false;
    const label = child.querySelector("span[dir='auto']");
    return Boolean(label && (label.textContent || "").trim());
  });

  const authorLabel = authorBlock?.querySelector("span[dir='auto']");
  if (authorBlock && authorLabel) {
    return {
      chipHost: authorBlock,
      author: authorLabel.textContent.trim(),
    };
  }

  const outboundLabel = node.querySelector("[aria-label='Você:']");
  if (outboundLabel?.parentElement instanceof Element) {
    return {
      chipHost: outboundLabel.parentElement,
      author: "você",
    };
  }

  return null;
}

function findMediaAuthorAnchor(node, direction) {
  const explicitAuthor = node.querySelector("span[dir='auto']");
  if (
    explicitAuthor?.parentElement instanceof Element &&
    (explicitAuthor.textContent || "").trim()
  ) {
    return {
      chipHost: explicitAuthor.parentElement,
      author: explicitAuthor.textContent.trim(),
    };
  }

  const footerButton = node.querySelector("div[role='button']");
  if (footerButton instanceof Element && direction === "out") {
    return {
      chipHost: footerButton,
      author: "você",
    };
  }

  return null;
}

function findMessageTimeAnchor(node, timestampShort) {
  if (!timestampShort || timestampShort === "-") return null;

  const candidates = Array.from(node.querySelectorAll("span, div")).filter(
    (element) => {
      if (!(element instanceof HTMLElement)) return false;
      if (!isVisibleElement(element)) return false;
      const text = (element.textContent || "").trim();
      if (text !== timestampShort) return false;
      return !Array.from(element.children).some(
        (child) => (child.textContent || "").trim() === timestampShort,
      );
    },
  );

  const timeLeaf = candidates[candidates.length - 1] || null;
  let chipHost = timeLeaf?.parentElement || null;
  if (!(chipHost instanceof Element)) return null;

  const interactiveAncestor = timeLeaf?.closest("button, [role='button']");
  const insertAfterNode =
    interactiveAncestor instanceof Element &&
    interactiveAncestor.parentElement instanceof Element
      ? interactiveAncestor
      : null;
  if (insertAfterNode?.parentElement instanceof Element) {
    chipHost = insertAfterNode.parentElement;
  }

  return {
    chipHost,
    timeLeaf,
    insertAfterNode,
  };
}

function extractMessageKey(messageId) {
  const externalId = extractExternalMessageId(messageId);
  const raw = externalId || messageId || "-";
  return shorten(raw, 12);
}

function extractExternalMessageId(messageId) {
  const parts = String(messageId || "")
    .split("_")
    .filter(Boolean);
  if (parts.length >= 3 && (parts[0] === "true" || parts[0] === "false")) {
    return parts[2] || null;
  }
  return messageId || null;
}

function createMessageChip() {
  const root = document.createElement("span");
  root.setAttribute(MESSAGE_CHIP_ATTR, "true");
  root.className = "ravi-wa-message-chip ravi-wa-message-chip--author";
  root.innerHTML = `
    <button class="ravi-wa-message-chip__button" type="button" aria-label="Detalhes Ravi da mensagem">
      <span class="ravi-wa-message-chip__dot ravi-wa-message-chip__dot--idle" data-role="dot"></span>
    </button>
  `;

  const button = root.querySelector(".ravi-wa-message-chip__button");
  ["pointerdown", "mousedown", "mouseup"].forEach((eventName) => {
    button?.addEventListener(eventName, (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
  });
  button?.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    const state = root.__raviMessageState || null;
    if (openMessageId === root.getAttribute("data-ravi-message-id")) {
      closeMessagePopover();
      return;
    }
    openMessagePopover(root, state);
  });

  return root;
}

function updateMessageChip(root, message) {
  const session = latestSnapshot?.session;
  const live = session?.live;
  const activity = chipActivityClass(live?.activity);
  const dot = root.querySelector("[data-role='dot']");
  const variant = message.chipVariant || "author";
  const open = openMessageId === message.id;
  const cacheKey =
    session?.sessionName && message.externalMessageId
      ? `${session.sessionName}:${message.externalMessageId}`
      : null;
  const cachedMeta =
    cacheKey && messageMetaCache.has(cacheKey)
      ? (messageMetaCache.get(cacheKey) ?? null)
      : undefined;
  const preservedMeta =
    open && openMessageData?.externalMessageId === message.externalMessageId
      ? (openMessageData.messageMeta ?? cachedMeta)
      : cachedMeta;
  const preservedLoading =
    open && openMessageData?.externalMessageId === message.externalMessageId
      ? Boolean(openMessageData.metaLoading)
      : false;
  const preservedCopyState =
    open && openMessageData?.externalMessageId === message.externalMessageId
      ? (openMessageData.copyState ?? null)
      : null;

  root.className = `ravi-wa-message-chip ravi-wa-message-chip--${variant} ravi-wa-message-chip--${activity}${open ? " ravi-wa-message-chip--open" : ""}`;
  root.title = `${message.author || "mensagem"} · ${message.timestampShort || "-"} · ${session?.sessionName || "sem sessão"}`;
  root.__raviMessageState = {
    ...message,
    sessionName: session?.sessionName || "ravi",
    agentId: session?.agentId || "-",
    activity,
    activityLabel: chipActivityLabel(live?.activity),
    messageMeta: preservedMeta,
    metaLoading: preservedLoading,
    copyState: preservedCopyState,
  };

  if (dot) {
    dot.className = `ravi-wa-message-chip__dot ravi-wa-message-chip__dot--${activity}`;
  }

  if (open) {
    openMessageData = root.__raviMessageState;
    renderMessagePopover(openMessageData);
  }
}

function openMessagePopover(chip, message) {
  if (!chip || !message) return;
  openMessageChip = chip;
  openMessageId =
    chip.getAttribute("data-ravi-message-id") || message.id || null;
  openMessageData = message;
  chip.classList.add("ravi-wa-message-chip--open");
  renderMessagePopover(message);
  void hydrateMessagePopoverMeta(message);
}

function closeMessagePopover() {
  const popover = document.getElementById(MESSAGE_POPOVER_ID);
  if (openMessageChip) {
    openMessageChip.classList.remove("ravi-wa-message-chip--open");
  }
  openMessageChip = null;
  openMessageId = null;
  openMessageData = null;
  if (popover) {
    popover.className = "ravi-hidden";
    popover.innerHTML = "";
    popover.removeAttribute("data-placement");
    popover.style.top = "";
    popover.style.left = "";
    popover.style.visibility = "";
  }
}

function renderMessagePopover(message) {
  const popover = ensureMessagePopover();
  if (!message) {
    closeMessagePopover();
    return;
  }

  const transcript = message.messageMeta?.transcription || "";
  const mediaLabel = message.mediaType || "texto";
  const directionLabel =
    message.direction === "out"
      ? "out"
      : message.direction === "in"
        ? "in"
        : "-";
  popover.className = `ravi-wa-message-popover ravi-wa-message-popover--${message.activity || "idle"}`;
  popover.innerHTML = `
    <div class="ravi-wa-message-popover__head">
      <strong>${escapeHtml(message.sessionName || "ravi")}</strong>
      <span>${escapeHtml(`${message.agentId || "-"} · ${message.activityLabel || "idle"}`)}</span>
    </div>
    ${
      message.metaLoading
        ? `<section class="ravi-wa-message-popover__transcript">
            <div class="ravi-wa-message-popover__transcript-head">
              <span>transcript</span>
            </div>
            <p>carregando...</p>
          </section>`
        : transcript
          ? `<section class="ravi-wa-message-popover__transcript">
              <div class="ravi-wa-message-popover__transcript-head">
                <span>transcript</span>
                <button type="button" class="ravi-wa-message-popover__copy" data-action="copy-transcript">
                  ${escapeHtml(message.copyState === "copied" ? "copiado" : "copiar")}
                </button>
              </div>
              <p>${escapeHtml(transcript)}</p>
            </section>`
          : ""
    }
    <dl class="ravi-wa-message-popover__meta ravi-wa-message-popover__meta--compact">
      <div><dt>autor</dt><dd>${escapeHtml(message.author || "-")}</dd></div>
      <div><dt>tipo</dt><dd>${escapeHtml(mediaLabel)}</dd></div>
      <div><dt>hora</dt><dd>${escapeHtml(message.timestampShort || "-")}</dd></div>
      <div><dt>fluxo</dt><dd>${escapeHtml(directionLabel)}</dd></div>
      <div class="ravi-wa-message-popover__meta-full"><dt>id</dt><dd class="ravi-wa-message-popover__meta-mono">${escapeHtml(message.messageKey || "-")}</dd></div>
    </dl>
  `;

  const copyButton = popover.querySelector("[data-action='copy-transcript']");
  copyButton?.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (!transcript || !openMessageData) return;

    const copied = await copyTextToClipboard(transcript);
    if (!copied) return;

    openMessageData = { ...openMessageData, copyState: "copied" };
    renderMessagePopover(openMessageData);
    setTimeout(() => {
      if (!openMessageData) return;
      if (openMessageData.externalMessageId !== message.externalMessageId)
        return;
      openMessageData = { ...openMessageData, copyState: null };
      renderMessagePopover(openMessageData);
    }, 1400);
  });

  syncMessagePopoverPosition();
}

async function copyTextToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.setAttribute("readonly", "true");
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      textarea.style.pointerEvents = "none";
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand("copy");
      textarea.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

async function copyOverlayValue(value, label) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) {
    setSidebarNotice("error", `sem ${label || "valor"} para copiar`);
    return false;
  }

  const copied = await copyTextToClipboard(text);
  if (copied) {
    setSidebarNotice("success", `${label || "valor"} copiado`);
    return true;
  }

  setSidebarNotice("error", `não consegui copiar ${label || "o valor"}`);
  return false;
}

async function hydrateMessagePopoverMeta(message) {
  const session = latestSnapshot?.session;
  const sessionName = session?.sessionName || null;
  const messageId = message?.externalMessageId || null;
  if (!messageId || !sessionName) {
    return;
  }

  const cacheKey = `${sessionName}:${messageId}`;
  if (messageMetaCache.has(cacheKey)) {
    const cached = messageMetaCache.get(cacheKey) ?? null;
    if (openMessageData && openMessageData.externalMessageId === messageId) {
      openMessageData = {
        ...openMessageData,
        metaLoading: false,
        messageMeta: cached,
      };
      renderMessagePopover(openMessageData);
    }
    return;
  }

  if (openMessageData && openMessageData.externalMessageId === messageId) {
    openMessageData = { ...openMessageData, metaLoading: true };
    renderMessagePopover(openMessageData);
  }

  try {
    const response = await chrome.runtime.sendMessage({
      type: "ravi:get-message-meta",
      payload: {
        session: sessionName,
        chatId: session?.chatId || latestViewState?.chatIdCandidate || null,
        messageId,
      },
    });

    const meta = response?.ok ? response.meta || null : null;
    messageMetaCache.set(cacheKey, meta);

    if (openMessageData && openMessageData.externalMessageId === messageId) {
      openMessageData = {
        ...openMessageData,
        metaLoading: false,
        messageMeta: meta,
      };
      renderMessagePopover(openMessageData);
    }
  } catch {
    if (openMessageData && openMessageData.externalMessageId === messageId) {
      openMessageData = { ...openMessageData, metaLoading: false };
      renderMessagePopover(openMessageData);
    }
  }
}

function syncMessagePopoverPosition() {
  if (!openMessageId || !openMessageData) return;

  const popover = ensureMessagePopover();
  if (!openMessageChip || !document.contains(openMessageChip)) {
    return;
  }

  popover.className = `ravi-wa-message-popover ravi-wa-message-popover--${openMessageData.activity || "idle"}`;
  popover.style.visibility = "hidden";
  popover.style.top = "0px";
  popover.style.left = "0px";

  const rect = openMessageChip.getBoundingClientRect();
  const margin = 12;
  const gap = 8;
  const width = popover.offsetWidth || 220;
  const height = popover.offsetHeight || 160;
  const canPlaceAbove = rect.top - gap - height >= margin;
  const canPlaceBelow =
    rect.bottom + gap + height <= window.innerHeight - margin;
  const placeAbove = !canPlaceBelow && canPlaceAbove;

  let top = placeAbove ? rect.top - height - gap : rect.bottom + gap;
  top = Math.max(margin, Math.min(top, window.innerHeight - height - margin));

  let left = rect.left;
  if (left + width > window.innerWidth - margin) {
    left = window.innerWidth - width - margin;
  }
  left = Math.max(margin, left);

  popover.dataset.placement = placeAbove ? "top" : "bottom";
  popover.style.top = `${Math.round(top)}px`;
  popover.style.left = `${Math.round(left)}px`;
  popover.style.visibility = "visible";
}

function ensureArtifactModal() {
  let modal = document.getElementById(ARTIFACT_MODAL_ID);
  if (modal instanceof HTMLElement) return modal;

  modal = document.createElement("div");
  modal.id = ARTIFACT_MODAL_ID;
  modal.className = "ravi-hidden";
  modal.addEventListener("click", (event) => {
    const target = resolveEventElement(event.target);
    if (!target) return;

    if (
      target === modal ||
      target.closest("[data-ravi-artifact-modal-close]")
    ) {
      closeArtifactModal();
      return;
    }

    const copyButton = target.closest("[data-ravi-artifact-modal-copy]");
    if (copyButton) {
      const value = copyButton.getAttribute("data-ravi-artifact-modal-copy");
      const label =
        copyButton.getAttribute("data-ravi-artifact-modal-copy-label") ||
        "artifact";
      void copyOverlayValue(value, label);
      return;
    }

    const taskButton = target.closest("[data-ravi-artifact-modal-task]");
    if (taskButton) {
      const taskId = taskButton.getAttribute("data-ravi-artifact-modal-task");
      closeArtifactModal();
      void focusArtifactTask(taskId);
      return;
    }

    const sessionButton = target.closest("[data-ravi-artifact-modal-session]");
    if (sessionButton) {
      const sessionKey = sessionButton.getAttribute(
        "data-ravi-artifact-modal-session",
      );
      closeArtifactModal();
      void focusArtifactSessionByKey(sessionKey);
    }
  });
  modal.addEventListener("input", handleArtifactModalComponentInput);
  modal.addEventListener("change", handleArtifactModalComponentInput);
  document.body.appendChild(modal);
  return modal;
}

function handleArtifactModalComponentInput(event) {
  const target = resolveEventElement(event.target);
  if (!target || !openArtifactModalData?.componentPreview) return;

  const fixtureSelect = target.closest("[data-ravi-component-fixture]");
  if (fixtureSelect && event.type === "change") {
    const fixtureIndex = Number(fixtureSelect.getAttribute("data-ravi-component-fixture"));
    const selectedIndex = Number(fixtureSelect.value);
    const state = getArtifactComponentPreviewState(openArtifactModalData);
    const fixtures = getArtifactComponentFixtures(openArtifactModalData.componentPreview);
    const nextIndex = Number.isFinite(selectedIndex) ? selectedIndex : fixtureIndex;
    const nextFixture = fixtures[nextIndex] || fixtures[0] || null;
    state.fixtureIndex = Math.max(0, nextIndex);
    state.props = cloneComponentProps(nextFixture?.props);
    renderArtifactModal();
    return;
  }

  const control = target.closest("[data-ravi-component-control]");
  if (!control) return;
  const propName = control.getAttribute("data-ravi-component-control");
  if (!propName) return;
  const state = getArtifactComponentPreviewState(openArtifactModalData);
  const propSchema = getArtifactComponentPropSchema(openArtifactModalData.componentPreview, propName);
  state.props[propName] = readArtifactComponentControlValue(control, propSchema);
  updateArtifactComponentVisualOnly();
}

function updateArtifactComponentVisualOnly() {
  const modal = document.getElementById(ARTIFACT_MODAL_ID);
  if (!(modal instanceof HTMLElement) || !openArtifactModalData?.componentPreview) return;
  const visual = modal.querySelector(".ravi-wa-artifact-modal__visual--component");
  if (!(visual instanceof HTMLElement)) return;
  const state = getArtifactComponentPreviewState(openArtifactModalData);
  visual.innerHTML = renderArtifactComponentVisual(openArtifactModalData.componentPreview, state);
  hydrateArtifactComponentSandbox(visual, openArtifactModalData.componentPreview, state);
}

function closeArtifactModal() {
  const modal = document.getElementById(ARTIFACT_MODAL_ID);
  openArtifactModalData = null;
  if (modal instanceof HTMLElement) {
    modal.className = "ravi-hidden";
    modal.innerHTML = "";
  }
}

function openArtifactModal(data) {
  if (!data) return;
  openArtifactModalData = data;
  renderArtifactModal();
}

function renderArtifactModal() {
  const data = openArtifactModalData;
  const modal = ensureArtifactModal();
  if (!data) {
    closeArtifactModal();
    return;
  }

  const title = data.title || data.label || data.id || "artifact";
  const status = [data.kind, data.status, data.lifecycle]
    .filter(Boolean)
    .join(" · ");
  const hasImage = Boolean(data.imageSrc);
  const componentState = getArtifactComponentPreviewState(data);
  const componentVisual = renderArtifactComponentVisual(data.componentPreview, componentState);
  const image = data.imageSrc
    ? `<div class="ravi-wa-artifact-modal__visual">
        <img src="${escapeAttribute(data.imageSrc)}" alt="${escapeAttribute(title)}" />
      </div>`
    : componentVisual
      ? `<div class="ravi-wa-artifact-modal__visual ravi-wa-artifact-modal__visual--component">
          ${componentVisual}
        </div>`
    : data.glyph
      ? `<div class="ravi-wa-artifact-modal__visual ravi-wa-artifact-modal__visual--glyph">
          <span>${escapeHtml(data.glyph)}</span>
        </div>`
      : "";
  const primaryText = [data.summary, data.description, data.preview]
    .filter((value) => typeof value === "string" && value.trim())
    .find(Boolean);
  const detailText = [data.fullDetail, data.detail]
    .filter((value) => typeof value === "string" && value.trim())
    .find(Boolean);
  const fullDetail =
    detailText && detailText !== primaryText ? detailText : null;
  const metaRows = buildArtifactModalMetaRows(data);
  const actions = buildArtifactModalActions(data);
  const componentPreview = renderArtifactModalComponentPreview(data.componentPreview, componentState);
  const panelClass = `ravi-wa-artifact-modal__panel${hasImage ? " ravi-wa-artifact-modal__panel--image" : ""}`;
  const contentClass = [
    "ravi-wa-artifact-modal__content",
    hasImage
      ? "ravi-wa-artifact-modal__content--image"
      : image
        ? ""
        : "ravi-wa-artifact-modal__content--text",
  ]
    .filter(Boolean)
    .join(" ");

  modal.className = "ravi-wa-artifact-modal";
  modal.innerHTML = `
    <div class="${panelClass}" role="dialog" aria-modal="true" aria-label="${escapeAttribute(title)}">
      <header class="ravi-wa-artifact-modal__header">
        <div>
          <span class="ravi-wa-artifact-modal__eyebrow">${escapeHtml(status || "artifact")}</span>
          <h2>${escapeHtml(title)}</h2>
        </div>
        <button type="button" class="ravi-wa-artifact-modal__close" data-ravi-artifact-modal-close="true" aria-label="Fechar">×</button>
      </header>
      <div class="${contentClass}">
        ${image}
        <section class="ravi-wa-artifact-modal__body">
          ${
            primaryText
              ? `<p class="ravi-wa-artifact-modal__summary">${escapeHtml(primaryText)}</p>`
              : ""
          }
          ${componentPreview}
          ${
            fullDetail
              ? `<pre class="ravi-wa-artifact-modal__detail">${escapeHtml(fullDetail)}</pre>`
              : ""
          }
          ${
            metaRows
              ? `<dl class="ravi-wa-artifact-modal__meta">${metaRows}</dl>`
              : ""
          }
          ${actions ? `<div class="ravi-wa-artifact-modal__actions">${actions}</div>` : ""}
        </section>
      </div>
    </div>
  `;
  const componentContainer = modal.querySelector(".ravi-wa-artifact-modal__visual--component");
  if (componentContainer instanceof HTMLElement) {
    hydrateArtifactComponentSandbox(componentContainer, data.componentPreview, componentState);
  }
}

function renderArtifactModalComponentPreview(component, state) {
  if (!component || typeof component !== "object") return "";
  const title = component.id || "ui.component";
  const version = component.version ? `v${component.version}` : "draft";
  const description = component.description || null;
  const propsSchema = component.propsSchema ? formatArtifactModalJson(component.propsSchema) : null;
  const fixtures = Array.isArray(component.fixtures) ? component.fixtures : [];
  const renderers = Array.isArray(component.renderers) ? component.renderers : [];

  return `
    <section class="ravi-wa-artifact-modal__component-preview" aria-label="Preview do componente">
      <div class="ravi-wa-artifact-modal__component-head">
        <div>
          <span>component artifact</span>
          <strong>${escapeHtml(title)}</strong>
        </div>
        <em>${escapeHtml(version)}</em>
      </div>
      ${description ? `<p>${escapeHtml(description)}</p>` : ""}
      ${renderArtifactComponentControls(component, state)}
      ${renderArtifactComponentChips("surfaces", component.surfaces)}
      ${renderArtifactComponentChips("slots", component.slots)}
      ${renderArtifactComponentChips("actions", component.actions)}
      ${renderArtifactComponentChips("events", component.events)}
      ${
        renderers.length
          ? `<div class="ravi-wa-artifact-modal__component-block">
              <span>renderers</span>
              ${renderers
                .map((renderer) =>
                  `<code>${escapeHtml(
                    [
                      renderer?.surface,
                      renderer?.renderer,
                      renderer?.package,
                      renderer?.artifactId,
                    ]
                      .filter(Boolean)
                      .join(" · "),
                  )}</code>`,
                )
                .join("")}
            </div>`
          : ""
      }
      ${
        fixtures.length
          ? `<div class="ravi-wa-artifact-modal__component-block">
              <span>fixtures</span>
              ${fixtures
                .map((fixture) => {
                  const props = fixture?.props ? ` ${formatArtifactModalJson(fixture.props)}` : "";
                  return `<code>${escapeHtml(`${fixture?.label || fixture?.id || "fixture"}${props}`)}</code>`;
                })
                .join("")}
            </div>`
          : ""
      }
      ${
        propsSchema
          ? `<details class="ravi-wa-artifact-modal__component-schema">
              <summary>props schema</summary>
              <pre>${escapeHtml(propsSchema)}</pre>
            </details>`
          : ""
      }
    </section>
  `;
}

function renderArtifactComponentControls(component, state) {
  if (!component || typeof component !== "object" || !state) return "";
  const fixtures = getArtifactComponentFixtures(component);
  const properties = getArtifactComponentPropSchemas(component);
  const controls = Object.entries(properties).slice(0, 14);
  if (!fixtures.length && !controls.length) return "";

  return `
    <div class="ravi-wa-artifact-modal__component-controls">
      ${
        fixtures.length > 1
          ? `<label class="ravi-wa-artifact-modal__component-control">
              <span>story</span>
              <select data-ravi-component-fixture="${escapeAttribute(String(state.fixtureIndex || 0))}">
                ${fixtures
                  .map((fixture, index) => {
                    const selected = index === state.fixtureIndex ? " selected" : "";
                    return `<option value="${escapeAttribute(String(index))}"${selected}>${escapeHtml(
                      fixture.label || fixture.id || `story ${index + 1}`,
                    )}</option>`;
                  })
                  .join("")}
              </select>
            </label>`
          : ""
      }
      ${controls.map(([propName, propSchema]) => renderArtifactComponentControl(propName, propSchema, state.props?.[propName])).join("")}
    </div>
  `;
}

function renderArtifactComponentControl(propName, propSchema, value) {
  const schema = propSchema && typeof propSchema === "object" ? propSchema : {};
  const label = schema.title || propName;
  const enumValues = Array.isArray(schema.enum) ? schema.enum : null;
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  const currentValue = value === undefined || value === null ? schema.default ?? "" : value;
  const dataAttr = `data-ravi-component-control="${escapeAttribute(propName)}"`;

  if (enumValues?.length) {
    return `
      <label class="ravi-wa-artifact-modal__component-control">
        <span>${escapeHtml(label)}</span>
        <select ${dataAttr}>
          ${enumValues
            .map((option) => {
              const optionValue = String(option);
              const selected = String(currentValue) === optionValue ? " selected" : "";
              return `<option value="${escapeAttribute(optionValue)}"${selected}>${escapeHtml(optionValue)}</option>`;
            })
            .join("")}
        </select>
      </label>
    `;
  }

  if (type === "boolean") {
    return `
      <label class="ravi-wa-artifact-modal__component-control ravi-wa-artifact-modal__component-control--check">
        <span>${escapeHtml(label)}</span>
        <input type="checkbox" ${dataAttr}${currentValue === true ? " checked" : ""} />
      </label>
    `;
  }

  if (type === "number" || type === "integer") {
    return `
      <label class="ravi-wa-artifact-modal__component-control">
        <span>${escapeHtml(label)}</span>
        <input type="number" ${dataAttr} value="${escapeAttribute(String(currentValue))}" />
      </label>
    `;
  }

  return `
    <label class="ravi-wa-artifact-modal__component-control">
      <span>${escapeHtml(label)}</span>
      <input type="text" ${dataAttr} value="${escapeAttribute(String(currentValue))}" />
    </label>
  `;
}

function renderArtifactComponentVisual(component, state) {
  const componentId = typeof component?.id === "string" ? component.id.trim() : "";
  const props = sanitizeArtifactComponentSandboxProps(state?.props || {});
  if (getArtifactComponentRendererSource(component)) {
    return renderArtifactComponentSandboxFrame(component);
  }
  return renderKnownUiComponentFixture(componentId, props);
}

function renderArtifactComponentSandboxFrame(component) {
  const title = readUiComponentString(component?.id) || "ui.component";
  return `
    <iframe
      class="ravi-wa-ui-component-sandbox"
      data-ravi-component-sandbox="true"
      sandbox="allow-scripts"
      title="${escapeAttribute(`Preview ${title}`)}"
    ></iframe>
  `;
}

function hydrateArtifactComponentSandbox(container, component, state) {
  const iframe = container?.querySelector?.("[data-ravi-component-sandbox]");
  if (!(iframe instanceof HTMLIFrameElement)) return;
  const source = getArtifactComponentRendererSource(component);
  if (!source?.js) return;
  iframe.srcdoc = buildArtifactComponentSandboxSrcdoc({
    component,
    props: sanitizeArtifactComponentSandboxProps(state?.props || {}),
    source,
  });
}

function sanitizeArtifactComponentSandboxProps(props) {
  const normalized = cloneComponentProps(props);
  normalizeArtifactComponentSandboxImageSrc(normalized, "previewSrc");
  if (
    normalized.mediaPreview &&
    typeof normalized.mediaPreview === "object" &&
    !Array.isArray(normalized.mediaPreview)
  ) {
    normalized.mediaPreview = { ...normalized.mediaPreview };
    normalizeArtifactComponentSandboxImageSrc(normalized.mediaPreview, "src");
  }
  return normalized;
}

function normalizeArtifactComponentSandboxImageSrc(target, key) {
  const src = readUiComponentString(target?.[key]);
  if (!src || isSafeUiComponentImagePreviewSrc(src)) return;
  target[key] = "";
}

function getArtifactComponentRendererSource(component) {
  const renderers = Array.isArray(component?.renderers) ? component.renderers : [];
  const renderer =
    renderers.find((item) => item?.surface === "wa-overlay" && item?.source?.js) ||
    renderers.find((item) => item?.source?.js) ||
    null;
  if (!renderer?.source || typeof renderer.source !== "object") return null;
  const js = readUiComponentString(renderer.source.js);
  const css = readUiComponentString(renderer.source.css) || "";
  if (!js) return null;
  return { js, css };
}

function buildArtifactComponentSandboxSrcdoc({ component, props, source }) {
  const propsJson = JSON.stringify(props || {}).replace(/</g, "\\u003c");
  const componentId = readUiComponentString(component?.id) || "ui.component";
  const css = String(source.css || "").replace(/<\/style/gi, "<\\/style");
  const js = String(source.js || "").replace(/<\/script/gi, "<\\/script");
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'" />
    <style>
      :root { color-scheme: dark; }
      html, body { width: 100%; min-height: 100%; margin: 0; background: transparent; color: #e9edef; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
      * { box-sizing: border-box; }
      #root { width: 100%; min-height: 100%; display: grid; place-items: center; }
      ${css}
    </style>
  </head>
  <body>
    <main id="root" data-component="${escapeAttribute(componentId)}"></main>
    <script type="application/json" id="ravi-props">${propsJson}</script>
    <script>
      (() => {
        const root = document.getElementById("root");
        const props = JSON.parse(document.getElementById("ravi-props")?.textContent || "{}");
        const api = {
          emit(type, payload) {
            parent.postMessage({ source: "ravi-ui-component", component: ${JSON.stringify(componentId)}, type, payload: payload ?? null }, "*");
          }
        };
        try {
          ${js}
          const renderer = typeof render === "function" ? render : window.render;
          if (typeof renderer === "function") {
            renderer(root, props, api);
          }
        } catch (error) {
          root.innerHTML = '<pre style="white-space:pre-wrap;margin:0;padding:12px;color:#ffb4ab;font:12px ui-monospace,monospace;"></pre>';
          root.firstElementChild.textContent = error && error.stack ? error.stack : String(error);
        }
      })();
    </script>
  </body>
</html>`;
}

function renderKnownUiComponentFixture(componentId, props) {
  if (componentId === "artifact.card") return renderUiComponentArtifactCard(props);
  if (componentId === "artifact.notification") return renderUiComponentArtifactNotification(props);
  return "";
}

function renderUiComponentArtifactCard(props) {
  const tone = normalizeUiComponentTone(props?.tone || props?.status || "completed");
  const title = typeof props?.title === "string" && props.title.trim() ? props.title.trim() : "Artifact";
  const summary = typeof props?.summary === "string" && props.summary.trim() ? props.summary.trim() : "";
  const artifactId =
    typeof props?.artifactId === "string" && props.artifactId.trim()
      ? props.artifactId.trim()
      : "art_demo";
  const kind = typeof props?.kind === "string" && props.kind.trim() ? props.kind.trim() : "artifact";
  const glyph = getArtifactGlyph(kind, props?.mimeType);

  return `
    <article class="ravi-wa-ui-component-artifact-card ravi-wa-ui-component-artifact-card--${escapeAttribute(tone)}">
      <div class="ravi-wa-ui-component-artifact-card__glyph" aria-hidden="true">${escapeHtml(glyph)}</div>
      <div class="ravi-wa-ui-component-artifact-card__body">
        <div class="ravi-wa-ui-component-artifact-card__meta">
          <span>${escapeHtml(kind)}</span>
          <span>${escapeHtml(tone)}</span>
        </div>
        <strong>${escapeHtml(shorten(title, 72))}</strong>
        ${summary ? `<p>${escapeHtml(shorten(summary, 116))}</p>` : ""}
        <code>${escapeHtml(artifactId)}</code>
      </div>
    </article>
  `;
}

function renderUiComponentArtifactNotification(props) {
  const tone = normalizeUiComponentTone(props?.tone || props?.status || "completed");
  const variant = readUiComponentString(props?.variant) || "artifact";
  const title = readUiComponentString(props?.title) || "Artifact notification";
  const summary = readUiComponentString(props?.summary) || "";
  const artifactId = readUiComponentString(props?.artifactId) || "art_demo";
  const kind = readUiComponentString(props?.kind) || "artifact";
  const provider = readUiComponentString(props?.provider);
  const model = readUiComponentString(props?.model);
  const updatedLabel = readUiComponentString(props?.updatedLabel) || "agora";
  const previewSrc = getUiComponentNotificationPreviewSrc(props);
  const previewAlt = readUiComponentString(props?.previewAlt) || title;
  const meta = [kind, provider, model].filter(Boolean).join(" · ");
  const progress =
    tone === "running" || tone === "pending"
      ? `<div class="ravi-wa-ui-component-artifact-notification__progress" aria-hidden="true"></div>`
      : "";
  let preview = "";
  if (previewSrc) {
    preview = `
      <div class="ravi-wa-ui-component-artifact-notification__preview ravi-wa-ui-component-artifact-notification__preview--image">
        <img src="${escapeAttribute(previewSrc)}" alt="${escapeAttribute(previewAlt)}" loading="lazy" decoding="async" />
      </div>
    `;
  } else if (variant !== "image") {
    preview = `
      <div class="ravi-wa-ui-component-artifact-notification__preview ravi-wa-ui-component-artifact-notification__preview--empty">
        <span>${escapeHtml(variant)}</span>
        <strong>${escapeHtml(kind)}</strong>
      </div>
    `;
  }

  return `
    <article class="ravi-wa-ui-component-artifact-notification ravi-wa-ui-component-artifact-notification--${escapeAttribute(tone)} ravi-wa-ui-component-artifact-notification--variant-${escapeAttribute(variant.replace(/[^a-z0-9_-]+/gi, "-").toLowerCase())}">
      ${progress}
      ${preview}
      <div class="ravi-wa-ui-component-artifact-notification__body">
        <div class="ravi-wa-ui-component-artifact-notification__meta">
          <span>${escapeHtml(meta || variant)}</span>
          <span>${escapeHtml(updatedLabel)}</span>
        </div>
        <strong>${escapeHtml(shorten(title, 72))}</strong>
        ${summary ? `<p>${escapeHtml(shorten(summary, 132))}</p>` : ""}
        <div class="ravi-wa-ui-component-artifact-notification__footer">
          <code>${escapeHtml(artifactId)}</code>
          <span>${escapeHtml(tone)}</span>
        </div>
      </div>
    </article>
  `;
}

function getUiComponentNotificationPreviewSrc(props) {
  const mediaPreview = props?.mediaPreview && typeof props.mediaPreview === "object" ? props.mediaPreview : null;
  const direct = readUiComponentString(props?.previewSrc);
  const nested = readUiComponentString(mediaPreview?.src);
  const src = direct || nested;
  if (!isSafeUiComponentImagePreviewSrc(src)) return null;
  const variant = readUiComponentString(props?.variant);
  const mimeType = readUiComponentString(props?.mimeType);
  const mediaType = readUiComponentString(mediaPreview?.type);
  if (variant === "image" || mediaType === "image" || mimeType?.startsWith("image/")) return src;
  return null;
}

function isSafeUiComponentImagePreviewSrc(value) {
  if (!value) return false;
  if (value === "blob:runtime-placeholder") return false;
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif|svg\+xml);/i.test(value)) return true;
  if (/^blob:/i.test(value)) return true;
  return false;
}

function readUiComponentString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeUiComponentTone(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return ["pending", "running", "completed", "failed", "archived"].includes(normalized)
    ? normalized
    : "completed";
}

function getArtifactComponentPreviewState(data) {
  if (!data?.componentPreview) return null;
  const key = data.artifactId || data.id || data.componentPreview.id || "component";
  const existing = artifactComponentPreviewStateByArtifactId.get(key);
  if (existing) return existing;
  const fixtures = getArtifactComponentFixtures(data.componentPreview);
  const fixture = fixtures[0] || null;
  const state = {
    fixtureIndex: 0,
    props: cloneComponentProps(fixture?.props),
  };
  artifactComponentPreviewStateByArtifactId.set(key, state);
  return state;
}

function getArtifactComponentFixtures(component) {
  return Array.isArray(component?.fixtures) ? component.fixtures.filter(Boolean).slice(0, 12) : [];
}

function cloneComponentProps(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return { ...value };
  }
}

function getArtifactComponentPropSchemas(component) {
  const propsSchema = component?.propsSchema;
  if (!propsSchema || typeof propsSchema !== "object") return {};
  const properties = propsSchema.properties;
  return properties && typeof properties === "object" && !Array.isArray(properties)
    ? properties
    : {};
}

function getArtifactComponentPropSchema(component, propName) {
  return getArtifactComponentPropSchemas(component)[propName] || null;
}

function readArtifactComponentControlValue(control, propSchema) {
  const schema = propSchema && typeof propSchema === "object" ? propSchema : {};
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (control instanceof HTMLInputElement && control.type === "checkbox") {
    return control.checked;
  }
  if (type === "number" || type === "integer") {
    const parsed = Number(control.value);
    if (!Number.isFinite(parsed)) return 0;
    return type === "integer" ? Math.trunc(parsed) : parsed;
  }
  return control.value;
}

function renderArtifactComponentChips(label, values) {
  const list = Array.isArray(values) ? values.filter(Boolean).slice(0, 12) : [];
  if (!list.length) return "";
  return `
    <div class="ravi-wa-artifact-modal__component-chips">
      <span>${escapeHtml(label)}</span>
      ${list.map((value) => `<code>${escapeHtml(String(value))}</code>`).join("")}
    </div>
  `;
}

function buildArtifactModalMetaRows(data) {
  const rows = [
    ["id", data.id],
    ["kind", data.kind],
    ["status", data.status || data.lifecycle],
    ["mime", data.mimeType],
    ["provider", [data.provider, data.model].filter(Boolean).join(" / ")],
    ["size", typeof data.sizeBytes === "number" ? formatCompactBytes(data.sizeBytes) : null],
    ["path", data.path],
    ["blob", data.blobPath],
    ["uri", data.uri],
    ["session", data.sessionName || data.sessionKey],
    ["task", data.taskTitle || data.taskId],
    ["agent", data.agentName || data.agentId],
    ["updated", data.updatedAt ? formatTimestampLong(data.updatedAt) : null],
  ].filter(([, value]) => value !== null && value !== undefined && value !== "");

  const metadata =
    data.metadata && typeof data.metadata === "object"
      ? formatArtifactModalJson(data.metadata)
      : null;
  if (metadata) rows.push(["metadata", metadata]);

  return rows
    .map(
      ([label, value]) => `
        <div>
          <dt>${escapeHtml(label)}</dt>
          <dd>${escapeHtml(String(value))}</dd>
        </div>
      `,
    )
    .join("");
}

function buildArtifactModalActions(data) {
  const actions = [];
  if (data.taskId) {
    actions.push(
      `<button type="button" data-ravi-artifact-modal-task="${escapeAttribute(data.taskId)}">abrir task</button>`,
    );
  }
  if (data.sessionKey) {
    actions.push(
      `<button type="button" data-ravi-artifact-modal-session="${escapeAttribute(data.sessionKey)}">abrir sessão</button>`,
    );
  }
  for (const [label, value] of [
    ["path", data.path],
    ["blob", data.blobPath],
    ["uri", data.uri],
    ["id", data.id],
  ]) {
    if (!value) continue;
    actions.push(
      `<button type="button" data-ravi-artifact-modal-copy="${escapeAttribute(String(value))}" data-ravi-artifact-modal-copy-label="${escapeAttribute(label)}">copiar ${escapeHtml(label)}</button>`,
    );
  }
  return actions.join("");
}

function formatArtifactModalJson(value) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function clearMessageChips() {
  closeMessagePopover();
  document
    .querySelectorAll(`[${MESSAGE_CHIP_ATTR}]`)
    .forEach((node) => node.remove());
}

function formatChatListBadge(session) {
  const name = shorten(session.sessionName || session.agentId || "session", 16);
  const elapsed = formatSessionElapsedCompact(session);
  return elapsed
    ? `${name} · ${chipActivityLabel(session.live?.activity)} · ${elapsed}`
    : `${name} · ${chipActivityLabel(session.live?.activity)}`;
}

function formatSessionElapsedCompact(session) {
  const timestamp = getSessionElapsedTimestamp(session);
  return formatElapsedCompact(timestamp);
}

function getSessionElapsedTimestamp(session) {
  const live = session?.live || null;
  const activity = live?.activity || "idle";
  if (activity !== "idle" && activity !== "unknown") {
    return live?.busySince ?? live?.updatedAt ?? session?.updatedAt ?? null;
  }
  return live?.updatedAt ?? session?.updatedAt ?? null;
}

function chipActivityLabel(activity) {
  switch (activity) {
    case "streaming":
      return "live";
    case "thinking":
      return "thinking";
    case "awaiting_approval":
      return "approval";
    case "compacting":
      return "compact";
    case "blocked":
      return "blocked";
    default:
      return "idle";
  }
}

function chipActivityClass(activity) {
  switch (activity) {
    case "streaming":
      return "streaming";
    case "thinking":
      return "thinking";
    case "awaiting_approval":
      return "approval";
    case "compacting":
      return "compacting";
    case "blocked":
      return "blocked";
    default:
      return "idle";
  }
}

function ensurePageBridge() {
  if (document.getElementById(PAGE_BRIDGE_SCRIPT_ID)) return;
  const script = document.createElement("script");
  script.id = PAGE_BRIDGE_SCRIPT_ID;
  script.src = chrome.runtime.getURL("page-bridge.js");
  script.async = false;
  (document.head || document.documentElement).appendChild(script);
}

function requestPageChatInfo() {
  document.dispatchEvent(new CustomEvent(PAGE_CHAT_REQUEST_EVENT));
}

function handlePageChatEvent(event) {
  latestPageChat = event?.detail ?? null;
}

function ensureShell() {
  const existingRoot = document.getElementById(ROOT_ID);
  const shellReady =
    existingRoot?.querySelector?.(`#${DRAWER_ID}`) &&
    existingRoot?.querySelector?.(`#${PANEL_TOGGLE_ID}`) &&
    existingRoot?.querySelector?.(`#${PANEL_RAIL_TOGGLE_ID}`) &&
    existingRoot?.querySelector?.(`#${PROFILE_BUTTON_ID}`) &&
    existingRoot?.querySelector?.(`#${VIBES_BUTTON_ID}`) &&
    existingRoot?.querySelector?.(`#${VIBES_MENU_ID}`) &&
    existingRoot?.querySelector?.(`#${SESSION_SEARCH_BUTTON_ID}`) &&
    existingRoot?.querySelector?.(`#${SESSION_SEARCH_INPUT_ID}`);
  if (shellReady) return;
  existingRoot?.remove();

  const root = document.createElement("div");
  root.id = ROOT_ID;
  root.innerHTML = `
    <div id="${RECENT_STACK_ID}" class="ravi-hidden"></div>
    <button
      id="${PANEL_RAIL_TOGGLE_ID}"
      class="ravi-wa-panel-rail-toggle"
      type="button"
      aria-label="Mostrar painel Ravi"
      title="Mostrar painel Ravi"
    >
      R
    </button>
    <aside id="${DRAWER_ID}">
      <div class="ravi-wa-drawer-header">
        <div class="ravi-wa-drawer-heading">
          <strong id="ravi-wa-overlay-panel-title">Sessões</strong>
          <span id="ravi-wa-overlay-panel-subtitle">cockpit</span>
          <label id="${SESSION_SEARCH_FORM_ID}" class="ravi-wa-header-search ravi-hidden">
            <span class="ravi-wa-visually-hidden">Buscar sessões</span>
            <input
              id="${SESSION_SEARCH_INPUT_ID}"
              type="text"
              placeholder="buscar sessões, agents ou chats"
              autocomplete="off"
            />
          </label>
        </div>
        <div class="ravi-wa-drawer-actions">
          <button
            id="${SESSION_SEARCH_BUTTON_ID}"
            class="ravi-wa-header-search-toggle ravi-hidden"
            type="button"
            aria-expanded="false"
            aria-label="Buscar sessões"
            title="Buscar sessões"
          >
            <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
              <circle cx="8.5" cy="8.5" r="5.25"></circle>
              <path d="M12.5 12.5 L16 16"></path>
            </svg>
          </button>
          <button
            id="${VIBES_BUTTON_ID}"
            class="ravi-wa-vibes-toggle"
            type="button"
            aria-haspopup="menu"
            aria-expanded="false"
            aria-pressed="false"
            aria-label="Abrir vibes"
            title="Abrir vibes"
          >
            <span class="ravi-wa-vibes-toggle__glyph" aria-hidden="true">♪</span>
            <span class="ravi-wa-vibes-toggle__dot" aria-hidden="true"></span>
          </button>
          <button
            id="${PROFILE_BUTTON_ID}"
            class="ravi-wa-profile-toggle"
            type="button"
            aria-haspopup="menu"
            aria-expanded="false"
            title="selecionar profile do Ravi"
          >
            <span class="ravi-wa-profile-toggle__avatar" aria-hidden="true">R</span>
            <span class="ravi-wa-profile-toggle__dot" aria-hidden="true"></span>
          </button>
          <button
            id="${PANEL_TOGGLE_ID}"
            class="ravi-wa-panel-toggle"
            type="button"
            aria-pressed="true"
            aria-label="Ocultar painel Ravi"
            title="Ocultar painel Ravi"
          >
            ×
          </button>
          <div id="${VIBES_MENU_ID}" class="ravi-wa-vibes-menu ravi-hidden" role="menu"></div>
          <div id="${PROFILE_MENU_ID}" class="ravi-wa-profile-menu ravi-hidden" role="menu"></div>
        </div>
      </div>
      <div id="ravi-wa-overlay-body"></div>
    </aside>
  `;
  document.body.appendChild(root);

  if (!shellKeydownListenerAttached) {
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;

      if (openMessageChip) {
        closeMessagePopover();
      }

      if (openArtifactModalData) {
        closeArtifactModal();
      }

      if (taskDetailDrawerOpen) {
        closeTaskDetailDrawer();
      }
    });
    shellKeydownListenerAttached = true;
  }

  document.getElementById(PANEL_TOGGLE_ID)?.addEventListener("click", () => {
    setOverlayPanelVisible(false);
  });
  document.getElementById(PANEL_RAIL_TOGGLE_ID)?.addEventListener("click", () => {
    setOverlayPanelVisible(true);
  });
  document.getElementById(SESSION_SEARCH_BUTTON_ID)?.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (sidebarSearchOpen || sidebarFilter) {
      sidebarFilter = "";
      sidebarSearchOpen = false;
      render(latestSnapshot, detectChatContext());
      return;
    }
    sidebarSearchOpen = true;
    syncSessionSearchControls();
    requestAnimationFrame(() => {
      const input = document.getElementById(SESSION_SEARCH_INPUT_ID);
      if (input instanceof HTMLInputElement) {
        input.focus();
        input.select();
      }
    });
  });
  document.getElementById(SESSION_SEARCH_INPUT_ID)?.addEventListener("input", (event) => {
    sidebarFilter = event.target?.value || "";
    sidebarSearchOpen = true;
    render(latestSnapshot, detectChatContext());
    requestAnimationFrame(() => {
      const input = document.getElementById(SESSION_SEARCH_INPUT_ID);
      if (!(input instanceof HTMLInputElement)) return;
      input.focus();
      input.setSelectionRange(sidebarFilter.length, sidebarFilter.length);
    });
  });
  document.getElementById(SESSION_SEARCH_INPUT_ID)?.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    sidebarFilter = "";
    sidebarSearchOpen = false;
    render(latestSnapshot, detectChatContext());
    document.getElementById(SESSION_SEARCH_BUTTON_ID)?.focus();
  });
  document.getElementById(VIBES_BUTTON_ID)?.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    await handleHeaderVibesClick();
  });
  const profileToggle = document.getElementById(PROFILE_BUTTON_ID);
  profileToggle?.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    vibesMenuOpen = false;
    profileMenuOpen = !profileMenuOpen;
    syncHeaderConfigControls();
    if (profileMenuOpen) {
      await refreshOmniPanel(true);
      syncHeaderConfigControls();
    }
  });
  syncHeaderConfigControls();
}

function handleProfileMenuOutsidePointerDown(event) {
  if (!profileMenuOpen) return;
  const element = resolveEventElement(event.target);
  if (!(element instanceof Element)) return;
  if (element.closest(`#${PROFILE_MENU_ID}, #${PROFILE_BUTTON_ID}`)) return;
  closeProfileMenu();
}

function handleVibesMenuOutsidePointerDown(event) {
  if (!vibesMenuOpen) return;
  const element = resolveEventElement(event.target);
  if (!(element instanceof Element)) return;
  if (element.closest(`#${VIBES_MENU_ID}, #${VIBES_BUTTON_ID}`)) return;
  closeVibesMenu();
}

function handleProfileMenuKeydown(event) {
  if (!profileMenuOpen || event.key !== "Escape") return;
  closeProfileMenu();
}

function handleVibesMenuKeydown(event) {
  if (!vibesMenuOpen || event.key !== "Escape") return;
  closeVibesMenu();
}

function closeProfileMenu() {
  profileMenuOpen = false;
  syncHeaderConfigControls();
}

function closeVibesMenu() {
  vibesMenuOpen = false;
  syncHeaderConfigControls();
}

function syncHeaderConfigControls() {
  syncOverlayPanelChrome();
  syncSessionSearchControls();
  syncHeaderVibesButton();
  syncHeaderProfileButton();
  renderVibesMenu();
  renderProfileMenu();
}

function syncSessionSearchControls() {
  const button = document.getElementById(SESSION_SEARCH_BUTTON_ID);
  const form = document.getElementById(SESSION_SEARCH_FORM_ID);
  const input = document.getElementById(SESSION_SEARCH_INPUT_ID);
  const enabled = activeWorkspace === "ravi";
  const open = enabled && (sidebarSearchOpen || Boolean(sidebarFilter));

  button?.classList.toggle("ravi-hidden", !enabled);
  button?.classList.toggle("ravi-wa-header-search-toggle--active", open);
  button?.setAttribute("aria-expanded", open ? "true" : "false");
  button?.setAttribute(
    "title",
    open ? "Limpar busca de sessões" : "Buscar sessões",
  );
  button?.setAttribute(
    "aria-label",
    open ? "Limpar busca de sessões" : "Buscar sessões",
  );

  form?.classList.toggle("ravi-hidden", !open);
  if (input instanceof HTMLInputElement && input.value !== sidebarFilter) {
    input.value = sidebarFilter;
  }
}

function getVibesApi() {
  return globalThis.__RAVI_WA_VIBES__ || null;
}

function initVibesControls() {
  const api = getVibesApi();
  if (!api?.init) {
    syncHeaderVibesButton();
    return;
  }
  api.onChange?.((status) => {
    vibesStatus = status;
    syncHeaderVibesButton();
    if (vibesMenuOpen && !isVibesVolumeInputFocused()) {
      renderVibesMenu();
    }
  });
  api
    .init({ document })
    .then((status) => {
      vibesStatus = status;
      syncHeaderConfigControls();
      syncVibesFromSnapshot(latestSnapshot, detectChatContext());
    })
    .catch(() => {
      vibesStatus = null;
      syncHeaderConfigControls();
    });
}

function initVibesComposerBridge() {
  document.addEventListener("input", handleVibesComposerInput, true);
}

function handleVibesComposerInput(event) {
  const target = resolveEventElement(event.target);
  const composer = resolveVibesComposerNode(target);
  if (!composer) return;
  syncVibesComposerDraft(composer);
}

function resolveVibesComposerNode(target) {
  if (!(target instanceof HTMLElement)) return null;
  if (target.matches("[data-ravi-session-compose-input]")) return target;
  const overlayInput = target.closest(`#${ROOT_ID} input, #${ROOT_ID} textarea, #${ROOT_ID} [contenteditable="true"]`);
  if (overlayInput) return null;
  const nativeComposer = target.closest("footer [contenteditable='true'], div#main footer div[contenteditable='true']");
  return nativeComposer instanceof HTMLElement ? nativeComposer : null;
}

function syncVibesComposerDraft(composer) {
  const api = getVibesApi();
  if (!api?.syncComposerDraft) return;

  const length = readVibesComposerLength(composer);
  const now = Date.now();
  if (now - lastVibesComposerDraftAt < VIBES_COMPOSER_DRAFT_MIN_INTERVAL_MS && length === lastVibesComposerDraftLength) {
    return;
  }

  lastVibesComposerDraftAt = now;
  lastVibesComposerDraftLength = length;
  vibesStatus = api.syncComposerDraft({
    length,
    context: detectChatContext(),
  });
  syncHeaderVibesButton();
  if (vibesMenuOpen && !isVibesVolumeInputFocused()) {
    renderVibesMenu();
  }
}

function readVibesComposerLength(composer) {
  if (composer instanceof HTMLInputElement || composer instanceof HTMLTextAreaElement) {
    return composer.value.length;
  }
  return (composer.textContent || "").length;
}

async function handleHeaderVibesClick() {
  const api = getVibesApi();
  if (!api) return;
  const status = vibesStatus || api.getStatus?.() || null;
  try {
    if (!status?.enabled || !status?.started) {
      vibesStatus = await api.enableFromUserGesture?.();
      syncVibesFromSnapshot(latestSnapshot, detectChatContext());
      vibesMenuOpen = true;
    } else {
      vibesMenuOpen = !vibesMenuOpen;
    }
    profileMenuOpen = false;
  } catch (error) {
    console.warn("[RaviOverlay] vibes unavailable", error);
    vibesStatus = api.getStatus?.() || null;
    vibesMenuOpen = true;
  }
  syncHeaderConfigControls();
}

function syncHeaderVibesButton() {
  const button = document.getElementById(VIBES_BUTTON_ID);
  if (!(button instanceof HTMLElement)) return;
  const api = getVibesApi();
  const status = vibesStatus || api?.getStatus?.() || null;
  const enabled = Boolean(status?.enabled);
  const audible = Boolean(status?.audible);
  const started = Boolean(status?.started);
  const state = status?.state || "idle";
  button.disabled = !api;
  button.setAttribute("aria-pressed", enabled && started ? "true" : "false");
  button.setAttribute("aria-expanded", vibesMenuOpen ? "true" : "false");
  button.classList.toggle("ravi-wa-vibes-toggle--enabled", enabled);
  button.classList.toggle("ravi-wa-vibes-toggle--audible", audible);
  button.classList.toggle("ravi-wa-vibes-toggle--idle", state === "idle");
  button.classList.toggle("ravi-wa-vibes-toggle--open", vibesMenuOpen);
  button.setAttribute("data-vibes-state", state);
  button.title = !api
    ? "Vibes indisponível"
    : `Vibes · ${enabled ? formatVibesStateLabel(state) : "off"}`;
  button.setAttribute("aria-label", button.title);
}

function syncVibesFromSnapshot(snapshot, context) {
  const api = getVibesApi();
  if (!api?.syncSnapshot || !snapshot?.ok) return;
  vibesStatus = api.syncSnapshot(snapshot, context || detectChatContext());
  if (isVibesVolumeInputFocused()) {
    syncHeaderVibesButton();
  } else {
    syncHeaderConfigControls();
  }
}

function silenceVibes(reason) {
  const api = getVibesApi();
  if (!api?.silence) return;
  api.silence(reason);
  vibesStatus = api.getStatus?.() || null;
  if (isVibesVolumeInputFocused()) {
    syncHeaderVibesButton();
  } else {
    syncHeaderConfigControls();
  }
}

function renderVibesMenu() {
  const menu = document.getElementById(VIBES_MENU_ID);
  if (!(menu instanceof HTMLElement)) return;
  const api = getVibesApi();
  const status = vibesStatus || api?.getStatus?.() || null;
  menu.classList.toggle("ravi-hidden", !vibesMenuOpen);
  if (!vibesMenuOpen) {
    menu.innerHTML = "";
    return;
  }

  const enabled = Boolean(status?.enabled);
  const started = Boolean(status?.started);
  const audible = Boolean(status?.audible);
  const scene = status?.scene || "jazz";
  const visual = status?.visual || {};
  const state = status?.state || "idle";
  const volume = Number.isFinite(Number(status?.volume)) ? Number(status.volume) : 0.18;
  const voices = Array.isArray(status?.voices) ? status.voices : [];
  const sceneLabel = VIBES_SCENES.find((item) => item.id === scene)?.label || scene;
  const intensity = clampPercent(visual.intensity);
  const tension = clampPercent(visual.tension);
  const tempo = clampPercent(visual.cps);
  const phases = ["idle", "prompting", "thinking", "working", "drop", "resolve"];
  const activePhase = visual.phase || "idle";
  const bars = buildVibesBars(visual, state, audible);

  menu.style.setProperty("--ravi-vibes-accent", visual.accent || "#ff8a3d");
  menu.style.setProperty("--ravi-vibes-accent-2", visual.accent2 || "#4a90d9");
  menu.innerHTML = `
    <div class="ravi-wa-vibes-panel" data-scene="${escapeAttribute(scene)}" data-vibes-state="${escapeAttribute(state)}">
      <div class="ravi-wa-vibes-menu__head">
        <span class="ravi-wa-vibes-eq" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
        <div>
          <strong>${escapeHtml(sceneLabel)}</strong>
          <span>${escapeHtml(formatVibesStateLabel(state))}</span>
        </div>
        <button type="button" class="ravi-wa-vibes-play" data-ravi-vibes-power>
          ${escapeHtml(enabled && started ? "stop" : "play")}
        </button>
      </div>
      <div class="ravi-wa-vibes-scenes" role="group" aria-label="scene">
        ${VIBES_SCENES.map((item) => `
          <button
            type="button"
            class="ravi-wa-vibes-scene${item.id === scene ? " ravi-wa-vibes-scene--active" : ""}"
            data-ravi-vibes-scene="${escapeAttribute(item.id)}"
            aria-pressed="${item.id === scene ? "true" : "false"}"
          >${escapeHtml(item.label)}</button>
        `).join("")}
      </div>
      <div class="ravi-wa-vibes-volume">
        <span>vol</span>
        <input type="range" min="0" max="0.3" step="0.01" value="${escapeAttribute(volume.toFixed(2))}" data-ravi-vibes-volume />
        <b>${escapeHtml(String(Math.round((volume / 0.3) * 100)))}</b>
      </div>
      <div class="ravi-wa-vibes-meters">
        ${renderVibesMeter("intensity", intensity)}
        ${renderVibesMeter("tension", tension)}
        ${renderVibesMeter("tempo", tempo)}
      </div>
      <div class="ravi-wa-vibes-phase" aria-hidden="true">
        ${phases.map((phase, index) => `
          ${index ? `<span class="ravi-wa-vibes-phase__sep"></span>` : ""}
          <span class="${phase === activePhase ? "is-active" : ""}" data-phase="${escapeAttribute(phase)}">${escapeHtml(phase)}</span>
        `).join("")}
      </div>
      <div class="ravi-wa-vibes-bars" aria-hidden="true">${bars}</div>
      ${renderVibesVoices(voices)}
      <div class="ravi-wa-vibes-signals">
        <span>${escapeHtml(status?.engine || "native")}</span>
        <span>${escapeHtml(activePhase)}</span>
        <span>${escapeHtml(`${visual.key || "c"}:${visual.scaleMode || "mode"}`)}</span>
        <span>${escapeHtml(status?.bedActive ? "bed on" : "bed off")}</span>
        <span>${escapeHtml(`voices ${voices.length || visual.voices || 1}`)}</span>
        ${status?.profile?.provider ? `<span>${escapeHtml(shorten(status.profile.provider, 12))}</span>` : ""}
        ${status?.profile?.pathBucket ? `<span>${escapeHtml(status.profile.extension || "path")}</span>` : ""}
      </div>
    </div>
  `;

  menu.querySelector("[data-ravi-vibes-power]")?.addEventListener("click", async () => {
    if (!api) return;
    if (enabled && started) {
      vibesStatus = await api.disable?.();
    } else {
      vibesStatus = await api.enableFromUserGesture?.();
      syncVibesFromSnapshot(latestSnapshot, detectChatContext());
    }
    syncHeaderConfigControls();
  });
  menu.querySelectorAll("[data-ravi-vibes-scene]").forEach((button) => {
    button.addEventListener("click", async () => {
      const nextScene = button.getAttribute("data-ravi-vibes-scene");
      if (!nextScene || !api?.setScene) return;
      vibesStatus = await api.setScene(nextScene);
      await api.testAccent?.();
      syncHeaderConfigControls();
    });
  });
  menu.querySelector("[data-ravi-vibes-volume]")?.addEventListener("input", async (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || !api?.setVolume) return;
    vibesStatus = await api.setVolume(target.value);
    syncVibesVolumeLabel(target);
    syncHeaderVibesButton();
  });
}

function renderVibesVoices(voices) {
  const lanes = Array.isArray(voices) ? voices.slice(0, 4) : [];
  if (!lanes.length) return "";
  return `
    <div class="ravi-wa-vibes-voices" aria-label="session voices">
      ${lanes.map((voice) => {
        const role = voice?.role === "primary" ? "main" : "sub";
        const state = voice?.state || "idle";
        const level = Math.max(clampPercent(voice?.intensity), clampPercent(voice?.gain));
        const pan = Number(voice?.pan);
        const panLabel = Number.isFinite(pan) ? `${pan > 0 ? "R" : pan < 0 ? "L" : "C"}${Math.round(Math.abs(pan) * 10)}` : "C0";
        return `
          <div
            class="ravi-wa-vibes-voice ravi-wa-vibes-voice--${escapeAttribute(role)}"
            data-state="${escapeAttribute(state)}"
            style="--voice-accent: ${escapeAttribute(voice?.accent || "var(--ravi-vibes-accent)")}; --voice-level: ${escapeAttribute(`${Math.max(8, level)}%`)}"
          >
            <span class="ravi-wa-vibes-voice__dot" aria-hidden="true"></span>
            <b>${escapeHtml(shorten(voice?.label || role, 18))}</b>
            <em>${escapeHtml(formatVibesStateLabel(state))}</em>
            <i>${escapeHtml(panLabel)}</i>
          </div>
        `;
      }).join("")}
    </div>
  `;
}

function isVibesVolumeInputFocused() {
  const active = document.activeElement;
  return active instanceof HTMLInputElement && active.matches(`#${VIBES_MENU_ID} [data-ravi-vibes-volume]`);
}

function syncVibesVolumeLabel(input) {
  const numeric = Number(input.value);
  const bounded = Number.isFinite(numeric) ? Math.max(0, Math.min(0.3, numeric)) : 0;
  const label = input.parentElement?.querySelector("b");
  if (label) label.textContent = String(Math.round((bounded / 0.3) * 100));
}

function renderVibesMeter(label, percent) {
  const value = Math.round(percent);
  return `
    <div class="ravi-wa-vibes-meter ravi-wa-vibes-meter--${escapeAttribute(label)}">
      <div><span>${escapeHtml(label)}</span><b>${escapeHtml((value / 100).toFixed(2))}</b></div>
      <i><em style="width: ${escapeAttribute(`${value}%`)}"></em></i>
    </div>
  `;
}

function buildVibesBars(visual, state, audible) {
  const base = clampPercent(visual?.signalLevel ?? visual?.intensity ?? 0.12) / 100;
  const tension = clampPercent(visual?.tension ?? 0) / 100;
  const tempo = clampPercent(visual?.cps ?? 0.45) / 100;
  const seed = String(state || "idle").split("").reduce((sum, char) => sum + char.charCodeAt(0), 0);
  return Array.from({ length: 18 }, (_, index) => {
    const wave = Math.sin((seed + index * 7) * 0.72) * 0.5 + 0.5;
    const motion = audible ? 0.18 : 0.06;
    const height = Math.max(10, Math.min(100, Math.round((0.18 + base * 0.58 + wave * 0.24 + tension * 0.16 + tempo * motion) * 100)));
    return `<i style="height: ${escapeAttribute(`${height}%`)}"></i>`;
  }).join("");
}

function clampPercent(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.max(0, Math.min(100, Math.round(numeric * 100)));
}

function formatVibesStateLabel(state) {
  switch (state) {
    case "queued":
      return "fila";
    case "thinking":
      return "pensando";
    case "tooling":
      return "tool";
    case "responding":
      return "respondendo";
    case "awaiting-approval":
      return "aprovação";
    case "compacting":
      return "compactando";
    case "failed":
      return "falhou";
    case "interrupted":
      return "interrompido";
    default:
      return "idle";
  }
}

function syncOverlayPanelChrome() {
  const root = document.getElementById(ROOT_ID);
  const drawer = document.getElementById(DRAWER_ID);
  const railToggle = document.getElementById(PANEL_RAIL_TOGGLE_ID);
  const headerToggle = document.getElementById(PANEL_TOGGLE_ID);
  root?.classList.toggle("ravi-wa-overlay-root--collapsed", !overlayPanelVisible);
  root?.setAttribute("data-panel-visible", overlayPanelVisible ? "true" : "false");
  drawer?.classList.toggle("ravi-hidden", !overlayPanelVisible);
  railToggle?.classList.toggle("ravi-hidden", overlayPanelVisible);
  if (headerToggle) {
    headerToggle.setAttribute("aria-pressed", overlayPanelVisible ? "true" : "false");
    headerToggle.textContent = "×";
    headerToggle.title = "Ocultar painel Ravi";
  }
}

function setOverlayPanelVisible(visible) {
  overlayPanelVisible = Boolean(visible);
  if (!overlayPanelVisible) {
    profileMenuOpen = false;
    vibesMenuOpen = false;
    closeMessagePopover();
  }
  persistOverlayPanelVisible(overlayPanelVisible);
  syncOverlayPanelChrome();
  syncLayoutChrome();
}

function syncHeaderProfileButton() {
  const button = document.getElementById(PROFILE_BUTTON_ID);
  if (!(button instanceof HTMLElement)) return;
  const instance = getHeaderPreferredInstance();
  const status = instance ? formatOmniInstanceStatus(instance) : "offline";
  const label = instance?.profileName || instance?.name || "R";
  button.setAttribute("aria-expanded", profileMenuOpen ? "true" : "false");
  button.setAttribute("title", instance ? buildProfileInstanceTitle(instance) : "selecionar profile do Ravi");
  button.classList.toggle("ravi-wa-profile-toggle--open", profileMenuOpen);
  button.classList.toggle("ravi-wa-profile-toggle--connected", Boolean(instance?.isConnected));
  button.classList.toggle("ravi-wa-profile-toggle--active", Boolean(instance?.isActive && !instance?.isConnected));
  const avatar = button.querySelector(".ravi-wa-profile-toggle__avatar");
  if (avatar) avatar.textContent = buildProfileAvatarText(label);
  const dot = button.querySelector(".ravi-wa-profile-toggle__dot");
  if (dot instanceof HTMLElement) {
    dot.className = `ravi-wa-profile-toggle__dot ravi-wa-profile-toggle__dot--${status}`;
  }
}

function renderProfileMenu() {
  const menu = document.getElementById(PROFILE_MENU_ID);
  if (!(menu instanceof HTMLElement)) return;
  menu.classList.toggle("ravi-hidden", !profileMenuOpen);
  if (!profileMenuOpen) {
    menu.innerHTML = "";
    return;
  }

  const instances = Array.isArray(latestOmniPanel?.instances)
    ? latestOmniPanel.instances
    : [];
  const preferred = getHeaderPreferredInstance();
  const rows = instances.length
    ? instances.map((instance) => renderProfileInstanceRow(instance, preferred)).join("")
    : `<p class="ravi-wa-profile-menu__empty">${escapeHtml(omniPanelInFlight ? "carregando profiles..." : "nenhuma instância configurada")}</p>`;

  menu.innerHTML = `
    <div class="ravi-wa-profile-menu__head">
      <div>
        <strong>profile</strong>
        <span>${escapeHtml(preferred ? formatProfileInstanceSummary(preferred) : "sem profile selecionado")}</span>
      </div>
      <button type="button" data-ravi-profile-refresh title="Atualizar profiles">atualizar</button>
    </div>
    <div class="ravi-wa-profile-menu__rows">
      ${rows}
    </div>
  `;

  menu.querySelector("[data-ravi-profile-refresh]")?.addEventListener("click", async () => {
    await refreshOmniPanel(true);
    syncHeaderConfigControls();
  });
  menu.querySelectorAll("[data-ravi-profile-instance]").forEach((button) => {
    button.addEventListener("click", async () => {
      const instanceId = button.getAttribute("data-ravi-profile-instance");
      if (!instanceId) return;
      await selectPreferredProfileInstance(instanceId);
    });
  });
}

function renderProfileInstanceRow(instance, preferred) {
  const id = instance?.id || instance?.name || instance?.instanceId;
  if (!id) return "";
  const selected = preferred && [preferred.id, preferred.name, preferred.instanceId].includes(id);
  const status = formatOmniInstanceStatus(instance);
  const title = buildProfileInstanceTitle(instance);
  return `
    <button
      type="button"
      class="ravi-wa-profile-row${selected ? " ravi-wa-profile-row--selected" : ""}"
      data-ravi-profile-instance="${escapeAttribute(id)}"
      aria-pressed="${selected ? "true" : "false"}"
      title="${escapeAttribute(title)}"
    >
      <span class="ravi-wa-profile-row__dot ravi-wa-profile-row__dot--${escapeAttribute(status)}" aria-hidden="true"></span>
      <span class="ravi-wa-profile-row__body">
        <strong>${escapeHtml(shorten(instance.profileName || instance.name || id, 24))}</strong>
        <small>${escapeHtml(formatProfileInstanceSummary(instance))}</small>
      </span>
      <span class="ravi-wa-profile-row__state">${escapeHtml(status)}</span>
    </button>
  `;
}

async function selectPreferredProfileInstance(instanceId) {
  preferredOmniInstance = instanceId;
  persistPreferredOmniInstance(instanceId);
  selectedOmniChatId = null;
  selectedOmniSessionKey = null;
  selectedOmniRouteAgentId = null;
  syncHeaderConfigControls();
  await refreshOmniPanel(true);
  if (activeWorkspace === "omni") {
    render();
  } else {
    syncHeaderConfigControls();
  }
}

function getHeaderPreferredInstance() {
  const instances = Array.isArray(latestOmniPanel?.instances)
    ? latestOmniPanel.instances
    : [];
  const panelPreferred = latestOmniPanel?.preferredInstance || null;
  const stored = preferredOmniInstance;
  return (
    (panelPreferred && matchProfileInstance(panelPreferred, stored)
      ? panelPreferred
      : null) ||
    instances.find((instance) => matchProfileInstance(instance, stored)) ||
    panelPreferred ||
    null
  );
}

function matchProfileInstance(instance, value) {
  if (!instance || !value) return false;
  return [instance.id, instance.name, instance.instanceId].filter(Boolean).includes(value);
}

function buildProfileInstanceTitle(instance) {
  if (!instance) return "";
  return [
    instance.profileName,
    instance.name,
    instance.phone || instance.ownerIdentifier,
    instance.channel,
    formatOmniInstanceStatus(instance),
  ]
    .filter(Boolean)
    .join(" · ");
}

function formatProfileInstanceSummary(instance) {
  if (!instance) return "-";
  return [
    instance.name,
    instance.phone || shorten(instance.ownerIdentifier || "", 18),
    instance.channel,
  ]
    .filter(Boolean)
    .join(" · ");
}

function buildProfileAvatarText(value) {
  const raw = String(value || "R").trim();
  const tokens = raw.split(/\s+/).filter(Boolean);
  const initials = tokens.length > 1
    ? `${tokens[0][0] || ""}${tokens[1][0] || ""}`
    : raw.slice(0, 2);
  return initials.toUpperCase();
}

function syncLayoutChrome() {
  ensureShell();
  const root = document.getElementById(ROOT_ID);
  const drawer = document.getElementById(DRAWER_ID);
  const sidePane = getWhatsAppPane("side");
  const mainPane = getWhatsAppPane("main");
  const host = sidePane && mainPane ? findLayoutHost(sidePane, mainPane) : null;
  if (!root || !drawer || !sidePane || !mainPane || !host) {
    syncNativeSidebarResizeControl(null, null, { hidden: true });
    syncNativeSidebarCollapseToggle(null, null, { hidden: true });
    return;
  }
  const sideBranch = findDirectChildBranch(host, sidePane);
  const mainBranch = findDirectChildBranch(host, mainPane);

  if (currentLayoutHost && currentLayoutHost !== host) {
    currentLayoutHost.classList.remove(LAYOUT_HOST_CLASS);
  }
  if (currentLayoutMain && currentLayoutMain !== mainPane) {
    currentLayoutMain.classList.remove(MAIN_PANE_CLASS);
  }
  if (currentLayoutSideBranch && currentLayoutSideBranch !== sideBranch) {
    currentLayoutSideBranch.classList.remove(LAYOUT_BRANCH_HIDDEN_CLASS);
  }
  if (currentLayoutMainBranch && currentLayoutMainBranch !== mainBranch) {
    currentLayoutMainBranch.classList.remove(LAYOUT_BRANCH_HIDDEN_CLASS);
  }

  if (root.parentElement !== host) {
    host.appendChild(root);
  }
  if (root !== host.lastElementChild) {
    host.appendChild(root);
  }

  root.classList.add(LAYOUT_CLASS);
  root.classList.toggle("ravi-wa-overlay-root--collapsed", !overlayPanelVisible);
  host.classList.add(LAYOUT_HOST_CLASS);
  mainPane.classList.add(MAIN_PANE_CLASS);
  root.setAttribute("data-workspace", activeWorkspace);
  root.setAttribute("data-panel-visible", overlayPanelVisible ? "true" : "false");
  host.setAttribute("data-ravi-workspace", overlayPanelVisible ? activeWorkspace : "ravi");
  const fullWorkspace = overlayPanelVisible && (
    activeWorkspace === "omni" ||
    activeWorkspace === "crm" ||
    activeWorkspace === "tasks" ||
    activeWorkspace === "insights"
  );
  mainPane.classList.toggle(MAIN_PANE_HIDDEN_CLASS, fullWorkspace);
  sideBranch?.classList.toggle(LAYOUT_BRANCH_HIDDEN_CLASS, fullWorkspace);
  mainBranch?.classList.toggle(LAYOUT_BRANCH_HIDDEN_CLASS, fullWorkspace);
  drawer.classList.toggle("ravi-hidden", !overlayPanelVisible);
  document.getElementById(PANEL_RAIL_TOGGLE_ID)?.classList.toggle("ravi-hidden", overlayPanelVisible);
  syncNativeSidebarResizeControl(host, sideBranch, { hidden: fullWorkspace });
  syncNativeSidebarCollapseToggle(host, sideBranch, { hidden: fullWorkspace });

  currentLayoutHost = host;
  currentLayoutMain = mainPane;
  currentLayoutSideBranch = sideBranch;
  currentLayoutMainBranch = mainBranch;
  syncWorkspaceLauncher();
}

function syncNativeSidebarResizeControl(host, sideBranch, options = {}) {
  const handle = ensureNativeSidebarResizeHandle();
  const invalidTarget =
    !(host instanceof HTMLElement) ||
    !(sideBranch instanceof HTMLElement);
  const resized =
    nativeSidebarWidth !== null &&
    nativeSidebarWidth !== undefined;

  if (currentNativeSidebarBranch && currentNativeSidebarBranch !== sideBranch) {
    clearNativeSidebarWidthStyles(currentNativeSidebarBranch);
  }

  if (host instanceof HTMLElement) {
    host.setAttribute(
      "data-ravi-native-sidebar-resized",
      resized ? "true" : "false",
    );
    host.setAttribute(
      "data-ravi-native-sidebar-collapsed",
      nativeSidebarCollapsed ? "true" : "false",
    );
  }

  // Apply width/collapse styling whenever we have a valid target, even if the
  // drag handle itself is hidden (e.g. while collapsed) so the 0-width state
  // still materializes on the pane.
  if (!invalidTarget) {
    currentNativeSidebarBranch = sideBranch;
    applyNativeSidebarWidth(sideBranch, host);
  }

  const hidden =
    Boolean(options.hidden) ||
    invalidTarget ||
    nativeSidebarCollapsed ||
    window.innerWidth < 760;

  if (hidden) {
    handle.classList.add("ravi-hidden");
    handle.classList.remove("ravi-wa-native-sidebar-resize-handle--resized");
    handle.removeAttribute("aria-valuenow");
    return;
  }

  const sideRect = sideBranch.getBoundingClientRect();
  const bounds = resolveNativeSidebarWidthBounds(host);
  handle.classList.remove("ravi-hidden");
  handle.classList.toggle(
    "ravi-wa-native-sidebar-resize-handle--resized",
    resized,
  );
  handle.style.left = `${Math.round(sideRect.right)}px`;
  handle.style.top = `${Math.round(sideRect.top)}px`;
  handle.style.height = `${Math.max(0, Math.round(sideRect.height))}px`;
  handle.setAttribute("aria-valuemin", String(bounds.min));
  handle.setAttribute("aria-valuemax", String(bounds.max));
  handle.setAttribute("aria-valuenow", String(Math.round(sideRect.width)));
}

function ensureNativeSidebarResizeHandle() {
  let handle = document.getElementById(NATIVE_SIDEBAR_RESIZE_HANDLE_ID);
  if (handle instanceof HTMLElement) return handle;

  handle = document.createElement("div");
  handle.id = NATIVE_SIDEBAR_RESIZE_HANDLE_ID;
  handle.className = "ravi-wa-native-sidebar-resize-handle ravi-hidden";
  handle.setAttribute("role", "separator");
  handle.setAttribute("aria-orientation", "vertical");
  handle.setAttribute("aria-label", "Redimensionar lista de chats");
  handle.setAttribute("tabindex", "0");
  handle.setAttribute("title", "Arraste para redimensionar a lista de chats. Duplo clique para resetar.");
  handle.innerHTML = `<span aria-hidden="true"></span>`;
  handle.addEventListener("pointerdown", handleNativeSidebarResizePointerDown);
  handle.addEventListener("dblclick", handleNativeSidebarResizeDoubleClick);
  handle.addEventListener("keydown", handleNativeSidebarResizeKeydown);
  document.body.appendChild(handle);
  return handle;
}

function handleNativeSidebarResizePointerDown(event) {
  const handle = document.getElementById(NATIVE_SIDEBAR_RESIZE_HANDLE_ID);
  if (!(handle instanceof HTMLElement)) return;
  if (!(currentLayoutHost instanceof HTMLElement)) return;
  if (!(currentNativeSidebarBranch instanceof HTMLElement)) return;

  event.preventDefault();
  event.stopPropagation();

  const sideRect = currentNativeSidebarBranch.getBoundingClientRect();
  const direction = resolveNativeSidebarResizeDirection(currentNativeSidebarBranch);
  nativeSidebarResizeState = {
    startX: event.clientX,
    startWidth: sideRect.width,
    direction,
    host: currentLayoutHost,
    branch: currentNativeSidebarBranch,
  };
  handle.classList.add("ravi-wa-native-sidebar-resize-handle--active");
  document.body.classList.add("ravi-wa-native-sidebar-resizing");
  window.addEventListener("pointermove", handleNativeSidebarResizePointerMove, true);
  window.addEventListener("pointerup", finishNativeSidebarResize, true);
  window.addEventListener("pointercancel", finishNativeSidebarResize, true);
}

function handleNativeSidebarResizePointerMove(event) {
  if (!nativeSidebarResizeState) return;
  event.preventDefault();
  const nextWidth =
    nativeSidebarResizeState.startWidth +
    (event.clientX - nativeSidebarResizeState.startX) *
      nativeSidebarResizeState.direction;
  setNativeSidebarWidth(nextWidth, nativeSidebarResizeState.host, nativeSidebarResizeState.branch, {
    persist: false,
  });
}

function finishNativeSidebarResize() {
  if (!nativeSidebarResizeState) return;
  persistNativeSidebarWidth(nativeSidebarWidth);
  nativeSidebarResizeState = null;
  document.body.classList.remove("ravi-wa-native-sidebar-resizing");
  document
    .getElementById(NATIVE_SIDEBAR_RESIZE_HANDLE_ID)
    ?.classList.remove("ravi-wa-native-sidebar-resize-handle--active");
  window.removeEventListener("pointermove", handleNativeSidebarResizePointerMove, true);
  window.removeEventListener("pointerup", finishNativeSidebarResize, true);
  window.removeEventListener("pointercancel", finishNativeSidebarResize, true);
}

function handleNativeSidebarResizeDoubleClick(event) {
  event.preventDefault();
  event.stopPropagation();
  resetNativeSidebarWidth();
}

function handleNativeSidebarResizeKeydown(event) {
  if (!(currentLayoutHost instanceof HTMLElement)) return;
  if (!(currentNativeSidebarBranch instanceof HTMLElement)) return;

  const direction = resolveNativeSidebarResizeDirection(currentNativeSidebarBranch);
  const currentWidth = currentNativeSidebarBranch.getBoundingClientRect().width;
  if (event.key === "Home" || event.key === "Escape") {
    event.preventDefault();
    resetNativeSidebarWidth();
    return;
  }
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;

  event.preventDefault();
  const step = event.shiftKey ? 32 : 16;
  const delta = event.key === "ArrowRight" ? step : -step;
  setNativeSidebarWidth(
    currentWidth + delta * direction,
    currentLayoutHost,
    currentNativeSidebarBranch,
  );
}

function setNativeSidebarWidth(width, host, sideBranch, options = {}) {
  if (!(host instanceof HTMLElement) || !(sideBranch instanceof HTMLElement)) return;
  nativeSidebarWidth = clampNativeSidebarWidth(width, host);
  applyNativeSidebarWidth(sideBranch, host);
  syncNativeSidebarResizeControl(host, sideBranch);
  if (options.persist !== false) {
    persistNativeSidebarWidth(nativeSidebarWidth);
  }
}

function resetNativeSidebarWidth() {
  nativeSidebarWidth = null;
  persistNativeSidebarWidth(null);
  clearNativeSidebarWidthStyles(currentNativeSidebarBranch);
  syncNativeSidebarResizeControl(currentLayoutHost, currentLayoutSideBranch);
}

function applyNativeSidebarWidth(sideBranch, host) {
  if (!(sideBranch instanceof HTMLElement)) return;

  // Glide on toggle/reset, but never during an active drag (must track cursor 1:1).
  sideBranch.style.transition = nativeSidebarResizeState
    ? "none"
    : NATIVE_SIDEBAR_WIDTH_TRANSITION;

  if (nativeSidebarCollapsed) {
    const width = `${NATIVE_SIDEBAR_COLLAPSED_WIDTH}px`;
    sideBranch.setAttribute("data-ravi-native-sidebar-collapsed", "true");
    sideBranch.removeAttribute("data-ravi-native-sidebar-width");
    sideBranch.style.flex = `0 0 ${width}`;
    sideBranch.style.width = width;
    sideBranch.style.minWidth = width;
    sideBranch.style.maxWidth = width;
    sideBranch.style.overflow = "hidden";
    return;
  }

  sideBranch.removeAttribute("data-ravi-native-sidebar-collapsed");
  sideBranch.style.removeProperty("overflow");

  if (nativeSidebarWidth === null || nativeSidebarWidth === undefined) {
    // Reset to natural width but keep the transition so the glide still plays.
    sideBranch.removeAttribute("data-ravi-native-sidebar-width");
    sideBranch.style.removeProperty("flex");
    sideBranch.style.removeProperty("width");
    sideBranch.style.removeProperty("min-width");
    sideBranch.style.removeProperty("max-width");
    return;
  }

  const boundedWidth = clampNativeSidebarWidth(nativeSidebarWidth, host);
  const width = `${boundedWidth}px`;
  sideBranch.setAttribute("data-ravi-native-sidebar-width", String(boundedWidth));
  sideBranch.style.flex = `0 0 ${width}`;
  sideBranch.style.width = width;
  sideBranch.style.minWidth = width;
  sideBranch.style.maxWidth = width;
}

function clearNativeSidebarWidthStyles(sideBranch) {
  if (!(sideBranch instanceof HTMLElement)) return;
  sideBranch.removeAttribute("data-ravi-native-sidebar-width");
  sideBranch.removeAttribute("data-ravi-native-sidebar-collapsed");
  sideBranch.style.removeProperty("flex");
  sideBranch.style.removeProperty("width");
  sideBranch.style.removeProperty("min-width");
  sideBranch.style.removeProperty("max-width");
  sideBranch.style.removeProperty("overflow");
  sideBranch.style.removeProperty("transition");
}

function syncNativeSidebarCollapseToggle(host, sideBranch, options = {}) {
  const toggle = ensureNativeSidebarCollapseToggle();
  const invalidTarget =
    !(host instanceof HTMLElement) ||
    !(sideBranch instanceof HTMLElement);
  const hidden =
    Boolean(options.hidden) ||
    invalidTarget ||
    window.innerWidth < 760;

  if (hidden) {
    toggle.classList.add("ravi-hidden");
    return;
  }

  toggle.classList.remove("ravi-hidden");
  toggle.classList.toggle(
    "ravi-wa-native-sidebar-collapse-toggle--collapsed",
    nativeSidebarCollapsed,
  );
  toggle.setAttribute("aria-expanded", nativeSidebarCollapsed ? "false" : "true");
  const label = nativeSidebarCollapsed
    ? "Expandir lista de chats"
    : "Estreitar lista de chats";
  toggle.setAttribute("aria-label", label);
  toggle.setAttribute("title", label);
  const glyph = toggle.firstElementChild;
  if (glyph) glyph.textContent = nativeSidebarCollapsed ? "»" : "«";

  const sideRect = sideBranch.getBoundingClientRect();
  const centerY = Math.round(sideRect.top + sideRect.height / 2);
  toggle.style.top = `${centerY}px`;
  toggle.style.left = `${Math.round(sideRect.right)}px`;
}

function ensureNativeSidebarCollapseToggle() {
  let toggle = document.getElementById(NATIVE_SIDEBAR_COLLAPSE_TOGGLE_ID);
  if (toggle instanceof HTMLElement) return toggle;

  toggle = document.createElement("button");
  toggle.id = NATIVE_SIDEBAR_COLLAPSE_TOGGLE_ID;
  toggle.type = "button";
  toggle.className = "ravi-wa-native-sidebar-collapse-toggle ravi-hidden";
  toggle.setAttribute("aria-label", "Recolher lista de chats");
  toggle.setAttribute("title", "Recolher lista de chats");
  toggle.innerHTML = `<span aria-hidden="true">«</span>`;
  toggle.addEventListener("click", handleNativeSidebarCollapseToggleClick);
  document.body.appendChild(toggle);
  return toggle;
}

function handleNativeSidebarCollapseToggleClick(event) {
  event.preventDefault();
  event.stopPropagation();
  toggleNativeSidebarCollapsed();
}

function toggleNativeSidebarCollapsed(force) {
  const next = typeof force === "boolean" ? force : !nativeSidebarCollapsed;
  if (next === nativeSidebarCollapsed) return;
  nativeSidebarCollapsed = next;
  persistNativeSidebarCollapsed(next);
  syncLayoutChrome();
}

function resolveNativeSidebarResizeDirection(sideBranch) {
  const sideRect = sideBranch?.getBoundingClientRect?.();
  const mainRect = currentLayoutMainBranch?.getBoundingClientRect?.();
  if (!sideRect || !mainRect) return 1;
  return sideRect.left <= mainRect.left ? 1 : -1;
}

function clampNativeSidebarWidth(width, host) {
  const numeric = Number(width);
  const bounds = resolveNativeSidebarWidthBounds(host);
  if (!Number.isFinite(numeric)) return bounds.min;
  return Math.max(bounds.min, Math.min(bounds.max, Math.round(numeric)));
}

function resolveNativeSidebarWidthBounds(host) {
  const hostWidth =
    host instanceof HTMLElement
      ? host.getBoundingClientRect().width
      : window.innerWidth;
  const overlayRoot = document.getElementById(ROOT_ID);
  const overlayWidth =
    overlayPanelVisible && overlayRoot instanceof HTMLElement
      ? overlayRoot.getBoundingClientRect().width
      : 0;
  const maxByMain = Math.floor(hostWidth - overlayWidth - NATIVE_SIDEBAR_MIN_MAIN_WIDTH);
  const maxByRatio = Math.floor(hostWidth * 0.55);
  const max = Math.max(
    220,
    Math.min(NATIVE_SIDEBAR_MAX_WIDTH, maxByRatio, maxByMain),
  );
  const min = Math.min(NATIVE_SIDEBAR_MIN_WIDTH, max);
  return { min, max };
}

function getWhatsAppPane(id) {
  const node = document.querySelector(`div#${id}`);
  return node instanceof HTMLElement ? node : null;
}

function getConversationPane() {
  const node = getWhatsAppPane("main") || document.querySelector("main");
  return node instanceof Element ? node : null;
}

function queryConversationPane(selector) {
  return getConversationPane()?.querySelector(selector) || null;
}

function findLayoutHost(sidePane, mainPane) {
  const mainAncestors = new Set();
  let current = mainPane.parentElement;
  while (current) {
    mainAncestors.add(current);
    current = current.parentElement;
  }

  current = sidePane.parentElement;
  while (current) {
    if (
      mainAncestors.has(current) &&
      isValidLayoutHost(current, sidePane, mainPane)
    ) {
      return current;
    }
    current = current.parentElement;
  }

  return mainPane.parentElement;
}

function syncWorkspaceLauncher() {
  const host = document.querySelector("header[data-tab='2']");
  if (!(host instanceof HTMLElement)) return;
  host.querySelector("#ravi-wa-omni-launcher")?.remove();

  let launcher = host.querySelector(`#${WORKSPACE_NAV_ID}`);
  if (!(launcher instanceof HTMLElement)) {
    launcher = document.createElement("div");
    launcher.id = WORKSPACE_NAV_ID;
    launcher.setAttribute("data-navbar-item", "true");
    launcher.innerHTML = `
      <div class="ravi-wa-navbar-group">
        ${WORKSPACE_NAV_ITEMS.map(
          (item) => `
            <button
              type="button"
              class="ravi-wa-navbar-button"
              data-ravi-workspace-nav="${escapeAttribute(item.id)}"
              aria-label="${escapeAttribute(item.label)}"
              title="${escapeAttribute(item.label)}"
            >
              <span class="ravi-wa-navbar-button__glyph" aria-hidden="true">${escapeHtml(item.glyph)}</span>
              <span class="ravi-wa-navbar-button__label">${escapeHtml(item.label)}</span>
            </button>
          `,
        ).join("")}
      </div>
    `;
    launcher.querySelectorAll("[data-ravi-workspace-nav]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const workspace = button.getAttribute("data-ravi-workspace-nav");
        setActiveWorkspace(workspace);
      });
    });
  }

  const anchor = Array.from(host.children).find((node) => {
    if (node === launcher) return false;
    if (!(node instanceof HTMLElement)) return false;
    const label =
      node.getAttribute("aria-label") ||
      node.querySelector("[aria-label]")?.getAttribute("aria-label") ||
      "";
    return /config|setting|perfil|profile/i.test(label);
  });

  if (anchor && launcher.nextElementSibling !== anchor) {
    host.insertBefore(launcher, anchor);
  } else if (!anchor && launcher.parentElement !== host) {
    host.appendChild(launcher);
  } else if (!anchor && launcher !== host.lastElementChild) {
    host.appendChild(launcher);
  }

  launcher.querySelectorAll("[data-ravi-workspace-nav]").forEach((button) => {
    const workspace = button.getAttribute("data-ravi-workspace-nav");
    const isActive = workspace === activeWorkspace;
    button.setAttribute("aria-pressed", isActive ? "true" : "false");
    button.classList.toggle("ravi-wa-navbar-button--active", isActive);
  });
}

function isValidLayoutHost(host, sidePane, mainPane) {
  if (!(host instanceof HTMLElement)) return false;

  const sideBranch = findDirectChildBranch(host, sidePane);
  const mainBranch = findDirectChildBranch(host, mainPane);
  if (!sideBranch || !mainBranch || sideBranch === mainBranch) return false;

  const style = window.getComputedStyle(host);
  if (style.display === "grid" || style.display === "inline-grid") return true;
  if (style.display !== "flex" && style.display !== "inline-flex") return false;
  return !style.flexDirection.startsWith("column");
}

function findDirectChildBranch(host, node) {
  let current = node;
  while (current?.parentElement && current.parentElement !== host) {
    current = current.parentElement;
  }
  return current?.parentElement === host ? current : null;
}

function ensureMessagePopover() {
  let popover = document.getElementById(MESSAGE_POPOVER_ID);
  if (popover) return popover;

  popover = document.createElement("div");
  popover.id = MESSAGE_POPOVER_ID;
  popover.className = "ravi-hidden";
  document.body.appendChild(popover);
  return popover;
}

function ensureArtifactNotificationStack() {
  let stack = document.getElementById(ARTIFACT_NOTIFICATION_STACK_ID);
  if (stack instanceof HTMLElement) return stack;

  stack = document.createElement("div");
  stack.id = ARTIFACT_NOTIFICATION_STACK_ID;
  stack.className = "ravi-wa-artifact-notification-stack ravi-hidden";
  stack.addEventListener("click", (event) => {
    const target = resolveEventElement(event.target);
    if (!target) return;

    const closeButton = target.closest("[data-ravi-artifact-notification-dismiss]");
    if (closeButton) {
      const cardId = closeButton.getAttribute("data-ravi-artifact-notification-dismiss");
      dismissArtifactNotification(cardId);
      return;
    }

    const card = target.closest("[data-ravi-artifact-notification]");
    if (!card) return;
    const cardId = card.getAttribute("data-ravi-artifact-notification");
    openArtifactNotification(cardId);
  });
  stack.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const target = resolveEventElement(event.target);
    if (target?.closest("[data-ravi-artifact-notification-dismiss]")) return;
    const card = target?.closest("[data-ravi-artifact-notification]");
    if (!card) return;
    event.preventDefault();
    openArtifactNotification(card.getAttribute("data-ravi-artifact-notification"));
  });
  document.body.appendChild(stack);
  return stack;
}

function renderArtifactNotificationStack() {
  const stack = ensureArtifactNotificationStack();
  artifactNotificationCards = dedupeArtifactNotificationCards(artifactNotificationCards).slice(0, 5);
  const cards = artifactNotificationCards.slice(0, 5);
  if (!cards.length && !artifactNotificationError) {
    stack.className = "ravi-wa-artifact-notification-stack ravi-hidden";
    stack.innerHTML = "";
    return;
  }

  stack.className = "ravi-wa-artifact-notification-stack";
  stack.innerHTML = [
    artifactNotificationError ? renderArtifactNotificationError(artifactNotificationError) : "",
    ...cards.map((card, index) => renderArtifactNotificationCard(card, index)),
  ]
    .filter(Boolean)
    .join("");
}

function renderArtifactNotificationError(message) {
  return `
    <article
      class="ravi-wa-artifact-notification ravi-wa-artifact-notification--failed ravi-wa-artifact-notification--error"
      role="status"
      aria-live="polite"
    >
      <div class="ravi-wa-artifact-notification__glyph" aria-hidden="true">!</div>
      <div class="ravi-wa-artifact-notification__body">
        <div class="ravi-wa-artifact-notification__meta">
          <span>artifact notifications</span>
          <span>erro</span>
        </div>
        <strong>Falha ao carregar notificações</strong>
        <p>${escapeHtml(shorten(String(message), 132))}</p>
      </div>
      <button
        type="button"
        class="ravi-wa-artifact-notification__close"
        data-ravi-artifact-notification-dismiss="__artifact_notification_error__"
        aria-label="Dispensar erro"
      >×</button>
    </article>
  `;
}

function renderArtifactNotificationCard(card, index) {
  const item = card?.item || {};
  const lifecycle = item.lifecycle || item.status || "running";
  const title = item.label || item.id || "artifact";
  const elapsed = formatElapsedCompact(item.updatedAt || item.createdAt) || "agora";
  const delayMs = Math.min(index * 90, 360);
  const props = buildArtifactNotificationComponentProps(item, elapsed);
  const isEntering = Date.now() - (Number(card?.receivedAt) || 0) < 900;

  return `
    <article
      class="ravi-wa-artifact-notification ravi-wa-artifact-notification--component ravi-wa-artifact-notification--${escapeAttribute(lifecycle)}${isEntering ? " ravi-wa-artifact-notification--entering" : ""}"
      data-ravi-artifact-notification="${escapeAttribute(card.id)}"
      style="--ravi-artifact-notification-delay: ${delayMs}ms"
      role="button"
      tabindex="0"
      title="${escapeAttribute(title)}"
    >
      <div class="ravi-wa-artifact-notification__component">
        ${renderUiComponentArtifactNotification(props)}
      </div>
      <button
        type="button"
        class="ravi-wa-artifact-notification__close"
        data-ravi-artifact-notification-dismiss="${escapeAttribute(card.id)}"
        aria-label="Dispensar artifact"
      >×</button>
    </article>
  `;
}

function buildArtifactNotificationComponentProps(item, elapsedLabel) {
  const uiProps =
    item?.ui?.component === "artifact.notification" && item.ui.props && typeof item.ui.props === "object"
      ? item.ui.props
      : {};
  const variant = getArtifactNotificationVariant(item);
  const previewSrc = getArtifactNotificationPreviewSrc(item, variant);
  const title = readUiComponentString(uiProps.title) || item?.label || item?.id || "artifact";
  const summary =
    readUiComponentString(uiProps.summary) ||
    readUiComponentString(item?.summary) ||
    readUiComponentString(item?.path) ||
    readUiComponentString(item?.uri) ||
    readUiComponentString(item?.blobPath) ||
    "";
  const props = {
    ...uiProps,
    artifactId: item?.id || uiProps.artifactId || "artifact",
    title,
    summary,
    tone: normalizeUiComponentTone(item?.lifecycle || item?.status || uiProps.tone || "running"),
    kind: item?.kind || uiProps.kind || "artifact",
    status: item?.status || item?.lifecycle || uiProps.status || "running",
    provider: item?.provider || uiProps.provider || "",
    model: item?.model || uiProps.model || "",
    updatedLabel: elapsedLabel || "agora",
    variant,
    mimeType: item?.mimeType || uiProps.mimeType || "",
    previewAlt: title,
  };
  if (previewSrc) {
    props.previewSrc = previewSrc;
    props.mediaPreview = {
      ...(uiProps.mediaPreview && typeof uiProps.mediaPreview === "object" ? uiProps.mediaPreview : {}),
      type: "image",
      src: previewSrc,
      alt: title,
    };
  }
  return props;
}

function getArtifactNotificationVariant(item) {
  const kind = String(item?.kind || "").toLowerCase();
  const mimeType = String(item?.mimeType || "").toLowerCase();
  if (mimeType.startsWith("image/") || kind.includes("image")) return "image";
  if (item?.componentPreview || kind === "ui.component" || kind.includes("component")) return "ui-component";
  if (mimeType.startsWith("audio/") || kind.includes("audio")) return "audio";
  if (mimeType.startsWith("video/") || kind.includes("video")) return "video";
  if (mimeType.includes("json") || kind.includes("json")) return "json";
  if (mimeType.startsWith("text/") || kind.includes("doc") || kind.includes("markdown")) return "text";
  if (kind.includes("trace") || kind.includes("log")) return "trace";
  return "artifact";
}

function getArtifactNotificationPreviewSrc(item, variant) {
  if (variant !== "image") return null;
  const direct = getArtifactImageSrc(item);
  if (direct && isSafeUiComponentImagePreviewSrc(direct)) return direct;
  const blobArtifactId = getLocalArtifactImageBlobId(item);
  if (!blobArtifactId) return null;
  const cachedBlob = ARTIFACT_BLOB_CACHE.get(blobArtifactId);
  if (cachedBlob?.ok && isSafeUiComponentImagePreviewSrc(cachedBlob.dataUri)) {
    return cachedBlob.dataUri;
  }
  requestArtifactBlobLoad(blobArtifactId);
  return null;
}

function buildArtifactNotificationSubtitle(item) {
  return [
    item?.kind || "artifact",
    item?.lifecycle || item?.status || "running",
    item?.provider,
    item?.model,
  ]
    .filter(Boolean)
    .join(" · ");
}

function renderArtifactNotificationLineage(item) {
  const parts = [
    item?.agentId ? `agent ${item.agentId}` : null,
    item?.sessionName ? `session ${shorten(item.sessionName, 20)}` : null,
    item?.taskId ? `task ${shorten(item.taskId, 18)}` : null,
  ].filter(Boolean);
  if (!parts.length) return "";
  return `<div class="ravi-wa-artifact-notification__lineage">${parts
    .slice(0, 3)
    .map((part) => `<span>${escapeHtml(part)}</span>`)
    .join("")}</div>`;
}

function openArtifactNotification(cardId) {
  const card = artifactNotificationCards.find((item) => item.id === cardId);
  if (!card?.item) return;
  openArtifactModal(buildArtifactsWorkspaceModalData(card.item));
  artifactNotificationCards = artifactNotificationCards.filter((item) => item.id !== cardId);
  renderArtifactNotificationStack();
}

function dismissArtifactNotification(cardId) {
  if (cardId === "__artifact_notification_error__") {
    artifactNotificationError = null;
    renderArtifactNotificationStack();
    return;
  }
  artifactNotificationCards = artifactNotificationCards.filter((item) => item.id !== cardId);
  renderArtifactNotificationStack();
}

function normalizeArtifactNotificationItem(item) {
  if (!item || typeof item !== "object") return null;
  const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : null;
  if (!id) return null;
  const createdAt = normalizeArtifactNotificationTimestamp(item.createdAt);
  const updatedAt =
    normalizeArtifactNotificationTimestamp(item.updatedAt) || createdAt || Date.now();
  return {
    ...item,
    id,
    kind: typeof item.kind === "string" && item.kind.trim() ? item.kind.trim() : "artifact",
    label:
      typeof item.label === "string" && item.label.trim()
        ? item.label.trim()
        : id,
    lifecycle:
      typeof item.lifecycle === "string" && item.lifecycle.trim()
        ? item.lifecycle.trim()
        : "running",
    status:
      typeof item.status === "string" && item.status.trim()
        ? item.status.trim()
        : null,
    createdAt: createdAt || updatedAt,
    updatedAt,
  };
}

function normalizeArtifactNotificationTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function buildArtifactNotificationSignature(item) {
  return [
    item?.id || "artifact",
    item?.lifecycle || item?.status || "running",
    item?.updatedAt || item?.createdAt || 0,
  ].join(":");
}

function loadArtifactNotificationSeenSignatures() {
  try {
    const raw = window.localStorage.getItem(ARTIFACT_NOTIFICATION_SEEN_STORAGE);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed
        .filter((value) => typeof value === "string" && value.trim())
        .slice(-160),
    );
  } catch {
    return new Set();
  }
}

function loadArtifactNotificationLastSeenAt() {
  try {
    const value = Number(window.localStorage.getItem(ARTIFACT_NOTIFICATION_LAST_SEEN_STORAGE));
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

function persistArtifactNotificationState() {
  try {
    const values = Array.from(artifactNotificationSeenSignatures).slice(-160);
    artifactNotificationSeenSignatures.clear();
    values.forEach((value) => artifactNotificationSeenSignatures.add(value));
    window.localStorage.setItem(
      ARTIFACT_NOTIFICATION_SEEN_STORAGE,
      JSON.stringify(values),
    );
    if (artifactNotificationLastSeenAt > 0) {
      window.localStorage.setItem(
        ARTIFACT_NOTIFICATION_LAST_SEEN_STORAGE,
        String(Math.floor(artifactNotificationLastSeenAt)),
      );
    }
  } catch {
    // ignore localStorage failures inside WhatsApp Web
  }
}

function render(snapshot = latestSnapshot, context = detectChatContext()) {
  ensureShell();
  syncLayoutChrome();
  const body = document.getElementById("ravi-wa-overlay-body");
  const panelTitle = document.getElementById("ravi-wa-overlay-panel-title");
  const panelSubtitle = document.getElementById(
    "ravi-wa-overlay-panel-subtitle",
  );
  const recentStack = document.getElementById(RECENT_STACK_ID);
  const preservedScrollState = captureWorkspaceScrollState("ravi");
  scheduleV3PlaceholderRender();
  if (!body || !panelTitle || !panelSubtitle || !recentStack) return;
  syncHeaderConfigControls();

  const session = snapshot?.session;
  const view = latestViewState;
  const title = context?.title || view?.title || "chat desconhecido";
  renderRecentStack(recentStack);
  syncLayoutChrome();
  syncWorkspaceLauncher();

  if (activeWorkspace === "omni") {
    hideSessionWorkspaceMain();
    panelTitle.textContent = "Omni";
    panelSubtitle.textContent =
      latestOmniPanel?.preferredInstance?.profileName ||
      latestOmniPanel?.preferredInstance?.name ||
      title ||
      "whatsapp";
    renderOmniWorkspace(body, context);
    return;
  }

  if (activeWorkspace === "insights") {
    hideSessionWorkspaceMain();
    panelTitle.textContent = "Insights";
    panelSubtitle.textContent = buildInsightsWorkspaceSubtitle(
      latestInsightsSnapshot,
    );
    renderInsightsWorkspace(body);
    return;
  }

  if (activeWorkspace === "crm") {
    hideSessionWorkspaceMain();
    panelTitle.textContent = "CRM";
    panelSubtitle.textContent = buildCrmWorkspaceSubtitle();
    renderCrmWorkspace(body);
    return;
  }

  if (activeWorkspace === "artifacts") {
    hideSessionWorkspaceMain();
    panelTitle.textContent = "Artifacts";
    panelSubtitle.textContent = buildArtifactsWorkspaceSubtitle(
      latestArtifactsSnapshot,
    );
    renderArtifactsWorkspace(body);
    return;
  }

  if (activeWorkspace === "tasks") {
    hideSessionWorkspaceMain();
    panelTitle.textContent = "Tasks";
    panelSubtitle.textContent =
      buildTasksWorkspaceSubtitle(latestTasksSnapshot);
    renderTasksWorkspace(body);
    return;
  }

  panelTitle.textContent = "Sessões";
  panelSubtitle.textContent = title;

  const rawRecentSessions = snapshot?.recentSessions || snapshot?.recentChats || [];
  const rawActiveSessions = snapshot?.activeSessions || snapshot?.hotSessions || [];
  const filteredRecentSessions = filterCockpitSessions(rawRecentSessions);
  const filteredActiveSessions = filterCockpitSessions(rawActiveSessions);
  const selectedWorkspaceSession =
    getSelectedWorkspaceSession(snapshot) ||
    (selectedWorkspaceSessionKey
      ? {
          sessionKey: selectedWorkspaceSessionKey,
          sessionName: selectedWorkspaceSessionKey,
        }
      : null);
  const navTargets = dedupeSessionsByKey(
    [
      session,
      selectedWorkspaceSession,
      ...rawActiveSessions,
      ...rawRecentSessions,
    ].filter(Boolean),
  );
  const followedSession = session || null;
  const snapshotChatFocusKey = buildSnapshotChatFocusKey(snapshot);
  const pinnedSession = pinnedSessionKey
    ? navTargets.find((item) => item.sessionKey === pinnedSessionKey) || null
    : null;
  if (pinnedSessionKey && !pinnedSession) {
    pinnedSessionKey = null;
    persistPinnedSessionKey(null);
  }
  const manualFocusMatchesChat =
    !followedSession ||
    !snapshotChatFocusKey ||
    Boolean(
      selectedWorkspaceChatFocusKey &&
        selectedWorkspaceChatFocusKey === snapshotChatFocusKey,
    );
  const manualPinnedSession = manualFocusMatchesChat ? pinnedSession : null;
  const manualSelectedSession = manualFocusMatchesChat
    ? selectedWorkspaceSession
    : null;
  const focusedSession =
    manualPinnedSession ||
    manualSelectedSession ||
    followedSession ||
    pinnedSession ||
    selectedWorkspaceSession ||
    navTargets[0] ||
    null;
  const nextFocusedSessionTraceKey = focusedSession?.sessionKey || null;
  if (focusedSessionTraceKey !== nextFocusedSessionTraceKey) {
    focusedSessionTraceKey = nextFocusedSessionTraceKey;
    lastSessionFocusTraceRequestAt = 0;
  }
  if (nextFocusedSessionTraceKey) {
    void refreshSessionFocusTrace(nextFocusedSessionTraceKey);
  }
  const focusedTaskMatch = focusedSession
    ? resolveTaskSessionMatch(focusedSession)
    : null;
  if (focusedTaskMatch) {
    primeTaskSessionDetails([focusedTaskMatch]);
  }
  const focusedTask = focusedTaskMatch?.task || null;
  const focusedLive = focusedSession?.live;
  const focusedTraceEvents = getSessionFocusTraceEvents(focusedSession);
  const focusedTraceSummary = formatSessionFocusEventSummary(focusedTraceEvents[0]);
  const focusedActivity = focusedLive?.activity || "idle";
  const focusedActivityLabel = chipActivityLabel(focusedActivity);
  const focusedActivityClass = chipActivityClass(focusedActivity);
  const focusedInActiveList = hasSessionWithKey(rawActiveSessions, focusedSession);
  const focusedInRecentList = hasSessionWithKey(rawRecentSessions, focusedSession);
  const activeSessions =
    focusedSession && (focusedInActiveList || !focusedInRecentList)
      ? ensureSessionInList(filteredActiveSessions, focusedSession)
      : filteredActiveSessions;
  const listedRecentSessions =
    focusedSession && focusedInRecentList
      ? ensureSessionInList(filteredRecentSessions, focusedSession)
      : filteredRecentSessions;

  const debugCard = `
    <details class="ravi-wa-disclosure">
      <summary>Detecção da página</summary>
      <dl class="ravi-wa-grid">
        <div><dt>Tela</dt><dd>${escapeHtml(view?.screen || "-")}</dd></div>
        <div><dt>Título</dt><dd>${escapeHtml(view?.title || "-")}</dd></div>
        <div><dt>Selecionado</dt><dd>${escapeHtml(view?.selectedChat || "-")}</dd></div>
        <div><dt>ChatId cand</dt><dd>${escapeHtml(view?.chatIdCandidate || "-")}</dd></div>
        <div><dt>Foco</dt><dd>${escapeHtml(view?.focus || "-")}</dd></div>
        <div><dt>Header</dt><dd>${flag(view?.hasConversationHeader)}</dd></div>
        <div><dt>Composer</dt><dd>${flag(view?.hasComposer)}</dd></div>
        <div><dt>Chat list</dt><dd>${flag(view?.hasChatList)}</dd></div>
        <div><dt>Drawer</dt><dd>${flag(view?.hasDrawer)}</dd></div>
        <div><dt>Modal</dt><dd>${flag(view?.hasModal)}</dd></div>
        <div><dt>Timeline</dt><dd>${escapeHtml(latestTimelineDebug?.timeline || "-")}</dd></div>
        <div><dt>Âncora</dt><dd>${escapeHtml(latestTimelineDebug?.anchorSelector || "-")}</dd></div>
        <div><dt>Count</dt><dd>${escapeHtml(String(latestTimelineDebug?.anchorCount ?? "-"))}</dd></div>
        <div><dt>Modo</dt><dd>${escapeHtml(latestTimelineDebug?.mode || "-")}</dd></div>
      </dl>
    </details>
  `;

  const logsCard = `
    <details class="ravi-wa-disclosure">
      <summary>Logs recentes</summary>
      <ul class="ravi-wa-log-list">
        ${detectionLogs
          .map(
            (entry) => `
              <li>
                <strong>${escapeHtml(entry.at)}</strong>
                <span>${escapeHtml(entry.summary)}</span>
                <small>${escapeHtml(entry.detail)}</small>
              </li>
            `,
          )
          .join("")}
      </ul>
    </details>
  `;

  const errorCard = bridgeError
    ? `
      <section class="ravi-wa-card ravi-wa-error-card">
        <h3>Bridge/Extensão</h3>
        <p>${escapeHtml(bridgeError.message)}</p>
      </section>
    `
    : "";

  const heroSummary = focusedTaskMatch
    ? shorten(focusedTaskMatch.note.text, 160)
    : focusedSession
      ? focusedLive?.summary || focusedTraceSummary || "sem evento vivo"
      : formatWarningsText(
          snapshot?.warnings,
          "Nenhuma sessão do Ravi em foco agora.",
        );
  const heroStateClass = focusedTask
    ? taskStatusClass(focusedTask.status)
    : focusedSession
      ? focusedActivityClass
      : "idle";
  const heroStateLabel = focusedTask
    ? taskStatusLabel(focusedTask.status)
    : focusedSession
      ? focusedActivityLabel
      : "unbound";
  const focusedSessionTitle = getSessionDisplayName(focusedSession);
  const heroTitle = focusedTask
    ? focusedTask.title || focusedSessionTitle || "task"
    : focusedSession
      ? focusedSessionTitle
      : "nenhuma sessão";
  const heroLinkedChat = focusedSession
    ? getLinkedChatLabel(focusedSession)
    : null;
  const heroElapsed = focusedTask
    ? formatTaskElapsed(focusedTask)
    : focusedSession
      ? formatSessionElapsedCompact(focusedSession) || "agora"
      : "-";
  const heroElapsedLabel = focusedTask ? "duration" : "updated";
  const focusedRuntimeLabel = focusedSession
    ? formatSessionRuntimeLabel(resolveSessionProviderProfile(focusedSession)) ||
      "runtime default"
    : "";
  const focusActivityText = focusedSession
    ? focusedLive?.summary || focusedTraceSummary || focusedActivityLabel
    : heroSummary;
  const focusActivityMeta = focusedSession
    ? `${heroElapsedLabel} ${heroElapsed}`
    : "sem vínculo";
  const focusMappingLabel = focusedSession
    ? [focusedSession.agentId, focusedRuntimeLabel].filter(Boolean).join(" · ")
    : "sem sessão";
  const debugMeta = focusedSession
    ? [
        focusedSession.chatId || heroLinkedChat ? "route ok" : "sem route",
        heroLinkedChat ? `chat ${shorten(heroLinkedChat, 28)}` : null,
        focusedSession.accountId ? `instance ${shorten(focusedSession.accountId, 18)}` : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : formatWarningsText(snapshot?.warnings, "Nenhuma sessão do Ravi em foco agora.", " · ");
  body.innerHTML = `
    ${errorCard}
    <section class="session-card ravi-wa-session-focus-card${sessionFocusDebugOpen ? " is-debug-open" : ""}" data-ravi-session-focus-card>
      <div class="card-top">
        <div>
          ${
            focusedSession
              ? `<button
                  type="button"
                  class="title-button"
                  data-ravi-focus-session="${escapeAttribute(focusedSession.sessionKey)}"
                  ${focusedTask ? `data-ravi-focus-task="${escapeAttribute(focusedTask.id)}"` : ""}
                >${escapeHtml(heroTitle)}</button>`
              : `<h3 class="title-button">${escapeHtml(heroTitle)}</h3>`
          }
          <div class="activity-line">
            <strong class="live-event">${escapeHtml(focusActivityText)}</strong>
            <span>${escapeHtml(focusActivityMeta)}</span>
          </div>
        </div>
        <span class="state-pill">${escapeHtml(heroStateLabel)}</span>
      </div>
      <div class="chip-row">
        ${
          focusedSession
	            ? `<button
	                 type="button"
	                 class="chip-button primary"
	                 data-ravi-focus-session="${escapeAttribute(focusedSession.sessionKey)}"
	                 ${focusedTask ? `data-ravi-focus-task="${escapeAttribute(focusedTask.id)}"` : ""}
	               >${escapeHtml(focusMappingLabel)}</button>
	               ${
	                 focusedTask
	                   ? `<span class="chip">task ${escapeHtml(formatTaskShortId(focusedTask.id))}</span>
	                      <span class="chip">progress ${escapeHtml(String(getTaskDisplayProgress(focusedTask, resolveTaskHierarchyNode(focusedTask.id))))}%</span>`
	                   : ""
               }`
            : `<span class="chip">sem vínculo</span>`
        }
        <button
          type="button"
          class="chip-button${sessionFocusDebugOpen ? " is-active" : ""}"
          data-ravi-session-focus-debug="true"
          aria-pressed="${sessionFocusDebugOpen ? "true" : "false"}"
        >detalhes</button>
      </div>
      <div class="debug-panel">
        ${renderSessionFocusLifeEvents(focusedSession, focusedTraceEvents)}
        <div class="debug-meta">${escapeHtml(debugMeta)}</div>
      </div>
      ${renderSessionFocusTtsPanel(focusedSession)}
    </section>
    <section class="ravi-wa-card ravi-wa-session-list-card">
      <div class="ravi-wa-section-head">
        <h3>sessões ativas</h3>
        <span>${activeSessions.length}</span>
      </div>
      ${renderCockpitRows(activeSessions, focusedSession, "Nenhuma sessão ativa agora.")}
    </section>
    <section class="ravi-wa-card ravi-wa-session-list-card">
      <div class="ravi-wa-section-head">
        <h3>sessões recentes</h3>
        <span>${listedRecentSessions.length}</span>
      </div>
      ${renderCockpitRows(listedRecentSessions, focusedSession, "Nenhuma sessão recente do Ravi.")}
    </section>
    ${
      sidebarNotice
        ? `
      <section class="ravi-wa-card ravi-wa-notice ravi-wa-notice--${escapeAttribute(sidebarNotice.kind || "info")}">
        <p>${escapeHtml(sidebarNotice.message || "")}</p>
      </section>
    `
        : ""
    }
    ${debugCard}
    ${logsCard}
  `;

		  body
		    .querySelector("[data-ravi-session-focus-debug]")
		    ?.addEventListener("click", () => {
		      sessionFocusDebugOpen = !sessionFocusDebugOpen;
		      persistSessionFocusDebugOpen(sessionFocusDebugOpen);
		      render(snapshot, context);
		    });

  body.querySelector("[data-ravi-tts-form]")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveFocusedAgentTtsSettings(event.currentTarget);
  });
  body.querySelector("[data-ravi-tts-voice-refresh]")?.addEventListener("click", (event) => {
    event.preventDefault();
    void refreshTtsVoices(true);
  });
  body.querySelector("[data-ravi-tts-voice-search]")?.addEventListener("input", (event) => {
    filterTtsVoiceCards(event.currentTarget.value || "");
  });
  body.querySelector("[data-ravi-tts-config]")?.addEventListener("toggle", (event) => {
    ttsConfigOpen = Boolean(event.currentTarget.open);
    if (ttsConfigOpen) void refreshTtsVoices(false);
  });
  const ttsVoiceListElement = body.querySelector("[data-ravi-tts-voice-list]");
  if (ttsVoiceListElement) {
    ttsVoiceListElement.scrollTop = ttsVoiceListScrollTop;
    ttsVoiceListElement.addEventListener("scroll", () => {
      ttsVoiceListScrollTop = ttsVoiceListElement.scrollTop;
    });
  }
  body.querySelectorAll("[data-ravi-tts-voice-play-id]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const form = event.currentTarget.closest("[data-ravi-tts-form]");
      const voiceId = event.currentTarget.getAttribute("data-ravi-tts-voice-play-id");
      const voice = findTtsVoice(voiceId);
      if (!form || !voice?.voiceId) return;
      void testFocusedAgentTts(form, buildTtsVoicePatch(voice));
    });
  });
  body.querySelectorAll("[data-ravi-tts-voice-id]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.preventDefault();
      const form = event.currentTarget.closest("[data-ravi-tts-form]");
      const agentId = form?.dataset?.raviTtsAgentId;
      const voiceId = event.currentTarget.getAttribute("data-ravi-tts-voice-id");
      selectTtsVoice(agentId, voiceId, event.currentTarget);
    });
    button.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      const form = event.currentTarget.closest("[data-ravi-tts-form]");
      const agentId = form?.dataset?.raviTtsAgentId;
      const voiceId = event.currentTarget.getAttribute("data-ravi-tts-voice-id");
      selectTtsVoice(agentId, voiceId, event.currentTarget);
    });
  });

  body.querySelectorAll("[data-ravi-open-chat]").forEach((button) => {
    button.addEventListener("click", async () => {
      const sessionKey = button.getAttribute("data-ravi-open-chat");
      const target = navTargets.find((item) => item.sessionKey === sessionKey);
      if (!target) return;
      await openCockpitChat(target);
    });
  });

  body.querySelectorAll("[data-ravi-pin-session]").forEach((button) => {
    button.addEventListener("click", () => {
      const sessionKey = button.getAttribute("data-ravi-pin-session");
      if (!sessionKey) return;
      pinnedSessionKey = sessionKey;
      persistPinnedSessionKey(sessionKey);
      render(snapshot, context);
    });
  });

  body.querySelectorAll("[data-ravi-follow-current]").forEach((button) => {
    button.addEventListener("click", () => {
      pinnedSessionKey = null;
      persistPinnedSessionKey(null);
      render(snapshot, context);
    });
  });

  body.querySelectorAll("[data-ravi-focus-session]").forEach((button) => {
    button.addEventListener("click", () => {
      const sessionKey = button.getAttribute("data-ravi-focus-session");
      const taskId = button.getAttribute("data-ravi-focus-task");
      if (!sessionKey) return;
      const target =
        navTargets.find((item) => item.sessionKey === sessionKey) || null;
      if (!target) return;
      if (taskId) {
        setSelectedTaskId(taskId);
        void ensureTaskSelection(taskId);
      }
      openSessionWorkspace(target);
    });
  });

  body.querySelectorAll("button[data-action]").forEach((button) => {
    button.addEventListener("click", async () => {
      const action = button.getAttribute("data-action");
      const value = button.getAttribute("data-value");
      try {
        const next = await chrome.runtime.sendMessage({
          type: "ravi:session-action",
          payload: {
            session: focusedSession.sessionKey,
            action,
            value,
          },
        });
        bridgeError = null;
        latestSnapshot = next;
        render(next, context);
      } catch (error) {
        handleRuntimeError(error);
      }
    });
  });

  syncSessionWorkspaceMain(snapshot);
  restoreWorkspaceScrollState(preservedScrollState);
}

function renderOmniWorkspace(body, context) {
  const preservedScrollState = captureWorkspaceScrollState("omni");
  const panel = latestOmniPanel;
  const actor = getOmniPanelActor(panel);
  const preferredInstance = panel?.preferredInstance || null;
  const instances = filterOmniInstances(panel?.instances || []);
  const agents = filterOmniAgents(panel?.agents || []);
  const chats = filterOmniChats(panel?.chats || []);
  const groups = filterOmniGroups(panel?.groups || []);
  const sessions = filterOmniSessions(panel?.sessions || []);
  const fallbackChatId =
    selectedOmniChatId || panel?.currentChat?.id || chats[0]?.id || null;
  const selectedChat =
    chats.find((chat) => chat.id === fallbackChatId) ||
    panel?.currentChat ||
    chats[0] ||
    null;
  selectedOmniChatId = selectedChat?.id || null;
  const fallbackSessionKey =
    selectedOmniSessionKey ||
    selectedChat?.linkedSession?.sessionKey ||
    panel?.currentChat?.linkedSession?.sessionKey ||
    sessions[0]?.sessionKey ||
    null;
  const selectedSession =
    sessions.find((session) => session.sessionKey === fallbackSessionKey) ||
    null;
  selectedOmniSessionKey = selectedSession?.sessionKey || null;
  const defaultRouteAgentId =
    selectedOmniRouteAgentId ||
    selectedSession?.agentId ||
    selectedChat?.linkedSession?.agentId ||
    agents[0]?.id ||
    null;
  if (
    defaultRouteAgentId &&
    agents.some((agent) => agent.id === defaultRouteAgentId)
  ) {
    selectedOmniRouteAgentId = defaultRouteAgentId;
  } else if (!agents.some((agent) => agent.id === selectedOmniRouteAgentId)) {
    selectedOmniRouteAgentId = agents[0]?.id || null;
  }
  const selectedRouteAgentId = selectedOmniRouteAgentId || null;
  const createSessionPlaceholder = buildOmniDraftSessionName(
    selectedChat,
    selectedRouteAgentId,
  );
  const createNewAgentSessionPlaceholder = buildOmniDraftSessionName(
    selectedChat,
    omniDraftNewAgentId || selectedRouteAgentId || "novo",
  );
  const actorLabel = actor
    ? `${actor.sessionName} · ${actor.agentId}`
    : "sem ator atual";

  const heroTitle =
    preferredInstance?.profileName || preferredInstance?.name || "omni";
  const heroSummary = selectedChat
    ? `${selectedChat.name || selectedChat.externalId || "chat"} · ${formatOmniChatType(selectedChat.chatType)}`
    : preferredInstance
      ? `instância ${preferredInstance.name} pronta para operar`
      : "sem instância whatsapp do omni";
  const heroStatus = preferredInstance
    ? formatOmniInstanceStatus(preferredInstance)
    : "offline";
  const heroStateClass = preferredInstance?.isConnected
    ? "streaming"
    : preferredInstance?.isActive
      ? "thinking"
      : "idle";

  body.innerHTML = `
    <div class="ravi-wa-omni-page">
      <section class="ravi-wa-omni-hero">
        <div class="ravi-wa-hero-top">
          <div>
            <h3>${escapeHtml(heroTitle)}</h3>
            <p>${escapeHtml(heroSummary)}</p>
          </div>
          <span class="ravi-wa-state-pill ravi-wa-state-pill--${heroStateClass}">${escapeHtml(heroStatus)}</span>
        </div>
        <div class="ravi-wa-chip-row">
          ${
            preferredInstance
              ? `
            <span class="ravi-wa-meta-chip">instância ${escapeHtml(preferredInstance.name)}</span>
            <span class="ravi-wa-meta-chip">phone ${escapeHtml(preferredInstance.phone || shorten(preferredInstance.ownerIdentifier || "-", 18))}</span>
            <span class="ravi-wa-meta-chip">channel ${escapeHtml(preferredInstance.channel)}</span>
            <span class="ravi-wa-meta-chip">ator ${escapeHtml(actorLabel)}</span>
            ${selectedChat ? `<span class="ravi-wa-meta-chip">chat ${escapeHtml(shorten(selectedChat.name || selectedChat.externalId || "-", 24))}</span>` : ""}
          `
              : `<span class="ravi-wa-meta-chip">sem instância preferida</span><span class="ravi-wa-meta-chip">ator ${escapeHtml(actorLabel)}</span>`
          }
        </div>
      </section>

      <section class="ravi-wa-omni-toolbar">
        <label class="ravi-wa-sidebar-search">
          <span>buscar canal</span>
          <input id="ravi-wa-omni-search" type="text" placeholder="luis, ravi, 120363..." value="${escapeAttribute(omniFilter)}" />
        </label>
        <label class="ravi-wa-sidebar-search">
          <span>buscar sessão ravi</span>
          <input id="ravi-wa-omni-session-search" type="text" placeholder="dev, main, agent..." value="${escapeAttribute(omniSessionFilter)}" />
        </label>
      </section>

      <section class="ravi-wa-omni-grid">
        <section class="ravi-wa-omni-column ravi-wa-omni-column--left">
          <div class="ravi-wa-card ravi-wa-card--flush">
            <div class="ravi-wa-section-head">
              <h3>instâncias whatsapp</h3>
              <span>${instances.length}</span>
            </div>
            ${renderOmniInstanceRows(instances, preferredInstance)}
          </div>
          <div class="ravi-wa-card ravi-wa-card--flush">
            <div class="ravi-wa-section-head">
              <h3>grupos</h3>
              <span>${groups.length}</span>
            </div>
            ${renderOmniGroupRows(groups)}
          </div>
        </section>

        <section class="ravi-wa-omni-column ravi-wa-omni-column--center">
          <div class="ravi-wa-card ravi-wa-card--flush">
            <div class="ravi-wa-section-head">
              <h3>chats da instância</h3>
              <span>${chats.length}</span>
            </div>
            ${renderOmniChatRows(chats, selectedChat, "Nenhum chat recente nessa instância.")}
          </div>
        </section>

        <section class="ravi-wa-omni-column ravi-wa-omni-column--right">
          ${renderOmniRoutingPanel(
            selectedChat,
            selectedSession,
            agents,
            selectedRouteAgentId,
            {
              createSessionPlaceholder,
              createNewAgentSessionPlaceholder,
            },
          )}
          ${
            panel?.warnings?.length
              ? `
            <section class="ravi-wa-card ravi-wa-notice ravi-wa-notice--info">
              <p>${escapeHtml(formatWarningsText(panel.warnings, "", " · "))}</p>
            </section>
          `
              : ""
          }
        </section>
      </section>
    </div>
  `;

  const searchInput = body.querySelector("#ravi-wa-omni-search");
  searchInput?.addEventListener("input", (event) => {
    const nextValue = event.target.value || "";
    omniFilter = nextValue;
    render();
    requestAnimationFrame(() => {
      const nextInput = document.getElementById("ravi-wa-omni-search");
      if (!(nextInput instanceof HTMLInputElement)) return;
      nextInput.focus();
      nextInput.setSelectionRange(nextValue.length, nextValue.length);
    });
  });

  const sessionSearchInput = body.querySelector("#ravi-wa-omni-session-search");
  sessionSearchInput?.addEventListener("input", (event) => {
    const nextValue = event.target.value || "";
    omniSessionFilter = nextValue;
    render();
    requestAnimationFrame(() => {
      const nextInput = document.getElementById("ravi-wa-omni-session-search");
      if (!(nextInput instanceof HTMLInputElement)) return;
      nextInput.focus();
      nextInput.setSelectionRange(nextValue.length, nextValue.length);
    });
  });

  body.querySelectorAll("[data-ravi-omni-instance]").forEach((button) => {
    button.addEventListener("click", async () => {
      const instanceId = button.getAttribute("data-ravi-omni-instance");
      if (!instanceId) return;
      await selectPreferredProfileInstance(instanceId);
    });
  });

  body.querySelectorAll("[data-ravi-omni-select-chat]").forEach((button) => {
    button.addEventListener("click", () => {
      const chatId = button.getAttribute("data-ravi-omni-select-chat");
      if (!chatId) return;
      selectedOmniChatId = chatId;
      const chat = chats.find((item) => item.id === chatId) || null;
      selectedOmniSessionKey =
        chat?.linkedSession?.sessionKey || selectedOmniSessionKey;
      selectedOmniRouteAgentId =
        chat?.linkedSession?.agentId || selectedOmniRouteAgentId;
      render();
    });
  });

  body.querySelectorAll("[data-ravi-omni-open-chat]").forEach((button) => {
    button.addEventListener("click", async () => {
      const chatId = button.getAttribute("data-ravi-omni-open-chat");
      const target =
        chats.find((item) => item?.id === chatId) ||
        (selectedChat?.id === chatId ? selectedChat : null);
      if (!target) return;
      await openOmniChatTarget(target);
    });
  });

  body.querySelectorAll("[data-ravi-omni-open-group]").forEach((button) => {
    button.addEventListener("click", async () => {
      const externalId = button.getAttribute("data-ravi-omni-open-group");
      const target = (panel?.groups || []).find(
        (item) => item?.externalId === externalId,
      );
      if (!target) return;
      await openGenericChatTarget({
        chatId: target.externalId,
        title: target.name,
        label: target.name || target.externalId || "grupo",
      });
    });
  });

  body.querySelectorAll("[data-ravi-omni-select-session]").forEach((button) => {
    button.addEventListener("click", () => {
      const sessionKey = button.getAttribute("data-ravi-omni-select-session");
      if (!sessionKey) return;
      selectedOmniSessionKey = sessionKey;
      const session =
        sessions.find((item) => item.sessionKey === sessionKey) || null;
      if (session?.agentId) {
        selectedOmniRouteAgentId = session.agentId;
      }
      render();
    });
  });

  body.querySelectorAll("[data-ravi-omni-bind-chat]").forEach((button) => {
    button.addEventListener("click", async () => {
      const formState = getOmniRoutingFormState(
        body,
        panel,
        chats,
        sessions,
        agents,
      );
      if (!formState.selectedChat || !formState.selectedSession) return;
      await runOmniRouteAction(async () => {
        try {
          const response = await chrome.runtime.sendMessage({
            type: "ravi:v3-command",
            payload: {
              name: "chat.bindSession",
              args: {
                actorSession: getCurrentOmniActorSession(),
                session: formState.selectedSession.sessionName,
                agentId: formState.selectedSession.agentId,
                title: formState.selectedChat.name,
                chatId:
                  formState.selectedChat.externalId ||
                  formState.selectedChat.canonicalId,
                instance: formState.selectedChat.instanceName,
                chatType: formState.selectedChat.chatType,
                chatName: formState.selectedChat.name,
              },
            },
          });
          const result = response?.ack?.body?.result || null;
          if (response?.ok === false || !result) {
            setSidebarNotice(
              "error",
              formatOmniRouteError(response, "falha ao vincular chat"),
            );
            return;
          }
          if (result?.ok === false) {
            setSidebarNotice(
              "error",
              formatOmniRouteError(result, "falha ao vincular chat"),
            );
            return;
          }
          selectedOmniSessionKey =
            result.snapshot?.session?.sessionKey ||
            formState.selectedSession.sessionKey;
          selectedOmniRouteAgentId =
            result.snapshot?.session?.agentId || formState.selectedRouteAgentId;
          setSidebarNotice(
            "success",
            buildOmniRouteNotice(
              "bind-existing",
              result,
              formState.selectedChat,
              formState.selectedSession,
            ),
          );
          await refreshSnapshot();
          await refreshOmniPanel(true);
          render();
        } catch (error) {
          handleRuntimeError(error);
        }
      });
    });
  });

  const agentSelect = body.querySelector("#ravi-wa-omni-target-agent");
  agentSelect?.addEventListener("change", (event) => {
    selectedOmniRouteAgentId = event.target.value || null;
  });

  const newSessionInput = body.querySelector("#ravi-wa-omni-new-session-name");
  newSessionInput?.addEventListener("input", (event) => {
    omniDraftSessionName = event.target.value || "";
  });

  body.querySelectorAll("[data-ravi-omni-create-session]").forEach((button) => {
    button.addEventListener("click", async () => {
      const formState = getOmniRoutingFormState(
        body,
        panel,
        chats,
        sessions,
        agents,
      );
      if (!formState.selectedChat || !formState.selectedRouteAgentId) return;
      await runOmniRouteAction(async () => {
        try {
          const result = await chrome.runtime.sendMessage({
            type: "ravi:omni-route",
            payload: {
              action: "create-session",
              actorSession: getCurrentOmniActorSession(),
              agentId: formState.selectedRouteAgentId,
              session: formState.draftSessionName || undefined,
              title: formState.selectedChat.name,
              chatId:
                formState.selectedChat.externalId ||
                formState.selectedChat.canonicalId,
              instance: formState.selectedChat.instanceName,
              chatType: formState.selectedChat.chatType,
              chatName: formState.selectedChat.name,
            },
          });
          if (result?.ok === false) {
            setSidebarNotice(
              "error",
              formatOmniRouteError(result, "falha ao criar sessão"),
            );
            return;
          }
          selectedOmniSessionKey =
            result?.snapshot?.session?.sessionKey || selectedOmniSessionKey;
          selectedOmniRouteAgentId =
            result?.snapshot?.session?.agentId ||
            formState.selectedRouteAgentId;
          omniDraftSessionName = "";
          setSidebarNotice(
            "success",
            buildOmniRouteNotice(
              "create-session",
              result,
              formState.selectedChat,
              result?.snapshot?.session,
            ),
          );
          await refreshSnapshot();
          await refreshOmniPanel(true);
          render();
        } catch (error) {
          handleRuntimeError(error);
        }
      });
    });
  });

  body
    .querySelectorAll("[data-ravi-omni-migrate-session]")
    .forEach((button) => {
      button.addEventListener("click", async () => {
        const formState = getOmniRoutingFormState(
          body,
          panel,
          chats,
          sessions,
          agents,
        );
        if (
          !formState.selectedChat ||
          !formState.selectedRouteAgentId ||
          !formState.currentLinkedSession
        )
          return;
        await runOmniRouteAction(async () => {
          try {
            const result = await chrome.runtime.sendMessage({
              type: "ravi:omni-route",
              payload: {
                action: "migrate-session",
                actorSession: getCurrentOmniActorSession(),
                fromSession: formState.currentLinkedSession.sessionName,
                agentId: formState.selectedRouteAgentId,
                session: formState.draftSessionName || undefined,
                title: formState.selectedChat.name,
                chatId:
                  formState.selectedChat.externalId ||
                  formState.selectedChat.canonicalId,
                instance: formState.selectedChat.instanceName,
                chatType: formState.selectedChat.chatType,
                chatName: formState.selectedChat.name,
              },
            });
            if (result?.ok === false) {
              setSidebarNotice(
                "error",
                formatOmniRouteError(result, "falha ao migrar sessão"),
              );
              return;
            }
            selectedOmniSessionKey =
              result?.snapshot?.session?.sessionKey || selectedOmniSessionKey;
            selectedOmniRouteAgentId =
              result?.snapshot?.session?.agentId ||
              formState.selectedRouteAgentId;
            omniDraftSessionName = "";
            setSidebarNotice(
              "success",
              buildOmniRouteNotice(
                "migrate-session",
                result,
                formState.selectedChat,
                result?.snapshot?.session,
              ),
            );
            await refreshSnapshot();
            await refreshOmniPanel(true);
            render();
          } catch (error) {
            handleRuntimeError(error);
          }
        });
      });
    });

  const newAgentInput = body.querySelector("#ravi-wa-omni-new-agent-id");
  newAgentInput?.addEventListener("input", (event) => {
    omniDraftNewAgentId = event.target.value || "";
  });

  const newAgentSessionInput = body.querySelector(
    "#ravi-wa-omni-new-agent-session-name",
  );
  newAgentSessionInput?.addEventListener("input", (event) => {
    omniDraftNewAgentSessionName = event.target.value || "";
  });

  body
    .querySelectorAll("[data-ravi-omni-create-agent-session]")
    .forEach((button) => {
      button.addEventListener("click", async () => {
        const formState = getOmniRoutingFormState(
          body,
          panel,
          chats,
          sessions,
          agents,
        );
        if (!formState.selectedChat) return;
        const nextAgentId = formState.draftNewAgentId;
        if (!nextAgentId) {
          setSidebarNotice("error", "preenche o id do novo agent");
          return;
        }
        await runOmniRouteAction(async () => {
          try {
            const result = await chrome.runtime.sendMessage({
              type: "ravi:omni-route",
              payload: {
                action: "create-session",
                actorSession: getCurrentOmniActorSession(),
                createAgent: true,
                agentId: nextAgentId,
                session: formState.draftNewAgentSessionName || undefined,
                title: formState.selectedChat.name,
                chatId:
                  formState.selectedChat.externalId ||
                  formState.selectedChat.canonicalId,
                instance: formState.selectedChat.instanceName,
                chatType: formState.selectedChat.chatType,
                chatName: formState.selectedChat.name,
              },
            });
            if (result?.ok === false) {
              setSidebarNotice(
                "error",
                formatOmniRouteError(result, "falha ao criar agent e sessão"),
              );
              return;
            }
            selectedOmniSessionKey =
              result?.snapshot?.session?.sessionKey || selectedOmniSessionKey;
            selectedOmniRouteAgentId =
              result?.snapshot?.session?.agentId || nextAgentId;
            omniDraftNewAgentId = "";
            omniDraftNewAgentSessionName = "";
            setSidebarNotice(
              "success",
              buildOmniRouteNotice(
                "create-agent-session",
                result,
                formState.selectedChat,
                result?.snapshot?.session,
              ),
            );
            await refreshSnapshot();
            await refreshOmniPanel(true);
            render();
          } catch (error) {
            handleRuntimeError(error);
          }
      });
    });
  });

  restoreWorkspaceScrollState(preservedScrollState);
}

function getOmniRoutingFormState(body, panel, chats, sessions, agents) {
  const fallbackChatId =
    selectedOmniChatId || panel?.currentChat?.id || chats[0]?.id || null;
  const selectedChat =
    chats.find((chat) => chat.id === fallbackChatId) ||
    panel?.currentChat ||
    chats[0] ||
    null;
  const currentLinkedSession =
    selectedChat?.linkedSession || panel?.currentChat?.linkedSession || null;
  const fallbackSessionKey =
    selectedOmniSessionKey ||
    currentLinkedSession?.sessionKey ||
    sessions[0]?.sessionKey ||
    null;
  const selectedSession =
    sessions.find((session) => session.sessionKey === fallbackSessionKey) ||
    null;
  const agentSelect = body.querySelector("#ravi-wa-omni-target-agent");
  const nextRouteAgentId =
    (agentSelect instanceof HTMLSelectElement ? agentSelect.value : null) ||
    selectedOmniRouteAgentId ||
    selectedSession?.agentId ||
    selectedChat?.linkedSession?.agentId ||
    agents[0]?.id ||
    null;
  const newSessionInput = body.querySelector("#ravi-wa-omni-new-session-name");
  const newAgentInput = body.querySelector("#ravi-wa-omni-new-agent-id");
  const newAgentSessionInput = body.querySelector(
    "#ravi-wa-omni-new-agent-session-name",
  );
  const draftSessionName =
    (newSessionInput instanceof HTMLInputElement
      ? newSessionInput.value
      : omniDraftSessionName
    ).trim() || null;
  const draftNewAgentId =
    (newAgentInput instanceof HTMLInputElement
      ? newAgentInput.value
      : omniDraftNewAgentId
    ).trim() || null;
  const draftNewAgentSessionName =
    (newAgentSessionInput instanceof HTMLInputElement
      ? newAgentSessionInput.value
      : omniDraftNewAgentSessionName
    ).trim() || null;

  selectedOmniChatId = selectedChat?.id || null;
  selectedOmniSessionKey =
    selectedSession?.sessionKey || selectedOmniSessionKey;
  selectedOmniRouteAgentId = nextRouteAgentId;
  omniDraftSessionName = draftSessionName || "";
  omniDraftNewAgentId = draftNewAgentId || "";
  omniDraftNewAgentSessionName = draftNewAgentSessionName || "";

  return {
    selectedChat,
    currentLinkedSession,
    selectedSession,
    selectedRouteAgentId: nextRouteAgentId,
    draftSessionName,
    draftNewAgentId,
    draftNewAgentSessionName,
  };
}

async function runOmniRouteAction(fn) {
  if (omniRouteActionInFlight) return;
  omniRouteActionInFlight = true;
  try {
    await fn();
  } finally {
    omniRouteActionInFlight = false;
  }
}

function renderOmniInstanceRows(items, preferredInstance) {
  if (!items.length) {
    return `<p class="ravi-wa-empty">Nenhuma instância do Omni disponível.</p>`;
  }

  return `
    <div class="ravi-wa-nav-list">
      ${items
        .map((instance) => {
          const selected =
            preferredInstance?.id === instance.id ? "true" : "false";
          const subline = [
            instance.profileName,
            instance.phone,
            shorten(instance.ownerIdentifier || "", 18),
          ]
            .filter(Boolean)
            .join(" · ");
          const stateClass = instance.isConnected
            ? "streaming"
            : instance.isActive
              ? "thinking"
              : "idle";
          const opaque = isOmniOpaque(instance);
          const title = buildOmniItemPermissionTitle(instance, instance.name);
          return `
            <button
              type="button"
              class="ravi-wa-nav-row${selected === "true" ? " ravi-wa-nav-row--selected" : ""}${opaque ? " ravi-wa-nav-row--opaque" : ""}"
              data-ravi-omni-instance="${escapeAttribute(instance.id)}"
              aria-pressed="${selected}"
              title="${escapeAttribute(title)}"
            >
              <span class="ravi-wa-nav-row__avatar">OM</span>
              <span class="ravi-wa-nav-row__body">
                <span class="ravi-wa-nav-row__titleline">
                  <strong>${escapeHtml(instance.name)}</strong>
                  <span class="ravi-wa-nav-row__agent">${escapeHtml(instance.channel.replace("whatsapp-", ""))}</span>
                </span>
                <span class="ravi-wa-nav-row__subline">${escapeHtml(opaque ? "sem permissão para detalhes da instância" : subline || "sem profile sincronizado")}</span>
              </span>
              <span class="ravi-wa-nav-row__aside">
                <span class="ravi-wa-nav-row__elapsed">${escapeHtml(formatElapsedFromIso(instance.lastSeenAt || instance.updatedAt) || "-")}</span>
                <span class="ravi-wa-nav-row__state ravi-wa-nav-row__state--${opaque ? "locked" : stateClass}">${escapeHtml(opaque ? "opaque" : formatOmniInstanceStatus(instance))}</span>
              </span>
            </button>
          `;
        })
        .join("")}
    </div>
  `;
}

function renderOmniChatRows(items, currentChat, emptyText) {
  if (!items.length) {
    return `<p class="ravi-wa-empty">${escapeHtml(emptyText)}</p>`;
  }

  return `
    <div class="ravi-wa-nav-list">
      ${items
        .map((chat) => {
          const selected = currentChat?.id === chat.id ? "true" : "false";
          const opaque = isOmniOpaque(chat);
          const subline = opaque
            ? "sem permissão para detalhes do chat"
            : chat.lastMessagePreview || chat.externalId || "sem preview";
          const linkedSession = chat.linkedSession;
          const linkedState = opaque
            ? "locked"
            : linkedSession
              ? chipActivityClass(linkedSession.live?.activity)
              : "idle";
          const linkedLabel = opaque
            ? describeOmniMissingRelations(chat?.auth?.view?.missing) ||
              "sem permissão"
            : linkedSession
              ? `${linkedSession.sessionName} · ${chipActivityLabel(linkedSession.live?.activity)}`
              : "sem sessão";
          const title = buildOmniItemPermissionTitle(
            chat,
            chat.name || chat.externalId || chat.id,
          );
          return `
            <button
              type="button"
              class="ravi-wa-nav-row${selected === "true" ? " ravi-wa-nav-row--selected" : ""}${opaque ? " ravi-wa-nav-row--opaque" : ""}"
              data-ravi-omni-select-chat="${escapeAttribute(chat.id)}"
              aria-pressed="${selected}"
              title="${escapeAttribute(title)}"
            >
              <span class="ravi-wa-nav-row__avatar">WA</span>
              <span class="ravi-wa-nav-row__body">
                <span class="ravi-wa-nav-row__titleline">
                  <strong>${escapeHtml(chat.name || chat.externalId || "chat")}</strong>
                  <span class="ravi-wa-nav-row__agent">${escapeHtml(formatOmniChatType(chat.chatType))}</span>
                </span>
                <span class="ravi-wa-nav-row__subline">${escapeHtml(shorten(subline, 52))}</span>
                <span class="ravi-wa-nav-row__subline ravi-wa-nav-row__subline--session">${escapeHtml(linkedLabel)}</span>
              </span>
              <span class="ravi-wa-nav-row__aside">
                <span class="ravi-wa-nav-row__elapsed">${escapeHtml(formatElapsedFromIso(chat.lastMessageAt || chat.updatedAt) || "-")}</span>
                <span class="ravi-wa-nav-row__state ravi-wa-nav-row__state--${linkedState}">${escapeHtml(opaque ? "opaque" : formatUnreadLabel(chat.unreadCount))}</span>
              </span>
            </button>
          `;
        })
        .join("")}
    </div>
  `;
}

function renderOmniRoutingPanel(
  selectedChat,
  selectedSession,
  agents,
  selectedRouteAgentId,
  drafts,
) {
  if (!selectedChat) {
    return `
      <section class="ravi-wa-card ravi-wa-card--flush">
        <div class="ravi-wa-section-head">
          <h3>roteamento ravi</h3>
          <span>sem chat</span>
        </div>
        <p class="ravi-wa-empty">seleciona um chat do omni pra ver e configurar a sessão vinculada.</p>
      </section>
    `;
  }

  const currentLinkedSession = selectedChat.linkedSession || null;
  const routeFormState = {
    selectedChat,
    selectedSession,
    currentLinkedSession,
    selectedRouteAgentId,
    draftNewAgentId: omniDraftNewAgentId.trim() || null,
  };
  const bindAction = getOmniActionState("bind-existing", routeFormState);
  const createAction = getOmniActionState("create-session", routeFormState);
  const migrateAction = getOmniActionState("migrate-session", routeFormState);
  const createAgentAction = getOmniActionState(
    "create-agent-session",
    routeFormState,
  );
  const bindLabel = buildOmniBindButtonLabel(
    currentLinkedSession,
    selectedSession,
  );
  const bindDisabled =
    !bindAction.allowed ||
    !selectedSession ||
    (currentLinkedSession &&
      currentLinkedSession.sessionKey === selectedSession.sessionKey);
  const selectedRouteAgent =
    agents.find((agent) => agent.id === selectedRouteAgentId) || null;
  const migrateDisabled = !migrateAction.allowed;
    const migrateLabel = currentLinkedSession
      ? `Migrar para ${selectedRouteAgent?.id || "agent"}`
      : "Migrar sessão";
    const selectedChatOpaque = isOmniOpaque(selectedChat);
    const currentSessionOpaque = isOmniOpaque(currentLinkedSession);
    const currentSessionProfile = currentLinkedSession
      ? resolveSessionProviderProfile(currentLinkedSession)
      : null;
    const currentSessionRuntimeLabel = currentSessionProfile
      ? formatSessionRuntimeLabel(currentSessionProfile)
      : null;
    const routeSummaryText = selectedChatOpaque
      ? describeOmniMissingRelations(selectedChat?.auth?.view?.missing) ||
        "sem permissão para detalhes do chat"
      : selectedChat.lastMessagePreview ||
      selectedChat.externalId ||
      "sem preview";

  return `
    <section class="ravi-wa-card ravi-wa-card--flush">
      <div class="ravi-wa-section-head">
        <h3>roteamento ravi</h3>
        <span>${escapeHtml(formatOmniChatType(selectedChat.chatType))}</span>
      </div>
      <div class="ravi-wa-route-summary">
        <strong>${escapeHtml(selectedChat.name || selectedChat.externalId || "chat")}</strong>
        <p>${escapeHtml(routeSummaryText)}</p>
        <div class="ravi-wa-chip-row">
          <span class="ravi-wa-meta-chip">chatId ${escapeHtml(shorten(selectedChat.externalId || selectedChat.canonicalId || "-", 28))}</span>
          <span class="ravi-wa-meta-chip">unread ${escapeHtml(selectedChatOpaque ? "-" : String(selectedChat.unreadCount ?? 0))}</span>
          <span class="ravi-wa-meta-chip">participants ${escapeHtml(selectedChatOpaque ? "-" : String(selectedChat.participantCount ?? "-"))}</span>
        </div>
        ${
          selectedChatOpaque
            ? `<p class="ravi-wa-route-auth-hint">relação faltando: ${escapeHtml(describeOmniMissingRelations(selectedChat?.auth?.view?.missing) || "read route")}</p>`
            : ""
        }
      </div>

      <div class="ravi-wa-route-binding">
        <div class="ravi-wa-route-binding__current">
          <span class="ravi-wa-route-binding__label">sessão atual do chat</span>
          ${
            currentLinkedSession
              ? `
            <button
              type="button"
              class="ravi-wa-nav-row ravi-wa-nav-row--selected${currentSessionOpaque ? " ravi-wa-nav-row--opaque" : ""}"
              data-ravi-omni-select-session="${escapeAttribute(currentLinkedSession.sessionKey)}"
              title="${escapeAttribute(buildOmniItemPermissionTitle(currentLinkedSession, currentLinkedSession.sessionName))}"
            >
              ${renderProviderAvatar("ravi-wa-nav-row__avatar", currentSessionProfile)}
              <span class="ravi-wa-nav-row__body">
                <span class="ravi-wa-nav-row__titleline">
                  <strong>${escapeHtml(currentLinkedSession.sessionName)}</strong>
                  <span class="ravi-wa-nav-row__agent">${escapeHtml(currentSessionRuntimeLabel || currentLinkedSession.agentId)}</span>
                </span>
                <span class="ravi-wa-nav-row__subline">${escapeHtml(currentSessionOpaque ? describeOmniMissingRelations(currentLinkedSession?.auth?.view?.missing) || "sem permissão para detalhes da sessão" : [currentLinkedSession.agentId ? `agent ${currentLinkedSession.agentId}` : null, currentLinkedSession.chatId || currentLinkedSession.displayName || "sem chat vinculado"].filter(Boolean).join(" · "))}</span>
              </span>
              <span class="ravi-wa-nav-row__aside">
                <span class="ravi-wa-nav-row__elapsed">${escapeHtml(formatSessionElapsedCompact(currentLinkedSession) || "-")}</span>
                <span class="ravi-wa-nav-row__state ravi-wa-nav-row__state--${currentSessionOpaque ? "locked" : chipActivityClass(currentLinkedSession.live?.activity)}">${escapeHtml(currentSessionOpaque ? "opaque" : chipActivityLabel(currentLinkedSession.live?.activity))}</span>
              </span>
            </button>
          `
              : `<p class="ravi-wa-empty">${escapeHtml(selectedChatOpaque ? "sessão vinculada opaca pelo rebac." : "nenhuma sessão casada ainda.")}</p>`
          }
        </div>
        <div class="ravi-wa-actions">
          <button data-ravi-omni-open-chat="${escapeAttribute(selectedChat.id)}">Abrir chat</button>
          ${
            selectedSession
              ? `<button data-ravi-omni-bind-chat="${escapeAttribute(selectedChat.id)}" title="${escapeAttribute(buildOmniActionTitle(bindLabel, bindAction))}"${bindDisabled ? " disabled" : ""}>${escapeHtml(bindLabel)}</button>`
              : `<button disabled>Escolhe uma sessão</button>`
          }
        </div>
      </div>

      <section class="ravi-wa-route-builder">
        <div class="ravi-wa-section-head ravi-wa-section-head--spaced">
          <h3>criar nova sessão</h3>
          <span>${escapeHtml(selectedRouteAgent?.id || "agent")}</span>
        </div>
        <div class="ravi-wa-route-form">
          <label class="ravi-wa-field">
            <span>agent destino</span>
            <select id="ravi-wa-omni-target-agent">
              ${renderOmniAgentOptions(agents, selectedRouteAgentId)}
            </select>
          </label>
          <label class="ravi-wa-field">
            <span>nome da sessão</span>
            <input
              id="ravi-wa-omni-new-session-name"
              type="text"
              placeholder="${escapeAttribute(drafts.createSessionPlaceholder || "deixa vazio pra gerar")}"
              value="${escapeAttribute(omniDraftSessionName)}"
            />
          </label>
        </div>
        <div class="ravi-wa-actions${currentLinkedSession ? "" : " ravi-wa-actions--single"}">
          ${
            currentLinkedSession
              ? `<button data-ravi-omni-migrate-session="${escapeAttribute(selectedChat.id)}" title="${escapeAttribute(buildOmniActionTitle(migrateLabel, migrateAction))}"${migrateDisabled ? " disabled" : ""}>${escapeHtml(migrateLabel)}</button>`
              : ""
          }
          <button data-ravi-omni-create-session="${escapeAttribute(selectedChat.id)}" title="${escapeAttribute(buildOmniActionTitle("Criar sessão + vincular", createAction))}"${createAction.allowed ? "" : " disabled"}>Criar sessão + vincular</button>
        </div>
      </section>

      <section class="ravi-wa-route-builder">
        <div class="ravi-wa-section-head ravi-wa-section-head--spaced">
          <h3>novo agent + sessão</h3>
          <span>bootstrap</span>
        </div>
        <div class="ravi-wa-route-form">
          <label class="ravi-wa-field">
            <span>id do novo agent</span>
            <input
              id="ravi-wa-omni-new-agent-id"
              type="text"
              placeholder="sales, ops, achados-ia"
              value="${escapeAttribute(omniDraftNewAgentId)}"
            />
          </label>
          <label class="ravi-wa-field">
            <span>nome da sessão</span>
            <input
              id="ravi-wa-omni-new-agent-session-name"
              type="text"
              placeholder="${escapeAttribute(drafts.createNewAgentSessionPlaceholder || "deixa vazio pra gerar")}"
              value="${escapeAttribute(omniDraftNewAgentSessionName)}"
            />
          </label>
        </div>
        <div class="ravi-wa-actions ravi-wa-actions--single">
          <button data-ravi-omni-create-agent-session="${escapeAttribute(selectedChat.id)}" title="${escapeAttribute(buildOmniActionTitle("Criar agent + sessão + vincular", createAgentAction))}"${createAgentAction.allowed ? "" : " disabled"}>Criar agent + sessão + vincular</button>
        </div>
      </section>

      <div class="ravi-wa-section-head ravi-wa-section-head--spaced">
        <h3>sessões ravi</h3>
        <span>${filterOmniSessions(latestOmniPanel?.sessions || []).length}</span>
      </div>
      ${renderOmniSessionRows(filterOmniSessions(latestOmniPanel?.sessions || []), selectedSession, "Nenhuma sessão Ravi disponível.")}
    </section>
  `;
}

function renderOmniSessionRows(items, selectedSession, emptyText) {
  if (!items.length) {
    return `<p class="ravi-wa-empty">${escapeHtml(emptyText)}</p>`;
  }

  return `
    <div class="ravi-wa-nav-list ravi-wa-nav-list--tall">
      ${items
        .map((session) => {
            const selected =
              selectedSession?.sessionKey === session.sessionKey
                ? "true"
                : "false";
            const opaque = isOmniOpaque(session);
            const activityClass = opaque
              ? "locked"
              : chipActivityClass(session.live?.activity);
            const profile = resolveSessionProviderProfile(session);
            const runtimeLabel = formatSessionRuntimeLabel(profile);
            const linkedChat = opaque
              ? describeOmniMissingRelations(session?.auth?.view?.missing) ||
                "sem permissão para detalhes da sessão"
              : getLinkedChatLabel(session);
          const title = buildOmniItemPermissionTitle(
            session,
            session.sessionName,
          );
          return `
            <button
              type="button"
              class="ravi-wa-nav-row${selected === "true" ? " ravi-wa-nav-row--selected" : ""}${opaque ? " ravi-wa-nav-row--opaque" : ""}"
              data-ravi-omni-select-session="${escapeAttribute(session.sessionKey)}"
              aria-pressed="${selected}"
              title="${escapeAttribute(title)}"
            >
              ${renderProviderAvatar("ravi-wa-nav-row__avatar", profile)}
              <span class="ravi-wa-nav-row__body">
                <span class="ravi-wa-nav-row__titleline">
                  <strong>${escapeHtml(session.sessionName)}</strong>
                  <span class="ravi-wa-nav-row__agent">${escapeHtml(runtimeLabel || session.agentId)}</span>
                </span>
                <span class="ravi-wa-nav-row__subline">${escapeHtml(shorten([session.agentId ? `agent ${session.agentId}` : null, linkedChat || session.chatId || "sem chat vinculado"].filter(Boolean).join(" · "), 54))}</span>
              </span>
              <span class="ravi-wa-nav-row__aside">
                <span class="ravi-wa-nav-row__elapsed">${escapeHtml(formatSessionElapsedCompact(session) || "-")}</span>
                <span class="ravi-wa-nav-row__state ravi-wa-nav-row__state--${activityClass}">${escapeHtml(opaque ? "opaque" : chipActivityLabel(session.live?.activity))}</span>
              </span>
            </button>
          `;
        })
        .join("")}
    </div>
  `;
}

function renderOmniGroupRows(items) {
  if (!items.length) {
    return `<p class="ravi-wa-empty">Nenhum grupo listado nessa instância.</p>`;
  }

  return `
    <div class="ravi-wa-nav-list">
      ${items
        .map((group) => {
          const opaque = isOmniOpaque(group);
          const title = buildOmniItemPermissionTitle(
            group,
            group.name || group.externalId || "grupo",
          );
          return `
          <button
            type="button"
            class="ravi-wa-nav-row${opaque ? " ravi-wa-nav-row--opaque" : ""}"
            data-ravi-omni-open-group="${escapeAttribute(group.externalId || "")}"
            title="${escapeAttribute(title)}"
          >
            <span class="ravi-wa-nav-row__avatar">GR</span>
            <span class="ravi-wa-nav-row__body">
              <span class="ravi-wa-nav-row__titleline">
                <strong>${escapeHtml(group.name || group.externalId || "grupo")}</strong>
                <span class="ravi-wa-nav-row__agent">${escapeHtml(group.isCommunity ? "community" : "group")}</span>
              </span>
              <span class="ravi-wa-nav-row__subline">${escapeHtml(opaque ? describeOmniMissingRelations(group?.auth?.view?.missing) || "sem permissão para detalhes do grupo" : group.description || group.externalId || "sem descrição")}</span>
            </span>
            <span class="ravi-wa-nav-row__aside">
              <span class="ravi-wa-nav-row__elapsed">${escapeHtml(opaque ? "-" : group.memberCount != null ? `${group.memberCount} membros` : "-")}</span>
              <span class="ravi-wa-nav-row__state ravi-wa-nav-row__state--${opaque ? "locked" : "idle"}">${escapeHtml(opaque ? "opaque" : group.isReadOnly ? "read only" : "aberto")}</span>
            </span>
          </button>
        `;
        })
        .join("")}
    </div>
  `;
}

function renderRecentStack(container) {
  container.innerHTML = "";
  container.classList.add("ravi-hidden");
}

function renderLiveEventsCard(session) {
  const events = Array.isArray(session?.live?.events)
    ? session.live.events.slice(0, 8)
    : [];
  if (!events.length) {
    return `
      <section class="ravi-wa-card">
        <div class="ravi-wa-section-head">
          <h3>tempo real</h3>
          <span>0</span>
        </div>
        <p class="ravi-wa-empty">sem eventos vivos dessa sessão ainda.</p>
      </section>
    `;
  }

  return `
    <section class="ravi-wa-card">
      <div class="ravi-wa-section-head">
        <h3>tempo real</h3>
        <span>${escapeHtml(chipActivityLabel(session?.live?.activity || "idle"))}</span>
      </div>
      <div class="ravi-wa-live-log">
        ${events
          .map((event) => {
            const kind = chipActivityClass(eventKindToActivity(event.kind));
            return `
              <div class="ravi-wa-live-line ravi-wa-live-line--${kind}">
                <div class="ravi-wa-live-line__meta">
                  <span>${escapeHtml(formatElapsedCompact(event.timestamp) || "agora")}</span>
                  <strong>${escapeHtml(event.label || event.kind)}</strong>
                </div>
                <div class="ravi-wa-live-line__text">${escapeHtml(event.detail || event.kind)}</div>
              </div>
            `;
          })
          .join("")}
      </div>
    </section>
  `;
}

const SESSION_TRACE_EVENT_PRESENTERS = {
  "channel.message.received": {
    kind: "message.in",
    category: "msg",
    activity: "thinking",
    label: "mensagem recebida",
    detail: (event) => tracePreview(event, "entrada do chat"),
  },
  "route.resolved": {
    kind: "route.resolved",
    category: "route",
    activity: "thinking",
    label: "rota resolvida",
    detail: (event) => traceStatusDetail(event, "sessão escolhida"),
  },
  "route.rejected": {
    kind: "route.rejected",
    category: "route",
    activity: "blocked",
    label: "rota rejeitada",
    detail: (event) => tracePreview(event, "sem rota válida"),
  },
  "prompt.published": {
    kind: "prompt.published",
    category: "tool",
    activity: "thinking",
    label: "prompt publicado",
    detail: (event) => tracePreview(event, "turno enviado ao runtime"),
  },
  "dispatch.push_existing": {
    kind: "dispatch.push",
    category: "tool",
    activity: "thinking",
    label: "runtime acordado",
    detail: (event) => traceStatusDetail(event, "sessão viva recebeu o turno"),
  },
  "dispatch.queued": {
    kind: "dispatch.queued",
    category: "tool",
    activity: "thinking",
    label: "turno enfileirado",
    detail: (event) => traceStatusDetail(event, "aguardando runtime"),
  },
  "dispatch.interrupt_requested": {
    kind: "dispatch.interrupt",
    category: "tool",
    activity: "blocked",
    label: "interrupção solicitada",
    detail: (event) => tracePreview(event, "turno interrompido"),
  },
  "runtime.status": {
    kind: "runtime.status",
    category: "runtime",
    activity: "thinking",
    label: "runtime atualizado",
    detail: (event) => traceStatusDetail(event, "estado do runtime"),
  },
  "runtime.start": {
    kind: "runtime.start",
    category: "runtime",
    activity: "thinking",
    label: "runtime iniciou",
    detail: (event) => traceStatusDetail(event, "preparando provider"),
  },
  "adapter.request": {
    kind: "adapter.request",
    category: "tool",
    activity: "thinking",
    label: "request ao provider",
    detail: (event) => traceProviderDetail(event, "handoff para o modelo"),
  },
  "tool.start": {
    kind: "tool.start",
    category: "tool",
    activity: "thinking",
    label: "tool iniciou",
    detail: (event) => tracePreview(event, "execução de ferramenta"),
  },
  "tool.end": {
    kind: "tool.end",
    category: "tool",
    activity: "streaming",
    label: "tool concluiu",
    detail: (event) => traceDurationDetail(event, "ferramenta finalizada"),
  },
  "assistant.message": {
    kind: "assistant.message",
    category: "out",
    activity: "streaming",
    label: "assistant gerou texto",
    detail: (event) => tracePreview(event, "resposta em construção"),
  },
  "response.emitted": {
    kind: "response.emitted",
    category: "out",
    activity: "streaming",
    label: "resposta emitida",
    detail: (event) => tracePreview(event, "saída enviada ao gateway"),
  },
  "delivery.delivered": {
    kind: "delivery.delivered",
    category: "delivery",
    activity: "streaming",
    label: "entrega confirmada",
    detail: (event) => traceStatusDetail(event, "mensagem entregue"),
  },
  "delivery.failed": {
    kind: "delivery.failed",
    category: "delivery",
    activity: "blocked",
    label: "entrega falhou",
    detail: (event) => tracePreview(event, "falha no envio"),
  },
  "delivery.dropped": {
    kind: "delivery.dropped",
    category: "delivery",
    activity: "blocked",
    label: "entrega descartada",
    detail: (event) => tracePreview(event, "gateway descartou a saída"),
  },
  "turn.complete": {
    kind: "turn.complete",
    category: "runtime",
    activity: "streaming",
    label: "turno concluído",
    detail: (event) => traceDurationDetail(event, "runtime finalizou"),
  },
  "turn.failed": {
    kind: "turn.failed",
    category: "runtime",
    activity: "blocked",
    label: "turno falhou",
    detail: (event) => tracePreview(event, "runtime falhou"),
  },
  "turn.interrupted": {
    kind: "turn.interrupted",
    category: "runtime",
    activity: "blocked",
    label: "turno interrompido",
    detail: (event) => tracePreview(event, "runtime interrompido"),
  },
};

const SESSION_TRACE_GROUP_PRESENTERS = {
  channel: { category: "msg", activity: "thinking", label: "evento do chat" },
  routing: { category: "route", activity: "thinking", label: "evento de rota" },
  prompt: { category: "tool", activity: "thinking", label: "evento de prompt" },
  dispatch: { category: "tool", activity: "thinking", label: "evento de dispatch" },
  runtime: { category: "runtime", activity: "thinking", label: "evento de runtime" },
  adapter: { category: "tool", activity: "thinking", label: "evento do provider" },
  tool: { category: "tool", activity: "thinking", label: "evento de tool" },
  response: { category: "out", activity: "streaming", label: "evento de resposta" },
  delivery: { category: "delivery", activity: "streaming", label: "evento de entrega" },
};

const SESSION_TRACE_IGNORED_EVENT_TYPES = new Set(["presence.typing"]);
const SESSION_TRACE_IGNORED_GROUPS = new Set(["presence"]);

function renderSessionFocusLifeEvents(session, traceEvents = []) {
  const events = getSessionFocusLifeEvents(session, traceEvents).slice(0, 5);
  if (!events.length) {
    return `
      <div class="life-events">
        <div class="life-event is-primary" data-category="runtime">
          <span class="life-node"></span>
          <span class="life-copy">
            <span class="life-code">runtime.idle</span>
            <span class="life-label">sem eventos vivos dessa sessão ainda</span>
          </span>
          <span class="life-meta">agora</span>
        </div>
      </div>
    `;
  }

  const animationDelays = buildSessionFocusEventAnimationDelays(
    session?.sessionKey,
    events,
  );
  return `
    <div class="life-events">
      ${events
        .map((event, index) => {
          const kind = chipActivityClass(event.activity || eventKindToActivity(event.kind));
          const category = resolveSessionFocusEventCategory(event);
          const signature = buildSessionFocusEventSignature(event);
          const animationDelay = animationDelays.get(signature);
          const isNew = Number.isFinite(animationDelay);
          const stateClass =
            index === 0
              ? ` is-primary${isNew ? " is-new" : ""}`
              : isNew
                ? " is-new"
                : "";
          const styleAttribute = isNew
            ? ` style="--event-delay: ${Math.max(0, Math.round(animationDelay))}ms"`
            : "";
          return `
            <div class="life-event life-event--${kind}${stateClass}" data-category="${escapeAttribute(category)}"${styleAttribute}>
              <span class="life-node"></span>
              <span class="life-copy">
                <span class="life-code">${escapeHtml(event.kind || event.label || "event")}</span>
                <span class="life-label">${escapeHtml(event.detail || event.label || event.kind)}</span>
              </span>
              <span class="life-meta">${escapeHtml(formatElapsedCompact(event.timestamp) || "agora")}</span>
            </div>
          `;
        })
        .join("")}
    </div>
  `;
}

function renderSessionFocusTtsPanel(session) {
  if (!session?.agentId) return "";
  if (ttsConfigOpen) void refreshTtsVoices(false);
  const agent = findSnapshotAgent(session.agentId);
  const defaults = agent?.defaults && typeof agent.defaults === "object" ? agent.defaults : {};
  const voiceSettings = readTtsObject(defaults.tts_voice_settings || defaults.ttsVoiceSettings);
  const elevenlabs = readTtsObject(defaults.tts_elevenlabs || defaults.ttsElevenLabs || defaults.tts_full_api);
  const draft = ttsDraftsByAgentId.get(session.agentId) || {};
  const enabled = isTtsDefaultEnabled(defaults);
  const voiceId = draft.voiceId ?? defaults.tts_voice ?? defaults.tts_voice_id ?? "";
  const selectedVoice = findTtsVoice(voiceId);
  const voiceName = draft.voiceName || defaults.tts_voice_name || selectedVoice?.name || (voiceId ? "voz selecionada" : "escolher voz");
  const voiceDescription =
    draft.voiceDescription || defaults.tts_voice_description || selectedVoice?.description || "";
  const voiceCategory = draft.voiceCategory || defaults.tts_voice_category || selectedVoice?.category || "";
  const voicePreviewUrl = draft.voicePreviewUrl || defaults.tts_voice_preview_url || selectedVoice?.previewUrl || "";
  const modelId = draft.modelId ?? defaults.tts_model ?? defaults.tts_model_id ?? "eleven_multilingual_v2";
  const lang = draft.lang ?? defaults.tts_lang ?? "pt-br";
  const outputFormat = draft.outputFormat ?? defaults.tts_format ?? defaults.tts_output_format ?? "mp3_44100_128";
  const speed = draft.speed ?? defaults.tts_speed ?? voiceSettings?.speed ?? 1;
  const voices = getTtsVoiceOptions(voiceId);
  const visibleVoiceCount = voices.filter((voice) => isTtsVoiceVisibleForQuery(voice, ttsVoiceQuery)).length;
  const statusText = ttsVoiceListLoading
    ? "carregando vozes"
    : ttsVoiceListError
      ? "falha ao listar vozes"
      : `${ttsVoiceList.length} vozes`;
  return `
    <details class="ravi-wa-tts-shell" data-ravi-tts-config${ttsConfigOpen ? " open" : ""}>
      <summary class="ravi-wa-tts-summary">
        <span>voz do agent</span>
        <strong>${escapeHtml(voiceName)}</strong>
        <em>${enabled ? "auto" : "manual"}</em>
      </summary>
    <form class="ravi-wa-tts-panel" data-ravi-tts-form data-ravi-tts-agent-id="${escapeAttribute(session.agentId)}" data-ravi-tts-session-key="${escapeAttribute(session.sessionKey || "")}" data-ravi-tts-session-name="${escapeAttribute(session.sessionName || session.name || "")}" data-ravi-tts-chat-id="${escapeAttribute(session.chatId || session.lastTo || "")}">
      <input type="hidden" name="voiceId" value="${escapeAttribute(voiceId)}">
      <input type="hidden" name="voiceName" value="${escapeAttribute(voiceName)}">
      <input type="hidden" name="voiceDescription" value="${escapeAttribute(voiceDescription)}">
      <input type="hidden" name="voiceCategory" value="${escapeAttribute(voiceCategory)}">
      <input type="hidden" name="voicePreviewUrl" value="${escapeAttribute(voicePreviewUrl)}">
      <div class="ravi-wa-tts-panel__head">
        <span>voz</span>
        <label class="ravi-wa-tts-toggle">
          <input type="checkbox" name="enabled"${enabled ? " checked" : ""}>
          <span>auto</span>
        </label>
      </div>

      <div class="ravi-wa-tts-current">
        <div class="ravi-wa-tts-current__mark" aria-hidden="true">${renderTtsWaveGlyph()}</div>
        <div class="ravi-wa-tts-current__copy">
          <strong>${escapeHtml(voiceName)}</strong>
          <span>${escapeHtml(formatTtsVoiceDetail({ description: voiceDescription, category: voiceCategory }))}</span>
        </div>
      </div>

      <div class="ravi-wa-tts-voice-tools">
        <input data-ravi-tts-voice-search value="${escapeAttribute(ttsVoiceQuery)}" placeholder="buscar voz">
        <button type="button" class="chip-button" data-ravi-tts-voice-refresh="true">${ttsVoiceListLoading ? "..." : "atualizar"}</button>
      </div>

      <div class="ravi-wa-tts-voice-list" data-ravi-tts-voice-list>
        ${voices.length
          ? `${voices.map((voice) => renderTtsVoiceCard(voice, voiceId, ttsVoiceQuery)).join("")}<div class="ravi-wa-tts-empty" data-ravi-tts-filter-empty${visibleVoiceCount ? " hidden" : ""}>nenhuma voz encontrada</div>`
          : `<div class="ravi-wa-tts-empty">${escapeHtml(ttsVoiceListError || "nenhuma voz encontrada")}</div>`}
      </div>
      <div class="ravi-wa-tts-status">${escapeHtml(statusText)}</div>

      <label class="ravi-wa-tts-range">
        <span>ritmo <b>${escapeHtml(formatTtsSpeed(speed))}</b></span>
        <input type="range" name="speed" min="0.75" max="1.25" step="0.05" value="${escapeAttribute(speed)}">
      </label>

      <details class="ravi-wa-tts-advanced">
        <summary>avançado</summary>
        <div class="ravi-wa-tts-grid">
          <label>
            <span>model</span>
            <input name="modelId" value="${escapeAttribute(modelId)}" placeholder="eleven_multilingual_v2">
          </label>
          <label>
            <span>lang</span>
            <input name="lang" value="${escapeAttribute(lang)}" placeholder="pt-br">
          </label>
        </div>
        <label class="ravi-wa-tts-output">
          <span>format</span>
          <input name="outputFormat" value="${escapeAttribute(outputFormat)}" placeholder="mp3_44100_128">
        </label>
        <label>
          <span>voiceSettings</span>
          <textarea name="voiceSettings" spellcheck="false">${escapeHtml(formatTtsJson(voiceSettings))}</textarea>
        </label>
        <label>
          <span>elevenlabs request</span>
          <textarea name="elevenlabs" spellcheck="false">${escapeHtml(formatTtsJson(elevenlabs))}</textarea>
        </label>
      </details>
      <div class="ravi-wa-tts-actions">
        <button type="submit" class="chip-button primary"${ttsSettingsSaving ? " disabled" : ""}>salvar voz</button>
      </div>
    </form>
    </details>
  `;
}

function renderTtsWaveGlyph() {
  return `<span></span><span></span><span></span><span></span>`;
}

function renderTtsVoiceCard(voice, selectedVoiceId, query = "") {
  const labels = voice.labels && typeof voice.labels === "object" ? voice.labels : {};
  const labelText = [labels.accent, labels.gender, labels.age].filter(Boolean).slice(0, 2).join(" · ");
  const detail = formatTtsVoiceDetail({
    description: labelText || voice.description,
    category: voice.category,
  });
  const selected = voice.voiceId === selectedVoiceId;
  const hidden = isTtsVoiceVisibleForQuery(voice, query) ? "" : " hidden";
  return `
    <div
      role="button"
      tabindex="0"
      class="ravi-wa-tts-voice${selected ? " is-selected" : ""}"
      data-ravi-tts-voice-id="${escapeAttribute(voice.voiceId)}"
      data-ravi-tts-voice-name="${escapeAttribute(voice.name || "")}"
      data-ravi-tts-voice-search="${escapeAttribute(buildTtsVoiceSearchText(voice))}"
      aria-pressed="${selected ? "true" : "false"}"
      ${hidden}
    >
      <span class="ravi-wa-tts-voice__copy">
        <span class="ravi-wa-tts-voice__name">${escapeHtml(voice.name || "voz")}</span>
        <span class="ravi-wa-tts-voice__meta">${escapeHtml(detail)}</span>
      </span>
      <button
        type="button"
        class="ravi-wa-tts-voice__play"
        data-ravi-tts-voice-play-id="${escapeAttribute(voice.voiceId)}"
        aria-label="ouvir ${escapeAttribute(voice.name || "voz")}"
        ${ttsPreviewInFlight ? " disabled" : ""}
      ><span aria-hidden="true"></span></button>
    </div>
  `;
}

function getTtsVoiceOptions(selectedVoiceId) {
  const selected = selectedVoiceId ? findTtsVoice(selectedVoiceId) : null;
  const voices = ttsVoiceList;
  const withSelected = selected && !voices.some((voice) => voice.voiceId === selected.voiceId) ? [selected, ...voices] : voices;
  return withSelected.slice(0, 60);
}

function isTtsVoiceVisibleForQuery(voice, query) {
  const normalized = normalizeLookupToken(query);
  return !normalized || buildTtsVoiceSearchText(voice).includes(normalized);
}

function filterTtsVoiceCards(query) {
  ttsVoiceQuery = query;
  const normalized = normalizeLookupToken(query);
  const list = document.querySelector("[data-ravi-tts-voice-list]");
  if (!list) return;
  let visibleCount = 0;
  list.querySelectorAll("[data-ravi-tts-voice-id]").forEach((button) => {
    const haystack = button.getAttribute("data-ravi-tts-voice-search") || "";
    const visible = !normalized || haystack.includes(normalized);
    button.hidden = !visible;
    if (visible) visibleCount += 1;
  });
  const empty = list.querySelector("[data-ravi-tts-filter-empty]");
  if (empty) empty.hidden = visibleCount > 0;
}

function findTtsVoice(voiceId) {
  if (!voiceId) return null;
  return ttsVoiceList.find((voice) => voice.voiceId === voiceId) || null;
}

function updateTtsDraft(agentId, patch) {
  const current = ttsDraftsByAgentId.get(agentId) || {};
  ttsDraftsByAgentId.set(agentId, { ...current, ...patch });
}

function selectTtsVoice(agentId, voiceId, sourceElement = null) {
  if (!agentId || !voiceId) return;
  const list = sourceElement?.closest?.("[data-ravi-tts-voice-list]");
  if (list) ttsVoiceListScrollTop = list.scrollTop;
  const voice = findTtsVoice(voiceId);
  updateTtsDraft(agentId, buildTtsVoicePatch(voice) || {
    voiceId,
    voiceName: sourceElement?.getAttribute?.("data-ravi-tts-voice-name") || "",
    voiceDescription: "",
    voiceCategory: "",
    voicePreviewUrl: "",
  });
  requestRender();
}

function buildTtsVoicePatch(voice) {
  if (!voice?.voiceId) return null;
  return {
    voiceId: voice.voiceId,
    voiceName: voice.name || "",
    voiceDescription: voice.description || "",
    voiceCategory: voice.category || "",
    voicePreviewUrl: voice.previewUrl || "",
  };
}

function buildTtsVoiceSearchText(voice) {
  const labels = voice?.labels && typeof voice.labels === "object" ? Object.values(voice.labels) : [];
  return normalizeLookupToken([voice?.name, voice?.category, voice?.description, ...labels].filter(Boolean).join(" "));
}

function formatTtsVoiceDetail(input) {
  const parts = [input?.category, input?.description].filter((item) => typeof item === "string" && item.trim());
  return parts.length ? parts.join(" · ") : "preview de voz";
}

function formatTtsSpeed(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(2).replace(/\.00$/, "") : "1";
}

function findSnapshotAgent(agentId) {
  const id = normalizeTaskAgentId(agentId);
  if (!id) return null;
  const agents = Array.isArray(latestSnapshot?.agents) ? latestSnapshot.agents : [];
  return agents.find((agent) => normalizeTaskAgentId(agent?.id || agent?.agentId || agent?.name) === id) || null;
}

function isTtsDefaultEnabled(defaults) {
  const value = defaults?.tts_auto ?? defaults?.ttsAuto ?? defaults?.tts_enabled;
  if (value === true) return true;
  if (typeof value === "string") return ["on", "true", "1", "yes", "enabled"].includes(value.trim().toLowerCase());
  return false;
}

function readTtsObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function formatTtsJson(value) {
  return value ? JSON.stringify(value, null, 2) : "";
}

async function saveFocusedAgentTtsSettings(form) {
  if (ttsSettingsSaving) return;
  const agentId = form?.dataset?.raviTtsAgentId;
  if (!agentId) return;
  let settings;
  try {
    settings = readTtsSettingsForm(form);
  } catch (error) {
    setSidebarNotice("warning", error?.message || String(error), 4200);
    return;
  }
  ttsSettingsSaving = true;
  try {
    const response = await chrome.runtime.sendMessage({
      type: "ravi:set-agent-tts",
      payload: { agentId, settings },
    });
    if (!response?.ok) {
      setBridgeErrorFromResponse(response, "não consegui salvar a voz do agent");
      if (isContextKeyBridgeResponse(response)) {
        setSidebarNotice("warning", "context key inválido; atualize a chave nas opções da extensão", 5200);
      }
      return;
    }
    ttsDraftsByAgentId.delete(agentId);
    setSidebarNotice("success", "voz do agent salva", 2200);
    void refreshSnapshot();
  } catch (error) {
    handleRuntimeError(error);
  } finally {
    ttsSettingsSaving = false;
    requestRender();
  }
}

async function testFocusedAgentTts(form, settingsPatch = null) {
  if (ttsPreviewInFlight) return;
  const agentId = form?.dataset?.raviTtsAgentId;
  if (!agentId) return;
  let settings;
  try {
    settings = {
      ...readTtsSettingsForm(form),
      ...(settingsPatch && typeof settingsPatch === "object" ? settingsPatch : {}),
    };
  } catch (error) {
    setSidebarNotice("warning", error?.message || String(error), 4200);
    return;
  }
  ttsPreviewInFlight = true;
  setSidebarNotice("info", "carregando preview de voz", 1800);
  requestRender();
  try {
    primeTtsPreviewAudioContext();
    if (settings.voicePreviewUrl) {
      const previewStatus = await playTtsPreviewUrl(settings.voicePreviewUrl);
      if (previewStatus === "playing") {
        setSidebarNotice("success", "preview de voz", 1600);
        return;
      }
      if (previewStatus === "blocked") {
        setSidebarNotice("warning", "o navegador bloqueou o preview; clica no WhatsApp e tenta de novo.", 4200);
        return;
      }
      setSidebarNotice("warning", "preview direto falhou; tentando gerar pelo Ravi", 2600);
      console.debug("[ravi-wa-overlay] voice preview URL failed; falling back to generated TTS", previewStatus);
    }

    const previewId = createTtsPreviewRequestId();
    const requestedAt = Date.now();
    const response = await chrome.runtime.sendMessage({
      type: "ravi:tts-say",
      payload: {
        id: previewId,
        clientId,
        text: "Teste de voz do Ravi.",
        agentId,
        sessionKey: form.dataset.raviTtsSessionKey || undefined,
        sessionName: form.dataset.raviTtsSessionName || undefined,
        chatId: form.dataset.raviTtsChatId || undefined,
        ...settings,
      },
    });
    if (!response?.ok) {
      setBridgeErrorFromResponse(response, "não consegui disparar o teste de voz");
      setSidebarNotice(
        "warning",
        isContextKeyBridgeResponse(response)
          ? "context key inválido; preview gerado pelo Ravi não pode rodar"
          : "não consegui gerar preview pelo Ravi",
        4200,
      );
      return;
    }
    setSidebarNotice("info", "gerando preview de voz", 2600);
    const generated = await waitForGeneratedTtsPreviewItem({
      id: previewId,
      since: requestedAt - 1000,
      agentId,
      sessionKey: form.dataset.raviTtsSessionKey || "",
      sessionName: form.dataset.raviTtsSessionName || "",
      chatId: form.dataset.raviTtsChatId || "",
    });
    if (generated.status === "playing") {
      setSidebarNotice("success", "preview de voz", 1600);
      return;
    }
    if (generated.status === "blocked") {
      setSidebarNotice("warning", "o navegador bloqueou o áudio; clica no WhatsApp e tenta de novo.", 5200);
      return;
    }
    if (generated.status === "timeout") {
      scheduleTtsPlaybackPollBurst();
      setSidebarNotice("warning", "preview gerado demorou; vou tentar tocar pela fila", 5200);
      return;
    }
    setSidebarNotice(
      "warning",
      generated.item?.error ? `preview falhou: ${generated.item.error}` : "não consegui tocar o preview gerado",
      5200,
    );
  } catch (error) {
    handleRuntimeError(error);
  } finally {
    ttsPreviewInFlight = false;
    requestRender();
  }
}

function readTtsSettingsForm(form) {
  const data = new FormData(form);
  return {
    enabled: data.get("enabled") === "on",
    voiceId: readFormString(data, "voiceId"),
    voiceName: readFormString(data, "voiceName"),
    voiceDescription: readFormString(data, "voiceDescription"),
    voiceCategory: readFormString(data, "voiceCategory"),
    voicePreviewUrl: readFormString(data, "voicePreviewUrl"),
    modelId: readFormString(data, "modelId"),
    speed: readFormNumber(data, "speed"),
    lang: readFormString(data, "lang"),
    outputFormat: readFormString(data, "outputFormat"),
    voiceSettings: readJsonTextarea(data, "voiceSettings", "voiceSettings"),
    elevenlabs: readJsonTextarea(data, "elevenlabs", "elevenlabs request"),
  };
}

function isContextKeyBridgeResponse(response) {
  const status = typeof response?.status === "number" ? response.status : 0;
  const code = typeof response?.code === "string" ? response.code : "";
  const error = typeof response?.error === "string" ? response.error : "";
  return (
    status === 401 ||
    status === 403 ||
    code === "invalid_context_key" ||
    code === "no_active_server" ||
    code.startsWith("context_key_") ||
    code === "http_401" ||
    code === "http_403" ||
    /unknown context key|context key|rctx_/i.test(error)
  );
}

function readFormString(data, key) {
  const value = data.get(key);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readFormNumber(data, key) {
  const value = readFormString(data, key);
  if (!value) return undefined;
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed)) throw new Error(`${key} precisa ser número`);
  return parsed;
}

function readJsonTextarea(data, key, label) {
  const value = readFormString(data, key);
  if (!value) return undefined;
  const parsed = JSON.parse(value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} precisa ser JSON object`);
  }
  return parsed;
}

function buildSessionFocusEventAnimationDelays(sessionKey, events) {
  const delays = new Map();
  if (!sessionKey || !Array.isArray(events) || !events.length) return delays;

  let state = sessionFocusAnimatedEventSignatures.get(sessionKey);
  if (!state || !(state.seen instanceof Set) || !Array.isArray(state.order)) {
    state = { seen: new Set(), order: [] };
    sessionFocusAnimatedEventSignatures.set(sessionKey, state);
  }

  const newSignatures = [];
  events.forEach((event) => {
    const signature = buildSessionFocusEventSignature(event);
    if (!signature || state.seen.has(signature)) return;
    state.seen.add(signature);
    state.order.push(signature);
    newSignatures.push(signature);
  });

  newSignatures
    .slice()
    .reverse()
    .forEach((signature, index) => {
      delays.set(signature, index * SESSION_FOCUS_EVENT_STAGGER_MS);
    });

  while (state.order.length > 120) {
    const expired = state.order.shift();
    state.seen.delete(expired);
  }

  return delays;
}

function buildSessionFocusEventSignature(event) {
  return [
    event.id,
    event.turnId,
    event.runId,
    event.messageId,
    event.kind,
    event.timestamp,
    event.label,
    event.detail,
  ]
    .filter((value) => value !== null && value !== undefined && value !== "")
    .join("|");
}

function getSessionFocusLifeEvents(session, traceEvents = []) {
  const liveEvents = Array.isArray(session?.live?.events)
    ? session.live.events.map(normalizeLiveSessionFocusEvent).filter(Boolean)
    : [];
  if (liveEvents.length) return liveEvents;

  const fallbackEvents = Array.isArray(traceEvents)
    ? traceEvents
    : getSessionFocusTraceEvents(session);
  return fallbackEvents.map(normalizeTraceSessionFocusEvent).filter(Boolean);
}

function getSessionFocusTraceEvents(session) {
  const sessionKey = session?.sessionKey;
  if (!sessionKey) return [];
  const cached = sessionFocusTraceCache.get(sessionKey);
  return Array.isArray(cached?.events) ? cached.events : [];
}

function normalizeLiveSessionFocusEvent(event) {
  if (!event || typeof event !== "object") return null;
  const kind = event.kind || event.label || "event";
  return {
    ...event,
    kind,
    category: resolveSessionFocusEventCategory(event),
    label: event.label || kind,
    detail: event.detail || event.label || kind,
    timestamp: normalizeSessionFocusTimestamp(event.timestamp),
  };
}

function normalizeTraceSessionFocusEvent(event) {
  if (!event || typeof event !== "object") return null;
  const presenter = resolveSessionTraceEventPresenter(event);
  if (!presenter) return null;
  const rawKind = event.eventType || event.kind || event.type || "event";
  const kind = presenter.kind || rawKind;
  const label =
    typeof presenter.label === "function"
      ? presenter.label(event)
      : presenter.label || rawKind;
  const detail =
    typeof presenter.detail === "function"
      ? presenter.detail(event)
      : presenter.detail || buildSessionTraceEventDetail(event, label);
  return {
    id: event.id ?? null,
    turnId: event.turnId ?? null,
    runId: event.runId ?? null,
    messageId: event.messageId ?? null,
    kind,
    category: presenter.category || resolveSessionFocusEventCategory({ category: event.eventGroup, kind }),
    activity: presenter.activity || eventKindToActivity(rawKind),
    label,
    detail,
    timestamp: normalizeSessionFocusTimestamp(event.timestamp ?? event.createdAt),
  };
}

function resolveSessionTraceEventPresenter(event) {
  const eventType = String(event?.eventType || event?.kind || event?.type || "").toLowerCase();
  const eventGroup = String(event?.eventGroup || "").toLowerCase();
  if (!eventType) return null;
  if (SESSION_TRACE_IGNORED_EVENT_TYPES.has(eventType)) return null;
  if (SESSION_TRACE_IGNORED_GROUPS.has(eventGroup)) return null;

  if (SESSION_TRACE_EVENT_PRESENTERS[eventType]) {
    return SESSION_TRACE_EVENT_PRESENTERS[eventType];
  }
  const grouped = SESSION_TRACE_GROUP_PRESENTERS[eventGroup] || null;
  if (!grouped) {
    return {
      kind: eventType,
      category: resolveSessionFocusEventCategory({ category: eventGroup, kind: eventType }),
      activity: eventKindToActivity(eventType),
      label: eventType,
      detail: (entry) => buildSessionTraceEventDetail(entry, eventType),
    };
  }

  const terminalFailure = /fail|dropped|blocked|timeout|interrupt|rejected/.test(eventType);
  return {
    ...grouped,
    kind: eventType,
    activity: terminalFailure ? "blocked" : grouped.activity,
    label: grouped.label,
    detail: (entry) => buildSessionTraceEventDetail(entry, eventType),
  };
}

function buildSessionTraceEventDetail(event, fallback) {
  if (event?.error) return event.error;
  if (event?.preview) return event.preview;

  const parts = [
    event?.status,
    event?.provider,
    event?.model,
    typeof event?.durationMs === "number" && Number.isFinite(event.durationMs)
      ? formatDurationCompactMs(event.durationMs)
      : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : fallback;
}

function tracePreview(event, fallback) {
  return shorten(event?.preview || event?.status || fallback, 96);
}

function traceStatusDetail(event, fallback) {
  return shorten(event?.status || event?.preview || fallback, 96);
}

function traceDurationDetail(event, fallback) {
  const duration =
    typeof event?.durationMs === "number" && Number.isFinite(event.durationMs)
      ? formatDurationCompactMs(event.durationMs)
      : "";
  return [duration, event?.status].filter(Boolean).join(" · ") || tracePreview(event, fallback);
}

function traceProviderDetail(event, fallback) {
  return (
    [event?.provider, event?.model, traceDurationDetail(event, "")]
      .filter(Boolean)
      .join(" · ") || tracePreview(event, fallback)
  );
}

function normalizeSessionFocusTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

function formatSessionFocusEventSummary(event) {
  const normalized = normalizeTraceSessionFocusEvent(event);
  if (!normalized) return "";
  return normalized.detail || normalized.label || normalized.kind || "";
}

function resolveSessionFocusEventCategory(event) {
  const raw = String(event?.category || event?.kind || "").toLowerCase();
  if (/channel|message|msg/.test(raw)) return "msg";
  if (/deliver/.test(raw)) return "delivery";
  if (/tool|command|exec|adapter|dispatch|prompt/.test(raw)) return "tool";
  if (/route/.test(raw)) return "route";
  if (/response|assistant|outbound|emit/.test(raw)) return "out";
  return "runtime";
}

/* ═══════════════════════════════════════════════════════════════════
   SESSION WORKSPACE v2 — reconciliation-based renderer
   ═══════════════════════════════════════════════════════════════════
   Design:
   - Host DOM created once, updated in place
   - Timeline items keyed by item.id, reconciled (add/update/remove)
   - Event delegation on host (no per-render listener binding)
   - Scroll: auto-stick to bottom when near bottom; otherwise untouched
   ═══════════════════════════════════════════════════════════════════ */

// ── session lookup ──────────────────────────────────────────────

function getSelectedWorkspaceSession(snapshot = latestSnapshot) {
  if (!selectedWorkspaceSessionKey) return null;

  if (
    latestSessionWorkspace?.session?.sessionKey === selectedWorkspaceSessionKey
  ) {
    return latestSessionWorkspace.session;
  }

  return (
    dedupeSessionsByKey(
      [
        snapshot?.session,
        ...(snapshot?.activeSessions || snapshot?.hotSessions || []),
        ...(snapshot?.recentSessions || snapshot?.recentChats || []),
      ].filter(Boolean),
    ).find((item) => item.sessionKey === selectedWorkspaceSessionKey) || null
  );
}

// ── timestamp normalization ─────────────────────────────────────

function normalizeSessionWorkspaceTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return 0;
  const trimmed = value.trim();
  if (!trimmed) return 0;
  const sqliteTimestamp = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)
    ? `${trimmed.replace(" ", "T")}Z`
    : trimmed;
  const parsed = Date.parse(sqliteTimestamp);
  return Number.isFinite(parsed) ? parsed : 0;
}

// ── timeline item normalization ─────────────────────────────────

function normalizeSessionWorkspaceTimelineItem(item, index) {
  if (!item) return null;
  const type =
    item.type === "event" || item.type === "artifact" ? item.type : "message";
  const timestamp = normalizeSessionWorkspaceTimestamp(
    item.timestamp ?? item.createdAt,
  );

  if (type === "message") {
    const content = String(item.content || "");
    if (!content.trim()) return null;
    return {
      id: item.id || `message:${index}`,
      type: "message",
      role: item.role || "assistant",
      content,
      timestamp,
      source: item.source || "history",
      pending: item.pending === true,
      eventKind: item.eventKind || null,
    };
  }

  const detail = String(item.detail || item.kind || type);
  if (!detail.trim()) return null;
  return {
    id: item.id || `${type}:${index}`,
    type,
    kind: item.kind || type,
    label: item.label || item.kind || type,
    detail,
    description:
      typeof item.description === "string" ? item.description : null,
    preview: typeof item.preview === "string" ? item.preview : null,
    fullDetail:
      typeof item.fullDetail === "string" ? item.fullDetail : null,
    status: typeof item.status === "string" ? item.status : null,
    duration: typeof item.duration === "string" ? item.duration : null,
    timestamp,
    source: item.source || "live",
    metadata:
      item.metadata && typeof item.metadata === "object"
        ? item.metadata
        : null,
  };
}

function compareSessionWorkspaceTimelineItems(left, right) {
  if (left.timestamp !== right.timestamp) {
    return left.timestamp - right.timestamp;
  }
  const leftP = left.type === "message" ? 0 : left.type === "artifact" ? 1 : 2;
  const rightP =
    right.type === "message" ? 0 : right.type === "artifact" ? 1 : 2;
  if (leftP !== rightP) return leftP - rightP;
  return String(left.id || "").localeCompare(String(right.id || ""));
}

function getSessionWorkspaceTimelineItems(workspace) {
  const sourceItems = Array.isArray(workspace?.timeline)
    ? workspace.timeline
    : Array.isArray(workspace?.messages)
      ? workspace.messages.map((message, index) => ({
          id: message?.id || `message:${index}`,
          type: "message",
          role: message?.role || "assistant",
          content: message?.content || "",
          timestamp: message?.createdAt,
          source: "history",
        }))
      : [];

  return sourceItems
    .map((item, index) => normalizeSessionWorkspaceTimelineItem(item, index))
    .filter(Boolean)
    .sort(compareSessionWorkspaceTimelineItems);
}

function normalizeSessionWorkspaceSystemPrompt(systemPrompt) {
  if (!systemPrompt || typeof systemPrompt.content !== "string") return null;
  if (!systemPrompt.content.trim()) return null;

  return {
    id: `system-prompt:${systemPrompt.sha256 || "latest"}`,
    type: "system_prompt",
    content: systemPrompt.content,
    sha256: systemPrompt.sha256 || null,
    provider: systemPrompt.provider || null,
    model: systemPrompt.model || null,
    cwd: systemPrompt.cwd || null,
    source: systemPrompt.source || null,
    bytes: typeof systemPrompt.bytes === "number" ? systemPrompt.bytes : null,
    recordedAt: systemPrompt.recordedAt ?? null,
  };
}

// ── tone / speaker / labels ─────────────────────────────────────

function sessionWorkspaceTimelineItemTone(item) {
  if (item?.type === "artifact") {
    if (item.kind === "tool") return "tool";
    if (item.kind === "interruption") return "interruption";
    return "runtime";
  }
  if (item?.type === "event") {
    if (item.kind === "approval") return "approval";
    if (item.kind === "runtime") return "runtime";
    return chipActivityClass(eventKindToActivity(item.kind));
  }
  if (item?.pending) {
    return item.role === "assistant" ? "streaming" : "thinking";
  }
  return "idle";
}

function describeSessionWorkspaceTimelineSpeaker(item, session) {
  if (item?.type === "message") {
    if (item.role === "user") return "você";
    if (item.role === "assistant") {
      return session?.displayName || session?.sessionName || "sessão";
    }
    return "sistema";
  }
  return item?.label || item?.kind || "evento";
}

function formatSessionWorkspaceToolStatusLabel(status) {
  switch (status) {
    case "running":
      return "executando";
    case "error":
      return "erro";
    case "ok":
      return "ok";
    default:
      return "";
  }
}

function formatSessionWorkspaceHistorySourceLabel(source) {
  switch (source) {
    case "merged-history":
      return "thread unificada";
    case "provider-session":
      return "sessão atual";
    case "recent-history":
      return "histórico recente";
    case "missing":
      return "sem histórico";
    default:
      return source || "histórico";
  }
}

// ── scroll helper ───────────────────────────────────────────────

function isNearScrollBottom(element, threshold = 56) {
  if (!(element instanceof HTMLElement)) return false;
  return (
    element.scrollHeight - element.clientHeight - element.scrollTop <= threshold
  );
}

// ── DOM host management ─────────────────────────────────────────

function ensureSessionWorkspaceMainHost() {
  const mainPane = getWhatsAppPane("main");
  if (!(mainPane instanceof HTMLElement)) return null;

  if (
    currentSessionMainHost &&
    currentSessionMainHost.parentElement !== mainPane
  ) {
    currentSessionMainHost.remove();
    currentSessionMainHost = null;
  }

  let host = mainPane.querySelector(`#${SESSION_MAIN_HOST_ID}`);
  if (!(host instanceof HTMLElement)) {
    host = document.createElement("section");
    host.id = SESSION_MAIN_HOST_ID;
    host.className = "ravi-hidden";
    mainPane.appendChild(host);
    swBindHostDelegation(host);
  }

  currentSessionMainHost = host;
  return host;
}

function hideSessionWorkspaceMain() {
  const host =
    currentSessionMainHost || document.getElementById(SESSION_MAIN_HOST_ID);
  if (!(host instanceof HTMLElement)) return;
  host.classList.add("ravi-hidden");
  host.innerHTML = "";
  lastSessionWorkspaceRenderSessionKey = null;
}

// ── event delegation (bound once per host) ──────────────────────

function swBindHostDelegation(host) {
  // close button
  host.addEventListener("click", (e) => {
    const promptCopy = e.target.closest("[data-ravi-session-prompt-copy]");
    if (promptCopy) {
      const prompt = latestSessionWorkspace?.systemPrompt?.content || "";
      void copyOverlayValue(prompt, "system prompt");
      return;
    }

    const closeBtn = e.target.closest("[data-ravi-session-workspace-close]");
    if (closeBtn) {
      hideSelectedSessionWorkspaceChat();
      return;
    }

    // open chat button
    const chatBtn = e.target.closest("[data-ravi-open-chat]");
    if (chatBtn) {
      const key = chatBtn.getAttribute("data-ravi-open-chat");
      if (!key) return;
      const session = getSelectedWorkspaceSession();
      const workspace = latestSessionWorkspace;
      const target = session || workspace?.session || null;
      if (!target || target.sessionKey !== key) return;
      openCockpitChat(target).then((opened) => {
        if (opened) hideSelectedSessionWorkspaceChat();
      });
      return;
    }

    const artifactOpen = e.target.closest("[data-ravi-session-artifact-open]");
    if (artifactOpen) {
      const artifactId = artifactOpen.getAttribute(
        "data-ravi-session-artifact-open",
      );
      const item = findSessionWorkspaceArtifactItem(artifactId);
      if (item) {
        openArtifactModal(buildSessionWorkspaceArtifactModalData(item));
      }
      return;
    }

    // tool call toggle
    const toolToggle = e.target.closest("[data-ravi-session-tool-toggle]");
    if (toolToggle) {
      const key = toolToggle.getAttribute("data-ravi-session-tool-toggle");
      if (!key) return;
      const root = toolToggle.closest("[data-ravi-session-tool-root]");
      const nextExpanded = !expandedSessionWorkspaceTools.has(key);
      if (nextExpanded) {
        expandedSessionWorkspaceTools.add(key);
      } else {
        expandedSessionWorkspaceTools.delete(key);
      }
      swSyncToolExpandedState(root, nextExpanded);
      return;
    }
  });

  // composer submit
  host.addEventListener("submit", (e) => {
    const form = e.target.closest("[data-ravi-session-compose]");
    if (form) {
      e.preventDefault();
      submitSessionWorkspacePrompt();
    }
  });

  // composer input + auto-grow + enter key
  host.addEventListener("input", (e) => {
    if (e.target.matches("[data-ravi-session-compose-input]")) {
      sessionWorkspaceDraft = e.target.value;
      // auto-grow textarea
      e.target.style.height = "auto";
      e.target.style.height = Math.min(e.target.scrollHeight, 120) + "px";
    }
  });

  host.addEventListener("keydown", (e) => {
    if (
      e.target.matches("[data-ravi-session-compose-input]") &&
      e.key === "Enter" &&
      !e.shiftKey
    ) {
      e.preventDefault();
      const form = host.querySelector("[data-ravi-session-compose]");
      if (form) {
        form.dispatchEvent(
          new Event("submit", { cancelable: true, bubbles: true }),
        );
      }
    }
  });
}

// ── tool expand/collapse (pure DOM) ─────────────────────────────

function swSyncToolExpandedState(root, expanded) {
  if (!(root instanceof HTMLElement)) return;
  root.classList.toggle("is-expanded", expanded);
  const toggle = root.querySelector("[data-ravi-session-tool-toggle]");
  if (toggle instanceof HTMLElement) {
    toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
  }
  const detail = root.querySelector(".sw-tool__detail");
  if (detail instanceof HTMLElement) {
    detail.hidden = !expanded;
  }
}

function findSessionWorkspaceArtifactItem(itemId) {
  if (!itemId) return null;
  return (
    getSessionWorkspaceTimelineItems(latestSessionWorkspace).find(
      (item) => item?.type === "artifact" && item.id === itemId,
    ) || null
  );
}

function buildSessionWorkspaceArtifactModalData(item) {
  if (!item) return null;
  const session = latestSessionWorkspace?.session || getSelectedWorkspaceSession();
  return {
    id: item.id || null,
    kind: item.kind || "artifact",
    label: item.label || item.kind || "artifact",
    title: item.label || item.kind || "artifact",
    status: item.status || null,
    lifecycle: item.status || null,
    detail: item.detail || null,
    description: item.description || null,
    preview: item.preview || null,
    fullDetail: item.fullDetail || item.preview || item.detail || null,
    metadata: item.metadata || null,
    updatedAt: item.timestamp || null,
    sessionName: session?.sessionName || session?.name || null,
    sessionKey: session?.sessionKey || null,
    agentId: session?.agentId || null,
    glyph: getArtifactGlyph(item.kind, null),
  };
}

// ── element creation helpers ────────────────────────────────────

function swCreateToolCallElement(item) {
  const el = document.createElement("div");
  el.setAttribute("data-ravi-sw-id", item.id);
  el.setAttribute("data-ravi-session-tool-root", item.id);
  swUpdateArtifactElement(el, item);
  return el;
}

function swUpdateSystemPromptSlot(host, workspace) {
  const slot = host.querySelector("[data-ravi-session-system-prompt]");
  if (!(slot instanceof HTMLElement)) return;
  const wasOpen = Boolean(
    slot.querySelector(".sw-system-prompt__details")?.open,
  );

  const item = normalizeSessionWorkspaceSystemPrompt(workspace?.systemPrompt);
  if (!item) {
    slot.className = "sw-system-prompt ravi-hidden";
    slot.innerHTML = "";
    return;
  }

  slot.className = "sw-system-prompt";

  const providerLabel = [item.provider, item.model].filter(Boolean).join(" / ");
  const meta = [
    providerLabel,
    item.sha256 ? `sha ${shorten(item.sha256, 14)}` : null,
    typeof item.bytes === "number" ? formatCompactBytes(item.bytes) : null,
    item.recordedAt ? formatTimestamp(item.recordedAt) : null,
  ].filter(Boolean);

  slot.innerHTML = `
    <div class="sw-system-prompt__head">
      <strong class="sw-system-prompt__label">system</strong>
      <span class="sw-system-prompt__meta" title="${escapeAttribute(meta.join(" · ") || "sem metadados")}">${escapeHtml(meta.join(" · ") || "sem metadados")}</span>
      <details class="sw-system-prompt__details"${wasOpen ? " open" : ""}>
        <summary>prompt</summary>
        <pre>${escapeHtml(item.content)}</pre>
      </details>
      <button type="button" class="sw-system-prompt__copy" data-ravi-session-prompt-copy="true">copiar</button>
    </div>
  `;
}

function swUpdateArtifactElement(article, item) {
  const timeLabel = formatTimestamp(item.timestamp) || "";
  const toolName = item.label || item.kind || "artifact";
  const description = item.description || "";
  const preview = item.preview || item.detail || "";

  article.className = "sw-tool sw-artifact";
  article.setAttribute("data-ravi-session-tool-root", item.id);

  const statusDot = item.status === "running"
    ? `<span class="sw-tool__dot sw-tool__dot--running"></span>`
    : item.status === "error"
      ? `<span class="sw-tool__dot sw-tool__dot--error"></span>`
      : item.status === "ok"
        ? `<span class="sw-tool__dot sw-tool__dot--ok"></span>`
        : "";

  const summaryText = description || preview || "";

  article.innerHTML = `<button type="button" class="sw-tool__row"
      data-ravi-session-artifact-open="${escapeAttribute(item.id)}"
      title="${escapeAttribute(summaryText || toolName)}">
      ${statusDot}
      <span class="sw-tool__name">${escapeHtml(toolName)}</span>
      ${summaryText ? `<span class="sw-tool__desc">${escapeHtml(shorten(summaryText, 80))}</span>` : ""}
      ${timeLabel ? `<span class="sw-tool__time">${escapeHtml(timeLabel)}</span>` : ""}
      <span class="sw-tool__chevron">↗</span>
    </button>`;
}

function swCreateBubbleElement(item, session) {
  const el = document.createElement("div");
  el.setAttribute("data-ravi-sw-id", item.id);
  swUpdateBubbleElement(el, item, session);
  return el;
}

function swUpdateBubbleElement(article, item, session) {
  const isMessage = item.type === "message";
  const isUser = isMessage && item.role === "user";
  const isAssistant = isMessage && item.role === "assistant";
  const isEvent = !isMessage;

  if (isEvent) {
    // system/event items render as centered pills
    article.className = "sw-event";
    const detail = item.detail || item.kind || item.type || "";
    const timeLabel = formatTimestamp(item.timestamp) || "";
    article.innerHTML =
      `<span class="sw-event__text">${escapeHtml(detail)}</span>` +
      (timeLabel ? `<span class="sw-event__time">${escapeHtml(timeLabel)}</span>` : "");
    return;
  }

  // message bubble
  const direction = isUser ? "out" : "in";
  article.className = `sw-msg sw-msg--${direction}` +
    (item.pending ? " sw-msg--pending" : "");

  const bodyText = item.content || "";
  const timeLabel = formatTimestamp(item.timestamp) || "";
  const pendingIcon = item.pending ? `<span class="sw-msg__pending-icon"></span>` : "";

  article.innerHTML =
    `<div class="sw-msg__bubble">` +
      `<pre class="sw-msg__text">${escapeHtml(bodyText)}</pre>` +
      `<span class="sw-msg__footer">` +
        `${timeLabel ? `<span class="sw-msg__time">${escapeHtml(timeLabel)}</span>` : ""}` +
        pendingIcon +
      `</span>` +
    `</div>`;
}

// ── item fingerprint (for change detection) ─────────────────────

function swItemFingerprint(item) {
  if (item.type === "message") {
    return `${item.role}|${item.pending}|${item.content}|${item.timestamp}`;
  }
  if (item.type === "artifact") {
    return `${item.kind}|${item.status || ""}|${item.description || ""}|${item.preview || ""}|${item.fullDetail || ""}|${item.duration || ""}|${item.timestamp}`;
  }
  return `${item.kind}|${item.detail}|${item.timestamp}`;
}

// ── timeline reconciliation ─────────────────────────────────────

const swNodeMap = new Map(); // item.id -> { element, fingerprint }

function swReconcileTimeline(thread, items, session) {
  if (!(thread instanceof HTMLElement)) return;

  const newIds = new Set(items.map((i) => i.id));

  // remove stale nodes
  for (const [id, entry] of swNodeMap) {
    if (!newIds.has(id)) {
      entry.element.remove();
      swNodeMap.delete(id);
    }
  }

  // remove the empty-state placeholder if items exist
  const emptyEl = thread.querySelector(".ravi-wa-session-main__empty");
  if (emptyEl && items.length > 0) {
    emptyEl.remove();
  }

  if (items.length === 0) {
    if (!thread.querySelector(".ravi-wa-session-main__empty")) {
      const empty = document.createElement("div");
      empty.className = "ravi-wa-session-main__empty";
      empty.textContent = "sem mensagens recentes dessa sessão ainda.";
      thread.appendChild(empty);
    }
    return;
  }

  // reconcile each item
  let prevNode = null;
  for (const item of items) {
    const fingerprint = swItemFingerprint(item);
    const existing = swNodeMap.get(item.id);

    if (existing) {
      // update if changed
      if (existing.fingerprint !== fingerprint) {
        if (item.type === "artifact") {
          swUpdateArtifactElement(existing.element, item);
        } else {
          swUpdateBubbleElement(existing.element, item, session);
        }
        existing.fingerprint = fingerprint;
      }
      // ensure correct order
      const expectedAfter = prevNode
        ? prevNode.nextElementSibling
        : thread.firstElementChild;
      if (existing.element !== expectedAfter) {
        if (prevNode) {
          prevNode.after(existing.element);
        } else {
          thread.prepend(existing.element);
        }
      }
      prevNode = existing.element;
    } else {
      // create new node
      let element;
      if (item.type === "artifact") {
        element = swCreateToolCallElement(item);
      } else {
        element = swCreateBubbleElement(item, session);
      }
      if (prevNode) {
        prevNode.after(element);
      } else {
        thread.prepend(element);
      }
      swNodeMap.set(item.id, { element, fingerprint });
      prevNode = element;
    }
  }
}

// ── header update (in-place) ────────────────────────────────────

function swUpdateHeader(host, session, workspace) {
  const activity = session?.live?.activity || "idle";
  const stateClass = chipActivityClass(activity);
  const stateLabel = chipActivityLabel(activity);
  const sessionName = session?.sessionName || "sessão";
  const agentId = session?.agentId || "";
  const profile = resolveSessionProviderProfile(session);
  const runtimeLabel = formatSessionRuntimeLabel(profile);

  const nameEl = host.querySelector(".sw-header__name");
  if (nameEl) nameEl.textContent = sessionName;

  const statusEl = host.querySelector(".sw-header__status");
  if (statusEl) {
    statusEl.textContent = [agentId || null, runtimeLabel, stateLabel].filter(Boolean).join(" · ");
    statusEl.setAttribute("data-sw-status-class", stateClass);
  }

  const avatarEl = host.querySelector(".sw-header__avatar");
  if (avatarEl) {
    avatarEl.className = buildProviderAvatarClassName("sw-header__avatar", profile);
    avatarEl.textContent = profile.avatarLabel;
    avatarEl.title = profile.title;
    avatarEl.setAttribute("aria-label", profile.title);
  }
}

// ── composer update (in-place) ──────────────────────────────────

function swUpdateComposer(host) {
  const textarea = host.querySelector("[data-ravi-session-compose-input]");
  if (textarea instanceof HTMLTextAreaElement) {
    textarea.disabled = sessionWorkspaceSubmitting;
    if (document.activeElement !== textarea) {
      textarea.value = sessionWorkspaceDraft;
    }
  }
  const submitBtn = host.querySelector(".sw-composer__send");
  if (submitBtn instanceof HTMLButtonElement) {
    submitBtn.disabled = sessionWorkspaceSubmitting;
  }
}

// ── initial scaffold (created once per session switch) ──────────

function swCreateScaffold(session, workspace) {
  const activity = session?.live?.activity || "idle";
  const stateClass = chipActivityClass(activity);
  const stateLabel = chipActivityLabel(activity);
  const sessionName = session?.sessionName || "sessão";
  const agentId = session?.agentId || "";
  const profile = resolveSessionProviderProfile(session);
  const runtimeLabel = formatSessionRuntimeLabel(profile);

  return `<div class="sw-chat">
    <header class="sw-header">
      <button type="button" class="sw-header__back" data-ravi-session-workspace-close="true" aria-label="Voltar">
        <svg viewBox="0 0 24 24" width="24" height="24"><path fill="currentColor" d="M12 4l1.4 1.4L7.8 11H20v2H7.8l5.6 5.6L12 20 4 12z"/></svg>
      </button>
      <div class="${escapeAttribute(buildProviderAvatarClassName("sw-header__avatar", profile))}" title="${escapeAttribute(profile.title)}" aria-label="${escapeAttribute(profile.title)}">${escapeHtml(profile.avatarLabel)}</div>
      <div class="sw-header__info">
        <strong class="sw-header__name">${escapeHtml(sessionName)}</strong>
        <span class="sw-header__status" data-sw-status-class="${stateClass}">${escapeHtml([agentId || null, runtimeLabel, stateLabel].filter(Boolean).join(" · "))}</span>
      </div>
      ${session?.chatId ? `<button type="button" class="sw-header__action" data-ravi-open-chat="${escapeAttribute(session.sessionKey)}" title="Abrir chat vinculado">
        <svg viewBox="0 0 24 24" width="20" height="20"><path fill="currentColor" d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm0 14H5.2L4 17.2V4h16v12z"/></svg>
      </button>` : ""}
    </header>
    <div class="sw-system-prompt ravi-hidden" data-ravi-session-system-prompt="true"></div>
    <div class="sw-thread" data-ravi-session-thread="true"></div>
    <form class="sw-composer" data-ravi-session-compose="true">
      <textarea
        class="sw-composer__input"
        data-ravi-session-compose-input="true"
        placeholder="Mensagem"
        rows="1"
        ${sessionWorkspaceSubmitting ? "disabled" : ""}
      >${escapeHtml(sessionWorkspaceDraft)}</textarea>
      <button type="submit" class="sw-composer__send" ${sessionWorkspaceSubmitting ? "disabled" : ""} aria-label="Enviar">
        <svg viewBox="0 0 24 24" width="24" height="24"><path fill="currentColor" d="M1.1 21.8L23 12 1.1 2.2 1 10l15 2-15 2z"/></svg>
      </button>
    </form>
  </div>`;
}

// ── main sync (the only public entry point for rendering) ───────

function syncSessionWorkspaceMain(snapshot = latestSnapshot, options = {}) {
  const host = ensureSessionWorkspaceMainHost();
  if (!(host instanceof HTMLElement)) return;

  if (
    activeWorkspace !== "ravi" ||
    !selectedWorkspaceSessionKey ||
    !sessionWorkspaceMainVisible
  ) {
    hideSessionWorkspaceMain();
    return;
  }

  const session = getSelectedWorkspaceSession(snapshot);
  const workspace =
    latestSessionWorkspace?.session?.sessionKey === selectedWorkspaceSessionKey
      ? latestSessionWorkspace
      : null;
  const sessionKey = session?.sessionKey || selectedWorkspaceSessionKey || null;

  // detect if we need a full scaffold (new session or empty host)
  const needsScaffold =
    sessionKey !== lastSessionWorkspaceRenderSessionKey ||
    !host.querySelector(".sw-chat");

  if (needsScaffold) {
    host.innerHTML = swCreateScaffold(session, workspace);
    swNodeMap.clear();
    lastSessionWorkspaceRenderSessionKey = sessionKey;
  }

  host.classList.remove("ravi-hidden");

  // get thread and check scroll before update
  const thread = host.querySelector("[data-ravi-session-thread]");
  const wasNearBottom =
    thread instanceof HTMLElement ? isNearScrollBottom(thread) : true;

  // reconcile header
  if (!needsScaffold) {
    swUpdateHeader(host, session, workspace);
  }
  swUpdateSystemPromptSlot(host, workspace);

  // reconcile timeline
  const items = getSessionWorkspaceTimelineItems(workspace);
  const toolItems = items.filter(i => i.type === "artifact" && i.kind === "tool");
  if (toolItems.length > 0) {
    console.log("[ravi-sw] tool call items in timeline:", toolItems.length, toolItems.map(t => ({ id: t.id, kind: t.kind, label: t.label, status: t.status })));
  } else {
    const allTypes = items.map(i => `${i.type}:${i.kind || i.role || "?"}`);
    console.log("[ravi-sw] timeline items (no tools):", items.length, "types:", [...new Set(allTypes)]);
  }
  swReconcileTimeline(thread, items, session);

  // reconcile composer
  swUpdateComposer(host);

  // scroll management
  if (thread instanceof HTMLElement) {
    const shouldStick = Boolean(
      options.scrollToEnd ||
        sessionWorkspaceShouldScrollToEnd ||
        wasNearBottom ||
        needsScaffold,
    );
    if (shouldStick) {
      requestAnimationFrame(() => {
        thread.scrollTop = thread.scrollHeight;
      });
    }
  }
  sessionWorkspaceShouldScrollToEnd = false;
}

// ── lifecycle ───────────────────────────────────────────────────

function clearSessionWorkspace() {
  selectedWorkspaceSessionKey = null;
  persistWorkspaceSessionKey(null);
  sessionWorkspaceMainVisible = false;
  selectedWorkspaceChatFocusKey = null;
  latestSessionWorkspace = null;
  pendingHumanChatListIntent = null;
  expandedSessionWorkspaceTools.clear();
  swNodeMap.clear();
  sessionWorkspaceDraft = "";
  sessionWorkspaceSubmitting = false;
  sessionWorkspaceShouldScrollToEnd = false;
  hideSessionWorkspaceMain();
  render();
}

async function submitSessionWorkspacePrompt() {
  const session = getSelectedWorkspaceSession();
  const prompt = sessionWorkspaceDraft.trim();
  if (!session?.sessionKey || !prompt || sessionWorkspaceSubmitting) return;

  sessionWorkspaceSubmitting = true;
  sessionWorkspaceShouldScrollToEnd = true;
  syncSessionWorkspaceMain(latestSnapshot, { force: true });

  try {
    const result = await chrome.runtime.sendMessage({
      type: "ravi:session-prompt",
      payload: {
        session: session.sessionKey,
        prompt,
      },
    });

    if (!result?.ok) {
      setSidebarNotice(
        "error",
        result?.error || "não consegui enviar o prompt",
      );
      return;
    }

    sessionWorkspaceDraft = "";
    bridgeError = null;
    setSidebarNotice("success", `enviei pra ${session.sessionName}`);
    await refreshSessionWorkspace(true);
    await refreshSnapshot();
  } catch (error) {
    handleRuntimeError(error);
  } finally {
    sessionWorkspaceSubmitting = false;
    syncSessionWorkspaceMain(latestSnapshot, { force: true });
  }
}

function openSessionWorkspace(session) {
  if (!session?.sessionKey) return;
  const sameSession = selectedWorkspaceSessionKey === session.sessionKey;
  pendingDetectedChatFocus = null;

  selectedWorkspaceSessionKey = session.sessionKey;
  persistWorkspaceSessionKey(selectedWorkspaceSessionKey);
  selectedWorkspaceChatFocusKey =
    buildSnapshotChatFocusKey(latestSnapshot) || lastSnapshotChatFocusKey;
  pinnedSessionKey = session.sessionKey;
  persistPinnedSessionKey(session.sessionKey);

  if (sameSession) {
    sessionWorkspaceMainVisible = !sessionWorkspaceMainVisible;
    if (!sessionWorkspaceMainVisible) {
      sessionWorkspaceShouldScrollToEnd = false;
      hideSessionWorkspaceMain();
      render();
      return;
    }
    sessionWorkspaceShouldScrollToEnd = true;
    setActiveWorkspace("ravi");
    refreshSessionWorkspace(true);
    return;
  }

  latestSessionWorkspace = null;
  pendingHumanChatListIntent = null;
  expandedSessionWorkspaceTools.clear();
  swNodeMap.clear();
  sessionWorkspaceDraft = "";
  sessionWorkspaceMainVisible = true;
  sessionWorkspaceShouldScrollToEnd = true;
  setActiveWorkspace("ravi");
  refreshSessionWorkspace(true);
}

function hideSelectedSessionWorkspaceChat() {
  if (!selectedWorkspaceSessionKey) return;
  sessionWorkspaceMainVisible = false;
  sessionWorkspaceShouldScrollToEnd = false;
  hideSessionWorkspaceMain();
  render();
}

function rememberTaskSelection(selection) {
  const taskId =
    typeof selection?.task?.id === "string" ? selection.task.id : null;
  if (!taskId) return;
  taskSelectionCache.set(taskId, selection);
}

function setSelectedTaskId(taskId) {
  const nextTaskId = typeof taskId === "string" && taskId ? taskId : null;
  if (selectedTaskId === nextTaskId) return;
  selectedTaskId = nextTaskId;
  persistSelectedTaskId(nextTaskId);
}

function syncTaskDetailDrawerSnapshot(snapshot) {
  const previousSelectedTaskId = selectedTaskId;
  const nextState = syncTaskDetailDrawerState({
    selectedTaskId,
    drawerOpen: taskDetailDrawerOpen,
    snapshot,
  });

  if (
    previousSelectedTaskId &&
    !nextState.nextSelectedTaskId &&
    previousSelectedTaskId !== nextState.nextSelectedTaskId
  ) {
    taskSelectionCache.delete(previousSelectedTaskId);
  }

  setSelectedTaskId(nextState.nextSelectedTaskId);
  if (nextState.nextDrawerOpen !== taskDetailDrawerOpen) {
    taskDetailDrawerOpen = nextState.nextDrawerOpen;
    taskDetailDrawerShouldAnimate = false;
  }
}

function openTaskDetailDrawer(taskId = selectedTaskId) {
  if (!taskId) return;
  const hasCachedSelection = Boolean(getCachedTaskSelection(taskId));
  if (selectedTaskId !== taskId || !taskDetailDrawerOpen) {
    taskDetailPaneScrollTopByTaskId.delete(taskId);
  }
  setSelectedTaskId(taskId);
  taskDetailDrawerOpen = true;
  taskDetailDrawerShouldAnimate = true;
  if (activeWorkspace === "tasks" && hasCachedSelection) {
    requestRender();
  }
}

function closeTaskDetailDrawer() {
  if (!taskDetailDrawerOpen) return;
  taskDetailDrawerOpen = false;
  taskDetailDrawerShouldAnimate = false;
  if (activeWorkspace === "tasks") {
    requestRender();
  }
}

function rememberTaskDetailPaneScroll(taskId, scrollTop) {
  if (!taskId || !Number.isFinite(scrollTop)) return;
  taskDetailPaneScrollTopByTaskId.set(taskId, Math.max(0, scrollTop));
}

function captureTaskDetailPaneScroll(root) {
  const pane = root?.querySelector?.(".ravi-wa-task-detail-pane");
  if (!(pane instanceof HTMLElement)) return null;
  const taskId = pane.getAttribute("data-ravi-task-id");
  if (!taskId) return null;
  rememberTaskDetailPaneScroll(taskId, pane.scrollTop);
  return taskId;
}

function applyTaskDetailPaneScrollPosition(pane, scrollTop) {
  if (!(pane instanceof HTMLElement) || !Number.isFinite(scrollTop)) return;
  const maxScrollTop = Math.max(0, pane.scrollHeight - pane.clientHeight);
  pane.scrollTop = Math.min(Math.max(scrollTop, 0), maxScrollTop);
}

function restoreTaskDetailPaneScroll(root, taskId, options = {}) {
  const pane = root?.querySelector?.(".ravi-wa-task-detail-pane");
  if (!(pane instanceof HTMLElement) || !taskId) return;

  pane.addEventListener(
    "scroll",
    () => {
      rememberTaskDetailPaneScroll(taskId, pane.scrollTop);
    },
    { passive: true },
  );

  const reset = Boolean(options.reset);
  const savedScrollTop = reset
    ? 0
    : taskDetailPaneScrollTopByTaskId.get(taskId);
  if (!reset && !Number.isFinite(savedScrollTop)) return;

  const applyScroll = () =>
    applyTaskDetailPaneScrollPosition(
      pane,
      Number.isFinite(savedScrollTop) ? savedScrollTop : 0,
    );

  applyScroll();
  requestAnimationFrame(applyScroll);
}

function getCurrentTaskActorSession() {
  return getCurrentOmniActorSession();
}

function normalizeTaskAgentId(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized || null;
}

function normalizeTaskSessionName(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized || null;
}

function getTaskDispatchDraft(taskId) {
  return taskId ? taskDispatchDraftByTaskId.get(taskId) || null : null;
}

function updateTaskDispatchDraft(taskId, updates = {}) {
  if (!taskId) return;
  const current = getTaskDispatchDraft(taskId) || {};
  const next = {
    ...current,
    ...updates,
  };
  if (
    !normalizeTaskAgentId(next.agentId) &&
    !normalizeTaskSessionName(next.sessionName) &&
    !normalizeTaskSessionName(next.reportToSessionName)
  ) {
    taskDispatchDraftByTaskId.delete(taskId);
    return;
  }
  taskDispatchDraftByTaskId.set(taskId, next);
}

function clearTaskDispatchDraft(taskId) {
  if (!taskId) return;
  taskDispatchDraftByTaskId.delete(taskId);
}

function getTaskDispatchAgents(snapshot = latestTasksSnapshot) {
  return Array.isArray(snapshot?.agents) ? snapshot.agents : [];
}

function getTaskDispatchSessions(snapshot = latestTasksSnapshot) {
  return Array.isArray(snapshot?.sessions) ? snapshot.sessions : [];
}

function getTaskWorkspaceSectionState(taskId) {
  const normalizedTaskId =
    typeof taskId === "string" && taskId.trim() ? taskId.trim() : null;
  if (!normalizedTaskId) {
    return { ...TASK_WORKSPACE_DEFAULT_SECTION_STATE };
  }
  const existing = taskWorkspaceSectionStateByTaskId.get(normalizedTaskId);
  if (existing) {
    return existing;
  }
  const created = { ...TASK_WORKSPACE_DEFAULT_SECTION_STATE };
  taskWorkspaceSectionStateByTaskId.set(normalizedTaskId, created);
  return created;
}

function isTaskWorkspaceSectionOpen(taskId, sectionId) {
  return getTaskWorkspaceSectionState(taskId)[sectionId] !== false;
}

function setTaskWorkspaceSectionOpen(taskId, sectionId, open) {
  const normalizedTaskId =
    typeof taskId === "string" && taskId.trim() ? taskId.trim() : null;
  if (!normalizedTaskId || !sectionId) return;
  taskWorkspaceSectionStateByTaskId.set(normalizedTaskId, {
    ...getTaskWorkspaceSectionState(normalizedTaskId),
    [sectionId]: Boolean(open),
  });
}

function resolveTaskDispatchSessionByName(
  sessionName,
  snapshot = latestTasksSnapshot,
) {
  const normalizedSessionName = normalizeTaskSessionName(sessionName);
  if (!normalizedSessionName) return null;
  return (
    getTaskDispatchSessions(snapshot).find(
      (session) =>
        normalizeTaskSessionName(session?.sessionName) ===
        normalizedSessionName,
    ) || null
  );
}

function resolveTaskWorkspacePrimarySessionRecord(
  selectedTask,
  snapshot = latestTasksSnapshot,
) {
  const task = selectedTask?.task || null;
  const activeAssignment = selectedTask?.activeAssignment || null;
  const candidates = [
    activeAssignment?.sessionName,
    task?.assigneeSessionName,
    task?.workSessionName,
  ];
  for (const candidate of candidates) {
    const session = resolveTaskDispatchSessionByName(candidate, snapshot);
    if (session) return session;
  }
  return null;
}

function resolveTaskWorkspaceReportSessionRecord(
  selectedTask,
  snapshot = latestTasksSnapshot,
) {
  const task = selectedTask?.task || null;
  const activeAssignment = selectedTask?.activeAssignment || null;
  const candidates = [
    activeAssignment?.reportToSessionName,
    task?.reportToSessionName,
    task?.createdBySessionName,
  ];
  for (const candidate of candidates) {
    const session = resolveTaskDispatchSessionByName(candidate, snapshot);
    if (session) return session;
  }
  return null;
}

function formatTaskArtifactDisplayPath(artifact) {
  const path = artifact?.path || null;
  return (
    path?.displayPath || path?.workspaceRelativePath || path?.absolutePath || null
  );
}

function formatTaskArtifactCopyValue(artifact) {
  const path = artifact?.path || null;
  return (
    path?.absolutePath ||
    path?.displayPath ||
    path?.workspaceRelativePath ||
    null
  );
}

function formatTaskArtifactAvailabilityLabel(artifact) {
  if (artifact?.exists === true) return "ready";
  if (artifact?.exists === false) return "missing";
  return "planned";
}

function buildTaskWorkspaceContextCopy(selectedTask) {
  const task = selectedTask?.task || null;
  if (!task) return "";
  const activeAssignment = selectedTask?.activeAssignment || null;
  const workflow = getTaskWorkflowSummary(task);
  const primarySession =
    resolveTaskWorkspacePrimarySessionRecord(selectedTask)?.sessionName ||
    getTaskPrimarySessionName(task, activeAssignment) ||
    "-";
  const reportSession =
    resolveTaskWorkspaceReportSessionRecord(selectedTask)?.sessionName ||
    activeAssignment?.reportToSessionName ||
    task.reportToSessionName ||
    "-";
  const primaryArtifactPath = formatTaskArtifactDisplayPath(task.artifacts?.primary);
  const summary = task.blockerReason || task.summary || summarizeTaskCardCopy(task);
  return [
    `${task.title || task.id} (${task.id})`,
    `status: ${task.status}`,
    `progress: ${task.progress}%`,
    `profile: ${task.profileId || "-"}`,
    `session: ${primarySession}`,
    `agent: ${task.assigneeAgentId || activeAssignment?.agentId || "-"}`,
    `report to: ${reportSession}`,
    workflow
      ? `workflow: ${workflow.compactPath || workflow.runTitle || workflow.runId || "-"}`
      : null,
    workflow?.nodeStatus
      ? `workflow node: ${humanizeTaskWorkflowStatus(workflow.nodeStatus)}${
          workflow.attemptLabel ? ` · ${workflow.attemptLabel}` : ""
        }`
      : null,
    `worktree: ${getTaskWorktreeLabel(task) || "-"}`,
    primaryArtifactPath ? `artifact: ${primaryArtifactPath}` : null,
    summary ? `summary: ${summary}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

function pickSuggestedTaskDispatchAgentId(selectedTask, agents) {
  const availableAgents = Array.isArray(agents) ? agents : [];
  if (!availableAgents.length) return null;
  const availableIds = new Set(
    availableAgents
      .map((agent) => normalizeTaskAgentId(agent?.id))
      .filter(Boolean),
  );
  const candidates = [
    normalizeTaskAgentId(selectedTask?.dispatch?.defaultAgentId),
    normalizeTaskAgentId(selectedTask?.task?.assigneeAgentId),
    normalizeTaskAgentId(selectedTask?.activeAssignment?.agentId),
    normalizeTaskAgentId(selectedTask?.parentTask?.assigneeAgentId),
    normalizeTaskAgentId(latestSnapshot?.session?.agentId),
    normalizeTaskAgentId(selectedTask?.task?.createdByAgentId),
    normalizeTaskAgentId(availableAgents[0]?.id),
  ];
  return (
    candidates.find((candidate) => candidate && availableIds.has(candidate)) ||
    null
  );
}

function pickSuggestedTaskReportSessionName(selectedTask, sessions) {
  const availableSessions = Array.isArray(sessions) ? sessions : [];
  if (!availableSessions.length) return null;
  const availableNames = new Set(
    availableSessions
      .map((session) => normalizeTaskSessionName(session?.sessionName))
      .filter(Boolean),
  );
  const candidates = [
    normalizeTaskSessionName(selectedTask?.dispatch?.defaultReportToSessionName),
    normalizeTaskSessionName(selectedTask?.activeAssignment?.reportToSessionName),
    normalizeTaskSessionName(selectedTask?.task?.reportToSessionName),
    normalizeTaskSessionName(getCurrentTaskActorSession()),
    normalizeTaskSessionName(selectedTask?.task?.createdBySessionName),
    normalizeTaskSessionName(availableSessions[0]?.sessionName),
  ];
  return (
    candidates.find((candidate) => candidate && availableNames.has(candidate)) ||
    null
  );
}

function resolveTaskDispatchFormState(
  selectedTask,
  snapshot = latestTasksSnapshot,
) {
  const task = selectedTask?.task || null;
  const dispatch = selectedTask?.dispatch || null;
  const agents = getTaskDispatchAgents(snapshot);
  const sessions = getTaskDispatchSessions(snapshot);
  const draft = getTaskDispatchDraft(task?.id) || null;
  const suggestedAgentId = pickSuggestedTaskDispatchAgentId(selectedTask, agents);
  const suggestedReportToSessionName = pickSuggestedTaskReportSessionName(
    selectedTask,
    sessions,
  );
  const selectedAgentId =
    normalizeTaskAgentId(draft?.agentId) || suggestedAgentId || "";
  const sessionName = typeof draft?.sessionName === "string" ? draft.sessionName : "";
  const reportToSessionName =
    normalizeTaskSessionName(draft?.reportToSessionName) ||
    suggestedReportToSessionName ||
    "";
  const defaultSessionName = dispatch?.defaultSessionName || "";
  const defaultReportToSessionName =
    normalizeTaskSessionName(dispatch?.defaultReportToSessionName) || "";

  return {
    task,
    dispatch,
    agents,
    sessions,
    selectedAgentId,
    sessionName,
    reportToSessionName,
    defaultSessionName,
    defaultReportToSessionName,
    isSubmitting: taskDispatchInFlightTaskId === task?.id,
    canSubmit: Boolean(
      dispatch?.allowed &&
        selectedAgentId &&
        (defaultSessionName || normalizeTaskSessionName(sessionName)) &&
        reportToSessionName,
    ),
  };
}

async function dispatchTaskFromOverlay(taskId, options = {}) {
  return chrome.runtime.sendMessage({
    type: "ravi:dispatch-task",
    payload: {
      ...buildTasksRequestPayload(taskId),
      taskId,
      agentId: options.agentId,
      ...(options.sessionName ? { sessionName: options.sessionName } : {}),
      ...(options.reportToSessionName
        ? { reportToSessionName: options.reportToSessionName }
        : {}),
      actorSession: getCurrentTaskActorSession(),
    },
  });
}

async function submitTaskDispatch(taskId) {
  const selectedTask = getCachedTaskSelection(taskId);
  const form = resolveTaskDispatchFormState(selectedTask);
  if (!form.task || !form.dispatch?.allowed) {
    setSidebarNotice(
      "error",
      "essa task não está mais pronta para dispatch no runtime.",
    );
    requestRender();
    return;
  }
  if (!form.selectedAgentId) {
    setSidebarNotice("error", "escolhe um agent antes de despachar.");
    requestRender();
    return;
  }

  const resolvedSessionName =
    normalizeTaskSessionName(form.sessionName) || form.defaultSessionName;
  if (!resolvedSessionName) {
    setSidebarNotice("error", "não consegui resolver o nome da sessão dessa task.");
    requestRender();
    return;
  }
  const resolvedReportToSessionName = normalizeTaskSessionName(
    form.reportToSessionName,
  );
  if (!resolvedReportToSessionName) {
    setSidebarNotice(
      "error",
      "escolhe qual sessão recebe os reports dessa task.",
    );
    requestRender();
    return;
  }

  taskDispatchInFlightTaskId = taskId;
  requestRender();
  try {
    const result = await dispatchTaskFromOverlay(taskId, {
      agentId: form.selectedAgentId,
      sessionName: resolvedSessionName,
      reportToSessionName: resolvedReportToSessionName,
    });
    if (result?.ok === false) {
      setSidebarNotice(
        "error",
        result?.error || "falha ao despachar a task no runtime.",
      );
      return;
    }
    clearTaskDispatchDraft(taskId);
    if (result?.snapshot?.ok) {
      latestTasksSnapshot = result.snapshot;
      rememberTaskSelection(result.snapshot.selectedTask);
      syncTaskDetailDrawerSnapshot(result.snapshot);
      setSelectedTaskId(taskId);
      taskDetailDrawerOpen = true;
    }
    setSidebarNotice(
      "success",
      `dispatch ${formatTaskShortId(taskId)} -> ${form.selectedAgentId}/${result?.sessionName || resolvedSessionName} · reports ${result?.reportToSessionName || resolvedReportToSessionName}`,
    );
    requestRender();
  } catch (error) {
    handleRuntimeError(error);
  } finally {
    taskDispatchInFlightTaskId = null;
    requestRender();
  }
}

function isLiveTaskStatus(status, task = null) {
  if (task?.archivedAt) return false;
  return status !== "done" && status !== "failed";
}

function isDedicatedTaskSession(sessionName, task, session = null) {
  if (session && taskSessionCreationMatchesTask(session, task)) {
    return true;
  }

  const normalizedSessionName = normalizeTaskSessionName(sessionName);
  if (!normalizedSessionName) return false;

  const taskId = normalizeTaskSessionName(task?.id);
  if (
    taskId &&
    (normalizedSessionName === taskId ||
      normalizedSessionName.startsWith(`${taskId}-`))
  ) {
    return true;
  }

  const sessionNameTemplate = normalizeTaskSessionName(
    task?.taskProfile?.sessionNameTemplate,
  );
  if (taskId && sessionNameTemplate?.includes("<task-id>")) {
    const rendered = sessionNameTemplate.replaceAll("<task-id>", taskId);
    if (normalizedSessionName === rendered) return true;
  }

  return !taskId && normalizedSessionName.startsWith("task-");
}

function taskSessionCreationMatchesTask(session, task) {
  const sessionCreatedAt = normalizeTaskTimestamp(session?.createdAt);
  if (!sessionCreatedAt) return false;

  return getTaskSessionReferenceTimes(task).some(
    (timestamp) =>
      Math.abs(sessionCreatedAt - timestamp) <= TASK_SESSION_CREATION_WINDOW_MS,
  );
}

function getTaskSessionReferenceTimes(task) {
  return [
    normalizeTaskTimestamp(task?.createdAt),
    normalizeTaskTimestamp(task?.dispatchedAt),
    normalizeTaskTimestamp(task?.startedAt),
  ]
    .filter(Boolean)
    .filter((timestamp, index, list) => list.indexOf(timestamp) === index);
}

function normalizeTaskTimestamp(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function shouldExposeTaskSessionMatch(task, session) {
  if (isLiveTaskStatus(task?.status, task)) return true;
  return isDedicatedTaskSession(session?.sessionName, task, session);
}

function shouldReplaceTaskSessionMatch(currentTask, nextTask) {
  const currentIsLive = isLiveTaskStatus(currentTask?.status, currentTask);
  const nextIsLive = isLiveTaskStatus(nextTask?.status, nextTask);
  if (currentIsLive !== nextIsLive) {
    return nextIsLive;
  }
  return (
    (Number(nextTask?.updatedAt) || 0) > (Number(currentTask?.updatedAt) || 0)
  );
}

function normalizeTaskListItem(item) {
  const sharedNormalizer =
    globalThis.RaviWaOverlayTaskPresenter?.normalizeTaskListItem;
  if (typeof sharedNormalizer === "function") {
    return sharedNormalizer(item);
  }

  if (!item || typeof item !== "object") return null;
  const envelopeTask =
    item.task && typeof item.task === "object" ? item.task : null;
  const task = envelopeTask || item;
  if (!task?.id) return null;
  if (!envelopeTask) return task;

  return {
    ...task,
    activeAssignment: item.activeAssignment ?? task.activeAssignment ?? null,
    visualStatus: item.visualStatus ?? task.visualStatus ?? task.status ?? null,
    runtime: item.runtime ?? task.runtime ?? null,
    readiness: item.readiness ?? task.readiness ?? null,
    dependencyCount: item.dependencyCount ?? task.dependencyCount,
    unsatisfiedDependencyCount:
      item.unsatisfiedDependencyCount ?? task.unsatisfiedDependencyCount,
    launchPlan: item.launchPlan ?? task.launchPlan ?? null,
    project: item.project ?? task.project ?? null,
  };
}

function normalizeTaskListItems(items) {
  const sharedNormalizer =
    globalThis.RaviWaOverlayTaskPresenter?.normalizeTaskListItems;
  if (typeof sharedNormalizer === "function") {
    return sharedNormalizer(items);
  }
  return (Array.isArray(items) ? items : [])
    .map((item) => normalizeTaskListItem(item))
    .filter(Boolean);
}

function getTaskSessionNames(task) {
  const activeAssignment = task?.activeAssignment || null;
  return [
    ...new Set(
      [
        normalizeTaskSessionName(activeAssignment?.sessionName),
        normalizeTaskSessionName(task?.assigneeSessionName),
        normalizeTaskSessionName(task?.workSessionName),
      ].filter(Boolean),
    ),
  ];
}

function getTaskSessionLookup(snapshot = latestTasksSnapshot) {
  if (!snapshot) {
    lastTaskSessionLookupSnapshot = snapshot;
    lastTaskSessionLookup = new Map();
    return lastTaskSessionLookup;
  }

  if (snapshot === lastTaskSessionLookupSnapshot) {
    return lastTaskSessionLookup;
  }

  const lookup = new Map();
  const tasks = normalizeTaskListItems(snapshot?.items);
  tasks.forEach((task) => {
    const sessionNames = getTaskSessionNames(task);
    sessionNames.forEach((sessionName) => {
      const existing = lookup.get(sessionName);
      if (!existing || shouldReplaceTaskSessionMatch(existing, task)) {
        lookup.set(sessionName, task);
      }
    });
  });

  lastTaskSessionLookupSnapshot = snapshot;
  lastTaskSessionLookup = lookup;
  return lookup;
}

function getCachedTaskSelection(taskId) {
  if (!taskId) return null;
  const selectedTask = latestTasksSnapshot?.selectedTask;
  if (selectedTask?.task?.id === taskId) {
    return selectedTask;
  }
  return taskSelectionCache.get(taskId) || null;
}

function getTaskLifecycleEvents(selection) {
  return Array.isArray(selection?.events)
    ? selection.events.filter((event) => event?.type !== "task.comment")
    : [];
}

function describeTaskSessionNote(task, session, selection) {
  const progressInfo = describeTaskProgressText(
    task,
    getTaskLifecycleEvents(selection),
    { node: resolveTaskHierarchyNode(task?.id) },
  );
  if (!progressInfo.fallback) {
    return progressInfo;
  }

  const taskSignal = normalizeTaskMessage(task?.blockerReason || task?.summary);
  if (taskSignal) {
    return { text: taskSignal, fallback: false };
  }

  const liveSummary = normalizeTaskMessage(session?.live?.summary);
  if (liveSummary) {
    return { text: liveSummary, fallback: false };
  }

  return progressInfo;
}

function resolveTaskSessionMatch(session) {
  const sessionName = normalizeTaskSessionName(session?.sessionName);
  if (!sessionName) return null;

  const task = getTaskSessionLookup().get(sessionName) || null;
  if (!task) return null;
  if (!shouldExposeTaskSessionMatch(task, session)) return null;

  const selection = getCachedTaskSelection(task.id);
  return {
    task,
    selection,
    note: describeTaskSessionNote(task, session, selection),
  };
}

async function ensureTaskSelection(taskId) {
  if (
    !taskId ||
    taskSelectionInFlight.has(taskId) ||
    getCachedTaskSelection(taskId)
  )
    return;

  taskSelectionInFlight.add(taskId);
  try {
    const next = await chrome.runtime.sendMessage({
      type: "ravi:get-tasks",
      payload: buildTasksRequestPayload(taskId),
    });
    if (next?.ok && next?.selectedTask?.task?.id === taskId) {
      rememberTaskSelection(next.selectedTask);
      if (activeWorkspace !== "omni") {
        requestRender();
      }
    }
  } catch (error) {
    console.warn(
      "[ravi-wa-overlay] failed to hydrate task selection",
      taskId,
      error,
    );
  } finally {
    taskSelectionInFlight.delete(taskId);
  }
}

function primeTaskSessionDetails(matches) {
  const queue = [];
  const seen = new Set();
  (Array.isArray(matches) ? matches : []).forEach((match) => {
    const taskId = match?.task?.id;
    if (
      !taskId ||
      seen.has(taskId) ||
      getCachedTaskSelection(taskId) ||
      taskSelectionInFlight.has(taskId)
    )
      return;
    seen.add(taskId);
    queue.push(taskId);
  });

  queue.slice(0, 4).forEach((taskId) => {
    void ensureTaskSelection(taskId);
  });
}

function renderGenericCockpitRow(session, currentSession) {
  const activityClass = chipActivityClass(session.live?.activity);
  const activityLabel = chipActivityLabel(session.live?.activity);
  const linkedChat = getLinkedChatLabel(session);
  const profile = resolveSessionProviderProfile(session);
  const runtimeLabel = formatSessionRuntimeLabel(profile);
  const elapsed = formatSessionElapsedCompact(session) || "now";
  const subline = linkedChat
    ? shorten([session.agentId ? `agent ${session.agentId}` : null, linkedChat].filter(Boolean).join(" · "), 44)
    : session.channel
      ? [session.agentId ? `agent ${session.agentId}` : null, `canal ${session.channel}`].filter(Boolean).join(" · ")
      : "sem chat vinculado";
  const selected =
    currentSession?.sessionKey === session.sessionKey ? "true" : "false";
  return `
    <button
      type="button"
        class="ravi-wa-nav-row ravi-wa-nav-row--${activityClass}${selected === "true" ? " ravi-wa-nav-row--selected" : ""}"
        data-ravi-focus-session="${escapeAttribute(session.sessionKey)}"
        aria-pressed="${selected}"
        title="${escapeAttribute(`${session.sessionName} · ${linkedChat || session.chatId || "-"}`)}"
      >
        ${renderProviderAvatar("ravi-wa-nav-row__avatar", profile)}
        <span class="ravi-wa-nav-row__body">
          <span class="ravi-wa-nav-row__titleline">
            <strong>${escapeHtml(session.sessionName)}</strong>
            <span class="ravi-wa-nav-row__agent">${escapeHtml(runtimeLabel || session.agentId)}</span>
          </span>
        <span class="ravi-wa-nav-row__subline">${escapeHtml(subline)}</span>
      </span>
      <span class="ravi-wa-nav-row__aside">
        <span class="ravi-wa-nav-row__elapsed">${escapeHtml(elapsed)}</span>
        <span class="ravi-wa-nav-row__state ravi-wa-nav-row__state--${activityClass}">${escapeHtml(activityLabel)}</span>
      </span>
    </button>
  `;
}

function renderTaskAwareCockpitRow(
  session,
  currentSession,
  match,
  options = {},
) {
  const task = match.task;
  const statusClass = taskStatusClass(task.status);
  const statusLabel = taskStatusLabel(task.status);
  const selected =
    currentSession?.sessionKey === session.sessionKey ? "true" : "false";
  const linkedChat = getLinkedChatLabel(session);
    const progress = getTaskDisplayProgress(
      task,
      resolveTaskHierarchyNode(task?.id),
    );
    const shortTaskId = formatTaskShortId(task.id);
    const grouped = Boolean(options.grouped);
    const titleMode = options.titleMode === "session" ? "session" : "task";
    const profile = resolveSessionProviderProfile(session);
    const avatarLabel =
      titleMode === "session"
        ? shorten((session.agentId || "rv").slice(0, 2).toUpperCase(), 2)
        : shortTaskId
            .replace(/[^a-z0-9]/gi, "")
            .slice(0, 4)
            .toUpperCase() || "TASK";
    const avatarMarkup =
      titleMode === "session"
        ? renderProviderAvatar("ravi-wa-nav-row__avatar", profile)
        : `<span class="ravi-wa-nav-row__avatar">${escapeHtml(avatarLabel)}</span>`;
  const note = shorten(match.note.text, grouped ? 96 : 108);
  const debugMeta = grouped
    ? buildGroupedTaskAwareSessionMeta(session, linkedChat, titleMode)
    : [
        `session ${session.sessionName}`,
        session.agentId ? `agent ${session.agentId}` : null,
        linkedChat
          ? `chat ${shorten(linkedChat, 24)}`
          : session.channel
            ? `canal ${session.channel}`
            : null,
      ]
        .filter(Boolean)
        .join(" · ");
  const taskMeta = grouped
    ? buildGroupedTaskAwareEyebrow(session, task, shortTaskId, titleMode)
    : [
        `task ${shortTaskId}`,
        task.priority ? `priority ${task.priority}` : null,
      ]
        .filter(Boolean)
        .join(" · ");
  const titleText = grouped
    ? buildGroupedTaskAwareTitle(session, task, options.parentTask, titleMode)
    : task.title || task.id;

  return `
    <button
      type="button"
      class="ravi-wa-nav-row ravi-wa-nav-row--task ravi-wa-nav-row--${statusClass}${grouped ? " ravi-wa-nav-row--task-compact" : ""}${selected === "true" ? " ravi-wa-nav-row--selected" : ""}"
      data-ravi-focus-session="${escapeAttribute(session.sessionKey)}"
      data-ravi-focus-task="${escapeAttribute(task.id)}"
      aria-pressed="${selected}"
      title="${escapeAttribute(`${task.title || task.id} · ${task.id} · ${session.sessionName}`)}"
    >
      ${avatarMarkup}
      <span class="ravi-wa-nav-row__body">
        <span class="ravi-wa-nav-row__eyebrow">${escapeHtml(taskMeta)}</span>
        <span class="ravi-wa-nav-row__titleline">
          <strong>${escapeHtml(titleText)}</strong>
        </span>
        <span class="ravi-wa-nav-row__subline${match.note.fallback ? " ravi-wa-nav-row__subline--fallback" : ""}">${escapeHtml(note)}</span>
        <span class="ravi-wa-nav-row__progress">
          <span class="ravi-wa-nav-row__progress-label">${escapeHtml(String(progress))}%</span>
          <span class="ravi-wa-nav-row__progress-bar" aria-hidden="true"><span style="width: ${progress}%"></span></span>
        </span>
        <span class="ravi-wa-nav-row__subline ravi-wa-nav-row__subline--session">${escapeHtml(debugMeta)}</span>
      </span>
      <span class="ravi-wa-nav-row__aside">
        <span class="ravi-wa-nav-row__elapsed">${escapeHtml(formatTaskElapsed(task))}</span>
        <span class="ravi-wa-nav-row__state ravi-wa-nav-row__state--${statusClass}">${escapeHtml(statusLabel)}</span>
      </span>
    </button>
  `;
}

function renderCockpitRows(items, currentSession, emptyText) {
  if (!items.length) {
    return `<p class="ravi-wa-empty">${escapeHtml(emptyText)}</p>`;
  }

  const rows = items.map((session) => ({
    session,
    taskMatch: resolveTaskSessionMatch(session),
  }));
  primeTaskSessionDetails(rows.map((row) => row.taskMatch).filter(Boolean));
  const entries = buildCockpitNavigationEntries(rows);

  return `
    <div class="ravi-wa-nav-list">
      ${entries
        .map((entry) => {
          if (entry.kind === "task-group") {
            return renderCockpitTaskGroup(entry.node, currentSession);
          }
          if (entry.taskMatch) {
            return renderTaskAwareCockpitRow(
              entry.session,
              currentSession,
              entry.taskMatch,
            );
          }
          return renderGenericCockpitRow(entry.session, currentSession);
        })
        .join("")}
    </div>
  `;
}

function buildCockpitNavigationEntries(rows) {
  const hierarchyState = getTaskHierarchyState();
  const groupedRows = new Map();
  const entries = [];

  rows.forEach(({ session, taskMatch }, order) => {
    const taskId = taskMatch?.task?.id || null;
    const taskNode = taskId ? hierarchyState.nodes.get(taskId) : null;
    if (!taskId || !taskNode) {
      entries.push({
        kind: "session",
        order,
        session,
        taskMatch,
      });
      return;
    }

    const rootTaskId = getTaskRootTaskId(taskId, hierarchyState);
    const rootNode = hierarchyState.nodes.get(rootTaskId) || taskNode;
    const currentGroup = groupedRows.get(rootTaskId) || {
      rootNode,
      rowsByTaskId: new Map(),
    };
    const taskRows = currentGroup.rowsByTaskId.get(taskId) || [];
    taskRows.push({ session, taskMatch, order });
    currentGroup.rowsByTaskId.set(taskId, taskRows);
    groupedRows.set(rootTaskId, currentGroup);
  });

  const groupedEntries = [...groupedRows.values()].flatMap((group) => {
    const visibleNode = buildVisibleCockpitTaskNode(
      group.rootNode,
      group.rowsByTaskId,
    );
    if (!visibleNode) return [];
    if (!shouldRenderCockpitTaskGroup(visibleNode)) {
      return visibleNode.rows.map((row) => ({
        kind: "session",
        order: row.order,
        session: row.session,
        taskMatch: row.taskMatch,
      }));
    }
    return [
      { kind: "task-group", order: visibleNode.order, node: visibleNode },
    ];
  });

  return [...entries, ...groupedEntries].sort(
    (left, right) => left.order - right.order,
  );
}

function renderCockpitTaskGroup(
  node,
  currentSession,
  parentTask = null,
  depth = 0,
) {
  if (!node?.task) return "";

  const ownRowsHtml = (Array.isArray(node.rows) ? node.rows : [])
    .map((row) =>
      renderTaskAwareCockpitRow(row.session, currentSession, row.taskMatch, {
        grouped: true,
        titleMode: depth === 0 ? "session" : "task",
        parentTask: depth === 0 ? node.task : parentTask,
      }),
    )
    .join("");
  const childHtml = (Array.isArray(node.children) ? node.children : [])
    .map((child) =>
      renderCockpitTaskGroup(child, currentSession, node.task, depth + 1),
    )
    .join("");

  if (depth === 0) {
    return `
      <div class="ravi-wa-nav-group">
        ${renderCockpitTaskGroupHeader(node, currentSession)}
        <div class="ravi-wa-nav-group__children">
          ${ownRowsHtml}
          ${childHtml}
        </div>
      </div>
    `;
  }

  return `
    <div class="ravi-wa-nav-group__branch">
      ${ownRowsHtml ? "" : renderCockpitTaskGroupBranchHeader(node, parentTask, currentSession)}
      ${ownRowsHtml}
      ${
        childHtml
          ? `<div class="ravi-wa-nav-group__children ravi-wa-nav-group__children--nested">${childHtml}</div>`
          : ""
      }
    </div>
  `;
}

function renderCockpitTaskGroupHeader(node, currentSession) {
  const task = node.task;
  const statusClass = taskStatusClass(task.status);
  const statusLabel = taskStatusLabel(task.status);
  const progress = getTaskDisplayProgress(task, node);
  const shortTaskId = formatTaskShortId(task.id);
  const avatarLabel =
    shortTaskId
      .replace(/[^a-z0-9]/gi, "")
      .slice(0, 4)
      .toUpperCase() || "TASK";
  const sessionCount = countVisibleCockpitTaskRows(node);
  const subtaskCount = countVisibleCockpitTaskDescendants(node);
  const summary = shorten(
    summarizeTaskCardCopy(task) || describeTaskRuntimeStatus(task),
    132,
  );
  const primaryRow = pickTaskGroupPrimaryRow(node);
  const primarySession = primaryRow?.session || null;
  const selected =
    currentSession?.sessionKey === primarySession?.sessionKey ? "true" : "false";
  const eyebrow = [
    `task ${shortTaskId}`,
    `${sessionCount} ${sessionCount === 1 ? "sessao" : "sessoes"}`,
    subtaskCount
      ? `${subtaskCount} ${subtaskCount === 1 ? "subtask" : "subtasks"}`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return `
    <button
      type="button"
      class="ravi-wa-nav-row ravi-wa-nav-row--task ravi-wa-nav-group__head ravi-wa-nav-group__head--${statusClass}${selected === "true" ? " ravi-wa-nav-row--selected" : ""}"
      data-ravi-focus-task="${escapeAttribute(task.id)}"
      ${primarySession?.sessionKey ? `data-ravi-focus-session="${escapeAttribute(primarySession.sessionKey)}"` : ""}
      aria-pressed="${selected}"
      title="${escapeAttribute(`${task.title || task.id} · ${task.id}${primarySession?.sessionName ? ` · ${primarySession.sessionName}` : ""}`)}"
    >
      <span class="ravi-wa-nav-row__avatar">${escapeHtml(avatarLabel)}</span>
      <span class="ravi-wa-nav-row__body">
        <span class="ravi-wa-nav-row__eyebrow">${escapeHtml(eyebrow)}</span>
        <span class="ravi-wa-nav-row__titleline">
          <strong>${escapeHtml(task.title || task.id)}</strong>
        </span>
        <span class="ravi-wa-nav-row__subline">${escapeHtml(summary)}</span>
        <span class="ravi-wa-nav-row__progress">
          <span class="ravi-wa-nav-row__progress-label">${escapeHtml(String(progress))}%</span>
          <span class="ravi-wa-nav-row__progress-bar" aria-hidden="true"><span style="width: ${progress}%"></span></span>
        </span>
      </span>
      <span class="ravi-wa-nav-row__aside">
        <span class="ravi-wa-nav-row__elapsed">${escapeHtml(formatTaskElapsed(task))}</span>
        <span class="ravi-wa-nav-row__state ravi-wa-nav-row__state--${statusClass}">${escapeHtml(statusLabel)}</span>
      </span>
    </button>
  `;
}

function renderCockpitTaskGroupBranchHeader(node, parentTask, currentSession) {
  const task = node.task;
  const statusClass = taskStatusClass(task.status);
  const shortTaskId = formatTaskShortId(task.id);
  const visibleSessions = countVisibleCockpitTaskRows(node);
  const title = buildGroupedTaskAwareTitle(null, task, parentTask, "task");
  const summary = shorten(
    summarizeTaskCardCopy(task) || describeTaskRuntimeStatus(task),
    108,
  );
  const eyebrow = [
    `subtask ${shortTaskId}`,
    `${visibleSessions} ${visibleSessions === 1 ? "sessao" : "sessoes"}`,
  ]
    .filter(Boolean)
    .join(" · ");
  const primaryRow = pickTaskGroupPrimaryRow(node);
  const primarySession = primaryRow?.session || null;
  const selected =
    currentSession?.sessionKey === primarySession?.sessionKey ? "true" : "false";

  if (!primarySession?.sessionKey) {
    return `
      <div class="ravi-wa-nav-group__label ravi-wa-nav-group__label--${statusClass}">
        <span class="ravi-wa-nav-group__label-eyebrow">${escapeHtml(eyebrow)}</span>
        <strong>${escapeHtml(title)}</strong>
        <span>${escapeHtml(summary)}</span>
      </div>
    `;
  }

  return `
    <button
      type="button"
      class="ravi-wa-nav-group__label ravi-wa-nav-group__label--${statusClass}${selected === "true" ? " ravi-wa-nav-row--selected" : ""}"
      data-ravi-focus-task="${escapeAttribute(task.id)}"
      data-ravi-focus-session="${escapeAttribute(primarySession.sessionKey)}"
      aria-pressed="${selected}"
      title="${escapeAttribute(`${task.title || task.id} · ${task.id} · ${primarySession.sessionName}`)}"
    >
      <span class="ravi-wa-nav-group__label-eyebrow">${escapeHtml(eyebrow)}</span>
      <strong>${escapeHtml(title)}</strong>
      <span>${escapeHtml(summary)}</span>
    </button>
  `;
}

function buildGroupedTaskAwareTitle(session, task, parentTask, titleMode) {
  if (titleMode === "session") {
    return session?.sessionName || task?.title || task?.id || "task";
  }
  const taskTitle = task?.title || task?.id || session?.sessionName || "task";
  return (
    stripTaskTitlePrefix(taskTitle, parentTask?.title || null) || taskTitle
  );
}

function buildGroupedTaskAwareEyebrow(session, task, shortTaskId, titleMode) {
  const priority =
    task?.priority && task.priority !== "normal"
      ? `priority ${task.priority}`
      : null;
  if (titleMode === "session") {
    return [`task ${shortTaskId}`, priority].filter(Boolean).join(" · ");
  }
  return [`subtask ${shortTaskId}`, priority].filter(Boolean).join(" · ");
}

function buildGroupedTaskAwareSessionMeta(session, linkedChat, titleMode) {
  const location = linkedChat
    ? `chat ${shorten(linkedChat, 24)}`
    : session.channel
      ? `canal ${session.channel}`
      : "sem chat vinculado";
  if (titleMode === "session") {
    return [session.agentId ? `agent ${session.agentId}` : null, location]
      .filter(Boolean)
      .join(" · ");
  }
  return [
    `session ${session.sessionName}`,
    session.agentId ? `agent ${session.agentId}` : null,
    location,
  ]
    .filter(Boolean)
    .join(" · ");
}

function stripTaskTitlePrefix(taskTitle, parentTaskTitle) {
  const child = typeof taskTitle === "string" ? taskTitle.trim() : "";
  const parent =
    typeof parentTaskTitle === "string" ? parentTaskTitle.trim() : "";
  if (!child || !parent) return child;

  const prefixPattern = new RegExp(
    `^${escapeRegexToken(parent)}(?:\\s*[:/|\\-–—>]+\\s*)?`,
    "i",
  );
  const stripped = child.replace(prefixPattern, "").trim();
  return stripped || child;
}

function escapeRegexToken(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function countVisibleCockpitTaskRows(node) {
  if (!node) return 0;
  return (
    (Array.isArray(node.rows) ? node.rows.length : 0) +
    (Array.isArray(node.children)
      ? node.children.reduce(
          (total, child) => total + countVisibleCockpitTaskRows(child),
          0,
        )
      : 0)
  );
}

function countVisibleCockpitTaskDescendants(node) {
  return Array.isArray(node?.children)
    ? node.children.reduce(
        (total, child) => total + 1 + countVisibleCockpitTaskDescendants(child),
        0,
      )
    : 0;
}

function pickTaskGroupPrimaryRow(node) {
  const sharedPicker = globalThis.RaviWaOverlayTaskPresenter?.pickTaskGroupPrimaryRow;
  if (typeof sharedPicker === "function") {
    return sharedPicker(node);
  }

  let bestRow = null;
  const visit = (currentNode) => {
    const rows = Array.isArray(currentNode?.rows) ? currentNode.rows : [];
    rows.forEach((row) => {
      const rowOrder = Number(row?.order);
      const bestOrder = Number(bestRow?.order);
      const safeRowOrder = Number.isFinite(rowOrder)
        ? rowOrder
        : Number.POSITIVE_INFINITY;
      const safeBestOrder = Number.isFinite(bestOrder)
        ? bestOrder
        : Number.POSITIVE_INFINITY;
      if (!bestRow || safeRowOrder < safeBestOrder) {
        bestRow = row;
      }
    });

    (Array.isArray(currentNode?.children) ? currentNode.children : []).forEach(
      visit,
    );
  };

  visit(node);
  return bestRow;
}

function shouldRenderCockpitTaskGroup(node) {
  return (
    (Array.isArray(node?.children) ? node.children.length : 0) > 0 ||
    (Array.isArray(node?.rows) ? node.rows.length : 0) > 1
  );
}

function buildVisibleCockpitTaskNode(node, rowsByTaskId) {
  if (!node?.task?.id) return null;

  const ownRows = (rowsByTaskId.get(node.task.id) || [])
    .slice()
    .sort((left, right) => left.order - right.order);
  const children = (Array.isArray(node.children) ? node.children : [])
    .map((child) => buildVisibleCockpitTaskNode(child, rowsByTaskId))
    .filter(Boolean)
    .sort((left, right) => left.order - right.order);

  if (!ownRows.length && !children.length) {
    return null;
  }

  return {
    task: node.task,
    rows: ownRows,
    children,
    order: Math.min(
      ownRows[0]?.order ?? Number.POSITIVE_INFINITY,
      children[0]?.order ?? Number.POSITIVE_INFINITY,
    ),
  };
}

function getTaskRootTaskId(taskId, hierarchyState) {
  let currentTaskId = taskId;
  let parentTaskId = hierarchyState.parentByTaskId.get(currentTaskId) || null;

  while (parentTaskId) {
    currentTaskId = parentTaskId;
    parentTaskId = hierarchyState.parentByTaskId.get(currentTaskId) || null;
  }

  return currentTaskId;
}

function taskStatusClass(status) {
  switch (status) {
    case "ready":
      return "ready";
    case "waiting":
      return "waiting";
    case "dispatched":
      return "thinking";
    case "in_progress":
      return "streaming";
    case "blocked":
      return "blocked";
    case "done":
      return "done";
    case "failed":
      return "failed";
    default:
      return "idle";
  }
}

function taskStatusLabel(status) {
  switch (status) {
    case "ready":
      return "ready";
    case "waiting":
      return "waiting";
    case "in_progress":
      return "working";
    case "dispatched":
      return "queued";
    default:
      return status || "open";
  }
}

function getTaskReadinessState(task) {
  const sharedResolver =
    globalThis.RaviWaOverlayTaskPresenter?.getTaskReadinessState;
  if (typeof sharedResolver === "function") {
    return sharedResolver(task);
  }

  const readiness =
    task?.readiness && typeof task.readiness === "object" ? task.readiness : null;
  const dependencies = Array.isArray(task?.dependencies) ? task.dependencies : [];
  const totalCount =
    Number.isFinite(Number(readiness?.dependencyCount))
      ? Math.max(0, Math.floor(Number(readiness.dependencyCount)))
      : dependencies.length;
  const satisfiedCount =
    Number.isFinite(Number(readiness?.satisfiedDependencyCount))
      ? Math.max(0, Math.floor(Number(readiness.satisfiedDependencyCount)))
      : dependencies.filter((dependency) => dependency?.satisfied === true).length;
  const pendingCount =
    Number.isFinite(Number(readiness?.unsatisfiedDependencyCount))
      ? Math.max(0, Math.floor(Number(readiness.unsatisfiedDependencyCount)))
      : Math.max(0, totalCount - satisfiedCount);

  return {
    status: readiness?.state === "waiting" || pendingCount > 0 ? "waiting" : "ready",
    totalCount,
    satisfiedCount,
    pendingCount,
    hasLaunchPlan: readiness?.hasLaunchPlan === true || Boolean(task?.launchPlan),
    label:
      typeof readiness?.label === "string" && readiness.label.trim()
        ? readiness.label.trim()
        : null,
  };
}

function getTaskKanbanSurfaceStatus(task) {
  const sharedResolver =
    globalThis.RaviWaOverlayTaskPresenter?.getTaskKanbanSurfaceStatus;
  if (typeof sharedResolver === "function") {
    return sharedResolver(task);
  }

  const visualStatus = task?.visualStatus || task?.status || "open";
  if (visualStatus === "waiting") return "waiting";
  if (visualStatus === "open") {
    return getTaskReadinessState(task).status === "waiting" ? "waiting" : "ready";
  }
  if (visualStatus === "dispatched") return "queued";
  if (visualStatus === "in_progress") return "working";
  return visualStatus;
}

function taskSurfaceClass(status) {
  switch (status) {
    case "waiting":
      return "waiting";
    case "ready":
      return "ready";
    case "queued":
      return "thinking";
    case "working":
      return "streaming";
    case "blocked":
      return "blocked";
    case "done":
      return "done";
    case "failed":
      return "failed";
    default:
      return "idle";
  }
}

function taskSurfaceLabel(status) {
  switch (status) {
    case "waiting":
      return "waiting";
    case "ready":
      return "ready";
    default:
      return status || "ready";
  }
}

function formatTaskDependencyCompactValue(task) {
  const readiness = getTaskReadinessState(task);
  if (!readiness.totalCount) return null;
  return `${readiness.satisfiedCount}/${readiness.totalCount}`;
}

function describeTaskDependencyWaiting(task) {
  const readiness = getTaskReadinessState(task);
  if (readiness.pendingCount <= 0) return null;

  const pendingLabel =
    readiness.pendingCount === 1
      ? "1 dependency"
      : `${readiness.pendingCount} dependencies`;
  const satisfiedLabel = readiness.totalCount
    ? `${readiness.satisfiedCount}/${readiness.totalCount} satisfied`
    : null;

  return [
    `waiting on ${pendingLabel}`,
    satisfiedLabel,
    readiness.hasLaunchPlan ? "launch armed" : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function parseTaskWorkflowCount(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? Math.floor(numeric) : null;
}

function getTaskWorkflowSummary(task) {
  const sharedResolver =
    globalThis.RaviWaOverlayTaskPresenter?.getTaskWorkflowSummary;
  if (typeof sharedResolver === "function") {
    return sharedResolver(task);
  }

  const workflow =
    task?.workflow && typeof task.workflow === "object" ? task.workflow : null;
  if (!workflow) {
    return null;
  }

  const runTitle =
    typeof workflow.workflowRunTitle === "string" &&
    workflow.workflowRunTitle.trim()
      ? workflow.workflowRunTitle.trim()
      : typeof workflow.workflowSpecTitle === "string" &&
          workflow.workflowSpecTitle.trim()
        ? workflow.workflowSpecTitle.trim()
        : typeof workflow.workflowRunId === "string" &&
            workflow.workflowRunId.trim()
          ? workflow.workflowRunId.trim()
          : "workflow";
  const nodeKey =
    typeof workflow.nodeKey === "string" && workflow.nodeKey.trim()
      ? workflow.nodeKey.trim()
      : null;
  const nodeLabel =
    typeof workflow.nodeLabel === "string" && workflow.nodeLabel.trim()
      ? workflow.nodeLabel.trim()
      : nodeKey;
  const waitingOnNodeKeys = Array.isArray(workflow.waitingOnNodeKeys)
    ? workflow.waitingOnNodeKeys
        .map((value) => (typeof value === "string" ? value.trim() : ""))
        .filter(Boolean)
    : [];
  const currentTaskAttempt = parseTaskWorkflowCount(workflow.currentTaskAttempt);
  const attemptCount = parseTaskWorkflowCount(workflow.attemptCount);
  const attemptLabel =
    currentTaskAttempt !== null
      ? attemptCount !== null && attemptCount > currentTaskAttempt
        ? `attempt ${currentTaskAttempt} of ${attemptCount}`
        : `attempt ${currentTaskAttempt}`
      : attemptCount !== null && attemptCount > 0
        ? `${attemptCount} attempt${attemptCount === 1 ? "" : "s"}`
        : null;

  return {
    runId:
      typeof workflow.workflowRunId === "string" &&
      workflow.workflowRunId.trim()
        ? workflow.workflowRunId.trim()
        : null,
    runTitle,
    runStatus:
      typeof workflow.workflowRunStatus === "string" &&
      workflow.workflowRunStatus.trim()
        ? workflow.workflowRunStatus.trim()
        : null,
    specId:
      typeof workflow.workflowSpecId === "string" &&
      workflow.workflowSpecId.trim()
        ? workflow.workflowSpecId.trim()
        : null,
    specTitle:
      typeof workflow.workflowSpecTitle === "string" &&
      workflow.workflowSpecTitle.trim()
        ? workflow.workflowSpecTitle.trim()
        : null,
    nodeRunId:
      typeof workflow.workflowNodeRunId === "string" &&
      workflow.workflowNodeRunId.trim()
        ? workflow.workflowNodeRunId.trim()
        : null,
    nodeKey,
    nodeLabel,
    nodeKind:
      typeof workflow.nodeKind === "string" && workflow.nodeKind.trim()
        ? workflow.nodeKind.trim()
        : null,
    nodeRequirement:
      typeof workflow.nodeRequirement === "string" &&
      workflow.nodeRequirement.trim()
        ? workflow.nodeRequirement.trim()
        : null,
    nodeReleaseMode:
      typeof workflow.nodeReleaseMode === "string" &&
      workflow.nodeReleaseMode.trim()
        ? workflow.nodeReleaseMode.trim()
        : null,
    nodeStatus:
      typeof workflow.nodeStatus === "string" && workflow.nodeStatus.trim()
        ? workflow.nodeStatus.trim()
        : null,
    currentTaskId:
      typeof workflow.currentTaskId === "string" &&
      workflow.currentTaskId.trim()
        ? workflow.currentTaskId.trim()
        : null,
    currentTaskAttempt,
    attemptCount,
    attemptLabel,
    waitingOnNodeKeys,
    waitingOnLabel: waitingOnNodeKeys.length ? waitingOnNodeKeys.join(", ") : null,
    compactPath: [runTitle, nodeKey].filter(Boolean).join(" / "),
    isCurrentTask: workflow.isCurrentTask === true,
  };
}

function getTaskProjectSummary(task) {
  const sharedResolver =
    globalThis.RaviWaOverlayTaskPresenter?.getTaskProjectSummary;
  if (typeof sharedResolver === "function") {
    return sharedResolver(task);
  }

  const project =
    task?.project && typeof task.project === "object" ? task.project : null;
  if (!project) {
    return null;
  }

  const clean = (value) =>
    typeof value === "string" && value.trim() ? value.trim() : null;
  const slug = clean(project.projectSlug);
  const hottestNodeKey = clean(project.hottestNodeKey);
  const hottestTaskId = clean(project.hottestTaskId);

  return {
    id: clean(project.projectId),
    slug,
    title: clean(project.projectTitle) || slug || clean(project.projectId) || "unlinked project",
    status: clean(project.projectStatus),
    summary: clean(project.projectSummary),
    nextStep: clean(project.projectNextStep),
    lastSignalAt: parseTaskWorkflowCount(project.projectLastSignalAt),
    workflowCount: parseTaskWorkflowCount(project.workflowCount) ?? 0,
    workflowRunId: clean(project.workflowRunId),
    workflowRunTitle: clean(project.workflowRunTitle) || clean(project.workflowRunId),
    workflowRunStatus: clean(project.workflowRunStatus),
    runtimeStatus: clean(project.workflowAggregateStatus) || clean(project.hottestWorkflowStatus),
    hottestWorkflowRunId: clean(project.hottestWorkflowRunId),
    hottestWorkflowTitle: clean(project.hottestWorkflowTitle) || clean(project.hottestWorkflowRunId),
    hottestWorkflowStatus: clean(project.hottestWorkflowStatus),
    hottestNodeRunId: clean(project.hottestNodeRunId),
    hottestNodeKey,
    hottestNodeLabel: clean(project.hottestNodeLabel) || hottestNodeKey,
    hottestNodeStatus: clean(project.hottestNodeStatus),
    hottestTaskId,
    hottestTaskTitle: clean(project.hottestTaskTitle) || hottestTaskId,
    hottestTaskStatus: clean(project.hottestTaskStatus),
    hottestTaskProgress: parseTaskWorkflowCount(project.hottestTaskProgress),
    hottestTaskPriority: clean(project.hottestTaskPriority),
  };
}

function groupTaskNodesByProject(nodes) {
  const sharedResolver =
    globalThis.RaviWaOverlayTaskPresenter?.groupTaskNodesByProject;
  if (typeof sharedResolver === "function") {
    return sharedResolver(nodes);
  }

  const list = Array.isArray(nodes) ? nodes : [];
  const groups = new Map();

  list.forEach((node) => {
    const project = getTaskProjectSummary(node?.task);
    const key = project?.slug || project?.id || "__unlinked__";
    const current = groups.get(key) || {
      key,
      project,
      nodes: [],
      childCount: 0,
      lastSignalAt: project?.lastSignalAt ?? 0,
      latestTaskAt: 0,
    };

    current.nodes.push(node);
    current.childCount += countTaskTreeNodes(
      Array.isArray(node?.children) ? node.children : [],
    );
    current.lastSignalAt = Math.max(current.lastSignalAt, project?.lastSignalAt ?? 0);
    current.latestTaskAt = Math.max(current.latestTaskAt, getTaskRecencyTimestamp(node?.task));
    if (!current.project && project) {
      current.project = project;
    }
    groups.set(key, current);
  });

  return [...groups.values()].sort(
    (left, right) =>
      (right.lastSignalAt ?? 0) - (left.lastSignalAt ?? 0) ||
      (right.latestTaskAt ?? 0) - (left.latestTaskAt ?? 0) ||
      String(left.project?.slug || left.project?.title || left.key).localeCompare(
        String(right.project?.slug || right.project?.title || right.key),
      ),
  );
}

function humanizeTaskWorkflowStatus(status) {
  if (typeof status !== "string" || !status.trim()) {
    return "linked";
  }
  return status.replaceAll("_", " ");
}

function taskWorkflowStatusClass(status) {
  switch (status) {
    case "ready":
      return "ready";
    case "awaiting_release":
      return "approval";
    case "running":
      return "thinking";
    case "blocked":
      return "blocked";
    case "done":
      return "done";
    case "failed":
      return "failed";
    default:
      return "idle";
  }
}

function formatTaskElapsed(task) {
  const duration = formatTaskDurationValue(task);
  if (duration) return duration;

  switch (task?.status) {
    case "waiting":
      return "em espera";
    case "dispatched":
      return "na fila";
    case "open":
      return "nao iniciada";
    default:
      return "sem duracao";
  }
}

function formatTaskWorktree(worktree) {
  if (!worktree) return null;
  if (worktree.mode === "inherit") return "inherit";
  if (!worktree.path) return "path";
  return worktree.branch
    ? `${worktree.path} (${worktree.branch})`
    : worktree.path;
}

function getTaskWorktreeLabel(task) {
  return formatTaskWorktree(task?.worktree || null);
}

function formatTaskShortId(taskId) {
  if (typeof taskId !== "string" || !taskId.trim()) return "-";
  const normalized = taskId.trim().replace(/^task-/, "");
  return normalized.length > 10 ? normalized.slice(0, 10) : normalized;
}

function toPositiveTaskTimestamp(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

function getTaskDurationStartTimestamp(task) {
  const sharedStart =
    globalThis.RaviWaOverlayTaskDuration?.getTaskDurationStartTimestamp?.(task);
  if (
    typeof sharedStart === "number" &&
    Number.isFinite(sharedStart) &&
    sharedStart > 0
  ) {
    return sharedStart;
  }

  return (
    toPositiveTaskTimestamp(task?.dispatchedAt) ??
    toPositiveTaskTimestamp(task?.createdAt) ??
    toPositiveTaskTimestamp(task?.startedAt)
  );
}

function getTaskDurationEndTimestamp(task) {
  const sharedEnd =
    globalThis.RaviWaOverlayTaskDuration?.getTaskDurationEndTimestamp?.(task);
  if (
    typeof sharedEnd === "number" &&
    Number.isFinite(sharedEnd) &&
    sharedEnd > 0
  ) {
    return sharedEnd;
  }

  const status = task?.status || null;
  if (status === "dispatched" || status === "in_progress") {
    return Date.now();
  }

  if (status === "done" || status === "failed") {
    return (
      toPositiveTaskTimestamp(task?.completedAt) ??
      toPositiveTaskTimestamp(task?.updatedAt)
    );
  }

  if (status === "blocked") {
    return toPositiveTaskTimestamp(task?.updatedAt);
  }

  return null;
}

function getTaskDurationMs(task) {
  const sharedDuration =
    globalThis.RaviWaOverlayTaskDuration?.getTaskDurationMs?.(task);
  if (
    typeof sharedDuration === "number" &&
    Number.isFinite(sharedDuration) &&
    sharedDuration >= 0
  ) {
    return sharedDuration;
  }

  const startedAt = getTaskDurationStartTimestamp(task);
  if (startedAt === null) return null;

  const endedAt = getTaskDurationEndTimestamp(task);
  if (endedAt === null || endedAt < startedAt) {
    return null;
  }

  return Math.max(0, endedAt - startedAt);
}

function formatTaskDurationValue(task) {
  const durationMs = getTaskDurationMs(task);
  if (typeof durationMs !== "number") return null;
  return formatDurationCompactMs(durationMs);
}

function formatTaskDurationLabel(task) {
  const duration = formatTaskDurationValue(task);
  if (duration) return `duration ${duration}`;

  switch (task?.status) {
    case "dispatched":
      return "aguarda start";
    case "open":
      return "nao iniciada";
    default:
      return "sem duracao";
  }
}

function clampTaskProgressValue(value) {
  const sharedClamp =
    globalThis.RaviWaOverlayTaskPresenter?.clampTaskProgressValue;
  if (typeof sharedClamp === "function") {
    return sharedClamp(value);
  }
  const numeric = Number(value ?? 0);
  if (!Number.isFinite(numeric)) return 0;
  return Math.max(0, Math.min(100, Math.round(numeric)));
}

function resolveTaskHierarchyNode(taskId, snapshot = latestTasksSnapshot) {
  if (!taskId) return null;
  return getTaskHierarchyState(snapshot).nodes.get(taskId) || null;
}

function getTaskVisualProgressState(task, node = null) {
  const sharedResolver =
    globalThis.RaviWaOverlayTaskPresenter?.getTaskVisualProgressState;
  if (typeof sharedResolver === "function") {
    return sharedResolver(task, node || resolveTaskHierarchyNode(task?.id));
  }
  return {
    progress: clampTaskProgressValue(task?.progress ?? 0),
    source: "task",
    childCount: 0,
  };
}

function getTaskDisplayProgress(task, node = null) {
  return getTaskVisualProgressState(task, node).progress;
}

function formatTaskProgressLabel(value) {
  return `${clampTaskProgressValue(value)}%`;
}

function normalizeTaskMessage(value) {
  if (typeof value !== "string") return null;
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized || null;
}

function findLatestTaskProgressEvent(events) {
  const list = Array.isArray(events) ? events : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const event = list[index];
    if (event?.type === "task.progress") {
      return event;
    }
  }
  return null;
}

function describeTaskProgressState(task, node = null) {
  const progressState = getTaskVisualProgressState(task, node);
  const progress = progressState.progress;
  const progressLabel = `${progress}%`;
  const readiness = getTaskReadinessState(task);
  if (progressState.source === "children" && progressState.childCount > 0) {
    return `agregado de ${progressState.childCount} ${progressState.childCount === 1 ? "subtask" : "subtasks"} em ${progressLabel}.`;
  }

  if (getTaskKanbanSurfaceStatus(task) === "waiting") {
    return (
      describeTaskDependencyWaiting(task) ||
      "waiting on dependencies before the first work report."
    );
  }

  if (task?.status === "open" && readiness.totalCount > 0) {
    return readiness.hasLaunchPlan
      ? "dependencies satisfied; launch plan is armed."
      : "dependencies satisfied; ready to start.";
  }

  switch (task?.status) {
    case "open":
      return progress > 0
        ? `progresso inicial marcado em ${progressLabel}.`
        : "sem progresso reportado ainda.";
    case "dispatched":
      return progress > 0
        ? `na fila com ${progressLabel} ja sincronizados.`
        : "na fila, aguardando o primeiro report.";
    case "in_progress":
      return progress > 0
        ? `progresso sincronizado em ${progressLabel}.`
        : "trabalho iniciado, aguardando o primeiro report.";
    case "blocked":
      return progress > 0
        ? `task bloqueada em ${progressLabel}.`
        : "task bloqueada antes do primeiro report.";
    case "done":
      return `task concluida com ${progressLabel}.`;
    case "failed":
      return progress > 0
        ? `task falhou em ${progressLabel}.`
        : "task falhou antes do progresso andar.";
    default:
      return `progresso atual ${progressLabel}.`;
  }
}

function describeTaskProgressText(task, events, options = {}) {
  const progressState = getTaskVisualProgressState(task, options.node || null);
  const latestProgressEvent = findLatestTaskProgressEvent(events);
  const message = normalizeTaskMessage(latestProgressEvent?.message);
  if (message) {
    return { text: message, fallback: false };
  }

  if (progressState.source === "children" && progressState.childCount > 0) {
    return {
      text: `agregado de ${progressState.childCount} ${progressState.childCount === 1 ? "subtask" : "subtasks"} em ${formatTaskProgressLabel(progressState.progress)}.`,
      fallback: true,
    };
  }

  if (getTaskKanbanSurfaceStatus(task) === "waiting") {
    return {
      text:
        describeTaskDependencyWaiting(task) ||
        "waiting on dependencies before work can start.",
      fallback: true,
    };
  }

  if (latestProgressEvent) {
    const progressLabel =
      typeof latestProgressEvent.progress === "number"
        ? formatTaskProgressLabel(latestProgressEvent.progress)
        : formatTaskProgressLabel(progressState.progress);
    return {
      text: `progresso atualizado para ${progressLabel} sem nota textual.`,
      fallback: true,
    };
  }

  return {
    text: describeTaskProgressState(task, options.node || null),
    fallback: true,
  };
}

function describeTaskEventBody(event) {
  const message = normalizeTaskMessage(event?.message);
  if (message) {
    return { text: message, fallback: false };
  }

  const progressLabel =
    typeof event?.progress === "number"
      ? formatTaskProgressLabel(event.progress)
      : null;
  switch (event?.type) {
    case "task.created":
      return {
        text: progressLabel
          ? `task criada com progresso inicial em ${progressLabel}.`
          : "task criada no runtime.",
        fallback: true,
      };
    case "task.dispatched":
      return {
        text: "task despachada para o worker responsavel.",
        fallback: true,
      };
    case "task.progress":
      return {
        text: progressLabel
          ? `progresso atualizado para ${progressLabel} sem nota textual.`
          : "progresso atualizado no runtime sem nota textual.",
        fallback: true,
      };
    case "task.checkpoint.missed":
      return {
        text: progressLabel
          ? `checkpoint vencido com progresso em ${progressLabel}.`
          : "checkpoint vencido para esta task.",
        fallback: true,
      };
    case "task.blocked":
      return {
        text: progressLabel
          ? `task marcada como bloqueada em ${progressLabel}.`
          : "task marcada como bloqueada no runtime.",
        fallback: true,
      };
    case "task.done":
      return {
        text: progressLabel
          ? `task marcada como concluida em ${progressLabel}.`
          : "task marcada como concluida no runtime.",
        fallback: true,
      };
    case "task.failed":
      return {
        text: progressLabel
          ? `task marcada como falha em ${progressLabel}.`
          : "task marcada como falha no runtime.",
        fallback: true,
      };
    case "task.child.blocked":
      return {
        text: "child task marcada como bloqueada.",
        fallback: true,
      };
    case "task.child.done":
      return {
        text: "child task marcada como concluida.",
        fallback: true,
      };
    case "task.child.failed":
      return {
        text: "child task marcada como falha.",
        fallback: true,
      };
    default:
      return {
        text: "evento registrado no runtime.",
        fallback: true,
      };
  }
}

function taskPriorityClass(priority) {
  switch (priority) {
    case "urgent":
      return "urgent";
    case "high":
      return "high";
    case "low":
      return "low";
    default:
      return "normal";
  }
}

function buildTasksWorkspaceSubtitle(snapshot) {
  const stats = snapshot?.stats || null;
  if (!stats) return "kanban do runtime";
  return `open ${stats.open ?? 0} · queued ${stats.dispatched ?? 0} · working ${stats.inProgress ?? 0} · blocked ${stats.blocked ?? 0} · done ${stats.done ?? 0} · failed ${stats.failed ?? 0}`;
}

function collectTaskDescendantStats(node) {
  const counts = {
    total: 0,
    open: 0,
    dispatched: 0,
    inProgress: 0,
    blocked: 0,
    done: 0,
    failed: 0,
  };

  const visit = (currentNode) => {
    const childNodes = Array.isArray(currentNode?.children)
      ? currentNode.children
      : [];
    childNodes.forEach((childNode) => {
      const status = childNode?.task?.status || null;
      counts.total += 1;
      switch (status) {
        case "open":
          counts.open += 1;
          break;
        case "dispatched":
          counts.dispatched += 1;
          break;
        case "in_progress":
          counts.inProgress += 1;
          break;
        case "blocked":
          counts.blocked += 1;
          break;
        case "done":
          counts.done += 1;
          break;
        case "failed":
          counts.failed += 1;
          break;
        default:
          break;
      }
      visit(childNode);
    });
  };

  visit(node);
  return counts;
}

function describeTaskTreeState(node) {
  const stats = collectTaskDescendantStats(node);
  if (!stats.total) return null;

  const riskCount = stats.blocked + stats.failed;
  const liveCount =
    stats.open + stats.dispatched + stats.inProgress + stats.blocked;
  const parts = [`${stats.total} subtask${stats.total === 1 ? "" : "s"}`];

  if (riskCount > 0) {
    parts.push(`${riskCount} com risco`);
  } else if (stats.done === stats.total) {
    parts.push("todas encerradas");
  } else if (liveCount > 0) {
    parts.push(`${liveCount} ativas`);
  }

  return parts.join(" · ");
}

function parseLocalDateKey(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;

  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  const day = Number(match[3]);
  if (
    !Number.isFinite(year) ||
    !Number.isFinite(monthIndex) ||
    !Number.isFinite(day)
  ) {
    return null;
  }

  return new Date(year, monthIndex, day);
}

function formatTaskActivityDate(value, options) {
  const date = parseLocalDateKey(value);
  if (!date) return value || "-";
  return date.toLocaleDateString(undefined, options);
}

function formatTaskActivityShortDate(value) {
  return formatTaskActivityDate(value, { day: "numeric", month: "short" });
}

function formatTaskActivityLongDate(value) {
  return formatTaskActivityDate(value, {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function formatTaskActivityPeriodLabel(activity) {
  if (!activity?.startDate || !activity?.endDate) {
    return "ultimo recorte do runtime";
  }

  return `${formatTaskActivityShortDate(activity.startDate)} - ${formatTaskActivityShortDate(activity.endDate)}`;
}

function formatTaskActivityStreak(value) {
  const days = Math.max(0, Number(value) || 0);
  return `${days} ${days === 1 ? "dia" : "dias"}`;
}

function resolveTaskActivityIntensity(doneCount, maxDoneCount) {
  const count = Number(doneCount) || 0;
  const max = Number(maxDoneCount) || 0;
  if (count <= 0 || max <= 0) return 0;
  return Math.max(1, Math.min(4, Math.ceil((count / max) * 4)));
}

function formatTaskActivityTooltip(bucket) {
  const doneCount = Math.max(0, Number(bucket?.doneCount) || 0);
  const failedCount = Math.max(0, Number(bucket?.failedCount) || 0);
  const parts = [
    formatTaskActivityLongDate(bucket?.date || ""),
    `${doneCount} ${doneCount === 1 ? "task concluida" : "tasks concluidas"}`,
  ];

  if (failedCount > 0) {
    parts.push(
      `${failedCount} ${failedCount === 1 ? "falha terminal" : "falhas terminais"}`,
    );
  }

  return parts.join(" · ");
}

function renderTasksDailyActivityCard(activity) {
  const buckets = Array.isArray(activity?.buckets) ? activity.buckets : [];
  const totalDoneCount = Math.max(0, Number(activity?.totalDoneCount) || 0);
  const maxDoneCount = Math.max(0, Number(activity?.maxDoneCount) || 0);
  const bestDay = activity?.bestDay || null;
  const legendLevels = [0, 1, 2, 3, 4];
  const timeZoneLabel = activity?.timeZone ? ` · ${activity.timeZone}` : "";
  const daysLabel = Math.max(0, Number(activity?.days) || buckets.length || 84);

  return `
    <section class="ravi-wa-card ravi-wa-tasks-activity">
      <div class="ravi-wa-tasks-activity__head">
        <div class="ravi-wa-tasks-activity__copy">
          <span class="ravi-wa-tasks-activity__eyebrow">daily activity</span>
          <div>
            <h3>Done heatmap</h3>
            <p>${escapeHtml(`ultimos ${daysLabel} dias por completedAt local${timeZoneLabel}.`)}</p>
          </div>
        </div>
        <div class="ravi-wa-tasks-activity__summary">
          <article class="ravi-wa-tasks-activity__stat">
            <span>total no periodo</span>
            <strong>${escapeHtml(String(totalDoneCount))}</strong>
            <small>${escapeHtml(formatTaskActivityPeriodLabel(activity))}</small>
          </article>
          <article class="ravi-wa-tasks-activity__stat">
            <span>melhor dia</span>
            <strong>${escapeHtml(bestDay ? String(bestDay.doneCount) : "-")}</strong>
            <small>${escapeHtml(bestDay ? formatTaskActivityShortDate(bestDay.date) : "sem concluidas")}</small>
          </article>
          <article class="ravi-wa-tasks-activity__stat">
            <span>streak atual</span>
            <strong>${escapeHtml(formatTaskActivityStreak(activity?.currentStreak))}</strong>
            <small>${escapeHtml(`${activity?.activeDays ?? 0} dias ativos`)}</small>
          </article>
        </div>
      </div>
      <div class="ravi-wa-tasks-activity__grid-wrap">
        <div class="ravi-wa-tasks-activity__grid" aria-label="${escapeAttribute(`Heatmap de tasks concluidas nos ultimos ${daysLabel} dias`)}}">
          ${buckets
            .map((bucket) => {
              const intensity = resolveTaskActivityIntensity(
                bucket?.doneCount,
                maxDoneCount,
              );
              return `
                <span
                  class="ravi-wa-tasks-activity__cell ravi-wa-tasks-activity__cell--lv${intensity}"
                  title="${escapeAttribute(formatTaskActivityTooltip(bucket))}"
                  data-date="${escapeAttribute(bucket?.date || "")}"
                  data-count="${escapeAttribute(String(bucket?.doneCount ?? 0))}"
                ></span>
              `;
            })
            .join("")}
        </div>
      </div>
      <div class="ravi-wa-tasks-activity__legend">
        ${
          totalDoneCount > 0
            ? `
          <span>menos</span>
          <div class="ravi-wa-tasks-activity__legend-scale">
            ${legendLevels
              .map(
                (level) => `
              <span class="ravi-wa-tasks-activity__cell ravi-wa-tasks-activity__cell--lv${level}" aria-hidden="true"></span>
            `,
              )
              .join("")}
          </div>
          <span>mais</span>
        `
            : `
          <div class="ravi-wa-tasks-activity__empty">
            <strong>Sem concluicoes recentes</strong>
            <p>O runtime ainda nao registrou tasks concluídas nesse recorte.</p>
          </div>
        `
        }
      </div>
    </section>
  `;
}

function buildTaskKanbanColumnStats(items) {
  const counts = Object.fromEntries(
    TASK_KANBAN_COLUMNS.map((column) => [column.id, 0]),
  );

  normalizeTaskListItems(items).forEach((task) => {
    const surfaceStatus = getTaskKanbanSurfaceStatus(task);
    if (!Object.hasOwn(counts, surfaceStatus)) {
      counts[surfaceStatus] = 0;
    }
    counts[surfaceStatus] += 1;
  });

  return counts;
}

function getTaskColumnStatValue(column, stats) {
  if (!column) return 0;
  return Number(stats?.[column.id]) || 0;
}

function renderTaskOverviewStat({ label, value, note, tone = null }) {
  return `
    <article class="ravi-wa-tasks-toolbar__stat${tone ? ` ravi-wa-tasks-toolbar__stat--${tone}` : ""}">
      <span class="ravi-wa-tasks-toolbar__stat-label">${escapeHtml(label)}</span>
      <strong class="ravi-wa-tasks-toolbar__stat-value">${escapeHtml(String(value))}</strong>
      <small class="ravi-wa-tasks-toolbar__stat-note">${escapeHtml(note)}</small>
    </article>
  `;
}

function renderTaskStatusCounter(column, stats, filterState = getTaskFilterState()) {
  const count = getTaskColumnStatValue(column, stats);
  const statusClass = taskSurfaceClass(column?.id || null);
  const statusId = column?.id || "all";
  const active = filterState.status === statusId;
  return `
    <button
      type="button"
      class="ravi-wa-task-counter ravi-wa-task-counter--${statusClass}${active ? " ravi-wa-task-counter--active" : ""}"
      data-ravi-task-status-filter="${escapeAttribute(statusId)}"
      aria-pressed="${active ? "true" : "false"}"
      title="Filtrar por ${escapeAttribute(column?.label || "status")}"
    >
      <span class="ravi-wa-task-counter__label">${escapeHtml(column?.label || "status")}</span>
      <strong class="ravi-wa-task-counter__value">${escapeHtml(String(count))}</strong>
    </button>
  `;
}

function getTaskFilterState() {
  return {
    search: taskSearchFilter.trim(),
    searchNeedle: normalizeLookupToken(taskSearchFilter),
    status: taskStatusFilter || "all",
    agent: taskAgentFilter || "all",
    project: taskProjectFilter || "all",
    quickFilters: Array.from(activeTaskQuickFilters),
    actorAgentId: normalizeTaskAgentId(latestSnapshot?.session?.agentId),
    actorSessionName: normalizeTaskSessionName(getCurrentTaskActorSession()),
  };
}

function hasActiveTaskFilters(filterState = getTaskFilterState()) {
  return Boolean(
    filterState.searchNeedle ||
      filterState.status !== "all" ||
      filterState.agent !== "all" ||
      filterState.project !== "all" ||
      filterState.quickFilters.length,
  );
}

function getTaskFilterProjectKey(task) {
  const project = getTaskProjectSummary(task);
  return project?.slug || project?.id || "__unlinked__";
}

function getTaskFilterProjectLabel(task) {
  const project = getTaskProjectSummary(task);
  return project?.slug || project?.title || "no project";
}

function getTaskFilterAgentKey(task) {
  return normalizeTaskAgentId(task?.assigneeAgentId || task?.activeAssignment?.agentId) || "__unassigned__";
}

function getTaskFilterAgentLabel(task) {
  return task?.assigneeAgentId || task?.activeAssignment?.agentId || "unassigned";
}

function collectTaskFacetOptions(items, type) {
  const map = new Map();
  normalizeTaskListItems(items).forEach((task) => {
    const key =
      type === "agent" ? getTaskFilterAgentKey(task) : getTaskFilterProjectKey(task);
    const label =
      type === "agent" ? getTaskFilterAgentLabel(task) : getTaskFilterProjectLabel(task);
    const current = map.get(key) || { key, label, count: 0 };
    current.count += 1;
    map.set(key, current);
  });

  return Array.from(map.values()).sort((left, right) => {
    if (left.key === "__unlinked__" || left.key === "__unassigned__") return -1;
    if (right.key === "__unlinked__" || right.key === "__unassigned__") return 1;
    return left.label.localeCompare(right.label);
  });
}

function taskHasArtifacts(task) {
  const artifacts = task?.artifacts;
  return Boolean(
    artifacts?.primary ||
      (Array.isArray(artifacts?.items) && artifacts.items.length) ||
      (Array.isArray(task?.artifactLinks) && task.artifactLinks.length),
  );
}

function taskWasRecentlyUpdated(task, now = Date.now()) {
  const updatedAt = toPositiveTaskTimestamp(task?.updatedAt) || 0;
  return updatedAt > 0 && now - updatedAt <= 24 * 60 * 60 * 1000;
}

function buildTaskSearchCorpus(task) {
  const project = getTaskProjectSummary(task);
  const workflow = getTaskWorkflowSummary(task);
  return [
    task?.id,
    task?.title,
    task?.summary,
    task?.blockerReason,
    task?.instructions,
    task?.priority,
    task?.profileId,
    task?.assigneeAgentId,
    task?.assigneeSessionName,
    task?.workSessionName,
    project?.slug,
    project?.title,
    project?.status,
    workflow?.runTitle,
    workflow?.nodeKey,
    workflow?.nodeLabel,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function taskMatchesQuickFilter(task, filter, filterState, now = Date.now()) {
  const surfaceStatus = getTaskKanbanSurfaceStatus(task);
  switch (filter) {
    case "live":
      return surfaceStatus !== "done" && surfaceStatus !== "failed";
    case "mine": {
      const agent = getTaskFilterAgentKey(task);
      const session = normalizeTaskSessionName(getTaskPrimarySessionName(task));
      return Boolean(
        (filterState.actorAgentId && agent === filterState.actorAgentId) ||
          (filterState.actorSessionName && session === filterState.actorSessionName),
      );
    }
    case "blocked":
      return surfaceStatus === "blocked";
    case "unlinked":
      return getTaskFilterProjectKey(task) === "__unlinked__";
    case "artifacts":
      return taskHasArtifacts(task);
    case "recent":
      return taskWasRecentlyUpdated(task, now);
    default:
      return true;
  }
}

function filterTaskListItems(items, filterState = getTaskFilterState()) {
  const list = normalizeTaskListItems(items);
  const now = Date.now();
  return list.filter((task) => {
    if (
      filterState.status !== "all" &&
      getTaskKanbanSurfaceStatus(task) !== filterState.status
    ) {
      return false;
    }
    if (filterState.agent !== "all" && getTaskFilterAgentKey(task) !== filterState.agent) {
      return false;
    }
    if (
      filterState.project !== "all" &&
      getTaskFilterProjectKey(task) !== filterState.project
    ) {
      return false;
    }
    if (
      filterState.searchNeedle &&
      !buildTaskSearchCorpus(task).includes(filterState.searchNeedle)
    ) {
      return false;
    }
    return filterState.quickFilters.every((filter) =>
      taskMatchesQuickFilter(task, filter, filterState, now),
    );
  });
}

function getTaskQuickFilterCount(items, filter, filterState = getTaskFilterState()) {
  const now = Date.now();
  return normalizeTaskListItems(items).filter((task) =>
    taskMatchesQuickFilter(task, filter, filterState, now),
  ).length;
}

function renderTaskFilterSelect({ id, label, value, options }) {
  return `
    <label class="ravi-wa-task-filter-field" for="${escapeAttribute(id)}">
      <span>${escapeHtml(label)}</span>
      <select id="${escapeAttribute(id)}" class="ravi-wa-task-filter-select">
        ${options
          .map(
            (option) => `
              <option value="${escapeAttribute(option.value)}"${option.value === value ? " selected" : ""}>${escapeHtml(option.label)}</option>
            `,
          )
          .join("")}
      </select>
    </label>
  `;
}

function renderTaskFilterControls(allItems, filteredItems, filterState) {
  const agentOptions = collectTaskFacetOptions(allItems, "agent");
  const projectOptions = collectTaskFacetOptions(allItems, "project");
  void filteredItems;
  return `
    <label class="ravi-wa-task-filter-search" for="ravi-wa-task-search">
      <span>search</span>
      <input
        id="ravi-wa-task-search"
        type="search"
        autocomplete="off"
        spellcheck="false"
        placeholder="id, title, agent, session, project"
      />
    </label>
    ${renderTaskFilterSelect({
      id: "ravi-wa-task-status-filter",
      label: "status",
      value: filterState.status,
      options: [
        { value: "all", label: "all status" },
        ...TASK_KANBAN_COLUMNS.map((column) => ({
          value: column.id,
          label: `${column.label} ${getTaskColumnStatValue(column, buildTaskKanbanColumnStats(allItems))}`,
        })),
      ],
    })}
    ${renderTaskFilterSelect({
      id: "ravi-wa-task-agent-filter",
      label: "agent",
      value: filterState.agent,
      options: [
        { value: "all", label: "all agents" },
        ...agentOptions.map((option) => ({
          value: option.key,
          label: `${option.label} ${option.count}`,
        })),
      ],
    })}
    ${renderTaskFilterSelect({
      id: "ravi-wa-task-project-filter",
      label: "project",
      value: filterState.project,
      options: [
        { value: "all", label: "all projects" },
        ...projectOptions.map((option) => ({
          value: option.key,
          label: `${shorten(option.label, 24)} ${option.count}`,
        })),
      ],
    })}
    <button
      type="button"
      class="ravi-wa-task-filter-clear"
      data-ravi-task-clear-filters="true"
      ${hasActiveTaskFilters(filterState) ? "" : "disabled"}
    >
      clear
    </button>
    <span class="ravi-wa-task-filter-result" data-ravi-task-filter-result="true"></span>
  `;
}

function syncTaskFilterControls(container, filterState, visibleCount = 0, totalCount = 0) {
  if (!(container instanceof HTMLElement)) return;
  const searchInput = container.querySelector("#ravi-wa-task-search");
  if (searchInput instanceof HTMLInputElement && searchInput.value !== filterState.search) {
    searchInput.value = filterState.search;
  }
  const statusSelect = container.querySelector("#ravi-wa-task-status-filter");
  if (statusSelect instanceof HTMLSelectElement && statusSelect.value !== filterState.status) {
    statusSelect.value = filterState.status;
  }
  const agentSelect = container.querySelector("#ravi-wa-task-agent-filter");
  if (agentSelect instanceof HTMLSelectElement && agentSelect.value !== filterState.agent) {
    agentSelect.value = filterState.agent;
  }
  const projectSelect = container.querySelector("#ravi-wa-task-project-filter");
  if (projectSelect instanceof HTMLSelectElement && projectSelect.value !== filterState.project) {
    projectSelect.value = filterState.project;
  }
  const result = container.querySelector("[data-ravi-task-filter-result='true']");
  if (result instanceof HTMLElement) {
    result.textContent = `${visibleCount}/${totalCount}`;
  }
}

function renderTaskQuickFilters(allItems, filterState) {
  const quickFilters = [
    { id: "live", label: "live" },
    { id: "mine", label: "mine" },
    { id: "blocked", label: "blocked" },
    { id: "unlinked", label: "no project" },
    { id: "artifacts", label: "artifacts" },
    { id: "recent", label: "24h" },
  ];
  return `
    <span class="ravi-wa-task-filter-strip__label">quick</span>
    ${quickFilters
      .map((filter) => {
        const active = activeTaskQuickFilters.has(filter.id);
        const count = getTaskQuickFilterCount(allItems, filter.id, filterState);
        return `
          <button
            type="button"
            class="ravi-wa-task-quick-filter${active ? " ravi-wa-task-quick-filter--active" : ""}"
            data-ravi-task-quick-filter="${escapeAttribute(filter.id)}"
            aria-pressed="${active ? "true" : "false"}"
          >
            <span>${escapeHtml(filter.label)}</span>
            <strong>${escapeHtml(String(count))}</strong>
          </button>
        `;
      })
      .join("")}
  `;
}

function renderTaskFilterStatusLine(allItems, filteredItems, columnStats, filterState) {
  const filterCopy = hasActiveTaskFilters(filterState)
    ? `${filteredItems.length} matching`
    : "all visible";
  return `
    <div class="ravi-wa-task-filter-strip">
      <span class="ravi-wa-task-filter-strip__label">${escapeHtml(filterCopy)}</span>
      ${TASK_KANBAN_COLUMNS.map((column) =>
        renderTaskStatusCounter(column, columnStats, filterState),
      ).join("")}
      <span class="ravi-wa-task-filter-strip__divider" aria-hidden="true"></span>
      ${renderTaskQuickFilters(allItems, filterState)}
    </div>
  `;
}

function summarizeTaskCardCopy(task) {
  const value =
    task?.summary || task?.blockerReason || task?.instructions || "";
  return shorten(String(value).replace(/\s+/g, " ").trim(), 96);
}

function buildTaskAssigneeLabel(task, activeAssignment = null) {
  const assignment = activeAssignment || task?.activeAssignment || null;
  const agentId = assignment?.agentId || task?.assigneeAgentId || null;
  const sessionName =
    assignment?.sessionName || task?.assigneeSessionName || null;
  return agentId || sessionName || null;
}

function describeTaskStatus(status, signal = null, assigneeLabel = null) {
  switch (status) {
    case "ready":
      return "ready in runtime";
    case "waiting":
      return signal || "waiting on upstreams before launch";
    case "open":
      return "ready in runtime, awaiting dispatch";
    case "dispatched":
      return assigneeLabel
        ? `queued for ${assigneeLabel}`
        : "dispatch recorded, waiting for work to start";
    case "in_progress":
      return assigneeLabel
        ? `running with ${assigneeLabel}`
        : "work started in runtime";
    case "blocked":
      return signal || "blocked until a new report or unblock";
    case "done":
      return signal || "completed in runtime";
    case "failed":
      return signal || "ended with failure in runtime";
    default:
      return "status unavailable";
  }
}

function describeTaskRuntimeStatus(task, activeAssignment = null) {
  const readiness = getTaskReadinessState(task);
  if (getTaskKanbanSurfaceStatus(task) === "waiting") {
    return readiness.label || describeTaskDependencyWaiting(task) || "waiting on dependencies";
  }

  if (task?.status === "open" && readiness.totalCount > 0) {
    if (readiness.hasLaunchPlan) {
      return readiness.label || "ready in runtime; launch plan armed";
    }
    return readiness.label || "ready in runtime; dependencies satisfied";
  }

  return describeTaskStatus(
    task?.status,
    task?.blockerReason || task?.summary || null,
    buildTaskAssigneeLabel(task, activeAssignment),
  );
}

function describeTaskDocumentStatus(frontmatter) {
  if (!frontmatter) {
    return "TASK.md is not available in the overlay snapshot";
  }

  if (frontmatter.status) {
    return describeTaskStatus(
      frontmatter.status,
      frontmatter.blockerReason || frontmatter.summary || null,
      null,
    );
  }

  return (
    frontmatter.blockerReason ||
    frontmatter.summary ||
    "TASK.md found without status fields in frontmatter"
  );
}

function renderTaskStatusPanel({ eyebrow, status, title, detail, meta }) {
  const hasStatus = typeof status === "string" && status;
  const statusClass = hasStatus ? taskStatusClass(status) : "idle";
  const statusLabel = hasStatus ? taskStatusLabel(status) : "n/a";

  return `
    <article class="ravi-wa-task-status-panel ravi-wa-task-status-panel--${statusClass}">
      <div class="ravi-wa-task-status-panel__head">
        <span class="ravi-wa-task-status-panel__eyebrow">${escapeHtml(eyebrow)}</span>
        <span class="ravi-wa-nav-row__state ravi-wa-nav-row__state--${statusClass}">${escapeHtml(statusLabel)}</span>
      </div>
      <strong class="ravi-wa-task-status-panel__title">${escapeHtml(title)}</strong>
      ${detail ? `<p class="ravi-wa-task-status-panel__detail">${escapeHtml(detail)}</p>` : ""}
      ${meta ? `<span class="ravi-wa-task-status-panel__meta">${escapeHtml(meta)}</span>` : ""}
    </article>
  `;
}

function renderTaskStatusSyncBanner(task, frontmatter, progress) {
  if (!frontmatter) {
    return `
      <div class="ravi-wa-task-status-sync ravi-wa-task-status-sync--idle">
        <strong>status sync</strong>
        <p>runtime visible no overlay, mas o frontmatter do TASK.md ainda nao apareceu nesse snapshot.</p>
      </div>
    `;
  }

  const hasComparableFrontmatter =
    Boolean(frontmatter.status) || typeof frontmatter.progress === "number";
  if (!hasComparableFrontmatter) {
    return `
      <div class="ravi-wa-task-status-sync ravi-wa-task-status-sync--idle">
        <strong>status sync</strong>
        <p>TASK.md presente, mas sem campos de status ou progresso no frontmatter para comparar com o runtime.</p>
      </div>
    `;
  }

  const issues = [];
  if (frontmatter.status && frontmatter.status !== task.status) {
    issues.push(
      `runtime ${taskStatusLabel(task.status)} (${task.status}) vs TASK.md ${taskStatusLabel(frontmatter.status)} (${frontmatter.status})`,
    );
  }
  if (
    typeof frontmatter.progress === "number" &&
    frontmatter.progress !== progress
  ) {
    issues.push(`runtime ${progress}% vs TASK.md ${frontmatter.progress}%`);
  }

  if (!issues.length) {
    return `
      <div class="ravi-wa-task-status-sync ravi-wa-task-status-sync--done">
        <strong>status sync</strong>
        <p>runtime e frontmatter do TASK.md estao alinhados no snapshot atual.</p>
      </div>
    `;
  }

  return `
    <div class="ravi-wa-task-status-sync ravi-wa-task-status-sync--blocked">
      <strong>status sync</strong>
      <p>${escapeHtml(issues.join(" · "))}</p>
    </div>
  `;
}

function isOverlayRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function pickFirstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const normalized = value.trim();
    if (normalized) return normalized;
  }
  return null;
}

function normalizeTaskSurfaceTimestamp(value) {
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) {
    return numeric;
  }

  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }

  return null;
}

function collectTaskGatingDetailContainers(selectedTask) {
  const task = selectedTask?.task || null;
  return [
    selectedTask?.dependencyState,
    task?.dependencyState,
    selectedTask?.gating,
    task?.gating,
    isOverlayRecord(selectedTask?.readiness) ? selectedTask.readiness : null,
    isOverlayRecord(task?.readiness) ? task.readiness : null,
  ].filter(isOverlayRecord);
}

function collectTaskGatingListContainers(selectedTask) {
  const task = selectedTask?.task || null;
  return [
    ...collectTaskGatingDetailContainers(selectedTask),
    isOverlayRecord(selectedTask) ? selectedTask : null,
    isOverlayRecord(task) ? task : null,
  ].filter(isOverlayRecord);
}

function readFirstTaskGatingValue(containers, fieldNames) {
  const names = Array.isArray(fieldNames) ? fieldNames : [fieldNames];
  for (const container of containers) {
    if (!isOverlayRecord(container)) continue;
    for (const name of names) {
      if (!name) continue;
      const value = container[name];
      if (value === undefined || value === null) continue;
      if (typeof value === "string" && !value.trim()) continue;
      return value;
    }
  }
  return null;
}

function readFirstTaskGatingArray(containers, fieldNames) {
  const names = Array.isArray(fieldNames) ? fieldNames : [fieldNames];
  for (const container of containers) {
    if (!isOverlayRecord(container)) continue;
    for (const name of names) {
      if (!name) continue;
      const value = container[name];
      if (Array.isArray(value)) return value;
    }
  }
  return [];
}

function readFirstTaskGatingNumber(containers, fieldNames) {
  const value = readFirstTaskGatingValue(containers, fieldNames);
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : null;
}

function normalizeTaskReadinessState(value) {
  const token = normalizeLookupToken(typeof value === "string" ? value : "");
  if (!token) return null;

  if (
    token.includes("waiting") ||
    token.includes("notready") ||
    token.includes("not_ready") ||
    token.includes("gated") ||
    token.includes("dependency")
  ) {
    return "waiting";
  }
  if (token.includes("ready") || token.includes("runnable")) {
    return "ready";
  }
  if (
    token.includes("launch") ||
    token.includes("release") ||
    token.includes("dispatch") ||
    token.includes("start") ||
    token.includes("running")
  ) {
    return "dispatched";
  }
  if (token.includes("progress")) {
    return "in_progress";
  }
  if (token.includes("done") || token.includes("complete")) {
    return "done";
  }
  if (token.includes("fail") || token.includes("error")) {
    return "failed";
  }
  if (token.includes("block")) {
    return "blocked";
  }
  if (token.includes("open")) {
    return "ready";
  }
  return null;
}

function normalizeTaskDependencyState(
  value,
  runtimeStatus = null,
  relationType = "dependency",
) {
  const token = normalizeLookupToken(typeof value === "string" ? value : "");
  if (token) {
    if (token.includes("fail") || token.includes("error")) return "failed";
    if (token.includes("block")) return "blocked";
    if (
      token.includes("satisf") ||
      token.includes("resolve") ||
      token.includes("done") ||
      token.includes("complete")
    ) {
      return relationType === "dependency" ? "satisfied" : "done";
    }
    if (token.includes("progress") || token.includes("running")) {
      return "in_progress";
    }
    if (token.includes("dispatch") || token.includes("launch")) {
      return "dispatched";
    }
    if (token.includes("ready") || token.includes("runnable")) {
      return relationType === "dependency" ? "satisfied" : "ready";
    }
    if (
      token.includes("wait") ||
      token.includes("pending") ||
      token.includes("queue") ||
      token.includes("open")
    ) {
      return relationType === "dependency" ? "pending" : "waiting";
    }
  }

  switch (runtimeStatus) {
    case "done":
      return relationType === "dependency" ? "satisfied" : "done";
    case "failed":
      return "failed";
    case "blocked":
      return "blocked";
    case "in_progress":
      return "in_progress";
    case "dispatched":
      return "dispatched";
    case "waiting":
      return relationType === "dependency" ? "pending" : "waiting";
    case "open":
    case "ready":
      return relationType === "dependency" ? "pending" : "ready";
    default:
      return relationType === "dependency" ? "pending" : "ready";
  }
}

function taskDependencyStateClass(state) {
  switch (state) {
    case "waiting":
    case "pending":
      return "waiting";
    case "ready":
      return "ready";
    case "dispatched":
      return "thinking";
    case "in_progress":
      return "streaming";
    case "satisfied":
    case "done":
      return "done";
    case "failed":
      return "failed";
    case "blocked":
      return "blocked";
    default:
      return "idle";
  }
}

function taskDependencyStateLabel(state) {
  switch (state) {
    case "pending":
      return "pending";
    case "satisfied":
      return "satisfied";
    case "ready":
      return "ready";
    case "dispatched":
      return "launched";
    case "in_progress":
      return "working";
    case "done":
      return "done";
    default:
      return state || "unknown";
  }
}

function getTaskDependencyTask(item) {
  if (!isOverlayRecord(item)) return null;
  const nested =
    item.task ||
    item.upstreamTask ||
    item.downstreamTask ||
    item.dependencyTask ||
    item.dependentTask ||
    null;
  return isOverlayRecord(nested) ? nested : null;
}

function getTaskDependencyId(item) {
  const nestedTask = getTaskDependencyTask(item);
  return (
    pickFirstNonEmptyString(
      item?.taskId,
      item?.dependencyTaskId,
      item?.dependentTaskId,
      item?.id,
      nestedTask?.id,
    ) || null
  );
}

function getTaskDependencyTitle(item, relationType = "dependency") {
  const nestedTask = getTaskDependencyTask(item);
  return (
    pickFirstNonEmptyString(
      item?.title,
      item?.label,
      item?.taskTitle,
      item?.dependencyTitle,
      item?.dependentTitle,
      nestedTask?.title,
      getTaskDependencyId(item),
    ) || (relationType === "dependency" ? "upstream" : "dependent")
  );
}

function resolveTaskDependencyEntry(item, relationType = "dependency") {
  if (!isOverlayRecord(item)) return null;

  const nestedTask = getTaskDependencyTask(item);
  const runtimeStatus =
    pickFirstNonEmptyString(
      item?.taskStatus,
      nestedTask?.status,
      !nestedTask ? item?.status : null,
    ) || null;
  const satisfiedAt =
    normalizeTaskSurfaceTimestamp(item?.satisfiedAt) ??
    normalizeTaskSurfaceTimestamp(item?.resolvedAt) ??
    normalizeTaskSurfaceTimestamp(item?.completedAt) ??
    normalizeTaskSurfaceTimestamp(nestedTask?.completedAt);
  const rawState = pickFirstNonEmptyString(
    item?.dependencyStatus,
    item?.relationStatus,
    item?.readiness,
    item?.state,
    item?.status,
  );
  const relationState = satisfiedAt
    ? relationType === "dependency"
      ? "satisfied"
      : "done"
    : normalizeTaskDependencyState(rawState, runtimeStatus, relationType);
  const updatedAt =
    normalizeTaskSurfaceTimestamp(item?.updatedAt) ??
    normalizeTaskSurfaceTimestamp(nestedTask?.updatedAt) ??
    normalizeTaskSurfaceTimestamp(item?.createdAt) ??
    normalizeTaskSurfaceTimestamp(nestedTask?.createdAt);
  const moment = satisfiedAt
    ? { label: relationType === "dependency" ? "satisfied" : "released", value: formatTimestamp(satisfiedAt) || "-" }
    : updatedAt
      ? {
          label:
            relationState === "pending" || relationState === "waiting"
              ? "updated"
              : "seen",
          value: formatTimestamp(updatedAt) || "-",
        }
      : null;
  const summary =
    pickFirstNonEmptyString(
      item?.reason,
      item?.detail,
      item?.message,
      item?.note,
      item?.summary,
      nestedTask?.summary,
      nestedTask?.blockerReason,
    ) || null;

  return {
    id: getTaskDependencyId(item),
    title: getTaskDependencyTitle(item, relationType),
    task: nestedTask,
    relationState,
    runtimeStatus,
    summary,
    moment,
    eventId:
      pickFirstNonEmptyString(item?.satisfiedByEventId, item?.eventId) || null,
  };
}

function buildTaskDependencyEmptyCopy(count, label, fallback) {
  if (!count) return fallback;
  return `runtime indica ${count} ${label}, mas a lista ainda não chegou nesse snapshot.`;
}

function renderTaskDependencyCard(item, relationType = "dependency") {
  const entry = resolveTaskDependencyEntry(item, relationType);
  if (!entry) return "";

  const relationClass = taskDependencyStateClass(entry.relationState);
  const runtimeClass = entry.runtimeStatus
    ? taskStatusClass(entry.runtimeStatus)
    : null;
  const meta = renderTaskInlineMeta(
    [
      entry.moment
        ? { label: entry.moment.label, value: entry.moment.value }
        : null,
      entry.task?.assigneeAgentId
        ? { label: "agent", value: entry.task.assigneeAgentId }
        : null,
      entry.task?.assigneeSessionName
        ? { label: "session", value: entry.task.assigneeSessionName }
        : null,
      typeof entry.task?.progress === "number"
        ? {
            label: "progress",
            value: `${clampTaskProgressValue(entry.task.progress)}%`,
          }
        : null,
      entry.eventId ? { label: "event", value: entry.eventId } : null,
    ],
    {
      compact: true,
      className: "ravi-wa-task-gate-card__meta",
    },
  );
  const body = `
    <span class="ravi-wa-task-gate-card__head">
      <span class="ravi-wa-task-card__id">${escapeHtml(
        entry.id ? formatTaskShortId(entry.id) : relationType === "dependency" ? "upstream" : "dependent",
      )}</span>
      <span class="ravi-wa-task-gate-card__badges">
        <span class="ravi-wa-nav-row__state ravi-wa-nav-row__state--${relationClass}">${escapeHtml(
          taskDependencyStateLabel(entry.relationState),
        )}</span>
        ${
          runtimeClass
            ? `<span class="ravi-wa-nav-row__state ravi-wa-nav-row__state--${runtimeClass}">${escapeHtml(
                taskStatusLabel(entry.runtimeStatus),
              )}</span>`
            : ""
        }
      </span>
    </span>
    <strong class="ravi-wa-task-gate-card__title">${escapeHtml(entry.title)}</strong>
    ${
      entry.summary
        ? `<p class="ravi-wa-task-gate-card__summary">${escapeHtml(
            shorten(entry.summary, 180),
          )}</p>`
        : ""
    }
    ${meta}
  `;

  if (entry.id) {
    return `
      <button
        type="button"
        class="ravi-wa-task-gate-card ravi-wa-task-gate-card--${relationClass}"
        data-ravi-focus-task="${escapeAttribute(entry.id)}"
        title="${escapeAttribute(entry.title)}"
      >
        ${body}
      </button>
    `;
  }

  return `
    <article class="ravi-wa-task-gate-card ravi-wa-task-gate-card--${relationClass}">
      ${body}
    </article>
  `;
}

function renderTaskDependencyGroup({
  title,
  note,
  items,
  relationType = "dependency",
  emptyMessage,
}) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  return `
    <div class="ravi-wa-task-gate-group">
      <div class="ravi-wa-section-head">
        <h3>${escapeHtml(title)}</h3>
        <span>${escapeHtml(note)}</span>
      </div>
      ${
        list.length
          ? `<div class="ravi-wa-task-gate-list">${list
              .map((item) => renderTaskDependencyCard(item, relationType))
              .join("")}</div>`
          : `<p class="ravi-wa-task-relations__empty">${escapeHtml(
              emptyMessage,
            )}</p>`
      }
    </div>
  `;
}

function resolveTaskLaunchPlanView(
  selectedTask,
  dispatchForm,
  activeAssignment,
  pendingCount,
) {
  const task = selectedTask?.task || null;
  const containers = collectTaskGatingListContainers(selectedTask);
  const planCandidate = readFirstTaskGatingValue(containers, [
    "launchPlan",
    "dispatchPlan",
    "launch",
  ]);
  const plan = isOverlayRecord(planCandidate) ? planCandidate : null;
  const rawAutoDispatch = readFirstTaskGatingValue(containers, [
    "autoDispatch",
    "autoDispatchEnabled",
    "dispatchWhenReady",
    "launchWhenReady",
  ]);
  const autoDispatch = plan
    ? Boolean(
        plan.autoDispatch ??
          plan.enabled ??
          plan.armed ??
          (typeof plan.mode === "string" &&
            normalizeLookupToken(plan.mode).includes("auto")),
      )
    : typeof rawAutoDispatch === "boolean"
      ? rawAutoDispatch
      : (() => {
          const token = normalizeLookupToken(String(rawAutoDispatch || ""));
          return (
            token.includes("true") ||
            token.includes("yes") ||
            token.includes("armed") ||
            token.includes("auto") ||
            token === "1"
          );
        })();
  const agentId =
    normalizeTaskAgentId(
      plan?.agentId ||
        plan?.assigneeAgentId ||
        plan?.targetAgentId ||
        readFirstTaskGatingValue(containers, ["launchAgentId", "targetAgentId"]),
    ) || "";
  const sessionName =
    normalizeTaskSessionName(
      plan?.sessionName ||
        plan?.assigneeSessionName ||
        plan?.defaultSessionName ||
        readFirstTaskGatingValue(containers, [
          "launchSessionName",
          "targetSessionName",
        ]),
    ) || "";
  const reportToSessionName =
    normalizeTaskSessionName(
      plan?.reportToSessionName ||
        plan?.defaultReportToSessionName ||
        readFirstTaskGatingValue(containers, ["launchReportToSessionName"]),
    ) || "";
  const explicitPlanState = normalizeTaskReadinessState(
    plan?.state || plan?.status || (typeof planCandidate === "string" ? planCandidate : null),
  );
  const sourceLabel =
    pickFirstNonEmptyString(plan?.source, plan?.origin, plan?.kind) || null;

  if (activeAssignment) {
    return {
      state: "dispatched",
      note: "already launched",
      title: "launch já aconteceu",
      detail: `assignment ativo em ${activeAssignment.sessionName || "sessão"} com ${activeAssignment.agentId || "agent"}.`,
      meta: [
        activeAssignment.agentId
          ? { label: "agent", value: activeAssignment.agentId }
          : null,
        activeAssignment.sessionName
          ? { label: "session", value: activeAssignment.sessionName }
          : null,
        activeAssignment.reportToSessionName
          ? { label: "report", value: activeAssignment.reportToSessionName }
          : null,
      ].filter(Boolean),
    };
  }

  if (autoDispatch) {
    return {
      state: explicitPlanState || (pendingCount > 0 ? "waiting" : "ready"),
      note: "auto-dispatch",
      title: "auto-dispatch armado",
      detail:
        pendingCount > 0
          ? "assim que a última upstream fechar, o runtime pode despachar sem passo manual."
          : "nenhuma upstream pendente; o runtime já tem o plano para disparar sozinho.",
      meta: [
        agentId ? { label: "agent", value: agentId } : null,
        sessionName ? { label: "session", value: sessionName } : null,
        reportToSessionName
          ? { label: "report", value: reportToSessionName }
          : null,
        sourceLabel ? { label: "source", value: sourceLabel } : null,
      ].filter(Boolean),
    };
  }

  if (dispatchForm?.dispatch?.allowed) {
    const draftSession =
      normalizeTaskSessionName(dispatchForm.sessionName) ||
      dispatchForm.defaultSessionName ||
      "";
    return {
      state: pendingCount > 0 ? "waiting" : "ready",
      note: "manual",
      title: "manual dispatch",
      detail:
        pendingCount > 0
          ? "quando a task ficar ready, ela volta aberta para dispatch manual."
          : "o start continua manual; o controle de dispatch fica logo abaixo.",
      meta: [
        dispatchForm.selectedAgentId
          ? { label: "agent", value: dispatchForm.selectedAgentId }
          : null,
        draftSession ? { label: "session", value: draftSession } : null,
        dispatchForm.reportToSessionName
          ? { label: "report", value: dispatchForm.reportToSessionName }
          : dispatchForm.defaultReportToSessionName
            ? {
                label: "report",
                value: dispatchForm.defaultReportToSessionName,
              }
            : null,
      ].filter(Boolean),
    };
  }

  return {
    state: pendingCount > 0 ? "waiting" : task?.status === "open" ? "ready" : "idle",
    note: "not surfaced",
    title: pendingCount > 0 ? "sem auto-dispatch armado" : "launch plan não surfaced",
    detail:
      pendingCount > 0
        ? "a task continua esperando upstreams e, por enquanto, sem plano automático explícito."
        : "o snapshot atual não trouxe metadados de launch plan para essa task.",
    meta: [],
  };
}

function resolveTaskReadinessView(selectedTask, options = {}) {
  const task = selectedTask?.task || null;
  const detailContainers = collectTaskGatingDetailContainers(selectedTask);
  const listContainers = collectTaskGatingListContainers(selectedTask);
  const dependencyItems = readFirstTaskGatingArray(listContainers, [
    "dependencies",
    "upstreams",
    "dependencyItems",
    "dependencyList",
  ]);
  const explicitPendingDependencies = readFirstTaskGatingArray(listContainers, [
    "pendingDependencies",
    "pendingUpstreams",
    "waitingDependencies",
  ]);
  const explicitSatisfiedDependencies = readFirstTaskGatingArray(
    listContainers,
    [
      "satisfiedDependencies",
      "resolvedDependencies",
      "closedDependencies",
      "satisfiedUpstreams",
    ],
  );
  const pendingDependencies = explicitPendingDependencies.length
    ? explicitPendingDependencies
    : dependencyItems.filter((item) => {
        const entry = resolveTaskDependencyEntry(item, "dependency");
        return entry && entry.relationState !== "satisfied";
      });
  const satisfiedDependencies = explicitSatisfiedDependencies.length
    ? explicitSatisfiedDependencies
    : dependencyItems.filter((item) => {
        const entry = resolveTaskDependencyEntry(item, "dependency");
        return entry && entry.relationState === "satisfied";
      });
  const dependents = readFirstTaskGatingArray(listContainers, [
    "dependents",
    "dependentTasks",
    "downstreams",
    "downstreamTasks",
  ]);
  const pendingCount =
    readFirstTaskGatingNumber(detailContainers, [
      "pendingDependencyCount",
      "pendingCount",
      "waitingDependencyCount",
      "remainingDependencies",
    ]) ?? pendingDependencies.length;
  const satisfiedCount =
    readFirstTaskGatingNumber(detailContainers, [
      "satisfiedDependencyCount",
      "resolvedDependencyCount",
      "doneDependencyCount",
    ]) ?? satisfiedDependencies.length;
  const totalDependencies =
    readFirstTaskGatingNumber(detailContainers, [
      "dependencyCount",
      "dependenciesCount",
      "totalDependencies",
    ]) ?? Math.max(dependencyItems.length, pendingCount + satisfiedCount);
  const dependentsCount =
    readFirstTaskGatingNumber(detailContainers, [
      "dependentsCount",
      "dependentCount",
      "downstreamCount",
    ]) ?? dependents.length;
  const rawReadinessState =
    normalizeTaskReadinessState(
      typeof selectedTask?.readiness === "string"
        ? selectedTask.readiness
        : typeof task?.readiness === "string"
          ? task.readiness
          : null,
    ) ||
    normalizeTaskReadinessState(
      readFirstTaskGatingValue(detailContainers, [
        "readinessState",
        "readinessStatus",
        "status",
        "state",
      ]),
    );
  const readinessReason =
    pickFirstNonEmptyString(
      readFirstTaskGatingValue(detailContainers, [
        "waitingReason",
        "readinessReason",
        "dependencyReason",
        "blockedBy",
        "message",
        "detail",
      ]),
    ) || null;
  const hasRuntimeData =
    Boolean(rawReadinessState) ||
    dependencyItems.length > 0 ||
    explicitPendingDependencies.length > 0 ||
    explicitSatisfiedDependencies.length > 0 ||
    dependents.length > 0 ||
    pendingCount > 0 ||
    satisfiedCount > 0 ||
    dependentsCount > 0 ||
    Boolean(
      readFirstTaskGatingValue(listContainers, [
        "launchPlan",
        "dispatchPlan",
        "launch",
        "autoDispatch",
        "autoDispatchEnabled",
        "dispatchWhenReady",
      ]),
    );
  const readinessState =
    rawReadinessState ||
    (pendingCount > 0
      ? "waiting"
      : task?.status === "dispatched" || task?.status === "in_progress"
        ? task.status
        : task?.status === "done" || task?.status === "failed" || task?.status === "blocked"
          ? task.status
          : "ready");
  const launchPlan = resolveTaskLaunchPlanView(
    selectedTask,
    options.dispatchForm || null,
    options.activeAssignment || null,
    pendingCount,
  );
  const headline =
    readinessState === "waiting"
      ? pendingCount > 0
        ? pendingCount === 1
          ? "waiting on 1 upstream"
          : `waiting on ${pendingCount} upstreams`
        : "waiting on upstreams"
      : readinessState === "ready"
        ? totalDependencies > 0
          ? "all upstreams satisfied"
          : "ready in runtime"
        : readinessState === "dispatched"
          ? "launch already released"
          : readinessState === "in_progress"
            ? "task already running"
            : readinessState === "done"
              ? "task already closed"
              : readinessState === "failed"
                ? "launch path ended in failure"
                : readinessState === "blocked"
                  ? "runtime blocked, independent of gating"
                  : "readiness not surfaced";
  const detail =
    readinessState === "waiting"
      ? readinessReason ||
        (satisfiedCount > 0
          ? `${satisfiedCount} upstreams já fecharam; falta liberar o start.`
          : "a task ainda não pode começar porque o gate de start continua fechado.")
      : readinessState === "ready"
        ? totalDependencies > 0
          ? launchPlan.note === "auto-dispatch"
            ? "gate liberado; o runtime já pode disparar com o plano armado."
            : "gate liberado; se o start continuar manual, o controle fica no bloco de dispatch."
          : hasRuntimeData
            ? "nenhuma dependency ativa segura o start nesse snapshot."
            : "o runtime atual ainda não enviou o detalhe de gating; a task aparece pronta pelo fluxo existente."
        : readinessState === "dispatched"
          ? "o gate de start já foi liberado e a task entrou na fila do runtime."
          : readinessState === "in_progress"
            ? "o trabalho já começou; dependency/readiness viram histórico dessa task."
            : readinessState === "done"
              ? "a task já terminou; upstreams e launch plan servem como contexto do que aconteceu."
              : readinessState === "failed"
                ? "a task já falhou; o bloqueio agora é operacional, não de dependency."
                : "o runtime marcou blocked; use readiness só para entender gating, não para confundir com o blocker operacional.";
  const note =
    readinessState === "waiting"
      ? `${pendingCount} pending · ${satisfiedCount} satisfied`
      : totalDependencies > 0
        ? `${satisfiedCount}/${totalDependencies} upstreams closed`
        : hasRuntimeData
          ? launchPlan.note
          : "runtime snapshot";

  return {
    state: readinessState,
    title: headline,
    detail,
    note,
    reason: readinessReason,
    pendingCount,
    satisfiedCount,
    totalDependencies,
    dependentsCount,
    pendingDependencies,
    satisfiedDependencies,
    dependents,
    hasRuntimeData,
    launchPlan,
  };
}

function renderTaskLaunchPlanCard(plan) {
  return `
    <article class="ravi-wa-task-launch-plan">
      <div class="ravi-wa-task-launch-plan__head">
        <div class="ravi-wa-task-launch-plan__copy">
          <span class="ravi-wa-task-artifact__eyebrow">launch plan</span>
          <strong>${escapeHtml(plan.title)}</strong>
        </div>
        <span class="ravi-wa-nav-row__state ravi-wa-nav-row__state--${taskDependencyStateClass(
          plan.state,
        )}">${escapeHtml(plan.note)}</span>
      </div>
      <p class="ravi-wa-task-launch-plan__detail">${escapeHtml(plan.detail)}</p>
      ${
        Array.isArray(plan.meta) && plan.meta.length
          ? renderTaskInlineMeta(plan.meta, {
              compact: true,
              className: "ravi-wa-task-launch-plan__meta",
            })
          : `<p class="ravi-wa-task-relations__empty">sem agent, sessão ou report surfaced nesse plano.</p>`
      }
    </article>
  `;
}

function renderTaskReadinessContent(view) {
  const pendingSummary =
    view.pendingCount > 0
      ? `${view.pendingCount} pending`
      : "none pending";
  const satisfiedSummary =
    view.satisfiedCount > 0
      ? `${view.satisfiedCount} satisfied`
      : "none satisfied";
  const dependentsSummary =
    view.dependentsCount > 0
      ? `${view.dependentsCount} downstream`
      : "none downstream";

  return `
    ${renderTaskInlineMeta(
      [
        { label: "pending", value: view.pendingCount || 0 },
        { label: "satisfied", value: view.satisfiedCount || 0 },
        view.totalDependencies
          ? { label: "total", value: view.totalDependencies }
          : null,
        { label: "dependents", value: view.dependentsCount || 0 },
        { label: "launch", value: view.launchPlan.note },
      ],
      { compact: true },
    )}
    <div class="ravi-wa-task-status-grid">
      ${renderTaskStatusPanel({
        eyebrow: "start gate",
        status: view.state,
        title: view.title,
        detail: view.detail,
        meta: view.reason || null,
      })}
      ${renderTaskStatusPanel({
        eyebrow: "upstreams",
        status: view.pendingCount > 0 ? "waiting" : view.totalDependencies > 0 ? "done" : "idle",
        title:
          view.pendingCount > 0
            ? `${view.pendingCount} upstreams ainda faltam`
            : view.totalDependencies > 0
              ? "nenhuma upstream pendente"
              : "sem gating surfaced",
        detail:
          view.totalDependencies > 0
            ? `${view.satisfiedCount} satisfizeram · ${view.pendingCount} ainda faltam`
            : view.hasRuntimeData
              ? "o snapshot não trouxe nenhuma dependency ativa nessa task."
              : "runtime atual ainda não publicou dependencies/readiness aqui.",
        meta: view.totalDependencies
          ? `${view.totalDependencies} total`
          : "waiting != blocked operacional",
      })}
      ${renderTaskStatusPanel({
        eyebrow: "launch plan",
        status: view.launchPlan.state,
        title: view.launchPlan.title,
        detail: view.launchPlan.detail,
        meta: view.launchPlan.note,
      })}
    </div>
    ${
      view.state === "waiting" || view.reason
        ? `
      <div class="ravi-wa-task-gate-banner ravi-wa-task-gate-banner--${taskDependencyStateClass(
        view.state,
      )}">
        <strong>start gate</strong>
        <p>${escapeHtml(
          view.reason ||
            "essa task continua em espera por dependencies; lineage e blocker operacional seguem sendo outra conversa.",
        )}</p>
      </div>
    `
        : ""
    }
    <div class="ravi-wa-task-workspace-grid">
      <div class="ravi-wa-task-workspace-panel ravi-wa-task-gate-panel">
        ${renderTaskDependencyGroup({
          title: "pending upstreams",
          note: pendingSummary,
          items: view.pendingDependencies,
          relationType: "dependency",
          emptyMessage: buildTaskDependencyEmptyCopy(
            view.pendingCount,
            "pending upstreams",
            "nenhuma upstream pendente agora.",
          ),
        })}
        ${renderTaskDependencyGroup({
          title: "already satisfied",
          note: satisfiedSummary,
          items: view.satisfiedDependencies,
          relationType: "dependency",
          emptyMessage: buildTaskDependencyEmptyCopy(
            view.satisfiedCount,
            "satisfied upstreams",
            "nenhuma upstream satisfeita ainda.",
          ),
        })}
      </div>
      <div class="ravi-wa-task-workspace-panel ravi-wa-task-gate-panel">
        <div class="ravi-wa-section-head">
          <h3>launch plan</h3>
          <span>${escapeHtml(view.launchPlan.note)}</span>
        </div>
        ${renderTaskLaunchPlanCard(view.launchPlan)}
      </div>
    </div>
    <div class="ravi-wa-task-workspace-panel ravi-wa-task-gate-panel">
      ${renderTaskDependencyGroup({
        title: "dependents",
        note: dependentsSummary,
        items: view.dependents,
        relationType: "dependent",
        emptyMessage: buildTaskDependencyEmptyCopy(
          view.dependentsCount,
          "dependents",
          "nenhuma downstream surfaced para essa task.",
        ),
      })}
    </div>
  `;
}

function getTaskPrimarySessionName(task, activeAssignment = null) {
  const assignment = activeAssignment || task?.activeAssignment || null;
  return (
    assignment?.sessionName ||
    task?.assigneeSessionName ||
    task?.workSessionName ||
    null
  );
}

function formatTaskActorLabel(actor, agentId, sessionName) {
  const actorValue = typeof actor === "string" ? actor.trim() : "";
  const agentValue = typeof agentId === "string" ? agentId.trim() : "";
  const sessionValue =
    typeof sessionName === "string" ? sessionName.trim() : "";
  const ordered =
    actorValue && actorValue === sessionValue
      ? [agentValue, actorValue, sessionValue]
      : [actorValue, agentValue, sessionValue];
  const values = [];
  for (const value of ordered) {
    if (!value || values.includes(value)) continue;
    values.push(value);
  }
  return values.join(" · ") || "-";
}

function formatTaskReportEventsLabel(events) {
  const list = Array.isArray(events)
    ? events
        .map((event) =>
          typeof event === "string" ? event.trim().toLowerCase() : "",
        )
        .filter(Boolean)
    : [];
  return list.length ? list.join(", ") : "done";
}

function renderTaskInlineMeta(items, options = {}) {
  const list = Array.isArray(items)
    ? items.filter(
        (item) =>
          item &&
          item.value !== null &&
          item.value !== undefined &&
          String(item.value).trim(),
      )
    : [];
  if (!list.length) return "";

  const classNames = ["ravi-wa-task-inline-meta"];
  if (options.compact) classNames.push("ravi-wa-task-inline-meta--compact");
  if (options.className) classNames.push(options.className);

  return `
    <div class="${classNames.join(" ")}">
      ${list
        .map(
          (item) => `
            <span class="ravi-wa-task-inline-meta__item${item.monospace ? " ravi-wa-task-inline-meta__item--mono" : ""}">
              <strong class="ravi-wa-task-inline-meta__label">${escapeHtml(item.label)}</strong>
              <span class="ravi-wa-task-inline-meta__value">${escapeHtml(String(item.value))}</span>
            </span>
          `,
        )
        .join("")}
    </div>
  `;
}

function renderTaskFactGrid(items) {
  const rows = Array.isArray(items)
    ? items.filter(
        (item) =>
          item &&
          item.value !== null &&
          item.value !== undefined &&
          String(item.value).trim(),
      )
    : [];

  if (!rows.length) {
    return `<p class="ravi-wa-empty">sem dados extras nesse bloco.</p>`;
  }

  return `
    <dl class="ravi-wa-task-facts">
      ${rows
        .map(
          (item) => `
            <div class="ravi-wa-task-facts__item">
              <dt>${escapeHtml(item.label)}</dt>
              <dd class="ravi-wa-task-facts__value${item.monospace ? " ravi-wa-task-facts__value--mono" : ""}">${escapeHtml(
                String(item.value),
              )}</dd>
            </div>
          `,
        )
        .join("")}
      </dl>
  `;
}

function renderTaskWorkspaceSection({
  taskId,
  sectionId = null,
  title,
  note = null,
  content,
  className = "",
}) {
  const expanded = sectionId ? isTaskWorkspaceSectionOpen(taskId, sectionId) : true;
  const classes = ["ravi-wa-card", "ravi-wa-task-detail-section"];
  if (className) classes.push(className);

  return `
    <section class="${classes.join(" ")}">
      <div class="ravi-wa-section-head">
        <h3>${escapeHtml(title)}</h3>
        <div class="ravi-wa-task-section-head__aside">
          ${note ? `<span>${escapeHtml(note)}</span>` : ""}
          ${
            sectionId
              ? `
            <button
              type="button"
              class="ravi-wa-task-section-toggle"
              data-ravi-task-id="${escapeAttribute(taskId || "")}"
              data-ravi-task-section-toggle="${escapeAttribute(sectionId)}"
              aria-expanded="${expanded ? "true" : "false"}"
            >
              ${escapeHtml(expanded ? "ocultar" : "mostrar")}
            </button>
          `
              : ""
          }
        </div>
      </div>
      ${expanded ? content : ""}
    </section>
  `;
}

function renderTaskLineageTrail(lineage, currentTaskId) {
  const items = Array.isArray(lineage) ? lineage.filter(Boolean) : [];
  if (!items.length) {
    return `<p class="ravi-wa-empty">sem lineage clicavel nesse snapshot.</p>`;
  }

  return `
    <div class="ravi-wa-task-lineage">
      ${items
        .map(
          (item, index) => `
            ${index ? `<span class="ravi-wa-task-lineage__divider" aria-hidden="true">/</span>` : ""}
            <button
              type="button"
              class="ravi-wa-task-lineage__step${item.id === currentTaskId ? " ravi-wa-task-lineage__step--current" : ""}"
              data-ravi-focus-task="${escapeAttribute(item.id)}"
            >
              <span>${escapeHtml(formatTaskShortId(item.id))}</span>
              <strong>${escapeHtml(shorten(item.title || item.id, 42))}</strong>
            </button>
          `,
        )
        .join("")}
    </div>
  `;
}

function renderTaskArtifactCard(artifact, options = {}) {
  if (!artifact) {
    return `<p class="ravi-wa-empty">sem artifact surfaced nessa task.</p>`;
  }

  const displayPath = formatTaskArtifactDisplayPath(artifact);
  const copyValue = formatTaskArtifactCopyValue(artifact);
  const availability = formatTaskArtifactAvailabilityLabel(artifact);
  const emphasis = options.emphasis === true;
  const title = artifact.label || artifact.kind || "artifact";
  return `
    <article class="ravi-wa-task-artifact${emphasis ? " ravi-wa-task-artifact--primary" : ""}">
      <div class="ravi-wa-task-artifact__head">
        <div class="ravi-wa-task-artifact__copy">
          <span class="ravi-wa-task-artifact__eyebrow">${escapeHtml(
            emphasis ? "primary artifact" : artifact.role || "artifact",
          )}</span>
          <strong>${escapeHtml(title)}</strong>
        </div>
        <span class="ravi-wa-meta-chip">${escapeHtml(availability)}</span>
      </div>
      ${
        displayPath
          ? `<div class="ravi-wa-task-artifact__path">${escapeHtml(displayPath)}</div>`
          : `<p class="ravi-wa-empty">sem path surfaced para esse artifact.</p>`
      }
      ${renderTaskInlineMeta(
        [
          { label: "kind", value: artifact.kind || "-" },
          artifact.exists === false
            ? { label: "exists", value: "no" }
            : artifact.exists === true
              ? { label: "exists", value: "yes" }
              : { label: "exists", value: "unknown" },
        ],
        { compact: true },
      )}
      ${
        copyValue
          ? `
        <div class="ravi-wa-task-artifact__actions">
          <button
            type="button"
            data-ravi-task-copy-value="${escapeAttribute(copyValue)}"
            data-ravi-task-copy-label="${escapeAttribute(title)}"
          >
            copiar path
          </button>
        </div>
      `
          : ""
      }
    </article>
  `;
}

function renderTaskRelationCard(task) {
  if (!task) {
    return `<p class="ravi-wa-empty">nenhuma task relacionada nesse bloco.</p>`;
  }

  const statusClass = taskStatusClass(task.status);
  const summary = summarizeTaskCardCopy(task);
  const progress = getTaskDisplayProgress(task, resolveTaskHierarchyNode(task.id));
  const primarySessionName = getTaskPrimarySessionName(task);

  return `
    <button
      type="button"
      class="ravi-wa-task-link"
      data-ravi-focus-task="${escapeAttribute(task.id)}"
      title="${escapeAttribute(`${task.title} · ${task.id}`)}"
    >
      <span class="ravi-wa-task-link__eyebrow">
        <span class="ravi-wa-task-card__id">${escapeHtml(formatTaskShortId(task.id))}</span>
        <span class="ravi-wa-nav-row__state ravi-wa-nav-row__state--${statusClass}">${escapeHtml(taskStatusLabel(task.status))}</span>
      </span>
      <strong class="ravi-wa-task-link__title">${escapeHtml(task.title || task.id)}</strong>
      ${summary ? `<p class="ravi-wa-task-link__summary">${escapeHtml(summary)}</p>` : ""}
      ${renderTaskInlineMeta(
        [
          { label: "session", value: primarySessionName || "-" },
          { label: "agent", value: task.assigneeAgentId || "-" },
          { label: "progress", value: `${progress}%` },
          { label: "duration", value: formatTaskElapsed(task) },
        ],
        { compact: true, className: "ravi-wa-task-link__meta" },
      )}
    </button>
  `;
}

function renderTaskAssignments(assignments, activeAssignment) {
  const list = Array.isArray(assignments)
    ? [...assignments].sort((left, right) => {
        const leftTime =
          left?.acceptedAt || left?.completedAt || left?.assignedAt || 0;
        const rightTime =
          right?.acceptedAt || right?.completedAt || right?.assignedAt || 0;
        return rightTime - leftTime;
      })
    : [];

  if (!list.length) {
    return `<p class="ravi-wa-empty">sem assignments registrados para essa task.</p>`;
  }

  return `
    <div class="ravi-wa-task-assignment-list">
      ${list
        .map((assignment) => {
          const worktreeLabel = formatTaskWorktree(
            assignment?.worktree || null,
          );
          const isActive =
            activeAssignment?.id && activeAssignment.id === assignment.id;
          return `
            <article class="ravi-wa-task-assignment${isActive ? " ravi-wa-task-assignment--active" : ""}">
              <div class="ravi-wa-task-assignment__head">
                <div>
                  <strong>${escapeHtml(assignment.agentId || "-")}</strong>
                  <span>${escapeHtml(assignment.sessionName || "-")}</span>
                </div>
                <span class="ravi-wa-meta-chip">${escapeHtml(assignment.status || "assigned")}</span>
              </div>
              <dl class="ravi-wa-task-assignment__facts">
                <div><dt>assigned</dt><dd>${escapeHtml(formatTimestamp(assignment.assignedAt) || "-")}</dd></div>
                <div><dt>accepted</dt><dd>${escapeHtml(formatTimestamp(assignment.acceptedAt) || "-")}</dd></div>
                <div><dt>completed</dt><dd>${escapeHtml(formatTimestamp(assignment.completedAt) || "-")}</dd></div>
                <div><dt>by</dt><dd>${escapeHtml(assignment.assignedBy || "-")}</dd></div>
                <div><dt>report to</dt><dd>${escapeHtml(assignment.reportToSessionName || "-")}</dd></div>
                <div><dt>report on</dt><dd>${escapeHtml(formatTaskReportEventsLabel(assignment.reportEvents))}</dd></div>
                ${worktreeLabel ? `<div><dt>worktree</dt><dd>${escapeHtml(worktreeLabel)}</dd></div>` : ""}
              </dl>
            </article>
          `;
        })
        .join("")}
    </div>
  `;
}

function renderTaskComments(comments) {
  const list = Array.isArray(comments) ? comments.slice(-8).reverse() : [];
  if (!list.length) {
    return `<p class="ravi-wa-empty">sem comentarios nessa task ainda.</p>`;
  }

  return `
    <div class="ravi-wa-task-activity-list">
      ${list
        .map((comment) => {
          const authorLabel = formatTaskActorLabel(
            comment.author,
            comment.authorAgentId,
            comment.authorSessionName,
          );
          return `
            <article class="ravi-wa-task-activity">
              <div class="ravi-wa-task-activity__meta">
                <strong>${escapeHtml(authorLabel)}</strong>
                <span>${escapeHtml(formatTimestamp(comment.createdAt) || "-")}</span>
              </div>
              <div class="ravi-wa-task-activity__body">${escapeHtml(comment.body || "")}</div>
            </article>
          `;
        })
        .join("")}
    </div>
  `;
}

function buildInsightsWorkspaceSubtitle(snapshot) {
  const total = Number(snapshot?.stats?.total) || 0;
  const withLineage = Number(snapshot?.stats?.withLineage) || 0;
  if (!total) return "feed real do runtime";
  return `${total} insight${total === 1 ? "" : "s"} · ${withLineage} com lineage`;
}

function filterInsightsList(items, filter) {
  const list = Array.isArray(items) ? items : [];
  const needle = normalizeLookupToken(filter);
  if (!needle) return list;
  return list.filter((item) =>
    buildInsightSearchCorpus(item).includes(needle),
  );
}

function buildInsightSearchCorpus(item) {
  const parts = [
    item?.summary,
    item?.detail,
    item?.kind,
    item?.importance,
    item?.confidence,
    item?.author?.name,
    item?.author?.agentId,
    item?.author?.sessionName,
    item?.origin?.kind,
    item?.origin?.taskId,
    item?.origin?.agentId,
    item?.origin?.sessionName,
    ...(Array.isArray(item?.links)
      ? item.links.flatMap((link) => [
          link?.label,
          link?.value,
          link?.targetId,
          link?.task?.id,
          link?.task?.title,
          link?.session?.sessionName,
          link?.agent?.agentId,
          link?.agent?.name,
        ])
      : []),
  ];

  return parts
    .filter(Boolean)
    .map((value) => normalizeLookupToken(String(value)))
    .join(" ");
}

function formatTimestampLong(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "-";
  return new Date(value).toLocaleString(undefined, {
    dateStyle: "short",
    timeStyle: "short",
  });
}

function buildInsightBadge(label, tone = null) {
  return `<span class="ravi-wa-insight-badge${tone ? ` ravi-wa-insight-badge--${tone}` : ""}">${escapeHtml(label)}</span>`;
}

function buildInsightKindTone(kind) {
  switch (kind) {
    case "problem":
      return "problem";
    case "improvement":
      return "improvement";
    case "win":
      return "win";
    case "pattern":
      return "pattern";
    default:
      return "observation";
  }
}

function buildImportanceTone(importance) {
  switch (importance) {
    case "high":
      return "high";
    case "low":
      return "low";
    default:
      return "normal";
  }
}

function buildConfidenceTone(confidence) {
  switch (confidence) {
    case "high":
      return "high";
    case "low":
      return "low";
    default:
      return "normal";
  }
}

function renderInsightLineageButtons(links) {
  const list = Array.isArray(links) ? links : [];
  if (!list.length) {
    return `<p class="ravi-wa-empty">sem lineage surfaced nesse insight.</p>`;
  }

  return `
    <div class="ravi-wa-insight-lineage">
      ${list
        .map((link) => {
          const value = shorten(String(link?.value || link?.targetId || "-"), 44);
          const label = `${link?.label || link?.targetType || "link"} · ${value}`;
          if (link?.action === "focus-task" && link?.task?.id) {
            return `
              <button
                type="button"
                class="ravi-wa-insight-link"
                data-ravi-insight-open-task="${escapeAttribute(link.task.id)}"
                title="${escapeAttribute(String(link.task?.title || link.task.id))}"
              >${escapeHtml(label)}</button>
            `;
          }
          if (link?.action === "open-session" && link?.session?.sessionKey) {
            return `
              <button
                type="button"
                class="ravi-wa-insight-link"
                data-ravi-insight-open-session="${escapeAttribute(link.session.sessionKey)}"
                title="${escapeAttribute(link.session.sessionName || link.session.sessionKey)}"
              >${escapeHtml(label)}</button>
            `;
          }
          if (link?.action === "open-agent-session" && link?.session?.sessionKey) {
            return `
              <button
                type="button"
                class="ravi-wa-insight-link"
                data-ravi-insight-open-agent-session="${escapeAttribute(link.session.sessionKey)}"
                title="${escapeAttribute(link.agent?.agentId || link.session.sessionName || "")}"
              >${escapeHtml(label)}</button>
            `;
          }
          if (link?.action === "open-url" && link?.href) {
            return `
              <a
                class="ravi-wa-insight-link"
                href="${escapeAttribute(link.href)}"
                target="_blank"
                rel="noreferrer"
                title="${escapeAttribute(link.href)}"
              >${escapeHtml(label)}</a>
            `;
          }
          return `
            <button
              type="button"
              class="ravi-wa-insight-link ravi-wa-insight-link--copy"
              data-ravi-insight-copy-value="${escapeAttribute(link?.copyText || link?.targetId || "")}"
              data-ravi-insight-copy-label="${escapeAttribute(link?.label || link?.targetType || "link")}"
              title="${escapeAttribute(link?.copyText || link?.targetId || "")}"
            >${escapeHtml(label)}</button>
          `;
        })
        .join("")}
    </div>
  `;
}

function renderInsightCard(item) {
  const updatedAt = formatTimestampLong(item?.updatedAt);
  const elapsed = formatElapsedCompact(item?.updatedAt) || "-";
  const authorLabel = formatTaskActorLabel(
    item?.author?.name,
    item?.author?.agentId,
    item?.author?.sessionName,
  );
  const meta = renderTaskInlineMeta(
    [
      { label: "origin", value: item?.origin?.kind || "-" },
      { label: "author", value: authorLabel },
      {
        label: "updated",
        value: updatedAt,
      },
      {
        label: "comments",
        value: String(Number(item?.commentCount) || 0),
      },
      {
        label: "links",
        value: String(Array.isArray(item?.links) ? item.links.length : 0),
      },
    ],
    { compact: true, className: "ravi-wa-insight-card__meta" },
  );
  const latestComment =
    typeof item?.latestComment === "string" && item.latestComment.trim()
      ? shorten(item.latestComment.trim(), 180)
      : null;

  return `
    <article class="ravi-wa-card ravi-wa-insight-card">
      <div class="ravi-wa-insight-card__head">
        <div class="ravi-wa-insight-card__copy">
          <div class="ravi-wa-insight-card__badges">
            ${buildInsightBadge(item?.kind || "observation", buildInsightKindTone(item?.kind))}
            ${buildInsightBadge(`importance ${item?.importance || "normal"}`, buildImportanceTone(item?.importance))}
            ${buildInsightBadge(`confidence ${item?.confidence || "medium"}`, buildConfidenceTone(item?.confidence))}
          </div>
          <h3>${escapeHtml(item?.summary || item?.id || "insight")}</h3>
          ${
            item?.detail
              ? `<p class="ravi-wa-insight-card__detail">${escapeHtml(shorten(String(item.detail).replace(/\s+/g, " ").trim(), 260))}</p>`
              : ""
          }
        </div>
        <div class="ravi-wa-insight-card__aside">
          <strong>${escapeHtml(elapsed)}</strong>
          <span>${escapeHtml(updatedAt)}</span>
        </div>
      </div>
      ${meta}
      ${
        latestComment
          ? `<p class="ravi-wa-insight-card__comment">${escapeHtml(latestComment)}</p>`
          : ""
      }
      <div class="ravi-wa-insight-card__lineage-block">
        <span class="ravi-wa-insight-card__lineage-label">lineage</span>
        ${renderInsightLineageButtons(item?.links)}
      </div>
    </article>
  `;
}

async function copyInsightValue(value, label) {
  await copyOverlayValue(value, label);
}

async function focusInsightTask(taskId) {
  if (!taskId) return;
  setSelectedTaskId(taskId);
  setActiveWorkspace("tasks");
  openTaskDetailDrawer(taskId);
  await refreshTasks(true);
}

async function focusInsightSessionByKey(sessionKey) {
  if (!sessionKey) return;
  const target = findSessionByKey(sessionKey);
  if (!target) {
    setSidebarNotice("error", "sessão do insight não está disponível no snapshot");
    return;
  }
  openSessionWorkspace(target);
}

function findSessionByKey(sessionKey) {
  const pool = [
    latestSnapshot?.session,
    ...(latestSnapshot?.activeSessions || latestSnapshot?.hotSessions || []),
    ...(latestSnapshot?.recentSessions || latestSnapshot?.recentChats || []),
    ...(latestInsightsSnapshot?.items || []).flatMap((item) =>
      (item?.links || []).flatMap((link) => {
        const refs = [];
        if (link?.session) refs.push(link.session);
        if (link?.agent?.session) refs.push(link.agent.session);
        return refs;
      }),
    ),
  ].filter(Boolean);

  return dedupeSessionsByKey(pool).find((item) => item.sessionKey === sessionKey) || null;
}

function renderInsightsWorkspace(body) {
  const preservedScrollState = captureWorkspaceScrollState("insights");
  const snapshot = latestInsightsSnapshot;
  const items = Array.isArray(snapshot?.items) ? snapshot.items : [];
  const filteredItems = filterInsightsList(items, insightsFilter);
  const stats = snapshot?.stats || {};
  const byKind = stats?.byKind || {};

  body.innerHTML = `
    <div class="ravi-wa-insights-page">
      <section class="ravi-wa-card ravi-wa-hero-card">
        <div class="ravi-wa-hero-top">
          <div class="ravi-wa-insights-hero__copy">
            <span class="ravi-wa-insights-hero__eyebrow">runtime + lineage</span>
            <div>
              <h2>Insights</h2>
              <p>feed compacto do que já foi aprendido, com volta rápida para task, sessão, agent e artifact quando o runtime consegue surfacear lineage.</p>
            </div>
          </div>
          <span class="ravi-wa-state-pill ravi-wa-insights-hero__pill">${escapeHtml(`${stats?.total ?? 0} itens`)}</span>
        </div>
        <div class="ravi-wa-chip-row">
          <span class="ravi-wa-meta-chip">${escapeHtml(`high importance ${stats?.highImportance ?? 0}`)}</span>
          <span class="ravi-wa-meta-chip">${escapeHtml(`high confidence ${stats?.highConfidence ?? 0}`)}</span>
          <span class="ravi-wa-meta-chip">${escapeHtml(`com lineage ${stats?.withLineage ?? 0}`)}</span>
          <span class="ravi-wa-meta-chip">${escapeHtml(`problems ${byKind.problem ?? 0} · improvements ${byKind.improvement ?? 0}`)}</span>
        </div>
        <label class="ravi-wa-sidebar-search ravi-wa-insights-search" for="ravi-wa-insights-search">
          <span>buscar por summary, task, sessão, agent ou artifact</span>
          <input
            id="ravi-wa-insights-search"
            type="text"
            placeholder="qc, task-77c6715d, stylelab, dev..."
            value="${escapeAttribute(insightsFilter)}"
          />
        </label>
      </section>
      ${
        sidebarNotice
          ? `
        <section class="ravi-wa-card ravi-wa-notice ravi-wa-notice--${escapeAttribute(sidebarNotice.kind || "info")}">
          <p>${escapeHtml(sidebarNotice.message || "")}</p>
        </section>
      `
          : ""
      }
      ${
        !items.length
          ? `
        <section class="ravi-wa-card">
          <h3>Nenhum insight ainda</h3>
          <p>O DB de insights ainda não tem registros para esse runtime.</p>
        </section>
      `
          : !filteredItems.length
            ? `
        <section class="ravi-wa-card">
          <h3>Sem match no filtro</h3>
          <p>O feed existe, mas nada bateu com <strong>${escapeHtml(insightsFilter)}</strong>.</p>
        </section>
      `
            : `
        <div class="ravi-wa-insights-list">
          ${filteredItems.map((item) => renderInsightCard(item)).join("")}
        </div>
      `
      }
    </div>
  `;

  const searchInput = body.querySelector("#ravi-wa-insights-search");
  searchInput?.addEventListener("input", (event) => {
    const nextValue = event.target.value || "";
    insightsFilter = nextValue;
    renderInsightsWorkspace(body);
    requestAnimationFrame(() => {
      const nextInput = document.getElementById("ravi-wa-insights-search");
      if (!(nextInput instanceof HTMLInputElement)) return;
      nextInput.focus();
      nextInput.setSelectionRange(nextValue.length, nextValue.length);
    });
  });

  body.querySelectorAll("[data-ravi-insight-open-task]").forEach((button) => {
    button.addEventListener("click", async () => {
      const taskId = button.getAttribute("data-ravi-insight-open-task");
      await focusInsightTask(taskId);
    });
  });

  body.querySelectorAll("[data-ravi-insight-open-session]").forEach((button) => {
    button.addEventListener("click", async () => {
      const sessionKey = button.getAttribute("data-ravi-insight-open-session");
      await focusInsightSessionByKey(sessionKey);
    });
  });

  body
    .querySelectorAll("[data-ravi-insight-open-agent-session]")
    .forEach((button) => {
      button.addEventListener("click", async () => {
        const sessionKey = button.getAttribute(
          "data-ravi-insight-open-agent-session",
        );
        await focusInsightSessionByKey(sessionKey);
      });
    });

  body.querySelectorAll("[data-ravi-insight-copy-value]").forEach((button) => {
    button.addEventListener("click", async () => {
      const value = button.getAttribute("data-ravi-insight-copy-value");
      const label = button.getAttribute("data-ravi-insight-copy-label");
      await copyInsightValue(value, label);
    });
  });

  restoreWorkspaceScrollState(preservedScrollState);
}

function buildArtifactsWorkspaceSubtitle(snapshot) {
  const total = Number(snapshot?.stats?.total) || 0;
  const recent = Number(snapshot?.stats?.recentCount) || 0;
  if (!total) return "ledger genérico do runtime";
  return `${total} artifact${total === 1 ? "" : "s"} · ${recent} nas últimas 24h`;
}

function filterArtifactsList(items, filter) {
  const list = Array.isArray(items) ? items : [];
  const needle = normalizeLookupToken(filter);
  if (!needle) return list;
  return list.filter((item) => buildArtifactSearchCorpus(item).includes(needle));
}

function buildArtifactSearchCorpus(item) {
  const parts = [
    item?.id,
    item?.kind,
    item?.label,
    item?.summary,
    item?.path,
    item?.uri,
    item?.blobPath,
    item?.provider,
    item?.model,
    item?.taskId,
    item?.sessionName,
    item?.sessionKey,
    item?.agentId,
    item?.lifecycle,
    item?.status,
    ...(Array.isArray(item?.tags) ? item.tags : []),
    ...(Array.isArray(item?.links)
      ? item.links.flatMap((link) => [
          link?.label,
          link?.value,
          link?.targetId,
          link?.task?.id,
          link?.task?.title,
          link?.session?.sessionName,
          link?.agent?.agentId,
          link?.agent?.name,
        ])
      : []),
  ];
  return parts
    .filter(Boolean)
    .map((value) => normalizeLookupToken(String(value)))
    .join(" ");
}

function buildArtifactLifecycleTone(lifecycle) {
  switch (lifecycle) {
    case "completed":
      return "win";
    case "failed":
      return "problem";
    case "running":
      return "improvement";
    case "pending":
      return "pending";
    case "archived":
      return "archived";
    default:
      return "observation";
  }
}

function isAbsoluteHttpUrl(value) {
  return typeof value === "string" && /^https?:\/\//i.test(value);
}

function getArtifactImageSrc(item) {
  const mimeType = typeof item?.mimeType === "string" ? item.mimeType : "";
  const looksLikeImage = mimeType.startsWith("image/");
  const candidates = [item?.uri, item?.path, item?.blobPath].filter(
    (value) => typeof value === "string" && value.length > 0,
  );
  for (const candidate of candidates) {
    if (!isAbsoluteHttpUrl(candidate)) continue;
    if (looksLikeImage || ARTIFACT_IMAGE_EXTENSION_RE.test(candidate)) {
      return candidate;
    }
  }
  return null;
}

function getLocalArtifactImageBlobId(item) {
  if (!item || typeof item.id !== "string" || !item.id) return null;
  const mimeType = typeof item.mimeType === "string" ? item.mimeType : "";
  const looksLikeImage = mimeType.startsWith("image/");
  const candidates = [item.path, item.blobPath].filter(
    (value) => typeof value === "string" && value.length > 0,
  );
  for (const candidate of candidates) {
    if (isAbsoluteHttpUrl(candidate)) continue;
    if (looksLikeImage || ARTIFACT_BLOB_LOADABLE_EXTENSION_RE.test(candidate)) {
      return item.id;
    }
  }
  return null;
}

function requestArtifactBlobLoad(artifactId) {
  if (!artifactId) return;
  if (ARTIFACT_BLOB_CACHE.has(artifactId)) return;
  if (ARTIFACT_BLOB_INFLIGHT.has(artifactId)) return;

  const promise = new Promise((resolveLoad) => {
    chrome.runtime.sendMessage(
      { type: "ravi:get-artifact-blob", payload: { artifactId } },
      (response) => {
        if (chrome.runtime.lastError) {
          resolveLoad({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolveLoad(response || { ok: false, error: "no_response" });
      },
    );
  })
    .then((response) => {
      if (response && response.ok && typeof response.dataUri === "string") {
        ARTIFACT_BLOB_CACHE.set(artifactId, { ok: true, dataUri: response.dataUri });
      } else {
        ARTIFACT_BLOB_CACHE.set(artifactId, {
          ok: false,
          status: response?.status ?? 0,
          code: response?.code ?? "unknown",
        });
      }
      applyArtifactBlobToTiles(artifactId);
      applyArtifactBlobToNotifications(artifactId);
    })
    .finally(() => {
      ARTIFACT_BLOB_INFLIGHT.delete(artifactId);
    });

  ARTIFACT_BLOB_INFLIGHT.set(artifactId, promise);
}

function applyArtifactBlobToNotifications(artifactId) {
  const cached = ARTIFACT_BLOB_CACHE.get(artifactId);
  if (!cached || !cached.ok) return;
  const hasVisibleCard = artifactNotificationCards.some((card) => card?.item?.id === artifactId);
  if (hasVisibleCard) renderArtifactNotificationStack();
}

function applyArtifactBlobToTiles(artifactId) {
  const cached = ARTIFACT_BLOB_CACHE.get(artifactId);
  if (!cached || !cached.ok) return;
  const dataUri = cached.dataUri;
  const tiles = document.querySelectorAll(
    `[data-ravi-artifact-blob-id="${cssEscapeAttribute(artifactId)}"]`,
  );
  tiles.forEach((tile) => {
    if (!(tile instanceof HTMLElement)) return;
    if (tile.dataset.raviArtifactBlobState === "loaded") return;
    swapArtifactTileToImage(tile, dataUri);
  });
  if (openArtifactModalData?.artifactId === artifactId) {
    openArtifactModalData = {
      ...openArtifactModalData,
      imageSrc: dataUri,
      glyph: null,
    };
    renderArtifactModal();
  }
}

function swapArtifactTileToImage(tile, dataUri) {
  const visual = tile.querySelector(".ravi-wa-artifact-tile__visual");
  if (!(visual instanceof HTMLElement)) return;
  const labelAttr = tile.getAttribute("data-ravi-artifact-blob-alt") || "";
  const img = document.createElement("img");
  img.className = "ravi-wa-artifact-tile__img";
  img.src = dataUri;
  img.alt = labelAttr;
  img.loading = "lazy";
  img.decoding = "async";
  visual.replaceChildren(img);
  tile.classList.remove("ravi-wa-artifact-tile--glyph");
  tile.classList.add("ravi-wa-artifact-tile--image");
  tile.dataset.raviArtifactBlobState = "loaded";
}

function cssEscapeAttribute(value) {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return String(value).replace(/["\\]/g, "\\$&");
}

function getArtifactGlyph(kind, mimeType) {
  const normalizedKind = String(kind || "").toLowerCase();
  if (ARTIFACT_GLYPHS[normalizedKind]) return ARTIFACT_GLYPHS[normalizedKind];
  if (typeof mimeType === "string") {
    if (mimeType.startsWith("image/")) return ARTIFACT_GLYPHS.image;
    if (mimeType.startsWith("audio/")) return ARTIFACT_GLYPHS.audio;
    if (mimeType.startsWith("video/")) return ARTIFACT_GLYPHS.video;
    if (mimeType.includes("json")) return ARTIFACT_GLYPHS.json;
    if (mimeType.startsWith("text/")) return ARTIFACT_GLYPHS.doc;
  }
  return "◇";
}

function renderArtifactLineageChips(links) {
  const list = Array.isArray(links) ? links : [];
  if (!list.length) return "";
  const priorityTypes = ["task", "session", "agent"];
  const featured = list
    .filter((link) => priorityTypes.includes(link?.targetType))
    .sort(
      (a, b) =>
        priorityTypes.indexOf(a?.targetType) -
        priorityTypes.indexOf(b?.targetType),
    )
    .slice(0, 3);
  if (!featured.length) return "";
  return `
    <div class="ravi-wa-artifact-tile__lineage">
      ${featured
        .map((link) => {
          const value = shorten(String(link?.value || link?.targetId || "-"), 22);
          const label = `${link?.label || link?.targetType} · ${value}`;
          if (link?.action === "focus-task" && link?.task?.id) {
            return `
              <button
                type="button"
                class="ravi-wa-artifact-tile__chip"
                data-ravi-artifact-open-task="${escapeAttribute(link.task.id)}"
                title="${escapeAttribute(String(link.task?.title || link.task.id))}"
              >${escapeHtml(label)}</button>
            `;
          }
          if (link?.action === "open-session" && link?.session?.sessionKey) {
            return `
              <button
                type="button"
                class="ravi-wa-artifact-tile__chip"
                data-ravi-artifact-open-session="${escapeAttribute(link.session.sessionKey)}"
                title="${escapeAttribute(link.session.sessionName || link.session.sessionKey)}"
              >${escapeHtml(label)}</button>
            `;
          }
          if (link?.action === "open-agent-session" && link?.session?.sessionKey) {
            return `
              <button
                type="button"
                class="ravi-wa-artifact-tile__chip"
                data-ravi-artifact-open-agent-session="${escapeAttribute(link.session.sessionKey)}"
                title="${escapeAttribute(link.agent?.agentId || link.session.sessionName || "")}"
              >${escapeHtml(label)}</button>
            `;
          }
          return "";
        })
        .join("")}
    </div>
  `;
}

function renderArtifactTile(item) {
  const lifecycle = item?.lifecycle || "running";
  const kind = item?.kind || "artifact";
  const elapsed = formatElapsedCompact(item?.updatedAt) || "";
  const updatedLong = formatTimestampLong(item?.updatedAt);
  const label = item?.label || item?.id || "artifact";
  const path = item?.path || item?.uri || item?.blobPath || "";
  const httpImageSrc = getArtifactImageSrc(item);
  const blobArtifactId = httpImageSrc ? null : getLocalArtifactImageBlobId(item);
  const cachedBlob = blobArtifactId ? ARTIFACT_BLOB_CACHE.get(blobArtifactId) : null;
  const blobDataUri = cachedBlob && cachedBlob.ok ? cachedBlob.dataUri : null;
  const effectiveImageSrc = httpImageSrc || blobDataUri;
  const altText = shorten(label, 80);
  const visual = effectiveImageSrc
    ? `<img class="ravi-wa-artifact-tile__img" src="${escapeAttribute(effectiveImageSrc)}" alt="${escapeAttribute(altText)}" loading="lazy" decoding="async" />`
    : `<span class="ravi-wa-artifact-tile__glyph" aria-hidden="true">${escapeHtml(getArtifactGlyph(kind, item?.mimeType))}</span>`;
  const tileClass = effectiveImageSrc
    ? "ravi-wa-artifact-tile ravi-wa-artifact-tile--image"
    : "ravi-wa-artifact-tile ravi-wa-artifact-tile--glyph";
  const tooltip = [label, path, updatedLong].filter(Boolean).join("\n");
  const blobAttrs = blobArtifactId
    ? ` data-ravi-artifact-blob-id="${escapeAttribute(blobArtifactId)}" data-ravi-artifact-blob-alt="${escapeAttribute(altText)}" data-ravi-artifact-blob-state="${escapeAttribute(blobDataUri ? "loaded" : "pending")}"`
    : "";

  return `
    <article
      class="${tileClass}"
      data-ravi-artifact-tile="${escapeAttribute(item?.id || "")}"${blobAttrs}
      title="${escapeAttribute(tooltip)}"
    >
      <div class="ravi-wa-artifact-tile__visual">${visual}</div>
      <span
        class="ravi-wa-artifact-tile__lifecycle ravi-wa-artifact-tile__lifecycle--${escapeAttribute(lifecycle)}"
        aria-label="${escapeAttribute(`lifecycle ${lifecycle}`)}"
      ></span>
      <div class="ravi-wa-artifact-tile__overlay">
        <div class="ravi-wa-artifact-tile__meta">
          <span class="ravi-wa-artifact-tile__kind">${escapeHtml(kind)}</span>
          ${elapsed ? `<span class="ravi-wa-artifact-tile__time">${escapeHtml(elapsed)}</span>` : ""}
        </div>
        <h3 class="ravi-wa-artifact-tile__label">${escapeHtml(shorten(label, 80))}</h3>
        ${path ? `<p class="ravi-wa-artifact-tile__path">${escapeHtml(shorten(String(path), 96))}</p>` : ""}
        ${renderArtifactLineageChips(item?.links)}
      </div>
    </article>
  `;
}

function findArtifactsWorkspaceItem(artifactId) {
  if (!artifactId) return null;
  const items = Array.isArray(latestArtifactsSnapshot?.items)
    ? latestArtifactsSnapshot.items
    : [];
  return items.find((item) => item?.id === artifactId) || null;
}

function buildArtifactsWorkspaceModalData(item) {
  if (!item) return null;
  const httpImageSrc = getArtifactImageSrc(item);
  const blobArtifactId = httpImageSrc ? null : getLocalArtifactImageBlobId(item);
  const cachedBlob = blobArtifactId ? ARTIFACT_BLOB_CACHE.get(blobArtifactId) : null;
  const imageSrc = httpImageSrc || (cachedBlob?.ok ? cachedBlob.dataUri : null);
  if (blobArtifactId && !imageSrc) {
    requestArtifactBlobLoad(blobArtifactId);
  }

  return {
    artifactId: item.id,
    id: item.id,
    kind: item.kind || "artifact",
    label: item.label || item.id || "artifact",
    title: item.label || item.id || "artifact",
    status: item.status || null,
    lifecycle: item.lifecycle || null,
    summary: item.summary || null,
    path: item.path || null,
    blobPath: item.blobPath || null,
    uri: item.uri || null,
    mimeType: item.mimeType || null,
    sizeBytes: item.sizeBytes ?? null,
    provider: item.provider || null,
    model: item.model || null,
    taskId: item.task?.id || item.taskId || null,
    taskTitle: item.task?.title || null,
    sessionName: item.session?.sessionName || item.sessionName || null,
    sessionKey: item.session?.sessionKey || item.sessionKey || null,
    agentId: item.agent?.agentId || item.agentId || null,
    agentName: item.agent?.name || null,
    updatedAt: item.updatedAt || item.createdAt || null,
    imageSrc,
    glyph: imageSrc ? null : getArtifactGlyph(item.kind, item.mimeType),
    links: item.links || [],
    componentPreview: normalizeArtifactComponentPreview(item.componentPreview),
  };
}

function normalizeArtifactComponentPreview(value) {
  if (!value || typeof value !== "object") return null;
  return {
    id: typeof value.id === "string" && value.id.trim() ? value.id.trim() : null,
    version: typeof value.version === "string" && value.version.trim() ? value.version.trim() : null,
    description:
      typeof value.description === "string" && value.description.trim()
        ? value.description.trim()
        : null,
    propsSchema: value.propsSchema ?? null,
    slots: normalizeArtifactComponentStringArray(value.slots),
    actions: normalizeArtifactComponentStringArray(value.actions),
    events: normalizeArtifactComponentStringArray(value.events),
    surfaces: normalizeArtifactComponentStringArray(value.surfaces),
    renderers: Array.isArray(value.renderers) ? value.renderers.slice(0, 8) : [],
    fixtures: Array.isArray(value.fixtures) ? value.fixtures.slice(0, 6) : [],
  };
}

function normalizeArtifactComponentStringArray(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter(Boolean)
    .slice(0, 12);
}

async function copyArtifactValue(value, label) {
  await copyOverlayValue(value, label);
}

async function focusArtifactTask(taskId) {
  if (!taskId) return;
  setSelectedTaskId(taskId);
  setActiveWorkspace("tasks");
  openTaskDetailDrawer(taskId);
  await refreshTasks(true);
}

async function focusArtifactSessionByKey(sessionKey) {
  if (!sessionKey) return;
  const target = findSessionByKey(sessionKey);
  if (!target) {
    setSidebarNotice("error", "sessão do artifact não está disponível no snapshot");
    return;
  }
  openSessionWorkspace(target);
}

function buildCrmWorkspaceSubtitle() {
  const stats = latestCrmSnapshot?.stats || {};
  return `${Number(stats.totalContacts || 0)} contatos · ${Number(stats.nextActions || 0)} próximos passos · ${Number(stats.openOpportunities || 0)} oportunidades`;
}

function renderCrmWorkspace(body) {
  const preservedScrollState = captureWorkspaceScrollState("crm");
  const snapshot = latestCrmSnapshot;
  const stats = snapshot?.stats || {};
  const contacts = getCrmContacts();
  const actions = getCrmActions();
  const opportunities = getCrmOpportunities();
  const lifecycleContacts =
    crmLifecycleFilter && crmLifecycleFilter !== "all"
      ? contacts.filter((contact) => (contact?.lifecycle || "unknown") === crmLifecycleFilter)
      : contacts;
  const filteredContacts = filterCrmRecords(lifecycleContacts, crmFilter, [
    "contactId",
    "displayName",
    "kind",
    "lifecycle",
    "relationshipHealth",
    "priority",
    "nextActionSummary",
    "primaryAccountId",
    "primaryOpportunityId",
  ]);
  const filteredActions = filterCrmRecords(actions, crmFilter, [
    "taskId",
    "title",
    "contactName",
    "accountName",
    "opportunityTitle",
    "priority",
    "dueAt",
  ]);
  const filteredOpportunities = filterCrmRecords(opportunities, crmFilter, [
    "opportunityId",
    "title",
    "status",
    "priority",
    "stageKey",
    "stageName",
    "accountName",
    "primaryContactName",
  ]);
  const lifecycleChips = buildCrmLifecycleOptions(contacts, stats?.contactsByLifecycle)
    .map((option) => {
      const isActive = (crmLifecycleFilter || "all") === option.id;
      return `
        <button
          type="button"
          class="ravi-wa-meta-chip ravi-wa-crm-chip${isActive ? " ravi-wa-crm-chip--active" : ""}"
          data-ravi-crm-lifecycle="${escapeAttribute(option.id)}"
        >${escapeHtml(option.label)}</button>
      `;
    })
    .join("");
  const warningMarkup =
    Array.isArray(snapshot?.warnings) && snapshot.warnings.length
      ? `
        <section class="ravi-wa-crm-notice ravi-wa-notice ravi-wa-notice--warning">
          <p>${escapeHtml(shorten(snapshot.warnings[0]?.message || "CRM parcialmente indisponível", 180))}</p>
        </section>
      `
      : "";

  body.innerHTML = `
    <div class="ravi-wa-crm-page">
      <header class="ravi-wa-crm-hero">
        <div class="ravi-wa-crm-hero__copy">
          <span class="ravi-wa-crm-eyebrow">crm nativo</span>
          <h2>Relacionamentos</h2>
          <p>${escapeHtml(formatCrmFreshness(snapshot?.generatedAt))}</p>
        </div>
        <div class="ravi-wa-crm-metrics">
          ${renderCrmMetric("contacts", stats?.totalContacts ?? contacts.length, "contatos", `${filteredContacts.length} visíveis`)}
          ${renderCrmMetric("actions", stats?.nextActions ?? actions.length, "próximos", `${filteredActions.length} visíveis`)}
          ${renderCrmMetric("opportunities", stats?.openOpportunities ?? opportunities.length, "oportunidades", `${filteredOpportunities.length} visíveis`)}
          ${renderCrmMetric("attention", stats?.attention ?? 0, "atenção", `${stats?.overdueActions ?? 0} vencidos`)}
        </div>
      </header>
      <section class="ravi-wa-crm-toolbar">
        <label class="ravi-wa-sidebar-search ravi-wa-crm-search" for="ravi-wa-crm-search">
          <span class="ravi-wa-visually-hidden">buscar no CRM</span>
          <input
            id="ravi-wa-crm-search"
            type="text"
            placeholder="buscar contato, conta, oportunidade..."
            value="${escapeAttribute(crmFilter)}"
          />
        </label>
        <div class="ravi-wa-chip-row ravi-wa-crm-chip-row">
          ${lifecycleChips}
        </div>
      </section>
      ${warningMarkup}
      ${
        sidebarNotice
          ? `
        <section class="ravi-wa-crm-notice ravi-wa-notice ravi-wa-notice--${escapeAttribute(sidebarNotice.kind || "info")}">
          <p>${escapeHtml(sidebarNotice.message || "")}</p>
        </section>
      `
          : ""
      }
      <main class="ravi-wa-crm-grid">
        <section class="ravi-wa-crm-panel ravi-wa-crm-panel--contacts">
          <div class="ravi-wa-crm-panel__head">
            <div>
              <span class="ravi-wa-crm-eyebrow">contacts</span>
              <h3>Contatos</h3>
            </div>
            <span class="ravi-wa-crm-count">${escapeHtml(String(filteredContacts.length))}</span>
          </div>
          <div class="ravi-wa-crm-list">
            ${
              filteredContacts.length
                ? filteredContacts.map((contact) => renderCrmContactRow(contact)).join("")
                : `
                  <div class="ravi-wa-crm-empty">
                    <strong>sem contatos</strong>
                    <span>nenhum card CRM bate com os filtros atuais.</span>
                  </div>
                `
            }
          </div>
        </section>
        <section class="ravi-wa-crm-panel ravi-wa-crm-panel--actions">
          <div class="ravi-wa-crm-panel__head">
            <div>
              <span class="ravi-wa-crm-eyebrow">next</span>
              <h3>Próximos passos</h3>
            </div>
            <span class="ravi-wa-crm-count">${escapeHtml(String(filteredActions.length))}</span>
          </div>
          <div class="ravi-wa-crm-list">
            ${
              filteredActions.length
                ? filteredActions.map((action) => renderCrmActionRow(action)).join("")
                : `
                  <div class="ravi-wa-crm-empty">
                    <strong>sem próximos passos</strong>
                    <span>o CRM não retornou follow-ups abertos para estes filtros.</span>
                  </div>
                `
            }
          </div>
        </section>
        <section class="ravi-wa-crm-panel ravi-wa-crm-panel--opportunities">
          <div class="ravi-wa-crm-panel__head">
            <div>
              <span class="ravi-wa-crm-eyebrow">pipeline</span>
              <h3>Oportunidades</h3>
            </div>
            <span class="ravi-wa-crm-count">${escapeHtml(String(filteredOpportunities.length))}</span>
          </div>
          ${renderCrmOpportunityBoard(filteredOpportunities)}
        </section>
      </main>
    </div>
  `;

  bindCrmWorkspaceInteractions(body);
  restoreWorkspaceScrollState(preservedScrollState);
}

function getCrmContacts() {
  return Array.isArray(latestCrmSnapshot?.contacts) ? latestCrmSnapshot.contacts : [];
}

function getCrmActions() {
  return Array.isArray(latestCrmSnapshot?.actions) ? latestCrmSnapshot.actions : [];
}

function getCrmOpportunities() {
  return Array.isArray(latestCrmSnapshot?.opportunities)
    ? latestCrmSnapshot.opportunities
    : [];
}

function buildCrmLifecycleOptions(contacts, byLifecycle = {}) {
  const keys = new Set(["all", "lead", "qualified", "active", "dormant", "lost", "unknown"]);
  Object.keys(byLifecycle || {}).forEach((key) => keys.add(key));
  contacts.forEach((contact) => keys.add(contact?.lifecycle || "unknown"));
  return Array.from(keys).map((key) => {
    const count =
      key === "all"
        ? contacts.length
        : Number(byLifecycle?.[key]) ||
          contacts.filter((contact) => (contact?.lifecycle || "unknown") === key).length;
    return {
      id: key,
      label: key === "all" ? `all ${count}` : `${labelizeCrmToken(key)} ${count}`,
    };
  });
}

function filterCrmRecords(items, filter, fields) {
  const query = (filter || "").trim().toLowerCase();
  if (!query) return items;
  return items.filter((item) =>
    fields.some((field) => {
      const value = item?.[field];
      return value !== undefined && value !== null && String(value).toLowerCase().includes(query);
    }),
  );
}

function renderCrmMetric(kind, value, label, note) {
  return `
    <div class="ravi-wa-crm-metric ravi-wa-crm-metric--${escapeAttribute(kind)}">
      <strong>${escapeHtml(String(value ?? 0))}</strong>
      <span>${escapeHtml(label)}</span>
      <small>${escapeHtml(note || "")}</small>
    </div>
  `;
}

function renderCrmContactRow(contact) {
  const id = contact?.contactId || "";
  const name = contact?.displayName || id || "contato";
  const lifecycle = contact?.lifecycle || "unknown";
  const health = contact?.relationshipHealth || "unknown";
  const priority = contact?.priority || "normal";
  const owner = formatCrmOwner(contact?.ownerType, contact?.ownerId);
  const next = contact?.nextActionSummary || "sem próximo passo";
  const updated = formatCrmRelative(contact?.updatedAt || contact?.lastMeaningfulInteractionAt);

  return `
    <button
      type="button"
      class="ravi-wa-crm-contact"
      data-ravi-crm-copy-value="${escapeAttribute(id)}"
      data-ravi-crm-copy-label="contact"
      title="${escapeAttribute(name)}"
    >
      <span class="ravi-wa-crm-avatar" aria-hidden="true">${escapeHtml(crmInitials(name))}</span>
      <span class="ravi-wa-crm-contact__main">
        <strong>${escapeHtml(shorten(name, 72))}</strong>
        <small>${escapeHtml(shorten(next, 104))}</small>
      </span>
      <span class="ravi-wa-crm-contact__meta">
        <span class="ravi-wa-crm-pill ravi-wa-crm-pill--${escapeAttribute(crmTokenClass(lifecycle))}">${escapeHtml(labelizeCrmToken(lifecycle))}</span>
        <span class="ravi-wa-crm-soft">${escapeHtml(labelizeCrmToken(health))}</span>
        <span class="ravi-wa-crm-soft">${escapeHtml(owner || priority || updated || "-")}</span>
      </span>
    </button>
  `;
}

function renderCrmActionRow(action) {
  const id = action?.taskId || "";
  const title = action?.title || id || "próximo passo";
  const priority = action?.priority || "normal";
  const due = formatCrmDue(action?.dueAt);
  const overdue = isCrmPastDate(action?.dueAt);
  const target = [action?.contactName, action?.accountName, action?.opportunityTitle]
    .filter(Boolean)
    .join(" · ");

  return `
    <button
      type="button"
      class="ravi-wa-crm-action${overdue ? " ravi-wa-crm-action--overdue" : ""}"
      data-ravi-crm-copy-value="${escapeAttribute(id)}"
      data-ravi-crm-copy-label="crm task"
      title="${escapeAttribute(title)}"
    >
      <span class="ravi-wa-crm-action__top">
        <strong>${escapeHtml(shorten(title, 96))}</strong>
        <span class="ravi-wa-crm-pill ravi-wa-crm-pill--priority-${escapeAttribute(crmTokenClass(priority))}">${escapeHtml(labelizeCrmToken(priority))}</span>
      </span>
      <span class="ravi-wa-crm-action__meta">
        <span>${escapeHtml(target || "sem alvo")}</span>
        <span>${escapeHtml(due)}</span>
      </span>
    </button>
  `;
}

function renderCrmOpportunityBoard(opportunities) {
  if (!opportunities.length) {
    return `
      <div class="ravi-wa-crm-empty">
        <strong>sem oportunidades</strong>
        <span>nenhum card de pipeline bate com os filtros atuais.</span>
      </div>
    `;
  }

  return `
    <div class="ravi-wa-crm-board">
      ${groupCrmOpportunitiesByStage(opportunities)
        .map(
          (stage) => `
          <div class="ravi-wa-crm-stage">
            <div class="ravi-wa-crm-stage__head">
              <strong>${escapeHtml(stage.label)}</strong>
              <span>${escapeHtml(String(stage.items.length))}</span>
            </div>
            <div class="ravi-wa-crm-stage__list">
              ${stage.items.map((opportunity) => renderCrmOpportunityCard(opportunity)).join("")}
            </div>
          </div>
        `,
        )
        .join("")}
    </div>
  `;
}

function renderCrmOpportunityCard(opportunity) {
  const id = opportunity?.opportunityId || "";
  const title = opportunity?.title || id || "oportunidade";
  const priority = opportunity?.priority || "normal";
  const value = formatCrmCurrency(opportunity?.valueCents, opportunity?.currency);
  const account = opportunity?.accountName || "sem conta";
  const contact = opportunity?.primaryContactName || "";

  return `
    <button
      type="button"
      class="ravi-wa-crm-opportunity"
      data-ravi-crm-copy-value="${escapeAttribute(id)}"
      data-ravi-crm-copy-label="opportunity"
      title="${escapeAttribute(title)}"
    >
      <strong>${escapeHtml(shorten(title, 88))}</strong>
      <span>${escapeHtml(shorten([account, contact].filter(Boolean).join(" · "), 96))}</span>
      <small>
        <span>${escapeHtml(value || labelizeCrmToken(priority))}</span>
        <span>${escapeHtml(labelizeCrmToken(priority))}</span>
      </small>
    </button>
  `;
}

function bindCrmWorkspaceInteractions(body) {
  const searchInput = body.querySelector("#ravi-wa-crm-search");
  searchInput?.addEventListener("input", (event) => {
    const nextValue = event.target.value || "";
    crmFilter = nextValue;
    renderCrmWorkspace(body);
    requestAnimationFrame(() => {
      const nextInput = document.getElementById("ravi-wa-crm-search");
      if (!(nextInput instanceof HTMLInputElement)) return;
      nextInput.focus();
      nextInput.setSelectionRange(nextValue.length, nextValue.length);
    });
  });

  body.querySelectorAll("[data-ravi-crm-lifecycle]").forEach((button) => {
    button.addEventListener("click", () => {
      crmLifecycleFilter = button.getAttribute("data-ravi-crm-lifecycle") || "all";
      renderCrmWorkspace(body);
    });
  });

  body.querySelectorAll("[data-ravi-crm-copy-value]").forEach((button) => {
    button.addEventListener("click", async () => {
      const value = button.getAttribute("data-ravi-crm-copy-value");
      const label = button.getAttribute("data-ravi-crm-copy-label") || "crm";
      if (!value) return;
      await copyOverlayValue(value, label);
    });
  });
}

function groupCrmOpportunitiesByStage(opportunities) {
  const groups = new Map();
  opportunities.forEach((opportunity) => {
    const key = opportunity?.stageKey || opportunity?.status || "unknown";
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        label: opportunity?.stageName || labelizeCrmToken(key),
        order: Number.isFinite(Number(opportunity?.stageOrder)) ? Number(opportunity.stageOrder) : 999,
        items: [],
      });
    }
    groups.get(key).items.push(opportunity);
  });
  return Array.from(groups.values()).sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
}

function crmInitials(name) {
  const parts = String(name || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!parts.length) return "?";
  return parts
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() || "")
    .join("");
}

function crmTokenClass(value) {
  return String(value || "unknown")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .slice(0, 40);
}

function labelizeCrmToken(value) {
  return String(value || "unknown").replace(/[_-]+/g, " ");
}

function formatCrmOwner(ownerType, ownerId) {
  if (!ownerType || !ownerId) return "";
  return `${ownerType}:${ownerId}`;
}

function formatCrmFreshness(value) {
  const relative = formatCrmRelative(value);
  return relative ? `atualizado há ${relative}` : "CRM";
}

function formatCrmRelative(value) {
  const time =
    typeof value === "number" && Number.isFinite(value) ? value : Date.parse(value || "");
  return Number.isFinite(time) ? formatElapsedCompact(time) : "";
}

function isCrmPastDate(value) {
  const time = Date.parse(value || "");
  return Number.isFinite(time) && time < Date.now();
}

function formatCrmDue(value) {
  const time = Date.parse(value || "");
  if (!Number.isFinite(time)) return "sem data";
  const date = new Date(time);
  const today = new Date();
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate();
  const formatter = sameDay
    ? new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" })
    : new Intl.DateTimeFormat(undefined, { day: "2-digit", month: "2-digit" });
  return `${isCrmPastDate(value) ? "venceu" : "vence"} ${formatter.format(date)}`;
}

function formatCrmCurrency(valueCents, currency = "BRL") {
  const numeric = Number(valueCents);
  if (!Number.isFinite(numeric) || numeric <= 0) return "";
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: currency || "BRL",
      maximumFractionDigits: 0,
    }).format(numeric / 100);
  } catch {
    return `${currency || "BRL"} ${Math.round(numeric / 100)}`;
  }
}

function renderArtifactsWorkspace(body) {
  const preservedScrollState = captureWorkspaceScrollState("artifacts");
  const snapshot = latestArtifactsSnapshot;
  const items = Array.isArray(snapshot?.items) ? snapshot.items : [];
  const stats = snapshot?.stats || {};
  const byKind = stats?.byKind || {};
  const byLifecycle = stats?.byLifecycle || {};

  const lifecycleFilteredItems =
    artifactsLifecycleFilter && artifactsLifecycleFilter !== "all"
      ? items.filter((item) => item?.lifecycle === artifactsLifecycleFilter)
      : items;
  const kindFilteredItems =
    artifactsKindFilter && artifactsKindFilter !== "all"
      ? lifecycleFilteredItems.filter((item) => item?.kind === artifactsKindFilter)
      : lifecycleFilteredItems;
  const filteredItems = filterArtifactsList(kindFilteredItems, artifactsFilter);

  const kindOptions = [{ id: "all", label: "all" }].concat(
    Object.keys(byKind)
      .sort()
      .map((kind) => ({ id: kind, label: `${kind} (${byKind[kind]})` })),
  );

  const lifecycleChips = ARTIFACT_LIFECYCLE_OPTIONS.map((option) => {
    const isActive = (artifactsLifecycleFilter || "all") === option.id;
    const count =
      option.id === "all"
        ? stats?.total ?? 0
        : Number(byLifecycle?.[option.id]) || 0;
    return `
      <button
        type="button"
        class="ravi-wa-meta-chip ravi-wa-artifact-chip${isActive ? " ravi-wa-artifact-chip--active" : ""}"
        data-ravi-artifact-lifecycle="${escapeAttribute(option.id)}"
      >${escapeHtml(`${option.label} ${count}`)}</button>
    `;
  }).join("");

  const galleryBody = !items.length
    ? `
      <div class="ravi-wa-artifacts-empty">
        <span class="ravi-wa-artifacts-empty__glyph" aria-hidden="true">▦</span>
        <h3>Nenhum artifact ainda</h3>
        <p>O ledger Ravi ainda não tem artifacts surfaced para esse runtime.</p>
      </div>
    `
    : !filteredItems.length
      ? `
        <div class="ravi-wa-artifacts-empty">
          <span class="ravi-wa-artifacts-empty__glyph" aria-hidden="true">◌</span>
          <h3>Sem match nos filtros</h3>
          <p>Ajuste lifecycle, kind ou busca para enxergar artifacts existentes.</p>
        </div>
      `
      : `
        <div class="ravi-wa-artifacts-grid">
          ${filteredItems.map((item) => renderArtifactTile(item)).join("")}
        </div>
      `;

  body.innerHTML = `
    <div class="ravi-wa-artifacts-page">
      <header class="ravi-wa-artifacts-bar">
        <div class="ravi-wa-artifacts-bar__top">
          <div class="ravi-wa-artifacts-bar__title">
            <span class="ravi-wa-artifacts-bar__eyebrow">ledger</span>
            <h2>Artifacts</h2>
            <span class="ravi-wa-state-pill ravi-wa-artifacts-bar__pill">${escapeHtml(`${stats?.total ?? 0}`)}</span>
          </div>
          <span class="ravi-wa-artifacts-bar__sub">${escapeHtml(`recent 24h ${stats?.recentCount ?? 0}`)}</span>
        </div>
        <div class="ravi-wa-chip-row ravi-wa-artifact-chip-row">
          ${lifecycleChips}
        </div>
        <div class="ravi-wa-artifact-toolbar">
          <label class="ravi-wa-sidebar-search ravi-wa-artifacts-search" for="ravi-wa-artifacts-search">
            <span class="ravi-wa-visually-hidden">buscar por id, kind, path, provider, task ou sessão</span>
            <input
              id="ravi-wa-artifacts-search"
              type="text"
              placeholder="buscar id, kind, path, provider, task..."
              value="${escapeAttribute(artifactsFilter)}"
            />
          </label>
          <label class="ravi-wa-artifact-kind-select" for="ravi-wa-artifacts-kind">
            <span class="ravi-wa-visually-hidden">kind</span>
            <select id="ravi-wa-artifacts-kind">
              ${kindOptions
                .map(
                  (option) => `
                  <option value="${escapeAttribute(option.id)}"${artifactsKindFilter === option.id ? " selected" : ""}>${escapeHtml(option.label)}</option>
                `,
                )
                .join("")}
            </select>
          </label>
        </div>
      </header>
      ${
        sidebarNotice
          ? `
        <section class="ravi-wa-artifacts-notice ravi-wa-notice ravi-wa-notice--${escapeAttribute(sidebarNotice.kind || "info")}">
          <p>${escapeHtml(sidebarNotice.message || "")}</p>
        </section>
      `
          : ""
      }
      ${galleryBody}
    </div>
  `;

  const searchInput = body.querySelector("#ravi-wa-artifacts-search");
  searchInput?.addEventListener("input", (event) => {
    const nextValue = event.target.value || "";
    artifactsFilter = nextValue;
    renderArtifactsWorkspace(body);
    requestAnimationFrame(() => {
      const nextInput = document.getElementById("ravi-wa-artifacts-search");
      if (!(nextInput instanceof HTMLInputElement)) return;
      nextInput.focus();
      nextInput.setSelectionRange(nextValue.length, nextValue.length);
    });
  });

  const kindSelect = body.querySelector("#ravi-wa-artifacts-kind");
  kindSelect?.addEventListener("change", (event) => {
    artifactsKindFilter = event.target.value || "all";
    refreshArtifacts(true);
    renderArtifactsWorkspace(body);
  });

  body.querySelectorAll("[data-ravi-artifact-lifecycle]").forEach((button) => {
    button.addEventListener("click", () => {
      const next = button.getAttribute("data-ravi-artifact-lifecycle") || "all";
      artifactsLifecycleFilter = next;
      refreshArtifacts(true);
      renderArtifactsWorkspace(body);
    });
  });

  body.querySelectorAll("[data-ravi-artifact-tile]").forEach((tile) => {
    tile.addEventListener("click", (event) => {
      if (event.target.closest(".ravi-wa-artifact-tile__chip")) return;
      const artifactId = tile.getAttribute("data-ravi-artifact-tile");
      const item = findArtifactsWorkspaceItem(artifactId);
      if (!item) return;
      openArtifactModal(buildArtifactsWorkspaceModalData(item));
    });
  });

  body.querySelectorAll("[data-ravi-artifact-open-task]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      event.stopPropagation();
      const taskId = button.getAttribute("data-ravi-artifact-open-task");
      await focusArtifactTask(taskId);
    });
  });

  body.querySelectorAll("[data-ravi-artifact-open-session]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      event.stopPropagation();
      const sessionKey = button.getAttribute("data-ravi-artifact-open-session");
      await focusArtifactSessionByKey(sessionKey);
    });
  });

  body
    .querySelectorAll("[data-ravi-artifact-open-agent-session]")
    .forEach((button) => {
      button.addEventListener("click", async (event) => {
        event.stopPropagation();
        const sessionKey = button.getAttribute(
          "data-ravi-artifact-open-agent-session",
        );
        await focusArtifactSessionByKey(sessionKey);
      });
    });

  body.querySelectorAll("[data-ravi-artifact-copy-value]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      event.stopPropagation();
      const value = button.getAttribute("data-ravi-artifact-copy-value");
      const label = button.getAttribute("data-ravi-artifact-copy-label");
      await copyArtifactValue(value, label);
    });
  });

  body.querySelectorAll("[data-ravi-artifact-blob-id]").forEach((tile) => {
    if (!(tile instanceof HTMLElement)) return;
    if (tile.dataset.raviArtifactBlobState === "loaded") return;
    const artifactId = tile.dataset.raviArtifactBlobId;
    if (!artifactId) return;
    requestArtifactBlobLoad(artifactId);
  });

  restoreWorkspaceScrollState(preservedScrollState);
}

function ensureTasksWorkspaceShell(body) {
  let page = body.querySelector(".ravi-wa-tasks-page");
  if (!(page instanceof HTMLElement)) {
    body.innerHTML = `
      <div class="ravi-wa-tasks-page">
        <section class="ravi-wa-tasks-toolbar">
          <div
            class="ravi-wa-tasks-toolbar__copy"
            data-ravi-tasks-toolbar-copy="true"
          ></div>
          <div
            class="ravi-wa-tasks-toolbar__stats"
            data-ravi-tasks-toolbar-stats="true"
          ></div>
          <div
            class="ravi-wa-tasks-filterbar"
            data-ravi-tasks-filterbar="true"
          ></div>
        </section>
        <div
          class="ravi-wa-tasks-toolbar__statusline"
          data-ravi-tasks-statusline="true"
        ></div>
        <div data-ravi-tasks-notice-slot="true"></div>
        <div data-ravi-tasks-activity-slot="true"></div>
        <div class="ravi-wa-tasks-layout" data-ravi-tasks-layout="true">
          <div class="ravi-wa-task-board-wrap">
            <div class="ravi-wa-task-board" data-ravi-task-board="true"></div>
          </div>
        </div>
        <div data-ravi-task-detail-drawer-slot="true"></div>
      </div>
    `;
    page = body.querySelector(".ravi-wa-tasks-page");
  }

  if (!(page instanceof HTMLElement)) return null;
  bindTasksWorkspaceInteractions(page);

  return {
    page,
    toolbarCopy: page.querySelector("[data-ravi-tasks-toolbar-copy='true']"),
    toolbarStats: page.querySelector("[data-ravi-tasks-toolbar-stats='true']"),
    filterbar: page.querySelector("[data-ravi-tasks-filterbar='true']"),
    statusLine: page.querySelector("[data-ravi-tasks-statusline='true']"),
    noticeSlot: page.querySelector("[data-ravi-tasks-notice-slot='true']"),
    activitySlot: page.querySelector("[data-ravi-tasks-activity-slot='true']"),
    layout: page.querySelector("[data-ravi-tasks-layout='true']"),
    board: page.querySelector("[data-ravi-task-board='true']"),
    drawerSlot: page.querySelector("[data-ravi-task-detail-drawer-slot='true']"),
  };
}

function bindTasksWorkspaceInteractions(page) {
  if (!(page instanceof HTMLElement) || page.dataset.raviTasksBound === "true") {
    return;
  }

  page.dataset.raviTasksBound = "true";
  page.addEventListener("click", (event) => {
    void handleTasksWorkspaceClick(event);
  });
  page.addEventListener("input", handleTasksWorkspaceInput);
  page.addEventListener("change", handleTasksWorkspaceChange);
}

async function handleTasksWorkspaceClick(event) {
  const target = event?.target;
  if (!(target instanceof Element)) return;

  const focusButton = target.closest("[data-ravi-focus-task]");
  if (focusButton instanceof Element) {
    const taskId = focusButton.getAttribute("data-ravi-focus-task");
    if (!taskId) return;
    openTaskDetailDrawer(taskId);
    await refreshTasks(true);
    return;
  }

  const closeButton = target.closest("[data-ravi-close-task-drawer]");
  if (closeButton instanceof Element) {
    event.preventDefault();
    closeTaskDetailDrawer();
    return;
  }

  const statusFilterButton = target.closest("[data-ravi-task-status-filter]");
  if (statusFilterButton instanceof Element) {
    event.preventDefault();
    const status = statusFilterButton.getAttribute("data-ravi-task-status-filter");
    taskStatusFilter = taskStatusFilter === status ? "all" : status || "all";
    requestRender();
    return;
  }

  const quickFilterButton = target.closest("[data-ravi-task-quick-filter]");
  if (quickFilterButton instanceof Element) {
    event.preventDefault();
    const filter = quickFilterButton.getAttribute("data-ravi-task-quick-filter");
    if (!filter) return;
    if (activeTaskQuickFilters.has(filter)) {
      activeTaskQuickFilters.delete(filter);
    } else {
      activeTaskQuickFilters.add(filter);
    }
    requestRender();
    return;
  }

  const clearFiltersButton = target.closest("[data-ravi-task-clear-filters]");
  if (clearFiltersButton instanceof Element) {
    event.preventDefault();
    clearTaskBoardFilters();
    requestRender();
    return;
  }

  const toggleButton = target.closest("[data-ravi-task-section-toggle]");
  if (toggleButton instanceof Element) {
    event.preventDefault();
    const taskId =
      toggleButton.getAttribute("data-ravi-task-id") || selectedTaskId;
    const sectionId = toggleButton.getAttribute("data-ravi-task-section-toggle");
    if (!taskId || !sectionId) return;
    const expanded = toggleButton.getAttribute("aria-expanded") === "true";
    setTaskWorkspaceSectionOpen(taskId, sectionId, !expanded);
    requestRender();
    return;
  }

  const openSessionButton = target.closest("[data-ravi-task-open-session]");
  if (openSessionButton instanceof Element) {
    event.preventDefault();
    const sessionKey = openSessionButton.getAttribute("data-ravi-task-open-session");
    if (!sessionKey) return;
    const targetSession =
      findSessionByKey(sessionKey) ||
      getTaskDispatchSessions().find((session) => session?.sessionKey === sessionKey) ||
      null;
    if (!targetSession) {
      setSidebarNotice("error", "sessão da task não está disponível no snapshot");
      return;
    }
    openSessionWorkspace(targetSession);
    return;
  }

  const openChatButton = target.closest("[data-ravi-open-chat]");
  if (openChatButton instanceof Element) {
    event.preventDefault();
    const sessionKey = openChatButton.getAttribute("data-ravi-open-chat");
    const targetSession = sessionKey ? findSessionByKey(sessionKey) : null;
    if (!targetSession) {
      setSidebarNotice("error", "chat da task não está disponível no snapshot");
      return;
    }
    await openCockpitChat(targetSession);
    return;
  }

  const copyValueButton = target.closest("[data-ravi-task-copy-value]");
  if (copyValueButton instanceof Element) {
    event.preventDefault();
    const value = copyValueButton.getAttribute("data-ravi-task-copy-value");
    const label = copyValueButton.getAttribute("data-ravi-task-copy-label");
    await copyOverlayValue(value, label);
    return;
  }

  const dispatchButton = target.closest("[data-ravi-dispatch-task]");
  if (dispatchButton instanceof Element) {
    event.preventDefault();
    const taskId = dispatchButton.getAttribute("data-ravi-dispatch-task");
    if (!taskId || taskDispatchInFlightTaskId) return;
    await submitTaskDispatch(taskId);
  }
}

function handleTasksWorkspaceInput(event) {
  const target = event?.target;
  if (!(target instanceof Element)) return;

  if (target.matches("#ravi-wa-task-search")) {
    taskSearchFilter = target.value || "";
    requestRender();
    return;
  }

  const selectedTaskKey = selectedTaskId;
  if (!selectedTaskKey) return;

  if (target.matches("#ravi-wa-task-dispatch-session")) {
    updateTaskDispatchDraft(selectedTaskKey, {
      sessionName: target.value || "",
    });
  }
}

function handleTasksWorkspaceChange(event) {
  const target = event?.target;
  if (!(target instanceof Element)) return;

  if (target.matches("#ravi-wa-task-status-filter")) {
    taskStatusFilter = target.value || "all";
    requestRender();
    return;
  }

  if (target.matches("#ravi-wa-task-agent-filter")) {
    taskAgentFilter = target.value || "all";
    requestRender();
    return;
  }

  if (target.matches("#ravi-wa-task-project-filter")) {
    taskProjectFilter = target.value || "all";
    requestRender();
    return;
  }

  const selectedTaskKey = selectedTaskId;
  if (!selectedTaskKey) return;

  if (target.matches("#ravi-wa-task-dispatch-agent")) {
    updateTaskDispatchDraft(selectedTaskKey, {
      agentId: target.value || "",
    });
    return;
  }

  if (target.matches("#ravi-wa-task-dispatch-report-session")) {
    updateTaskDispatchDraft(selectedTaskKey, {
      reportToSessionName: target.value || "",
    });
  }
}

function clearTaskBoardFilters() {
  taskSearchFilter = "";
  taskStatusFilter = "all";
  taskAgentFilter = "all";
  taskProjectFilter = "all";
  activeTaskQuickFilters.clear();
}

function syncElementHtml(element, html) {
  if (!(element instanceof HTMLElement)) return;
  if (element.innerHTML === html) return;
  element.innerHTML = html;
}

function ensureTaskKanbanColumnShell(board, column, index) {
  if (!(board instanceof HTMLElement)) return null;
  let section = board.querySelector(
    `[data-ravi-task-column="${escapeAttribute(column.id)}"]`,
  );
  if (!(section instanceof HTMLElement)) {
    section = document.createElement("section");
    section.className = "ravi-wa-task-column";
    section.setAttribute("data-ravi-task-column", column.id);
    section.innerHTML = `
      <div class="ravi-wa-task-column__head">
        <div class="ravi-wa-task-column__copy"></div>
        <div class="ravi-wa-task-column__legend"></div>
      </div>
      <div class="ravi-wa-task-column__list"></div>
    `;
  }

  const anchor = board.children.item(index) || null;
  if (anchor !== section) {
    board.insertBefore(section, anchor);
  } else if (section.parentElement !== board) {
    board.appendChild(section);
  }

  return {
    section,
    copy: section.querySelector(".ravi-wa-task-column__copy"),
    legend: section.querySelector(".ravi-wa-task-column__legend"),
    list: section.querySelector(".ravi-wa-task-column__list"),
  };
}

function humanizeProjectStatus(status) {
  if (typeof status !== "string" || !status.trim()) {
    return "unlinked";
  }
  return status.replaceAll("_", " ");
}

function projectStatePillClass(project) {
  const runtimeStatus = project?.runtimeStatus;
  if (runtimeStatus === "failed") return "failed";
  if (runtimeStatus === "blocked") return "blocked";
  if (runtimeStatus === "running") return "thinking";
  if (runtimeStatus === "ready") return "ready";
  if (runtimeStatus === "waiting" || project?.status === "paused") return "waiting";
  if (project?.status === "done") return "done";
  if (project?.status === "blocked") return "blocked";
  return "idle";
}

function buildTaskProjectLead(project) {
  if (!project) return "sem project ligado";
  if (project.hottestTaskTitle || project.hottestTaskId) {
    const progress =
      typeof project.hottestTaskProgress === "number"
        ? ` · ${project.hottestTaskProgress}%`
        : "";
    return `task ${project.hottestTaskTitle || project.hottestTaskId} · ${project.hottestTaskStatus || "open"}${progress}`;
  }
  if (project.hottestNodeLabel || project.hottestNodeKey) {
    return `node ${project.hottestNodeLabel || project.hottestNodeKey} · ${project.hottestNodeStatus || "pending"}`;
  }
  if (project.hottestWorkflowTitle || project.hottestWorkflowRunId) {
    return `workflow ${project.hottestWorkflowTitle || project.hottestWorkflowRunId} · ${project.hottestWorkflowStatus || "linked"}`;
  }
  if (project.nextStep) {
    return `next ${project.nextStep}`;
  }
  return "sem lead operacional";
}

function renderTaskProjectCluster(group, currentTaskId) {
  const nodes = Array.isArray(group?.nodes) ? group.nodes : [];
  const project = group?.project || null;
  const title = project?.title || "Unlinked tasks";
  const slug = project?.slug || "unlinked";
  const stateClass = projectStatePillClass(project);
  const note = [
    `${nodes.length} root${nodes.length === 1 ? "" : "s"}${group?.childCount ? ` · ${group.childCount} subtasks` : ""}`,
    project?.nextStep ? `next ${shorten(project.nextStep, 56)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const meta = renderTaskInlineMeta(
    [
      project?.runtimeStatus
        ? { label: "runtime", value: humanizeTaskWorkflowStatus(project.runtimeStatus) }
        : null,
      project?.status ? { label: "project", value: humanizeProjectStatus(project.status) } : null,
      project?.workflowCount ? { label: "wf", value: project.workflowCount } : null,
      project?.lastSignalAt
        ? { label: "signal", value: formatTimestamp(project.lastSignalAt) || "-" }
        : null,
      { label: "lead", value: shorten(buildTaskProjectLead(project), 64) },
    ],
    { compact: true, className: "ravi-wa-task-project-cluster__meta" },
  );

  return `
    <section class="ravi-wa-task-project-cluster ravi-wa-task-project-cluster--${stateClass}">
      <div class="ravi-wa-task-project-cluster__head">
        <div class="ravi-wa-task-project-cluster__copy">
          <div class="ravi-wa-task-project-cluster__titleline">
            <strong>${escapeHtml(title)}</strong>
            <span class="ravi-wa-state-pill ravi-wa-state-pill--${stateClass}">${escapeHtml(`proj ${slug}`)}</span>
          </div>
          <span class="ravi-wa-task-project-cluster__note">${escapeHtml(note || "surface agrupada por project")}</span>
        </div>
      </div>
      ${meta}
      <div class="ravi-wa-task-project-cluster__list">
        ${nodes.map((node) => renderTaskCard(node, currentTaskId)).join("")}
      </div>
    </section>
  `;
}

function syncTaskKanbanBoard(board, taskRoots, currentTaskId) {
  if (!(board instanceof HTMLElement)) return;

  TASK_KANBAN_COLUMNS.forEach((column, index) => {
    const shell = ensureTaskKanbanColumnShell(board, column, index);
    if (!shell) return;

    const nodes = taskRoots.filter((node) =>
      getTaskKanbanSurfaceStatus(node?.task) === column.id,
    );
    const visibleCount = countTaskTreeNodes(nodes);
    const childCount = Math.max(0, visibleCount - nodes.length);
    const copyHtml = `
      <div class="ravi-wa-task-column__titleline">
        <strong>${escapeHtml(column.label)}</strong>
        <span class="ravi-wa-task-column__count">${escapeHtml(String(visibleCount))}</span>
      </div>
      <span class="ravi-wa-task-column__summary">
        ${escapeHtml(`${nodes.length} root${nodes.length === 1 ? "" : "s"}${childCount ? ` · ${childCount} subtasks` : ""}`)}
      </span>
    `;
    const legendHtml = `
      <span class="ravi-wa-nav-row__state ravi-wa-nav-row__state--${taskSurfaceClass(column.id)}">${escapeHtml(taskSurfaceLabel(column.id))}</span>
    `;
    const groupedNodes = groupTaskNodesByProject(nodes);
    const listHtml = nodes.length
      ? groupedNodes
          .map((group) => renderTaskProjectCluster(group, currentTaskId))
          .join("")
      : `<p class="ravi-wa-task-column__empty">nenhuma task nesse status agora.</p>`;

    syncElementHtml(shell.copy, copyHtml);
    syncElementHtml(shell.legend, legendHtml);
    syncElementHtml(shell.list, listHtml);
  });
}

function ensureTaskDetailDrawerShell(host) {
  if (!(host instanceof HTMLElement)) return null;
  let shell = host.querySelector(".ravi-wa-task-detail-drawer-shell");
  if (!(shell instanceof HTMLElement)) {
    host.innerHTML = `
      <div
        class="ravi-wa-task-detail-drawer-shell"
        data-ravi-task-detail-drawer="true"
      >
        <button
          type="button"
          class="ravi-wa-task-detail-drawer__backdrop"
          data-ravi-close-task-drawer="true"
          aria-label="Fechar workspace da task"
        ></button>
        <aside
          class="ravi-wa-task-detail-drawer"
          role="complementary"
          aria-labelledby="ravi-wa-task-detail-drawer-title"
        >
          <header class="ravi-wa-task-detail-drawer__header">
            <div class="ravi-wa-task-detail-drawer__copy"></div>
            <div class="ravi-wa-task-detail-drawer__actions"></div>
          </header>
          <div class="ravi-wa-task-detail-pane"></div>
        </aside>
      </div>
    `;
    shell = host.querySelector(".ravi-wa-task-detail-drawer-shell");
  }

  if (!(shell instanceof HTMLElement)) return null;
  return {
    shell,
    backdrop: shell.querySelector(".ravi-wa-task-detail-drawer__backdrop"),
    aside: shell.querySelector(".ravi-wa-task-detail-drawer"),
    copy: shell.querySelector(".ravi-wa-task-detail-drawer__copy"),
    actions: shell.querySelector(".ravi-wa-task-detail-drawer__actions"),
    pane: shell.querySelector(".ravi-wa-task-detail-pane"),
  };
}

function isTaskDetailDrawerInteractionActive(host, taskId) {
  if (!(host instanceof HTMLElement)) return false;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !host.contains(active)) return false;
  const renderedTaskId = host.getAttribute("data-ravi-task-detail-task-id");
  if (taskId && renderedTaskId && renderedTaskId !== taskId) return false;

  const tagName = active.tagName;
  if (tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT") {
    return true;
  }

  return active.getAttribute("contenteditable") === "true";
}

function syncTaskDetailDrawerHost(host, drawerState) {
  if (!(host instanceof HTMLElement)) return;
  const selectedTask = drawerState?.selectedTask || null;
  const task = selectedTask?.task || null;
  const previousTaskId = captureTaskDetailPaneScroll(host);

  if (!taskDetailDrawerOpen || !task) {
    host.innerHTML = "";
    host.removeAttribute("data-ravi-task-detail-task-id");
    return;
  }

  const preserveInteractiveState = isTaskDetailDrawerInteractionActive(
    host,
    task.id,
  );
  if (preserveInteractiveState) {
    return;
  }

  const shell = ensureTaskDetailDrawerShell(host);
  if (!shell) return;

  host.setAttribute("data-ravi-task-detail-task-id", task.id);
  const statusClass = taskStatusClass(task.status);
  const syncingPill = drawerState?.isHydrating
    ? `<span class="ravi-wa-state-pill ravi-wa-state-pill--idle">syncing</span>`
    : "";
  const animate = Boolean(drawerState?.shouldAnimate);
  const drawerSubtitle = [
    formatTaskShortId(task.id),
    taskStatusLabel(task.status),
    formatTaskDurationLabel(task),
  ]
    .filter(Boolean)
    .join(" · ");
  const copyHtml = `
    <span class="ravi-wa-task-detail-drawer__eyebrow">task workspace</span>
    <strong id="ravi-wa-task-detail-drawer-title">${escapeHtml(task.title || task.id)}</strong>
    <span>${escapeHtml(drawerSubtitle || "runtime atual")}</span>
  `;
  const actionsHtml = `
    ${renderTaskDetailHeaderDispatchAction(selectedTask)}
    ${syncingPill}
    <span class="ravi-wa-state-pill ravi-wa-state-pill--${statusClass}">${escapeHtml(taskStatusLabel(task.status))}</span>
    <button
      type="button"
      class="ravi-wa-task-detail-drawer__close"
      data-ravi-close-task-drawer="true"
    >
      fechar
    </button>
  `;

  if (shell.backdrop instanceof HTMLElement) {
    if (animate) {
      shell.backdrop.setAttribute("data-animate-in", "true");
    } else {
      shell.backdrop.removeAttribute("data-animate-in");
    }
  }
  if (shell.aside instanceof HTMLElement) {
    shell.aside.setAttribute(
      "aria-busy",
      drawerState?.isHydrating ? "true" : "false",
    );
    if (animate) {
      shell.aside.setAttribute("data-animate-in", "true");
    } else {
      shell.aside.removeAttribute("data-animate-in");
    }
  }

  syncElementHtml(shell.copy, copyHtml);
  syncElementHtml(shell.actions, actionsHtml);

  if (shell.pane instanceof HTMLElement) {
    shell.pane.setAttribute("data-ravi-task-id", task.id);
    syncElementHtml(shell.pane, renderTaskDetailCard(selectedTask));
  }

  restoreTaskDetailPaneScroll(host, task.id, {
    reset: previousTaskId !== task.id,
  });
}

function renderTasksWorkspace(body) {
  const snapshot = latestTasksSnapshot;
  const allItems = normalizeTaskListItems(snapshot?.items);
  const filterState = getTaskFilterState();
  const items = filterTaskListItems(allItems, filterState);
  const taskRoots = buildTaskHierarchy(items);
  const stats = snapshot?.stats || null;
  const columnStats = buildTaskKanbanColumnStats(items);
  const drawerState = resolveTaskDetailDrawerState({
    selectedTaskId,
    drawerOpen: taskDetailDrawerOpen,
    snapshot,
    cachedSelection: selectedTaskId ? getCachedTaskSelection(selectedTaskId) : null,
  });
  const selectedTask = drawerState.selectedTask || null;
  const selectedTaskKey = drawerState.effectiveTaskId || null;
  const rootCount = taskRoots.length;
  const childCount = Math.max(0, items.length - rootCount);
  const totalRootCount = buildTaskHierarchy(allItems).length;
  const liveCount =
    (columnStats.waiting ?? 0) +
    (columnStats.ready ?? 0) +
    (columnStats.queued ?? 0) +
    (columnStats.working ?? 0) +
    (columnStats.blocked ?? 0);
  const selectedTaskStatusClass = taskSurfaceClass(
    getTaskKanbanSurfaceStatus(selectedTask?.task || null),
  );
  const detailDrawerVisible = drawerState.detailDrawerVisible;
  const selectedTaskValue = selectedTask?.task
    ? formatTaskShortId(selectedTask.task.id)
    : "-";
  const selectedTaskNote = selectedTask?.task
    ? shorten(selectedTask.task.title || selectedTask.task.id, 52)
    : "seleciona uma task para abrir o workspace lateral";
  const shell = ensureTasksWorkspaceShell(body);
  if (!shell) return;

  syncElementHtml(
    shell.toolbarCopy,
    `
      <span class="ravi-wa-tasks-toolbar__eyebrow">task board</span>
      <div class="ravi-wa-tasks-toolbar__titleline">
        <h2>Tasks</h2>
        <span>${escapeHtml(`${items.length}/${allItems.length} visible · ${rootCount}/${totalRootCount} roots · ${childCount} subtasks`)}</span>
      </div>
    `,
  );
  syncElementHtml(
    shell.toolbarStats,
    `
      ${renderTaskOverviewStat({
        label: "total",
        value: stats?.total ?? allItems.length,
        note: `${allItems.length} visible DB rows`,
      })}
      ${renderTaskOverviewStat({
        label: "showing",
        value: items.length,
        note: `live ${liveCount} · roots ${rootCount}`,
        tone: "live",
      })}
      ${renderTaskOverviewStat({
        label: "done",
        value: stats?.done ?? columnStats.done ?? 0,
        note: `failed ${stats?.failed ?? 0} · blocked ${stats?.blocked ?? 0}`,
        tone: "done",
      })}
      ${renderTaskOverviewStat({
        label: "workspace",
        value: selectedTaskValue,
        note: selectedTaskNote,
        tone: selectedTask?.task ? selectedTaskStatusClass : "idle",
      })}
    `,
  );
  if (!(shell.filterbar instanceof HTMLElement && shell.filterbar.contains(document.activeElement))) {
    syncElementHtml(
      shell.filterbar,
      renderTaskFilterControls(allItems, items, filterState),
    );
  }
  syncTaskFilterControls(shell.filterbar, filterState, items.length, allItems.length);
  syncElementHtml(
    shell.statusLine,
    renderTaskFilterStatusLine(allItems, items, columnStats, filterState),
  );
  syncElementHtml(
    shell.noticeSlot,
    sidebarNotice
      ? `
        <section class="ravi-wa-card ravi-wa-notice ravi-wa-notice--${escapeAttribute(sidebarNotice.kind || "info")}">
          <p>${escapeHtml(sidebarNotice.message || "")}</p>
        </section>
      `
      : "",
  );
  syncElementHtml(
    shell.activitySlot,
    "",
  );
  if (shell.layout instanceof HTMLElement) {
    shell.layout.classList.toggle(
      "ravi-wa-tasks-layout--detail-open",
      detailDrawerVisible,
    );
  }

  syncTaskKanbanBoard(
    shell.board,
    taskRoots,
    detailDrawerVisible ? selectedTaskKey : null,
  );
  syncTaskDetailDrawerHost(shell.drawerSlot, {
    ...drawerState,
    shouldAnimate: taskDetailDrawerShouldAnimate,
  });

  if (detailDrawerVisible && taskDetailDrawerShouldAnimate) {
    taskDetailDrawerShouldAnimate = false;
  }
}

function getTaskHierarchyState(snapshot = latestTasksSnapshot) {
  if (!snapshot) {
    lastTaskHierarchySnapshot = snapshot;
    lastTaskHierarchyState = {
      roots: [],
      nodes: new Map(),
      parentByTaskId: new Map(),
    };
    return lastTaskHierarchyState;
  }

  if (snapshot === lastTaskHierarchySnapshot) {
    return lastTaskHierarchyState;
  }

  lastTaskHierarchySnapshot = snapshot;
  lastTaskHierarchyState = createTaskHierarchyState(snapshot?.items);
  return lastTaskHierarchyState;
}

function createTaskHierarchyState(items) {
  const list = normalizeTaskListItems(items);
  const nodes = new Map(list.map((task) => [task.id, { task, children: [] }]));
  const roots = [];
  const parentByTaskId = new Map();

  list.forEach((task) => {
    const node = nodes.get(task.id);
    if (!node) return;

    const parentNode = task?.parentTaskId ? nodes.get(task.parentTaskId) : null;
    if (parentNode) {
      parentByTaskId.set(task.id, parentNode.task.id);
      parentNode.children.push(node);
      return;
    }

    roots.push(node);
  });

  sortTaskTreeByRecency(roots);

  return { roots, nodes, parentByTaskId };
}

function buildTaskHierarchy(items) {
  return createTaskHierarchyState(items).roots;
}

function getTaskLineage(taskId, hierarchyState = getTaskHierarchyState()) {
  const lineage = [];
  let currentTaskId = taskId;

  while (currentTaskId) {
    const node = hierarchyState.nodes.get(currentTaskId);
    if (node?.task) {
      lineage.unshift(node.task);
    }
    currentTaskId = hierarchyState.parentByTaskId.get(currentTaskId) || null;
  }

  return lineage;
}

function countTaskTreeNodes(nodes) {
  return (Array.isArray(nodes) ? nodes : []).reduce(
    (total, node) =>
      total +
      1 +
      countTaskTreeNodes(Array.isArray(node?.children) ? node.children : []),
    0,
  );
}

function compareTasksByRecencyDesc(left, right) {
  return (
    getTaskRecencyTimestamp(right) - getTaskRecencyTimestamp(left) ||
    (toPositiveTaskTimestamp(right?.createdAt) ?? 0) -
      (toPositiveTaskTimestamp(left?.createdAt) ?? 0) ||
    String(left?.id || "").localeCompare(String(right?.id || ""))
  );
}

function getTaskRecencyTimestamp(task) {
  return (
    toPositiveTaskTimestamp(task?.updatedAt) ??
    toPositiveTaskTimestamp(task?.createdAt) ??
    0
  );
}

function sortTaskTreeByRecency(nodes) {
  const sharedSorter = globalThis.RaviWaOverlayTaskPresenter?.sortTaskTreeByRecency;
  if (typeof sharedSorter === "function") {
    return sharedSorter(nodes);
  }

  const list = Array.isArray(nodes) ? nodes : [];
  const latestByNode = new WeakMap();

  const getNodeRecency = (node) => {
    if (!node || typeof node !== "object") return 0;
    const cached = latestByNode.get(node);
    if (typeof cached === "number") {
      return cached;
    }

    let latest = getTaskRecencyTimestamp(node?.task);
    (Array.isArray(node?.children) ? node.children : []).forEach((childNode) => {
      latest = Math.max(latest, getNodeRecency(childNode));
    });
    latestByNode.set(node, latest);
    return latest;
  };

  list.forEach((node) => {
    sortTaskTreeByRecency(Array.isArray(node?.children) ? node.children : []);
  });

  return (
    list.sort(
      (left, right) =>
        getNodeRecency(right) - getNodeRecency(left) ||
        compareTasksByRecencyDesc(left?.task, right?.task),
    )
  );
}

function renderTaskKanbanColumn(column, nodes, currentTaskId) {
  const list = Array.isArray(nodes) ? nodes : [];
  const visibleCount = countTaskTreeNodes(list);
  const childCount = Math.max(0, visibleCount - list.length);
  return `
    <section class="ravi-wa-task-column">
      <div class="ravi-wa-task-column__head">
        <div class="ravi-wa-task-column__copy">
          <div class="ravi-wa-task-column__titleline">
            <strong>${escapeHtml(column.label)}</strong>
            <span class="ravi-wa-task-column__count">${escapeHtml(String(visibleCount))}</span>
          </div>
          <span class="ravi-wa-task-column__summary">
            ${escapeHtml(`${list.length} root${list.length === 1 ? "" : "s"}${childCount ? ` · ${childCount} subtasks` : ""}`)}
          </span>
        </div>
        <div class="ravi-wa-task-column__legend">
          <span class="ravi-wa-nav-row__state ravi-wa-nav-row__state--${taskSurfaceClass(column.id)}">${escapeHtml(taskSurfaceLabel(column.id))}</span>
        </div>
      </div>
      <div class="ravi-wa-task-column__list">
        ${
          list.length
            ? list.map((node) => renderTaskCard(node, currentTaskId)).join("")
            : `<p class="ravi-wa-task-column__empty">nenhuma task nesse status agora.</p>`
        }
      </div>
    </section>
  `;
}

function renderTaskCard(node, currentTaskId) {
  const task = node?.task || null;
  const childNodes = Array.isArray(node?.children) ? node.children : [];
  if (!task) return "";
  const surfaceStatus = getTaskKanbanSurfaceStatus(task);
  const statusClass = taskSurfaceClass(surfaceStatus);
  const priorityClass = taskPriorityClass(task.priority);
  const selected =
    currentTaskId && currentTaskId === task.id ? "true" : "false";
  const readiness = getTaskReadinessState(task);
  const workflow = getTaskWorkflowSummary(task);
  const project = getTaskProjectSummary(task);
  const summary = summarizeTaskCardCopy(task);
  const progress = getTaskDisplayProgress(task, node);
  const progressInfo = describeTaskProgressText(task, null, { node });
  const statusCopy = shorten(describeTaskRuntimeStatus(task), 86);
  const dependencyValue = formatTaskDependencyCompactValue(task);
  const cardCopy =
    surfaceStatus === "waiting" ? statusCopy : summary || statusCopy;
  const primarySessionName = getTaskPrimarySessionName(task);
  const secondaryWorkSession =
    task?.workSessionName && task.workSessionName !== primarySessionName
      ? task.workSessionName
      : null;
  const treeLabel = describeTaskTreeState(node);
  const cardMeta = renderTaskInlineMeta(
    [
      { label: "session", value: primarySessionName || "-" },
      secondaryWorkSession
        ? { label: "work", value: secondaryWorkSession }
        : null,
      { label: "agent", value: task.assigneeAgentId || "-" },
      workflow
        ? {
            label: "wf",
            value: shorten(
              workflow.compactPath || workflow.runTitle || workflow.runId || "workflow",
              34,
            ),
          }
        : null,
      project
        ? {
            label: "proj",
            value: shorten(
              [
                project.slug || project.title,
                project.runtimeStatus ? humanizeTaskWorkflowStatus(project.runtimeStatus) : null,
              ]
                .filter(Boolean)
                .join(" · "),
              34,
            ),
          }
        : null,
      workflow?.nodeStatus
        ? {
            label: "node",
            value: shorten(
              [
                humanizeTaskWorkflowStatus(workflow.nodeStatus),
                workflow.attemptLabel,
              ]
                .filter(Boolean)
                .join(" · "),
              28,
            ),
          }
        : null,
      dependencyValue ? { label: "deps", value: dependencyValue } : null,
      readiness.hasLaunchPlan ? { label: "launch", value: "armed" } : null,
      treeLabel ? { label: "tree", value: treeLabel } : null,
    ],
    { compact: true, className: "ravi-wa-task-card__meta" },
  );

  return `
    <article class="ravi-wa-task-card ravi-wa-task-card--${statusClass}${selected === "true" ? " ravi-wa-task-card--selected" : ""}">
      <button
        type="button"
        class="ravi-wa-task-card__main"
        data-ravi-focus-task="${escapeAttribute(task.id)}"
        aria-pressed="${selected}"
        title="${escapeAttribute(`${task.title} · ${task.id}`)}"
      >
        <span class="ravi-wa-task-card__head">
          <span class="ravi-wa-task-card__identity">
            <span class="ravi-wa-task-card__id">${escapeHtml(formatTaskShortId(task.id))}</span>
          </span>
          <span class="ravi-wa-task-card__eyebrow-aside">
            ${
              project
                ? `<span class="ravi-wa-state-pill ravi-wa-state-pill--${projectStatePillClass(project)}">${escapeHtml(
                    `proj ${project.slug || "linked"}`,
                  )}</span>`
                : ""
            }
            ${
              workflow
                ? `<span class="ravi-wa-state-pill ravi-wa-state-pill--${taskWorkflowStatusClass(workflow.nodeStatus)}">${escapeHtml(
                    `wf ${humanizeTaskWorkflowStatus(workflow.nodeStatus)}`,
                  )}</span>`
                : ""
            }
            <span class="ravi-wa-nav-row__state ravi-wa-nav-row__state--${statusClass}">${escapeHtml(taskSurfaceLabel(surfaceStatus))}</span>
            <span class="ravi-wa-task-card__priority ravi-wa-task-card__priority--${priorityClass}">${escapeHtml(task.priority || "normal")}</span>
          </span>
        </span>
        <strong class="ravi-wa-task-card__title">${escapeHtml(task.title || task.id)}</strong>
        ${cardCopy ? `<p class="ravi-wa-task-card__summary">${escapeHtml(cardCopy)}</p>` : ""}
        ${cardMeta}
        <div class="ravi-wa-task-card__progress">
          <span class="ravi-wa-task-card__progress-main">
            <span class="ravi-wa-task-card__progress-value">${escapeHtml(String(progress))}%</span>
            <span class="ravi-wa-task-card__progress-note${progressInfo.fallback ? " ravi-wa-task-card__progress-note--fallback" : ""}">${escapeHtml(
              shorten(progressInfo.text, 78),
            )}</span>
          </span>
          <span class="ravi-wa-task-card__progress-time">${escapeHtml(formatTaskElapsed(task))}</span>
        </div>
        <div class="ravi-wa-task-card__bar" aria-hidden="true">
          <span style="width: ${progress}%"></span>
        </div>
      </button>
      ${
        childNodes.length
          ? `<div class="ravi-wa-task-card__children">${childNodes
              .map((childNode) => renderTaskChildCard(childNode, currentTaskId))
              .join("")}</div>`
          : ""
      }
    </article>
  `;
}

function renderTaskChildCard(node, currentTaskId, depth = 1) {
  const task = node?.task || null;
  if (!task) return "";

  const childNodes = Array.isArray(node?.children) ? node.children : [];
  const selected =
    currentTaskId && currentTaskId === task.id ? "true" : "false";
  const surfaceStatus = getTaskKanbanSurfaceStatus(task);
  const statusClass = taskSurfaceClass(surfaceStatus);
  const progress = getTaskDisplayProgress(task, node);
  const summary =
    surfaceStatus === "waiting"
      ? describeTaskRuntimeStatus(task)
      : summarizeTaskCardCopy(task) || describeTaskRuntimeStatus(task);
  const workflow = getTaskWorkflowSummary(task);
  const project = getTaskProjectSummary(task);
  const primarySessionName = getTaskPrimarySessionName(task);
  const secondaryWorkSession =
    task?.workSessionName && task.workSessionName !== primarySessionName
      ? task.workSessionName
      : null;
  const dependencyValue = formatTaskDependencyCompactValue(task);
  const childMeta = renderTaskInlineMeta(
    [
      { label: "session", value: primarySessionName || "-" },
      secondaryWorkSession
        ? { label: "work", value: secondaryWorkSession }
        : null,
      { label: "agent", value: task.assigneeAgentId || "-" },
      workflow
        ? {
            label: "wf",
            value: shorten(
              workflow.compactPath || workflow.runTitle || workflow.runId || "workflow",
              32,
            ),
          }
        : null,
      project
        ? {
            label: "proj",
            value: shorten(project.slug || project.title || "linked", 24),
          }
        : null,
      workflow?.nodeStatus
        ? {
            label: "node",
            value: shorten(humanizeTaskWorkflowStatus(workflow.nodeStatus), 20),
          }
        : null,
      dependencyValue ? { label: "deps", value: dependencyValue } : null,
      { label: "priority", value: task.priority || "normal" },
    ],
    { compact: true, className: "ravi-wa-task-child__meta" },
  );

  return `
    <div class="ravi-wa-task-child-wrap${depth > 1 ? " ravi-wa-task-child-wrap--nested" : ""}">
      <button
        type="button"
        class="ravi-wa-task-child ravi-wa-task-child--${statusClass}${selected === "true" ? " ravi-wa-task-child--selected" : ""}"
        data-ravi-focus-task="${escapeAttribute(task.id)}"
        aria-pressed="${selected}"
        title="${escapeAttribute(`${task.title} · ${task.id}`)}"
      >
        <span class="ravi-wa-task-child__titleline">
          <strong>${escapeHtml(task.title || task.id)}</strong>
          <span class="ravi-wa-task-child__badges">
            <span class="ravi-wa-nav-row__state ravi-wa-nav-row__state--${statusClass}">${escapeHtml(taskSurfaceLabel(surfaceStatus))}</span>
            <span class="ravi-wa-task-child__progress-pill">${escapeHtml(String(progress))}%</span>
          </span>
        </span>
        <span class="ravi-wa-task-child__summary">${escapeHtml(shorten(summary, 96))}</span>
        ${childMeta}
        <span class="ravi-wa-task-child__progress">
          <span class="ravi-wa-task-child__progress-bar" aria-hidden="true"><span style="width: ${progress}%"></span></span>
          <span class="ravi-wa-task-child__progress-time">${escapeHtml(formatTaskElapsed(task))}</span>
        </span>
      </button>
      ${
        childNodes.length
          ? `<div class="ravi-wa-task-child__children">${childNodes
              .map((childNode) =>
                renderTaskChildCard(childNode, currentTaskId, depth + 1),
              )
              .join("")}</div>`
          : ""
      }
    </div>
  `;
}

function renderTaskEvents(events) {
  const list = Array.isArray(events)
    ? events
        .filter((event) => event?.type !== "task.comment")
        .slice(-12)
        .reverse()
    : [];
  if (!list.length) {
    return `<p class="ravi-wa-empty">sem eventos de lifecycle dessa task ainda.</p>`;
  }

  return `
    <div class="ravi-wa-task-activity-list">
      ${list
        .map((event) => {
          const kind = taskStatusClass(
            event.type === "task.blocked"
              ? "blocked"
              : event.type === "task.done"
                ? "done"
                : event.type === "task.failed"
                  ? "failed"
                  : event.type === "task.progress"
                    ? "in_progress"
                    : "dispatched",
          );
          const label =
            typeof event.type === "string"
              ? event.type.replace("task.", "")
              : "event";
          const detail = describeTaskEventBody(event);
          const actorLabel = formatTaskActorLabel(
            event.actor,
            event.agentId,
            event.sessionName,
          );
          const progress =
            typeof event.progress === "number"
              ? formatTaskProgressLabel(event.progress)
              : null;
          return `
            <article class="ravi-wa-task-activity ravi-wa-task-activity--${kind}">
              <div class="ravi-wa-task-activity__meta">
                <span class="ravi-wa-nav-row__state ravi-wa-nav-row__state--${kind}">${escapeHtml(label)}</span>
                <strong>${escapeHtml(actorLabel)}</strong>
                <span>${escapeHtml(formatTimestamp(event.createdAt) || "-")}</span>
                ${progress ? `<span>${escapeHtml(progress)}</span>` : ""}
              </div>
              <div class="ravi-wa-task-activity__body${detail.fallback ? " ravi-wa-task-activity__body--fallback" : ""}">${escapeHtml(detail.text)}</div>
            </article>
          `;
        })
        .join("")}
    </div>
  `;
}

function renderTaskDispatchAgentOptions(items, selectedAgentId) {
  const agents = Array.isArray(items) ? items : [];
  if (!agents.length) {
    return `<option value="">Nenhum agent</option>`;
  }
  return agents
    .map((agent) => {
      const agentId = normalizeTaskAgentId(agent?.id) || "";
      const label = agent?.name
        ? `${agentId} · ${agent.name}`
        : agentId || "agent";
      return `<option value="${escapeAttribute(agentId)}"${agentId === selectedAgentId ? " selected" : ""}>${escapeHtml(label)}</option>`;
    })
    .join("");
}

function renderTaskDispatchSessionOptions(items, selectedSessionName) {
  const sessions = Array.isArray(items) ? items : [];
  const normalizedSelected =
    normalizeTaskSessionName(selectedSessionName) || "";
  const options = [
    `<option value=""${normalizedSelected ? "" : " selected"}>Escolhe a sessão dos reports</option>`,
  ];

  sessions.forEach((session) => {
    const sessionName = normalizeTaskSessionName(session?.sessionName) || "";
    if (!sessionName) return;
    const label = [
      sessionName,
      normalizeTaskAgentId(session?.agentId),
      session?.activity ? chipActivityLabel(session.activity) : null,
    ]
      .filter(Boolean)
      .join(" · ");
    options.push(
      `<option value="${escapeAttribute(sessionName)}"${sessionName === normalizedSelected ? " selected" : ""}>${escapeHtml(label || sessionName)}</option>`,
    );
  });

  return options.join("");
}

function renderTaskDetailHeaderDispatchAction(selectedTask) {
  const task = selectedTask?.task || null;
  if (!task) return "";

  const form = resolveTaskDispatchFormState(selectedTask);
  if (!form.dispatch?.allowed) return "";

  const sessionName =
    normalizeTaskSessionName(form.sessionName) || form.defaultSessionName || null;
  const reportToSessionName =
    normalizeTaskSessionName(form.reportToSessionName) || null;
  const note = [
    form.selectedAgentId || "escolhe agent",
    sessionName ? `via ${sessionName}` : "usa session do profile",
    reportToSessionName ? `reports ${reportToSessionName}` : "define reports",
  ].join(" · ");

  return `
    <div class="ravi-wa-task-detail-drawer__dispatch">
      <button
        type="button"
        class="ravi-wa-task-detail-drawer__dispatch-button"
        data-ravi-dispatch-task="${escapeAttribute(task.id)}"
        ${form.canSubmit && !form.isSubmitting ? "" : " disabled"}
      >
        ${escapeHtml(form.isSubmitting ? "despachando..." : "dispatch")}
      </button>
      <span class="ravi-wa-task-detail-drawer__dispatch-note">${escapeHtml(
        shorten(note, 84),
      )}</span>
    </div>
  `;
}

function renderTaskDispatchSection(selectedTask) {
  const task = selectedTask?.task || null;
  if (!task) return "";

  const form = resolveTaskDispatchFormState(selectedTask);
  if (!form.dispatch?.allowed) return "";
  const currentActorSession = getCurrentTaskActorSession();

  return `
    <section class="ravi-wa-card ravi-wa-task-detail-section ravi-wa-task-dispatch">
      <div class="ravi-wa-section-head">
        <h3>dispatch config</h3>
        <span>${escapeHtml(form.defaultSessionName || "runtime action")}</span>
      </div>
      <p class="ravi-wa-task-dispatch__copy">ajusta agent, sessão e reports aqui. o submit fica preso no header do workspace para manter a ação principal sempre ao alcance.</p>
      ${renderTaskInlineMeta(
        [
          form.defaultSessionName
            ? { label: "default session", value: form.defaultSessionName }
            : null,
          form.defaultReportToSessionName
            ? {
                label: "default report",
                value: form.defaultReportToSessionName,
              }
            : null,
          currentActorSession
            ? { label: "actor", value: currentActorSession }
            : null,
          { label: "profile", value: task.profileId || "-" },
        ],
        {
          compact: true,
          className: "ravi-wa-task-dispatch__meta",
        },
      )}
      <div class="ravi-wa-route-form ravi-wa-task-dispatch__form">
        <label class="ravi-wa-field">
          <span>agent destino</span>
          <select id="ravi-wa-task-dispatch-agent">
            ${renderTaskDispatchAgentOptions(form.agents, form.selectedAgentId)}
          </select>
        </label>
        <label class="ravi-wa-field">
          <span>sessão</span>
          <input
            id="ravi-wa-task-dispatch-session"
            type="text"
            placeholder="${escapeAttribute(form.defaultSessionName || "deixa vazio pra usar o profile")}"
            value="${escapeAttribute(form.sessionName)}"
          />
        </label>
        <label class="ravi-wa-field ravi-wa-task-dispatch__field--full">
          <span>reports para</span>
          <select id="ravi-wa-task-dispatch-report-session">
            ${renderTaskDispatchSessionOptions(
              form.sessions,
              form.reportToSessionName,
            )}
          </select>
        </label>
      </div>
      ${
        form.agents.length
          ? ""
          : `<p class="ravi-wa-empty">nenhum agent disponível no runtime para receber essa task.</p>`
      }
      ${
        form.sessions.length
          ? ""
          : `<p class="ravi-wa-empty">nenhuma sessão disponível para receber os reports dessa task.</p>`
      }
    </section>
  `;
}

function renderTaskDetailDrawer(drawerState) {
  const selectedTask = drawerState?.selectedTask || null;
  const task = selectedTask?.task || null;
  if (!taskDetailDrawerOpen || !task) return "";

  const statusClass = taskStatusClass(task.status);
  const animateAttribute = drawerState?.shouldAnimate
    ? ` data-animate-in="true"`
    : "";
  const syncingPill = drawerState?.isHydrating
    ? `<span class="ravi-wa-state-pill ravi-wa-state-pill--idle">syncing</span>`
    : "";
  const drawerSubtitle = [
    formatTaskShortId(task.id),
    taskStatusLabel(task.status),
    formatTaskDurationLabel(task),
  ]
    .filter(Boolean)
    .join(" · ");

  return `
    <div class="ravi-wa-task-detail-drawer-shell" data-ravi-task-detail-drawer="true">
      <button
        type="button"
        class="ravi-wa-task-detail-drawer__backdrop"
        data-ravi-close-task-drawer="true"
        aria-label="Fechar workspace da task"
        ${animateAttribute}
      ></button>
      <aside
        class="ravi-wa-task-detail-drawer"
        role="complementary"
        aria-labelledby="ravi-wa-task-detail-drawer-title"
        aria-busy="${drawerState?.isHydrating ? "true" : "false"}"
        ${animateAttribute}
      >
        <header class="ravi-wa-task-detail-drawer__header">
          <div class="ravi-wa-task-detail-drawer__copy">
            <span class="ravi-wa-task-detail-drawer__eyebrow">task workspace</span>
            <strong id="ravi-wa-task-detail-drawer-title">${escapeHtml(task.title || task.id)}</strong>
            <span>${escapeHtml(drawerSubtitle || "runtime atual")}</span>
          </div>
          <div class="ravi-wa-task-detail-drawer__actions">
            ${renderTaskDetailHeaderDispatchAction(selectedTask)}
            ${syncingPill}
            <span class="ravi-wa-state-pill ravi-wa-state-pill--${statusClass}">${escapeHtml(taskStatusLabel(task.status))}</span>
            <button
              type="button"
              class="ravi-wa-task-detail-drawer__close"
              data-ravi-close-task-drawer="true"
            >
              fechar
            </button>
          </div>
        </header>
        <div class="ravi-wa-task-detail-pane" data-ravi-task-id="${escapeAttribute(task.id)}">
          ${renderTaskDetailCard(selectedTask)}
        </div>
      </aside>
    </div>
  `;
}

function renderTaskDetailCard(selectedTask) {
  const task = selectedTask?.task || null;
  if (!task) {
    return `
      <section class="ravi-wa-card ravi-wa-task-detail-pane__empty">
        <p>seleciona uma task para abrir o workspace lateral e trabalhar nela sem sair do overlay.</p>
      </section>
    `;
  }

  const activeAssignment = selectedTask?.activeAssignment || null;
  const assignments = Array.isArray(selectedTask?.assignments)
    ? selectedTask.assignments
    : [];
  const parentTask = selectedTask?.parentTask || null;
  const childTasks = Array.isArray(selectedTask?.childTasks)
    ? selectedTask.childTasks
    : [];
  const comments = Array.isArray(selectedTask?.comments)
    ? selectedTask.comments
    : [];
  const lifecycleEvents = Array.isArray(selectedTask?.events)
    ? selectedTask.events.filter((event) => event?.type !== "task.comment")
    : [];
  const taskDocument = selectedTask?.taskDocument || null;
  const frontmatter = taskDocument?.frontmatter || null;
  const worktreeLabel = getTaskWorktreeLabel(task);
  const statusClass = taskStatusClass(task.status);
  const taskNode = resolveTaskHierarchyNode(task?.id);
  getTaskWorkspaceSectionState(task.id);
  const rawProgress = clampTaskProgressValue(task?.progress ?? 0);
  const progress = getTaskDisplayProgress(task, taskNode);
  const progressInfo = describeTaskProgressText(task, lifecycleEvents, {
    node: taskNode,
  });
  const frontmatterStatus = frontmatter?.status || null;
  const frontmatterProgress =
    typeof frontmatter?.progress === "number" ? frontmatter.progress : null;
  const docPath =
    taskDocument?.path || (task.taskDir ? `${task.taskDir}/TASK.md` : null);
  const taskDir = taskDocument?.taskDir || task.taskDir || null;
  const frontmatterChips = [
    frontmatter?.priority ? `priority ${frontmatter.priority}` : null,
    frontmatter?.summary ? `summary ${shorten(frontmatter.summary, 48)}` : null,
    frontmatter?.blockerReason
      ? `blocker ${shorten(frontmatter.blockerReason, 48)}`
      : null,
  ].filter(Boolean);
  const taskArtifacts = task?.artifacts || null;
  const artifactItems = Array.isArray(taskArtifacts?.items)
    ? taskArtifacts.items
    : [];
  const primaryArtifact = taskArtifacts?.primary || null;
  const supportingArtifacts = artifactItems.filter(
    (artifact) => artifact && artifact.role !== "primary",
  );
  const primaryArtifactDisplayPath = formatTaskArtifactDisplayPath(
    primaryArtifact,
  );
  const primaryArtifactCopyValue = formatTaskArtifactCopyValue(primaryArtifact);
  const workspaceSessionRecord =
    resolveTaskWorkspacePrimarySessionRecord(selectedTask);
  const workspaceSessionLive = workspaceSessionRecord?.sessionKey
    ? findSessionByKey(workspaceSessionRecord.sessionKey)
    : null;
  const reportSessionRecord =
    resolveTaskWorkspaceReportSessionRecord(selectedTask);
  const lineage = getTaskLineage(task.id);
  const dispatchForm = resolveTaskDispatchFormState(selectedTask);
  const readinessView = resolveTaskReadinessView(selectedTask, {
    dispatchForm,
    activeAssignment,
  });
  const workflowSummary = getTaskWorkflowSummary(task);
  const projectSummary = getTaskProjectSummary(task);
  const heroSummary =
    task.summary ||
    task.blockerReason ||
    (readinessView.state === "waiting" ? readinessView.title : null) ||
    summarizeTaskCardCopy(task) ||
    "sem resumo ainda";
  const taskSignal = task.blockerReason || task.summary || null;
  const taskSignalLabel = task.blockerReason ? "blocker" : "summary";
  const taskSignalClass = task.blockerReason ? "blocked" : "summary";
  const runtimeStatusTitle = describeTaskRuntimeStatus(task, activeAssignment);
  const documentStatusTitle = describeTaskDocumentStatus(frontmatter);
  const primarySessionName = getTaskPrimarySessionName(task, activeAssignment);
  const secondaryWorkSession =
    task?.workSessionName && task.workSessionName !== primarySessionName
      ? task.workSessionName
      : null;
  const hierarchyLabel = parentTask
    ? `child de ${formatTaskShortId(parentTask.id)}`
    : task.parentTaskId
      ? `child de ${formatTaskShortId(task.parentTaskId)}`
      : childTasks.length
        ? `${childTasks.length} child${childTasks.length === 1 ? "" : "ren"}`
        : "task raiz";
  const runtimeFacts = [
    {
      label: "created by",
      value: formatTaskActorLabel(
        task.createdBy,
        task.createdByAgentId,
        task.createdBySessionName,
      ),
    },
    {
      label: "active assignment",
      value: activeAssignment
        ? `${activeAssignment.status} · ${formatTaskActorLabel(null, activeAssignment.agentId, activeAssignment.sessionName)}`
        : "none",
    },
    {
      label: "report to",
      value:
        activeAssignment?.reportToSessionName || task.reportToSessionName || "-",
    },
    {
      label: "report on",
      value: formatTaskReportEventsLabel(
        activeAssignment?.reportEvents || task.reportEvents,
      ),
    },
    { label: "duration", value: formatTaskElapsed(task) },
    { label: "updated at", value: formatTimestamp(task.updatedAt) || "-" },
    { label: "created at", value: formatTimestamp(task.createdAt) || "-" },
    {
      label: "dispatched at",
      value: formatTimestamp(task.dispatchedAt) || "-",
    },
    { label: "started at", value: formatTimestamp(task.startedAt) || "-" },
    { label: "completed at", value: formatTimestamp(task.completedAt) || "-" },
    { label: "worktree", value: worktreeLabel || "-" },
  ];
  const quickActionNote = [
    workspaceSessionRecord?.sessionName
      ? `sessão ${workspaceSessionRecord.sessionName}`
      : primarySessionName
        ? `sessão ${primarySessionName}`
        : "sem sessão do runtime resolvida",
    reportSessionRecord?.sessionName
      ? `reports ${reportSessionRecord.sessionName}`
      : activeAssignment?.reportToSessionName || task.reportToSessionName
        ? `reports ${
            activeAssignment?.reportToSessionName || task.reportToSessionName
          }`
        : "sem report target",
    workflowSummary
      ? `workflow ${shorten(
          workflowSummary.compactPath ||
            workflowSummary.runTitle ||
            workflowSummary.runId ||
            "linked",
          44,
        )}`
      : "sem workflow ligado",
    projectSummary
      ? `project ${projectSummary.slug || projectSummary.title}`
      : "sem project ligado",
    primaryArtifactDisplayPath
      ? `artifact ${shorten(primaryArtifactDisplayPath, 44)}`
      : "sem artifact primário surfaced",
  ]
    .filter(Boolean)
    .join(" · ");
  const quickActions = [
    workspaceSessionRecord
      ? `
        <button
          type="button"
          data-ravi-task-open-session="${escapeAttribute(
            workspaceSessionRecord.sessionKey,
          )}"
        >
          abrir sessão
        </button>
      `
      : "",
    workspaceSessionLive?.chatId
      ? `
        <button
          type="button"
          data-ravi-open-chat="${escapeAttribute(
            workspaceSessionLive.sessionKey,
          )}"
        >
          abrir chat
        </button>
      `
      : "",
    `
      <button
        type="button"
        data-ravi-task-copy-value="${escapeAttribute(
          buildTaskWorkspaceContextCopy(selectedTask),
        )}"
        data-ravi-task-copy-label="contexto da task"
      >
        copiar contexto
      </button>
    `,
    primaryArtifactCopyValue
      ? `
        <button
          type="button"
          data-ravi-task-copy-value="${escapeAttribute(primaryArtifactCopyValue)}"
          data-ravi-task-copy-label="artifact primário"
        >
          copiar artifact
        </button>
      `
      : "",
  ]
    .filter(Boolean)
    .join("");
  const nextMoveContent = `
    ${renderTaskInlineMeta(
      [
        { label: "profile", value: task.profileId || "-" },
        { label: "session", value: primarySessionName || "-" },
        reportSessionRecord?.sessionName || activeAssignment?.reportToSessionName
          ? {
              label: "report",
              value:
                reportSessionRecord?.sessionName ||
                activeAssignment?.reportToSessionName ||
                task.reportToSessionName,
            }
          : null,
        workflowSummary
          ? {
              label: "workflow",
              value: shorten(
                workflowSummary.compactPath ||
                  workflowSummary.runTitle ||
                  workflowSummary.runId ||
                  "linked",
                46,
              ),
            }
          : null,
        workflowSummary?.nodeStatus
          ? {
              label: "node",
              value: [
                humanizeTaskWorkflowStatus(workflowSummary.nodeStatus),
                workflowSummary.attemptLabel,
              ]
                .filter(Boolean)
                .join(" · "),
            }
          : null,
        projectSummary
          ? {
              label: "project",
              value: shorten(
                [
                  projectSummary.slug || projectSummary.title,
                  projectSummary.runtimeStatus
                    ? humanizeTaskWorkflowStatus(projectSummary.runtimeStatus)
                    : projectSummary.status
                      ? humanizeProjectStatus(projectSummary.status)
                      : null,
                ]
                  .filter(Boolean)
                  .join(" · "),
                46,
              ),
            }
          : null,
        worktreeLabel ? { label: "worktree", value: worktreeLabel } : null,
        primaryArtifactDisplayPath
          ? { label: "artifact", value: shorten(primaryArtifactDisplayPath, 46) }
          : null,
      ],
      { compact: true },
    )}
    <div class="ravi-wa-task-status-grid">
      ${renderTaskStatusPanel({
        eyebrow: "runtime status",
        status: task.status,
        title: runtimeStatusTitle,
        detail:
          rawProgress !== progress
            ? `raw ${task.status} · task ${rawProgress}% · agregado ${progress}%`
            : `raw ${task.status} · progress ${progress}%`,
        meta: formatTaskDurationLabel(task),
      })}
      ${renderTaskStatusPanel({
        eyebrow: "TASK.md status",
        status: frontmatterStatus,
        title: documentStatusTitle,
        detail: frontmatter
          ? frontmatterStatus
            ? `frontmatter ${frontmatterStatus}${frontmatterProgress !== null ? ` · ${frontmatterProgress}%` : ""}`
            : frontmatterProgress !== null
              ? `TASK.md progress ${frontmatterProgress}% sem campo de status`
              : "TASK.md presente, mas sem campo de status no frontmatter"
          : "TASK.md ainda nao chegou nesse snapshot",
        meta: taskDocument ? "bridge document snapshot" : "runtime snapshot only",
      })}
    </div>
    ${renderTaskStatusSyncBanner(task, frontmatter, rawProgress)}
  `;
  const workflowContent = workflowSummary
    ? `
      ${renderTaskInlineMeta(
        [
          {
            label: "workflow",
            value:
              workflowSummary.runTitle ||
              workflowSummary.specTitle ||
              workflowSummary.runId ||
              "-",
          },
          workflowSummary.nodeKey
            ? { label: "node", value: workflowSummary.nodeKey }
            : null,
          workflowSummary.nodeStatus
            ? {
                label: "node status",
                value: humanizeTaskWorkflowStatus(workflowSummary.nodeStatus),
              }
            : null,
          workflowSummary.runStatus
            ? {
                label: "run status",
                value: humanizeTaskWorkflowStatus(workflowSummary.runStatus),
              }
            : null,
          workflowSummary.attemptLabel
            ? { label: "attempt", value: workflowSummary.attemptLabel }
            : null,
        ],
        { compact: true },
      )}
      ${renderTaskFactGrid([
        {
          label: "workflow run",
          value: workflowSummary.runId || "-",
          monospace: Boolean(workflowSummary.runId),
        },
        {
          label: "workflow spec",
          value: workflowSummary.specId || "-",
          monospace: Boolean(workflowSummary.specId),
        },
        {
          label: "node label",
          value: workflowSummary.nodeLabel || workflowSummary.nodeKey || "-",
        },
        { label: "node kind", value: workflowSummary.nodeKind || "-" },
        {
          label: "requirement",
          value: workflowSummary.nodeRequirement || "-",
        },
        {
          label: "release mode",
          value: workflowSummary.nodeReleaseMode || "-",
        },
        {
          label: "current task",
          value: workflowSummary.currentTaskId || "-",
          monospace: Boolean(workflowSummary.currentTaskId),
        },
      ])}
      <p class="ravi-wa-task-workspace-actions__note">
        ${
          workflowSummary.waitingOnLabel
            ? escapeHtml(`waiting on ${workflowSummary.waitingOnLabel}`)
            : workflowSummary.isCurrentTask
              ? "essa task é a attempt atual desse workflow node."
              : escapeHtml(
                  `essa task é uma attempt histórica; current task ${
                    workflowSummary.currentTaskId || "nao definida"
                  }.`,
                )
        }
      </p>
    `
    : `<p class="ravi-wa-empty">essa task ainda não pertence a nenhum workflow run.</p>`;
  const projectContent = projectSummary
    ? `
      ${renderTaskInlineMeta(
        [
          {
            label: "project",
            value: projectSummary.title,
          },
          projectSummary.runtimeStatus
            ? {
                label: "runtime",
                value: humanizeTaskWorkflowStatus(projectSummary.runtimeStatus),
              }
            : null,
          projectSummary.status
            ? {
                label: "status",
                value: humanizeProjectStatus(projectSummary.status),
              }
            : null,
          projectSummary.workflowCount
            ? { label: "workflows", value: projectSummary.workflowCount }
            : null,
          projectSummary.lastSignalAt
            ? {
                label: "signal",
                value: formatTimestamp(projectSummary.lastSignalAt) || "-",
              }
            : null,
        ],
        { compact: true },
      )}
      <div class="ravi-wa-task-workspace-grid">
        <div class="ravi-wa-task-workspace-panel">
          <div class="ravi-wa-section-head">
            <h3>project context</h3>
            <span>${escapeHtml(projectSummary.slug || "linked project")}</span>
          </div>
          ${renderTaskFactGrid([
            {
              label: "summary",
              value: projectSummary.summary || "-",
            },
            {
              label: "next step",
              value: projectSummary.nextStep || "-",
            },
            {
              label: "workflow lead",
              value:
                projectSummary.hottestWorkflowTitle ||
                projectSummary.workflowRunTitle ||
                "-",
            },
            {
              label: "task lead",
              value:
                projectSummary.hottestTaskTitle ||
                projectSummary.hottestTaskId ||
                "-",
              monospace: Boolean(projectSummary.hottestTaskId),
            },
          ])}
        </div>
        <div class="ravi-wa-task-workspace-panel">
          <div class="ravi-wa-section-head">
            <h3>hot path</h3>
            <span>${escapeHtml(projectSummary.runtimeStatus ? humanizeTaskWorkflowStatus(projectSummary.runtimeStatus) : "no runtime")}</span>
          </div>
          ${renderTaskFactGrid([
            {
              label: "workflow",
              value:
                projectSummary.hottestWorkflowTitle ||
                projectSummary.hottestWorkflowRunId ||
                "-",
            },
            {
              label: "node",
              value:
                projectSummary.hottestNodeLabel ||
                projectSummary.hottestNodeKey ||
                "-",
            },
            {
              label: "task",
              value: buildTaskProjectLead(projectSummary),
            },
          ])}
        </div>
      </div>
    `
    : `<p class="ravi-wa-empty">essa task ainda não pertence a nenhum project.</p>`;
  const lineageContent = `
    ${renderTaskLineageTrail(lineage, task.id)}
    <div class="ravi-wa-task-workspace-grid">
      <div class="ravi-wa-task-workspace-panel">
        <div class="ravi-wa-section-head">
          <h3>parent</h3>
          <span>${escapeHtml(parentTask || task.parentTaskId ? "1 upstream" : "root task")}</span>
        </div>
        ${
          parentTask
            ? renderTaskRelationCard(parentTask)
            : task.parentTaskId
              ? `<p class="ravi-wa-task-relations__empty">parent ${escapeHtml(formatTaskShortId(task.parentTaskId))} fora do snapshot atual.</p>`
              : `<p class="ravi-wa-empty">sem parent task.</p>`
        }
      </div>
      <div class="ravi-wa-task-workspace-panel">
        <div class="ravi-wa-section-head">
          <h3>children</h3>
          <span>${escapeHtml(`${childTasks.length} downstream`)}</span>
        </div>
        ${
          childTasks.length
            ? `<div class="ravi-wa-task-relations__list">${childTasks
                .map((childTask) => renderTaskRelationCard(childTask))
                .join("")}</div>`
            : `<p class="ravi-wa-empty">sem child tasks vinculadas.</p>`
        }
      </div>
    </div>
  `;
  const artifactsContent = `
    ${renderTaskInlineMeta(
      [
        taskArtifacts?.workspaceRoot
          ? {
              label: "workspace",
              value: shorten(taskArtifacts.workspaceRoot, 40),
              monospace: true,
            }
          : null,
        { label: "surfaced", value: artifactItems.length || 0 },
        primaryArtifact?.label
          ? { label: "primary", value: primaryArtifact.label }
          : null,
      ],
      { compact: true },
    )}
    <div class="ravi-wa-task-artifacts">
      <div class="ravi-wa-task-artifacts__primary">
        ${renderTaskArtifactCard(primaryArtifact, { emphasis: true })}
      </div>
      <div class="ravi-wa-task-artifacts__list">
        ${
          supportingArtifacts.length
            ? supportingArtifacts
                .map((artifact) => renderTaskArtifactCard(artifact))
                .join("")
            : `<p class="ravi-wa-empty">sem supporting artifacts adicionais no snapshot atual.</p>`
        }
      </div>
    </div>
  `;
  const activityContent = `
    <div class="ravi-wa-task-workspace-grid">
      <div class="ravi-wa-task-workspace-panel">
        <div class="ravi-wa-section-head">
          <h3>comments</h3>
          <span>${escapeHtml(String(comments.length))}</span>
        </div>
        ${renderTaskComments(comments)}
      </div>
      <div class="ravi-wa-task-workspace-panel">
        <div class="ravi-wa-section-head">
          <h3>lifecycle</h3>
          <span>${escapeHtml(String(lifecycleEvents.length))}</span>
        </div>
        ${renderTaskEvents(selectedTask?.events)}
      </div>
    </div>
  `;
  const detailsContent = `
    <div class="ravi-wa-task-workspace-grid">
      <div class="ravi-wa-task-workspace-panel">
        <div class="ravi-wa-section-head">
          <h3>runtime</h3>
          <span>${escapeHtml(activeAssignment?.status || "no active assignment")}</span>
        </div>
        ${renderTaskFactGrid(runtimeFacts)}
      </div>
      <div class="ravi-wa-task-workspace-panel">
        <div class="ravi-wa-section-head">
          <h3>task document</h3>
          <span>${escapeHtml(taskDocument ? "TASK.md synced" : "runtime path only")}</span>
        </div>
        ${
          docPath
            ? `<div class="ravi-wa-task-path">${escapeHtml(docPath)}</div>`
            : `<p class="ravi-wa-empty">TASK.md ainda nao foi materializado no runtime.</p>`
        }
        ${
          frontmatterChips.length || taskDir
            ? `
          ${renderTaskInlineMeta(
            [
              taskDir
                ? {
                    label: "task dir",
                    value: shorten(taskDir, 52),
                    monospace: true,
                  }
                : null,
              ...frontmatterChips.map((chip) => ({
                label: "frontmatter",
                value: chip,
              })),
            ],
            { compact: true },
          )}
        `
            : ""
        }
        ${renderTaskFactGrid([
          { label: "task dir", value: taskDir || "-", monospace: true },
        ])}
      </div>
    </div>
    <div class="ravi-wa-task-workspace-panel">
      <div class="ravi-wa-section-head">
        <h3>assignments</h3>
        <span>${escapeHtml(String(assignments.length))}</span>
      </div>
      ${renderTaskAssignments(assignments, activeAssignment)}
    </div>
  `;

  return `
    <section class="ravi-wa-card ravi-wa-task-detail-hero-card">
      <div class="ravi-wa-task-detail-hero__eyebrow">
        <span class="ravi-wa-task-detail-hero__label">task workspace</span>
        <div class="ravi-wa-task-detail-hero__badges">
          <span class="ravi-wa-task-card__id">${escapeHtml(formatTaskShortId(task.id))}</span>
          <span class="ravi-wa-state-pill ravi-wa-state-pill--${statusClass}">${escapeHtml(taskStatusLabel(task.status))}</span>
          ${
            workflowSummary
              ? `<span class="ravi-wa-state-pill ravi-wa-state-pill--${taskWorkflowStatusClass(workflowSummary.nodeStatus)}">${escapeHtml(
                  `wf ${humanizeTaskWorkflowStatus(workflowSummary.nodeStatus)}`,
                )}</span>`
              : ""
          }
          ${
            projectSummary
              ? `<span class="ravi-wa-state-pill ravi-wa-state-pill--${projectStatePillClass(projectSummary)}">${escapeHtml(
                  `proj ${projectSummary.slug || "linked"}`,
                )}</span>`
              : ""
          }
          ${
            readinessView.state === "waiting"
              ? `<span class="ravi-wa-state-pill ravi-wa-state-pill--waiting">waiting</span>`
              : readinessView.totalDependencies > 0
                ? `<span class="ravi-wa-state-pill ravi-wa-state-pill--ready">gate clear</span>`
                : ""
          }
          <span class="ravi-wa-task-card__priority ravi-wa-task-card__priority--${taskPriorityClass(task.priority)}">${escapeHtml(
            task.priority || "normal",
          )}</span>
        </div>
      </div>
      <div class="ravi-wa-task-detail-hero__top">
        <div class="ravi-wa-task-detail-hero__copy">
          <h3>${escapeHtml(task.title || task.id)}</h3>
          <p>${escapeHtml(heroSummary)}</p>
        </div>
        <div class="ravi-wa-task-detail-hero__status">
          <span class="ravi-wa-task-detail-hero__progress">${escapeHtml(String(progress))}%</span>
          <span>${escapeHtml(formatTaskDurationLabel(task))}</span>
        </div>
      </div>
      ${renderTaskInlineMeta(
        [
          { label: "id", value: task.id, monospace: true },
          { label: "profile", value: task.profileId || "-" },
          { label: "session", value: primarySessionName || "-" },
          secondaryWorkSession
            ? { label: "work", value: secondaryWorkSession }
            : null,
          {
            label: "agent",
            value: task.assigneeAgentId || activeAssignment?.agentId || "-",
          },
          reportSessionRecord?.sessionName || activeAssignment?.reportToSessionName
            ? {
                label: "report",
                value:
                  reportSessionRecord?.sessionName ||
                  activeAssignment?.reportToSessionName ||
                  task.reportToSessionName,
              }
            : null,
          workflowSummary
            ? {
                label: "workflow",
                value: shorten(
                  workflowSummary.compactPath ||
                    workflowSummary.runTitle ||
                    workflowSummary.runId ||
                    "linked",
                  44,
                ),
              }
            : null,
          workflowSummary?.nodeStatus
            ? {
                label: "node",
                value: [
                  humanizeTaskWorkflowStatus(workflowSummary.nodeStatus),
                  workflowSummary.attemptLabel,
                ]
                  .filter(Boolean)
                  .join(" · "),
              }
            : null,
          projectSummary
            ? {
                label: "project",
                value: shorten(
                  [
                    projectSummary.slug || projectSummary.title,
                    projectSummary.runtimeStatus
                      ? humanizeTaskWorkflowStatus(projectSummary.runtimeStatus)
                      : projectSummary.status
                        ? humanizeProjectStatus(projectSummary.status)
                        : null,
                  ]
                    .filter(Boolean)
                    .join(" · "),
                  42,
                ),
              }
            : null,
          readinessView.state === "waiting" || readinessView.totalDependencies > 0
            ? { label: "readiness", value: readinessView.note }
            : null,
          { label: "tree", value: hierarchyLabel },
          primaryArtifactDisplayPath
            ? { label: "artifact", value: shorten(primaryArtifactDisplayPath, 42) }
            : null,
          worktreeLabel ? { label: "worktree", value: worktreeLabel } : null,
        ],
        { className: "ravi-wa-task-detail-hero__meta" },
      )}
      <div class="ravi-wa-task-workspace-actions">
        ${quickActions}
      </div>
      <p class="ravi-wa-task-workspace-actions__note">${escapeHtml(
        quickActionNote,
      )}</p>
      <div class="ravi-wa-task-detail-progress">
        <div class="ravi-wa-task-detail-progress__head">
          <span>progress ${escapeHtml(String(progress))}%</span>
          <span>${escapeHtml(formatTaskDurationLabel(task))}</span>
        </div>
        <div class="ravi-wa-task-detail-progress__bar" aria-hidden="true">
          <span style="width: ${progress}%"></span>
        </div>
        <p class="ravi-wa-task-detail-progress__copy${progressInfo.fallback ? " ravi-wa-task-detail-progress__copy--fallback" : ""}">
          ${escapeHtml(shorten(progressInfo.text, 160))}
        </p>
      </div>
    </section>

    ${
      taskSignal
        ? `
      <section class="ravi-wa-card ravi-wa-task-callout ravi-wa-task-callout--${taskSignalClass}">
        <span class="ravi-wa-task-callout__label">${escapeHtml(taskSignalLabel)}</span>
        <p>${escapeHtml(taskSignal)}</p>
      </section>
    `
        : ""
    }

    ${renderTaskWorkspaceSection({
      taskId: task.id,
      title: "next move",
      note:
        readinessView.state === "waiting"
          ? readinessView.note
          : dispatchForm?.dispatch?.allowed
            ? "ready to dispatch"
            : activeAssignment?.status || taskStatusLabel(task.status),
      content: nextMoveContent,
      className: "ravi-wa-task-workspace-section--next",
    })}

    ${renderTaskWorkspaceSection({
      taskId: task.id,
      sectionId: "readiness",
      title: "readiness",
      note: readinessView.note,
      content: renderTaskReadinessContent(readinessView),
    })}

    ${renderTaskWorkspaceSection({
      taskId: task.id,
      sectionId: "workflow",
      title: "workflow",
      note: workflowSummary
        ? shorten(
            workflowSummary.compactPath ||
              workflowSummary.runTitle ||
              workflowSummary.runId ||
              "linked",
            72,
          )
        : "sem workflow ligado",
      content: workflowContent,
    })}

    ${renderTaskWorkspaceSection({
      taskId: task.id,
      sectionId: "project",
      title: "project",
      note: projectSummary
        ? shorten(
            [
              projectSummary.slug || projectSummary.title,
              buildTaskProjectLead(projectSummary),
            ]
              .filter(Boolean)
              .join(" · "),
            72,
          )
        : "sem project ligado",
      content: projectContent,
    })}

    ${renderTaskDispatchSection(selectedTask)}

    ${renderTaskWorkspaceSection({
      taskId: task.id,
      title: "lineage",
      note: `${lineage.length} steps · ${childTasks.length} children`,
      content: lineageContent,
    })}

    ${renderTaskWorkspaceSection({
      taskId: task.id,
      title: "artifacts",
      note: `${artifactItems.length} surfaced`,
      content: artifactsContent,
    })}

    ${renderTaskWorkspaceSection({
      taskId: task.id,
      sectionId: "instructions",
      title: "instructions",
      note: task.instructions ? "runtime body" : "empty",
      content: `
        <div class="ravi-wa-task-copy ravi-wa-task-copy--flush">
          <pre>${escapeHtml(task.instructions || "sem instructions no runtime.")}</pre>
        </div>
      `,
    })}

    ${renderTaskWorkspaceSection({
      taskId: task.id,
      sectionId: "activity",
      title: "activity",
      note: `${comments.length} comments · ${lifecycleEvents.length} events`,
      content: activityContent,
    })}

    ${renderTaskWorkspaceSection({
      taskId: task.id,
      sectionId: "details",
      title: "runtime details",
      note: `${assignments.length} assignments · ${taskDocument ? "TASK.md" : "runtime only"}`,
      content: detailsContent,
    })}
  `;
}

function eventKindToActivity(kind) {
  const raw = String(kind || "").toLowerCase();
  if (/fail|error|dropped|blocked|timeout|interrupt/.test(raw)) {
    return "blocked";
  }
  if (/approval/.test(raw)) {
    return "awaiting_approval";
  }
  if (/compact/.test(raw)) {
    return "compacting";
  }
  if (/response|assistant|delivery|emit|outbound/.test(raw)) {
    return "streaming";
  }
  if (/channel|message|route|prompt|dispatch|runtime|adapter|tool|command|exec|presence/.test(raw)) {
    return "thinking";
  }

  switch (kind) {
    case "stream":
      return "streaming";
    case "approval":
      return "awaiting_approval";
    case "tool":
    case "prompt":
    case "runtime":
      return "thinking";
    case "response":
      return "streaming";
    default:
      return "idle";
  }
}

function filterCockpitSessions(items) {
  const list = Array.isArray(items) ? items : [];
  const needle = normalizeLookupToken(sidebarFilter);
  if (!needle) return list;
  const taskHierarchyState = getTaskHierarchyState();
  return list.filter((session) => {
    const taskMatch = resolveTaskSessionMatch(session);
    const lineage = taskMatch?.task?.id
      ? getTaskLineage(taskMatch.task.id, taskHierarchyState)
      : [];
    return [
      session.displayName,
      session.subject,
      session.chatId,
      session.sessionName,
      session.agentId,
      session.channel,
      taskMatch?.task?.id,
      taskMatch?.task?.title,
      taskMatch?.task?.assigneeAgentId,
      taskMatch?.task?.assigneeSessionName,
      taskMatch?.task?.workSessionName,
      taskMatch?.note?.text,
      ...lineage.map((task) => task?.title),
      ...lineage.map((task) => task?.id),
    ]
      .map(normalizeLookupToken)
      .some((value) => value && value.includes(needle));
  });
}

function hasSessionWithKey(items, session) {
  if (!session?.sessionKey || !Array.isArray(items)) return false;
  return items.some((item) => item?.sessionKey === session.sessionKey);
}

function ensureSessionInList(items, session) {
  const list = Array.isArray(items) ? items : [];
  if (!session?.sessionKey || hasSessionWithKey(list, session)) return list;
  return [session, ...list];
}

function filterOmniInstances(items) {
  const list = Array.isArray(items) ? items : [];
  const needle = normalizeLookupToken(omniFilter);
  if (!needle) return list;
  return list.filter((instance) =>
    [
      instance.name,
      instance.profileName,
      instance.phone,
      instance.ownerIdentifier,
      instance.channel,
    ]
      .map(normalizeLookupToken)
      .some((value) => value && value.includes(needle)),
  );
}

function filterOmniAgents(items) {
  return Array.isArray(items) ? items : [];
}

function filterOmniChats(items) {
  const list = Array.isArray(items) ? items : [];
  const needle = normalizeLookupToken(omniFilter);
  const filtered = !needle
    ? list
    : list.filter((chat) =>
        [chat.name, chat.externalId, chat.lastMessagePreview, chat.chatType]
          .map(normalizeLookupToken)
          .some((value) => value && value.includes(needle)),
      );
  return filtered.slice(0, 40);
}

function filterOmniGroups(items) {
  const list = Array.isArray(items) ? items : [];
  const needle = normalizeLookupToken(omniFilter);
  const filtered = !needle
    ? list
    : list.filter((group) =>
        [group.name, group.externalId, group.description]
          .map(normalizeLookupToken)
          .some((value) => value && value.includes(needle)),
      );
  return filtered.slice(0, 18);
}

function filterOmniSessions(items) {
  const list = Array.isArray(items) ? items : [];
  const needle = normalizeLookupToken(omniSessionFilter);
  if (!needle) return list.slice(0, 40);
  return list
    .filter((session) =>
      [
        session.sessionName,
        session.agentId,
        session.chatId,
        session.displayName,
        session.subject,
      ]
        .map(normalizeLookupToken)
        .some((value) => value && value.includes(needle)),
    )
    .slice(0, 40);
}

function formatOmniInstanceStatus(instance) {
  if (instance?.isConnected) return "connected";
  if (instance?.isActive) return "active";
  return "offline";
}

function formatOmniChatType(value) {
  if (!value) return "chat";
  return value === "dm" ? "dm" : value === "group" ? "group" : value;
}

function formatUnreadLabel(value) {
  const count = Number(value || 0);
  return count > 0 ? `${count} unread` : "read";
}

function getCurrentOmniActorSession() {
  return (
    latestOmniPanel?.actor?.sessionName ||
    latestOmniPanel?.actor?.sessionKey ||
    latestSnapshot?.session?.sessionName ||
    latestSnapshot?.session?.sessionKey ||
    null
  );
}

function allowOmniDecision(relation) {
  return {
    allowed: true,
    matched: relation ? [relation] : [],
    missing: [],
    reason: null,
  };
}

function denyOmniDecision(...relations) {
  const missing = relations.filter(Boolean);
  return {
    allowed: false,
    matched: [],
    missing,
    reason: missing.length
      ? `missing ${missing.join(" + ")}`
      : "missing permission",
  };
}

function omniCapabilityAllows(capabilities, permission, objectType, objectId) {
  const list = Array.isArray(capabilities) ? capabilities : [];
  if (
    list.some(
      (cap) =>
        cap?.permission === "admin" &&
        cap?.objectType === "system" &&
        cap?.objectId === "*",
    )
  ) {
    return true;
  }
  if (
    list.some(
      (cap) =>
        cap?.permission === permission &&
        cap?.objectType === objectType &&
        cap?.objectId === objectId,
    )
  ) {
    return true;
  }
  if (
    objectId !== "*" &&
    list.some(
      (cap) =>
        cap?.permission === permission &&
        cap?.objectType === objectType &&
        cap?.objectId === "*",
    )
  ) {
    return true;
  }
  if (objectId !== "*") {
    return list.some((cap) => {
      if (
        cap?.permission !== permission ||
        cap?.objectType !== objectType ||
        typeof cap?.objectId !== "string"
      ) {
        return false;
      }
      if (!cap.objectId.includes("*")) return false;
      return omniPatternMatches(cap.objectId, objectId);
    });
  }
  return false;
}

function omniPatternMatches(pattern, value) {
  if (pattern === value) return true;
  if (!pattern.endsWith("*")) return false;
  return value.startsWith(pattern.slice(0, -1));
}

function getOmniPanelActor(panel = latestOmniPanel) {
  return panel?.actor || null;
}

function checkOmniAction(permission, objectType, objectId) {
  const actor = getOmniPanelActor();
  const relation = `${permission} ${objectType}:${objectId}`;
  if (!actor?.agentId) return denyOmniDecision(relation);
  return omniCapabilityAllows(
    actor.capabilities,
    permission,
    objectType,
    objectId,
  )
    ? allowOmniDecision(relation)
    : denyOmniDecision(relation);
}

function checkOmniSessionAccess(session) {
  const actor = getOmniPanelActor();
  const target = session?.sessionName || session?.sessionKey || null;
  const relation = target ? `access session:${target}` : null;
  if (!target) return denyOmniDecision();
  if (!actor?.agentId) return denyOmniDecision(relation);
  if (actor.sessionName === target || actor.sessionKey === target)
    return allowOmniDecision(relation);
  return omniCapabilityAllows(actor.capabilities, "access", "session", target)
    ? allowOmniDecision(relation)
    : denyOmniDecision(relation);
}

function checkOmniSessionModify(session) {
  const actor = getOmniPanelActor();
  const target = session?.sessionName || session?.sessionKey || null;
  const relation = target ? `modify session:${target}` : null;
  if (!target) return denyOmniDecision();
  if (!actor?.agentId) return denyOmniDecision(relation);
  if (actor.sessionName === target || actor.sessionKey === target)
    return allowOmniDecision(relation);
  return omniCapabilityAllows(actor.capabilities, "modify", "session", target)
    ? allowOmniDecision(relation)
    : denyOmniDecision(relation);
}

function checkOmniAgentView(agentId) {
  const actor = getOmniPanelActor();
  const relation = `view agent:${agentId}`;
  if (!agentId) return denyOmniDecision();
  if (!actor?.agentId) return denyOmniDecision(relation);
  if (actor.agentId === agentId) return allowOmniDecision(relation);
  return omniCapabilityAllows(actor.capabilities, "view", "agent", agentId)
    ? allowOmniDecision(relation)
    : denyOmniDecision(relation);
}

function checkOmniGroupExecute(groupName) {
  return checkOmniAction("execute", "group", groupName);
}

function checkOmniRouteModify(routeObjectId) {
  if (!routeObjectId) return denyOmniDecision();
  return checkOmniAction("modify", "route", routeObjectId);
}

function collectOmniMissingRelations(decisions) {
  return Array.from(
    new Set(
      (Array.isArray(decisions) ? decisions : [])
        .filter((decision) => decision && decision.allowed === false)
        .flatMap((decision) => decision.missing || []),
    ),
  );
}

function describeOmniMissingRelations(missing) {
  const list = Array.isArray(missing) ? missing.filter(Boolean) : [];
  if (!list.length) return null;
  return list.join(" + ");
}

function getOmniAuth(item) {
  return item?.auth || null;
}

function isOmniOpaque(item) {
  return getOmniAuth(item)?.visibility === "opaque";
}

function buildOmniItemPermissionTitle(item, fallback) {
  const auth = getOmniAuth(item);
  const missing = describeOmniMissingRelations(auth?.view?.missing);
  if (!missing) return fallback || "";
  return `${fallback || "restricted"} · ${missing}`;
}

function getOmniActionState(kind, formState) {
  const selectedChat = formState?.selectedChat || null;
  const selectedSession = formState?.selectedSession || null;
  const currentLinkedSession = formState?.currentLinkedSession || null;
  const selectedRouteAgentId = formState?.selectedRouteAgentId || null;

  const decisions = [];

  if (kind === "bind-existing") {
    if (!selectedSession) {
      return {
        allowed: false,
        missing: ["choose session"],
        reason: "choose session",
      };
    }
    if (
      currentLinkedSession &&
      currentLinkedSession.sessionKey === selectedSession.sessionKey
    ) {
      return {
        allowed: false,
        missing: ["already linked"],
        reason: "already linked",
      };
    }
    decisions.push(checkOmniSessionAccess(selectedSession));
    decisions.push(checkOmniRouteModify(selectedChat?.routeObjectId || null));
  }

  if (kind === "create-session") {
    if (!selectedRouteAgentId) {
      return {
        allowed: false,
        missing: ["choose agent"],
        reason: "choose agent",
      };
    }
    decisions.push(checkOmniGroupExecute("sessions"));
    decisions.push(checkOmniRouteModify(selectedChat?.routeObjectId || null));
    decisions.push(checkOmniAgentView(selectedRouteAgentId));
  }

  if (kind === "migrate-session") {
    if (!currentLinkedSession) {
      return {
        allowed: false,
        missing: ["no linked session"],
        reason: "no linked session",
      };
    }
    if (!selectedRouteAgentId) {
      return {
        allowed: false,
        missing: ["choose agent"],
        reason: "choose agent",
      };
    }
    if (currentLinkedSession.agentId === selectedRouteAgentId) {
      return { allowed: false, missing: ["same agent"], reason: "same agent" };
    }
    decisions.push(checkOmniGroupExecute("sessions"));
    decisions.push(checkOmniRouteModify(selectedChat?.routeObjectId || null));
    decisions.push(checkOmniAgentView(selectedRouteAgentId));
    decisions.push(checkOmniSessionModify(currentLinkedSession));
  }

  if (kind === "create-agent-session") {
    if (!formState?.draftNewAgentId) {
      return {
        allowed: false,
        missing: ["new agent id"],
        reason: "new agent id",
      };
    }
    decisions.push(checkOmniGroupExecute("agents"));
    decisions.push(checkOmniGroupExecute("sessions"));
    decisions.push(checkOmniRouteModify(selectedChat?.routeObjectId || null));
  }

  const missing = collectOmniMissingRelations(decisions);
  return {
    allowed: missing.length === 0,
    missing,
    reason: describeOmniMissingRelations(missing),
  };
}

function buildOmniActionTitle(label, state) {
  if (!state || state.allowed) return label;
  const reason = state.reason || describeOmniMissingRelations(state.missing);
  return reason ? `${label} · ${reason}` : label;
}

function formatOmniRouteError(result, fallback) {
  const missing = describeOmniMissingRelations(result?.missingRelations);
  if (missing) return `${fallback} · ${missing}`;
  return result?.error || fallback;
}

function renderOmniAgentOptions(items, selectedAgentId) {
  if (!items.length) {
    return `<option value="">Nenhum agent</option>`;
  }

  return items
    .map((agent) => {
      const selected = agent.id === selectedAgentId ? " selected" : "";
      const disabled = isOmniOpaque(agent) ? " disabled" : "";
      const label = agent.name ? `${agent.id} · ${agent.name}` : agent.id;
      const title = buildOmniItemPermissionTitle(agent, label);
      return `<option value="${escapeAttribute(agent.id)}"${selected}${disabled} title="${escapeAttribute(title)}">${escapeHtml(isOmniOpaque(agent) ? `🔒 ${label}` : label)}</option>`;
    })
    .join("");
}

function buildOmniBindButtonLabel(currentLinkedSession, selectedSession) {
  if (!selectedSession) return "Escolhe uma sessão";
  if (!currentLinkedSession) return `Vincular a ${selectedSession.sessionName}`;
  if (currentLinkedSession.sessionKey === selectedSession.sessionKey) {
    return `Já vinculada em ${selectedSession.sessionName}`;
  }
  return `Migrar ${currentLinkedSession.sessionName} -> ${selectedSession.sessionName}`;
}

function buildOmniDraftSessionName(selectedChat, agentId) {
  const agentStem = slugifyOmniToken(agentId || "sessao");
  const chatStem = slugifyOmniToken(
    selectedChat?.name || selectedChat?.externalId || "chat",
  );
  if (!chatStem) return agentStem;
  return `${agentStem}-${chatStem}`.slice(0, 48);
}

function buildOmniRouteNotice(kind, result, selectedChat, session) {
  const chatLabel = selectedChat?.name || selectedChat?.externalId || "chat";
  const sessionName =
    session?.sessionName ||
    result?.snapshot?.session?.sessionName ||
    result?.route?.session ||
    "sessão";

  if (kind === "bind-existing") {
    return `migrei ${chatLabel} -> ${sessionName}`;
  }
  if (kind === "migrate-session") {
    return `mudei ${chatLabel} para ${sessionName}`;
  }
  if (result?.createdAgent) {
    return `criei agent + sessão e vinculei ${chatLabel} -> ${sessionName}`;
  }
  if (result?.createdSession) {
    return `criei sessão e vinculei ${chatLabel} -> ${sessionName}`;
  }
  return `roteei ${chatLabel} -> ${sessionName}`;
}

function slugifyOmniToken(value) {
  return normalizeLookupToken(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
}

function formatElapsedFromIso(value) {
  if (!value) return "";
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "";
  return formatElapsedCompact(timestamp);
}

function getCockpitChatTitle(session) {
  return (
    session.displayName ||
    session.subject ||
    session.chatId ||
    getSessionDisplayName(session)
  );
}

function getSessionDisplayName(session) {
  return (
    session?.sessionName ||
    session?.name ||
    session?.label ||
    session?.displayName ||
    session?.sessionKey ||
    "sessão"
  );
}

function getLinkedChatLabel(session) {
  return session.displayName || session.subject || session.chatId || null;
}

function dedupeSessionsByKey(items) {
  const seen = new Set();
  const result = [];
  for (const item of items) {
    if (!item?.sessionKey || seen.has(item.sessionKey)) continue;
    seen.add(item.sessionKey);
    result.push(item);
  }
  return result;
}

async function openCockpitChat(session) {
  if (!session?.chatId && !session?.displayName && !session?.subject) {
    setSidebarNotice(
      "error",
      `a sessão ${session?.sessionName || "?"} não tem chat vinculado`,
    );
    return false;
  }
  return openGenericChatTarget({
    chatId: session.chatId,
    title: getCockpitChatTitle(session),
    label: getCockpitChatTitle(session),
    queries: [
      session.displayName,
      session.subject,
      session.chatId,
      session.sessionName,
    ].filter(Boolean),
  });
}

async function openOmniChatTarget(chat) {
  return openGenericChatTarget({
    chatId: chat.externalId || chat.canonicalId,
    title: chat.name,
    label: chat.name || chat.externalId || chat.id,
    queries: [chat.name, chat.externalId, chat.canonicalId].filter(Boolean),
  });
}

async function openGenericChatTarget(target) {
  if (!target?.chatId && !target?.title) {
    setSidebarNotice("error", "esse item do omni não tem chat vinculado");
    return false;
  }

  const label = target.label || target.title || target.chatId || "chat";
  setSidebarNotice("info", `abrindo ${label}...`, 0);

  if (isTargetOpenNow(target)) {
    setSidebarNotice("success", `${label} já estava aberto`);
    return true;
  }

  const visibleOpen = await tryOpenChatTargetFromVisibleRows(target);
  if (visibleOpen.ok) {
    setSidebarNotice("success", `abriu ${label}`);
    return true;
  }

  const searchInput = detectNativeSidebarSearchInput();
  if (!(searchInput instanceof HTMLInputElement)) {
    setSidebarNotice("error", "não achei a busca nativa do whatsapp");
    return false;
  }

  const originalValue = searchInput.value || "";
  const queries = [
    ...new Set(
      (target.queries || [target.title, target.chatId]).filter(Boolean),
    ),
  ];
  let lastFailure = visibleOpen.reason || null;

  for (const query of queries) {
    focusNativeSidebarSearchInput(searchInput);
    setNativeSidebarSearchValue(searchInput, query);
    await sleep(180);

    const waitedRow = await waitForMatchingChatRowByTarget(target, 1800);
    if (waitedRow) {
      const searchOpen = await tryOpenChatTargetFromVisibleRows(target);
      if (searchOpen.ok) {
        await sleep(140);
        clearNativeSidebarSearch(searchInput, originalValue);
        setSidebarNotice("success", `abriu ${label}`);
        return true;
      }
      lastFailure = searchOpen.reason || lastFailure;
    }
  }

  clearNativeSidebarSearch(searchInput, originalValue);
  setSidebarNotice("error", lastFailure || `não achei ${label}`);
  return false;
}

async function tryOpenChatTargetFromVisibleRows(target) {
  const row = findMatchingChatRowByTarget(target);
  if (!row) {
    return { ok: false, reason: null };
  }

  if (!clickChatRow(row)) {
    return {
      ok: false,
      reason: `achei ${target.label || target.title || target.chatId || "o chat"}, mas não consegui clicar na row`,
    };
  }

  const confirmed = await waitForTargetOpen(target, 1800);
  if (!confirmed) {
    return {
      ok: false,
      reason: `achei ${target.label || target.title || target.chatId || "o chat"}, mas o WhatsApp não confirmou a abertura`,
    };
  }

  return { ok: true, reason: null };
}

function findMatchingChatRowByTarget(target) {
  const rows = detectVisibleChatRows();
  const chatIdVariants = buildChatIdVariants(target?.chatId);
  const normalizedTitle = normalizeLookupToken(target?.title);
  return (
    rows.find((candidate) => {
      const rowChatId = normalizeLookupToken(candidate.chatIdCandidate);
      const rowTitle = normalizeLookupToken(candidate.title);
      if (rowChatId && chatIdVariants.includes(rowChatId)) return true;
      if (normalizedTitle && rowTitle && rowTitle === normalizedTitle)
        return true;
      return false;
    }) || null
  );
}

function clickChatRow(row) {
  if (!row?.row) return false;
  row.row.scrollIntoView({ block: "center", behavior: "smooth" });
  const clickable =
    row.row.querySelector("[aria-selected]") ||
    row.row.firstElementChild ||
    row.row;
  if (clickable instanceof HTMLElement) {
    clickable.click();
    return true;
  }
  return false;
}

function isTargetOpenNow(target) {
  const currentChatId = normalizeLookupToken(
    latestPageChat?.chatId ||
      latestViewState?.chatIdCandidate ||
      detectChatIdCandidate(),
  );
  const currentTitle = normalizeLookupToken(
    latestPageChat?.title ||
      detectChatTitle() ||
      latestViewState?.selectedChat ||
      detectSelectedChatLabel(),
  );
  const chatIdVariants = buildChatIdVariants(target?.chatId);
  const normalizedTitle = normalizeLookupToken(target?.title);

  if (currentChatId && chatIdVariants.includes(currentChatId)) {
    return true;
  }

  if (normalizedTitle && currentTitle && normalizedTitle === currentTitle) {
    return true;
  }

  return false;
}

async function waitForTargetOpen(target, timeoutMs) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    requestPageChatInfo();
    if (isTargetOpenNow(target)) {
      await sleep(140);
      return true;
    }
    await sleep(120);
  }
  return false;
}

function clickMatchingChatRow(session) {
  return clickMatchingChatRowByTarget({
    chatId: session?.chatId,
    title: getCockpitChatTitle(session),
  });
}

function clickMatchingChatRowByTarget(target) {
  const row = findMatchingChatRowByTarget(target);
  if (!row) return false;
  return clickChatRow(row);
}

async function waitForMatchingChatRow(session, timeoutMs) {
  return waitForMatchingChatRowByTarget(
    {
      chatId: session?.chatId,
      title: getCockpitChatTitle(session),
    },
    timeoutMs,
  );
}

async function waitForMatchingChatRowByTarget(target, timeoutMs) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const row = findMatchingChatRowByTarget(target);
    if (row) {
      return row;
    }
    await sleep(120);
  }
  return null;
}

function detectNativeSidebarSearchInput() {
  return document.querySelector(NATIVE_SIDEBAR_SEARCH_SELECTOR);
}

function focusNativeSidebarSearchInput(input) {
  input.focus();
  input.click();
  input.select?.();
}

function setNativeSidebarSearchValue(input, value) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )?.set;
  if (setter) {
    setter.call(input, value);
  } else {
    input.value = value;
  }
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function clearNativeSidebarSearch(input, originalValue = "") {
  focusNativeSidebarSearchInput(input);
  setNativeSidebarSearchValue(input, originalValue);
}

function setSidebarNotice(kind, message, ttlMs = 2400) {
  sidebarNotice = { kind, message };
  if (sidebarNoticeTimer) clearTimeout(sidebarNoticeTimer);
  if (ttlMs > 0) {
    sidebarNoticeTimer = setTimeout(() => {
      sidebarNotice = null;
      sidebarNoticeTimer = null;
      render();
    }, ttlMs);
  } else {
    sidebarNoticeTimer = null;
  }
  render();
}

function loadPinnedSessionKey() {
  try {
    return window.localStorage.getItem(PINNED_SESSION_KEY_STORAGE);
  } catch {
    return null;
  }
}

function loadSessionFocusDebugOpen() {
  try {
    return window.localStorage.getItem(SESSION_FOCUS_DEBUG_OPEN_STORAGE) !== "false";
  } catch {
    return true;
  }
}

function loadTtsLastSeenAt() {
  try {
    const value = Number(window.localStorage.getItem(TTS_LAST_SEEN_STORAGE));
    return Number.isFinite(value) && value > 0 ? value : Date.now();
  } catch {
    return Date.now();
  }
}

function loadTtsSeenIds() {
  try {
    const raw = window.localStorage.getItem(TTS_SEEN_IDS_STORAGE);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : []);
  } catch {
    return new Set();
  }
}

function loadActiveWorkspace() {
  try {
    const stored = window.localStorage.getItem(ACTIVE_WORKSPACE_KEY_STORAGE);
    return stored === "tasks" || stored === "artifacts" || stored === "crm"
      ? stored
      : "ravi";
  } catch {
    return "ravi";
  }
}

function loadWorkspaceSessionKey() {
  try {
    return window.localStorage.getItem(WORKSPACE_SESSION_KEY_STORAGE);
  } catch {
    return null;
  }
}

function loadSelectedTaskId() {
  try {
    return window.localStorage.getItem(TASK_SELECTED_ID_STORAGE);
  } catch {
    return null;
  }
}

function persistActiveWorkspace(value) {
  try {
    window.localStorage.setItem(ACTIVE_WORKSPACE_KEY_STORAGE, value);
  } catch {
    // ignore localStorage failures inside WhatsApp Web
  }
}

function persistWorkspaceSessionKey(value) {
  try {
    if (value) {
      window.localStorage.setItem(WORKSPACE_SESSION_KEY_STORAGE, value);
    } else {
      window.localStorage.removeItem(WORKSPACE_SESSION_KEY_STORAGE);
    }
  } catch {
    // ignore localStorage failures inside WhatsApp Web
  }
}

function persistSelectedTaskId(value) {
  try {
    if (value) {
      window.localStorage.setItem(TASK_SELECTED_ID_STORAGE, value);
    } else {
      window.localStorage.removeItem(TASK_SELECTED_ID_STORAGE);
    }
  } catch {
    // ignore localStorage failures inside WhatsApp Web
  }
}

function loadPreferredOmniInstance() {
  try {
    return window.localStorage.getItem(OMNI_INSTANCE_KEY_STORAGE);
  } catch {
    return null;
  }
}

function loadOverlayPanelVisible() {
  try {
    return window.localStorage.getItem(OVERLAY_PANEL_VISIBLE_KEY_STORAGE) !== "false";
  } catch {
    return true;
  }
}

function loadNativeSidebarWidth() {
  try {
    const value = Number(window.localStorage.getItem(NATIVE_SIDEBAR_WIDTH_KEY_STORAGE));
    return Number.isFinite(value) && value > 0 ? Math.round(value) : null;
  } catch {
    return null;
  }
}

function loadNativeSidebarCollapsed() {
  try {
    return window.localStorage.getItem(NATIVE_SIDEBAR_COLLAPSED_KEY_STORAGE) === "true";
  } catch {
    return false;
  }
}

function loadV3PlaceholdersEnabled() {
  try {
    return window.localStorage.getItem(V3_PLACEHOLDERS_KEY_STORAGE) === "true";
  } catch {
    return false;
  }
}

function persistPreferredOmniInstance(value) {
  try {
    if (value) {
      window.localStorage.setItem(OMNI_INSTANCE_KEY_STORAGE, value);
    } else {
      window.localStorage.removeItem(OMNI_INSTANCE_KEY_STORAGE);
    }
  } catch {
    // ignore localStorage failures inside WhatsApp Web
  }
}

function persistOverlayPanelVisible(value) {
  try {
    if (value) {
      window.localStorage.removeItem(OVERLAY_PANEL_VISIBLE_KEY_STORAGE);
    } else {
      window.localStorage.setItem(OVERLAY_PANEL_VISIBLE_KEY_STORAGE, "false");
    }
  } catch {
    // ignore localStorage failures inside WhatsApp Web
  }
}

function persistNativeSidebarWidth(value) {
  try {
    if (Number.isFinite(Number(value)) && Number(value) > 0) {
      window.localStorage.setItem(
        NATIVE_SIDEBAR_WIDTH_KEY_STORAGE,
        String(Math.round(Number(value))),
      );
    } else {
      window.localStorage.removeItem(NATIVE_SIDEBAR_WIDTH_KEY_STORAGE);
    }
  } catch {
    // ignore localStorage failures inside WhatsApp Web
  }
}

function persistNativeSidebarCollapsed(value) {
  try {
    if (value) {
      window.localStorage.setItem(NATIVE_SIDEBAR_COLLAPSED_KEY_STORAGE, "true");
    } else {
      window.localStorage.removeItem(NATIVE_SIDEBAR_COLLAPSED_KEY_STORAGE);
    }
  } catch {
    // ignore localStorage failures inside WhatsApp Web
  }
}

function persistV3PlaceholdersEnabled(value) {
  try {
    if (value) {
      window.localStorage.setItem(V3_PLACEHOLDERS_KEY_STORAGE, "true");
    } else {
      window.localStorage.removeItem(V3_PLACEHOLDERS_KEY_STORAGE);
    }
  } catch {
    // ignore localStorage failures inside WhatsApp Web
  }
}

function setActiveWorkspace(nextWorkspace) {
  activeWorkspace =
    nextWorkspace === "tasks" ||
    nextWorkspace === "artifacts" ||
    nextWorkspace === "crm"
      ? nextWorkspace
      : "ravi";
  if (activeWorkspace !== "tasks") {
    taskDetailDrawerOpen = false;
    taskDetailDrawerShouldAnimate = false;
  }
  persistActiveWorkspace(activeWorkspace);
  syncWorkspaceLauncher();
  render();
  if (activeWorkspace === "crm") {
    refreshCrm(true);
  } else if (activeWorkspace === "artifacts") {
    refreshArtifacts(true);
  } else if (activeWorkspace === "tasks") {
    refreshTasks(true);
  } else if (selectedWorkspaceSessionKey) {
    refreshSessionWorkspace(true);
  }
}

function persistPinnedSessionKey(value) {
  try {
    if (value) {
      window.localStorage.setItem(PINNED_SESSION_KEY_STORAGE, value);
    } else {
      window.localStorage.removeItem(PINNED_SESSION_KEY_STORAGE);
    }
  } catch {
    // ignore localStorage failures inside WhatsApp Web
  }
}

function persistSessionFocusDebugOpen(value) {
  try {
    window.localStorage.setItem(
      SESSION_FOCUS_DEBUG_OPEN_STORAGE,
      value ? "true" : "false",
    );
  } catch {
    // ignore localStorage failures inside WhatsApp Web
  }
}

function persistTtsLastSeenAt(value) {
  try {
    window.localStorage.setItem(TTS_LAST_SEEN_STORAGE, String(Math.floor(value)));
  } catch {
    // ignore localStorage failures inside WhatsApp Web
  }
}

function markTtsSeen(id) {
  if (!id) return;
  ttsSeenIds.add(id);
  while (ttsSeenIds.size > 80) {
    const first = ttsSeenIds.values().next().value;
    if (!first) break;
    ttsSeenIds.delete(first);
  }
  try {
    window.localStorage.setItem(TTS_SEEN_IDS_STORAGE, JSON.stringify([...ttsSeenIds]));
  } catch {
    // ignore localStorage failures inside WhatsApp Web
  }
}

function normalizeLookupToken(value) {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase();
}

function buildChatIdVariants(value) {
  const normalized = normalizeLookupToken(value);
  if (!normalized) return [];

  const variants = new Set([normalized]);
  const groupMatch = normalized.match(/^group:(.+)$/);
  if (groupMatch) variants.add(`${groupMatch[1]}@g.us`);

  const groupJidMatch = normalized.match(/^(.+)@g\.us$/);
  if (groupJidMatch) variants.add(`group:${groupJidMatch[1]}`);

  const dmJidMatch = normalized.match(/^(\d+)@s\.whatsapp\.net$/);
  if (dmJidMatch) variants.add(dmJidMatch[1]);

  if (/^\d+$/.test(normalized)) {
    variants.add(`group:${normalized}`);
    variants.add(`${normalized}@g.us`);
    variants.add(`${normalized}@s.whatsapp.net`);
  }

  return [...variants];
}

function escapeAttribute(value) {
  return escapeHtml(value).replaceAll('"', "&quot;");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function formatWarningsText(warnings, fallback, separator = " ") {
  const source =
    Array.isArray(warnings) && warnings.length
      ? warnings
      : fallback
        ? [fallback]
        : [];
  return source
    .map(formatWarningText)
    .filter(Boolean)
    .join(separator);
}

function formatWarningText(warning) {
  if (typeof warning === "string") return warning.trim();
  if (!warning || typeof warning !== "object") return "";
  if (typeof warning.message === "string" && warning.message.trim()) {
    return warning.message.trim();
  }
  if (typeof warning.error === "string" && warning.error.trim()) {
    return warning.error.trim();
  }
  if (typeof warning.code === "string" && warning.code.trim()) {
    return warning.code.trim();
  }
  return "";
}

function shorten(value, max) {
  if (!value || value.length <= max) return value;
  return `${value.slice(0, max - 3)}...`;
}

function flag(value) {
  return value ? "yes" : "no";
}

function formatTimestamp(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "-";
  return new Date(value).toLocaleTimeString();
}

function formatCompactBytes(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return "";
  }
  if (value < 1024) return `${value} B`;
  const kib = value / 1024;
  if (kib < 1024) return `${kib.toFixed(kib >= 10 ? 0 : 1)} KB`;
  const mib = kib / 1024;
  return `${mib.toFixed(mib >= 10 ? 0 : 1)} MB`;
}

function formatElapsedCompact(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";

  const deltaMs = Math.max(0, Date.now() - value);
  const seconds = Math.floor(deltaMs / 1000);
  if (seconds < 60) return `${seconds}s`;

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;

  const days = Math.floor(hours / 24);
  return `${days}d`;
}

function formatDurationCompactMs(durationMs) {
  if (
    typeof durationMs !== "number" ||
    !Number.isFinite(durationMs) ||
    durationMs < 0
  )
    return "";
  if (durationMs < 1_000) return `${Math.max(1, Math.round(durationMs))}ms`;

  const seconds = Math.floor(durationMs / 1000);
  if (seconds < 60) return `${seconds}s`;

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    const remainderSeconds = seconds % 60;
    return remainderSeconds
      ? `${minutes}m ${remainderSeconds}s`
      : `${minutes}m`;
  }

  const hours = Math.floor(minutes / 60);
  const remainderMinutes = minutes % 60;
  if (hours < 24) {
    return remainderMinutes ? `${hours}h ${remainderMinutes}m` : `${hours}h`;
  }

  const days = Math.floor(hours / 24);
  const remainderHours = hours % 24;
  return remainderHours ? `${days}d ${remainderHours}h` : `${days}d`;
}

function scheduleV3PlaceholderRender() {
  if (v3PlaceholderRenderScheduled) return;
  v3PlaceholderRenderScheduled = true;
  requestAnimationFrame(() => {
    v3PlaceholderRenderScheduled = false;
    syncV3PlaceholderLayer();
  });
}

function ensureV3PlaceholderLayer() {
  let layer = document.getElementById(V3_PLACEHOLDER_LAYER_ID);
  if (layer) return layer;

  layer = document.createElement("div");
  layer.id = V3_PLACEHOLDER_LAYER_ID;
  layer.addEventListener("click", handleV3PlaceholderLayerClick);
  document.body.appendChild(layer);
  return layer;
}

async function handleV3PlaceholderLayerClick(event) {
  const target =
    event.target instanceof HTMLElement
      ? event.target.closest("[data-ravi-v3-component-id]")
      : null;
  if (!(target instanceof HTMLElement)) return;

  const componentId = target.getAttribute("data-ravi-v3-component-id");
  if (!componentId) return;

  event.preventDefault();
  event.stopPropagation();

  try {
    const response = await sendV3Command("placeholder.outline", {
      componentId,
      durationMs: 2200,
    });
    if (response?.ok) {
      setV3CommandNotice("ok", `outlined ${componentId}`);
      return;
    }
    setV3CommandNotice("error", response?.error || "v3 command failed");
  } catch (error) {
    setV3CommandNotice(
      "error",
      error instanceof Error ? error.message : String(error),
    );
  }
}

function setV3CommandNotice(kind, message) {
  v3CommandNotice = {
    kind,
    message: String(message || ""),
  };
  if (v3CommandNoticeTimer) {
    clearTimeout(v3CommandNoticeTimer);
  }
  v3CommandNoticeTimer = setTimeout(
    () => {
      v3CommandNotice = null;
      scheduleV3PlaceholderRender();
    },
    kind === "error" ? 3500 : 1800,
  );
  scheduleV3PlaceholderRender();
}

function syncV3PlaceholderLayer() {
  const layer = ensureV3PlaceholderLayer();
  if (
    !v3PlaceholdersEnabled ||
    !latestV3Placeholders?.ok ||
    !latestV3Placeholders?.enabled ||
    activeWorkspace !== "ravi" ||
    latestViewState?.hasModal
  ) {
    layer.innerHTML = "";
    layer.className = "ravi-hidden";
    return;
  }

  const groups = new Map();
  for (const placeholder of latestV3Placeholders.placeholders || []) {
    const selector =
      placeholder.selector ||
      resolvePlaceholderSelector(placeholder.componentId);
    const node = selector ? findVisibleElementBySelector(selector) : null;
    if (!(node instanceof HTMLElement)) continue;
    const current = groups.get(node) || [];
    current.push(placeholder);
    groups.set(node, current);
  }

  if (groups.size === 0) {
    layer.innerHTML = "";
    layer.className = "ravi-hidden";
    return;
  }

  layer.className = "ravi-wa-v3-placeholder-layer";
  const badges = [];
  for (const [node, placeholders] of groups.entries()) {
    const rect = node.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const top = Math.max(10, rect.top + 8);
    const left = Math.max(10, rect.left + 12);

    badges.push(`
      <div class="ravi-wa-v3-placeholder" style="top:${Math.round(top)}px;left:${Math.round(left)}px;">
        ${placeholders
          .map(
            (placeholder) => `
              <div class="ravi-wa-v3-placeholder__item" data-ravi-v3-component-id="${escapeHtml(placeholder.componentId)}">
                <strong>${escapeHtml(placeholder.label)}</strong>
                <span>${escapeHtml(buildPlaceholderDetail(placeholder))}</span>
              </div>
            `,
          )
          .join("")}
      </div>
    `);
  }

  const relayStatus = latestV3Placeholders.relay?.status || "stopped";
  const relayCursor = latestV3Placeholders.relay?.lastCursor || "-";
  const mapped = latestV3Placeholders.placeholders?.length || 0;
  const missing = latestV3Placeholders.missing?.length || 0;

  layer.innerHTML = `
    <div class="ravi-wa-v3-placeholder__banner">
      <strong>ravi v3</strong>
      <span>${escapeHtml(`${relayStatus} · ${mapped} mapped · ${missing} missing · ${relayCursor}`)}</span>
      ${
        v3CommandNotice?.message
          ? `<span class="ravi-wa-v3-placeholder__notice ravi-wa-v3-placeholder__notice--${escapeHtml(v3CommandNotice.kind)}">${escapeHtml(v3CommandNotice.message)}</span>`
          : ""
      }
    </div>
    ${badges.join("")}
  `;
}

function resolvePlaceholderSelector(componentId) {
  const component = (latestViewState?.components || []).find(
    (entry) => entry.id === componentId,
  );
  return component?.selector || null;
}

function findVisibleElementBySelector(selector) {
  if (!selector) return null;
  try {
    const nodes = Array.from(document.querySelectorAll(selector));
    return nodes.find(isVisibleElement) || nodes[0] || null;
  } catch {
    return null;
  }
}

function buildPlaceholderDetail(placeholder) {
  const count =
    typeof placeholder.count === "number" && placeholder.count > 1
      ? ` · ${placeholder.count}`
      : "";
  return `${placeholder.confidence}${count}`;
}

function hasViewChanged(prev, next) {
  if (!prev) return true;
  return buildViewStateSignature(prev) !== buildViewStateSignature(next);
}

function buildViewStateSignature(view) {
  if (!view) return "";
  return JSON.stringify({
    screen: view.screen || null,
    title: view.title || null,
    selectedChat: view.selectedChat || null,
    chatIdCandidate: view.chatIdCandidate || null,
    url: view.url || null,
    hasConversationHeader: Boolean(view.hasConversationHeader),
    hasComposer: Boolean(view.hasComposer),
    hasChatList: Boolean(view.hasChatList),
    hasDrawer: Boolean(view.hasDrawer),
    hasModal: Boolean(view.hasModal),
    components: view.components || [],
    chatRows: (view.chatRows || []).map((row) => ({
      id: row.id || null,
      title: row.title || null,
      chatIdCandidate: row.chatIdCandidate || null,
      selected: row.selected === true,
      unreadCount: row.unreadCount ?? null,
      preview: row.preview || null,
      timeLabel: row.timeLabel || null,
    })),
  });
}

function handleRuntimeError(error) {
  const message = error instanceof Error ? error.message : String(error);
  bridgeError = {
    message: message.includes("Extension context invalidated")
      ? "A extensao foi recarregada. Atualiza a aba do WhatsApp para reinjetar o overlay."
      : message,
  };

  if (message.includes("Extension context invalidated")) {
    pollingStopped = true;
    for (const id of intervalIds) clearInterval(id);
  }

  console.warn("[RaviOverlay] runtime-error", error);
  render();
}

function isVisibleElement(node) {
  return node instanceof HTMLElement && node.offsetParent !== null;
}

async function publishViewState(view) {
  const context = detectChatContext();
  const response = await chrome.runtime.sendMessage({
    type: "ravi:publish-view-state",
    payload: {
      clientId,
      app: "whatsapp-web",
      context,
      view,
      postedAt: Date.now(),
    },
  });

  lastPublishedAt = Date.now();
  if (response?.snapshot) {
    latestSnapshot = response.snapshot;
    bridgeError = null;
  }
}

async function pollDomCommands() {
  if (pollingStopped || domCommandInFlight) return;
  domCommandInFlight = true;

  try {
    const response = await chrome.runtime.sendMessage({
      type: "ravi:dom-next-command",
      payload: { clientId },
    });

    const command = response?.command;
    if (!command?.id || !command?.request?.name) {
      return;
    }

    const result = executeDomCommand(command);
    await chrome.runtime.sendMessage({
      type: "ravi:dom-command-result",
      payload: { result },
    });

    if (
      [
        "click",
        "inject",
        "remove",
        "outline",
        "clear",
        "text",
        "attr",
      ].includes(command.request.name)
    ) {
      refreshAll();
    }
  } catch (error) {
    handleRuntimeError(error);
  } finally {
    domCommandInFlight = false;
  }
}

function executeDomCommand(command) {
  const request = command.request || {};
  const selector = request.selector || "";
  const nodes = selector ? selectDomNodes(selector, request) : [];
  const first = nodes[request.index || 0] || nodes[0] || null;

  try {
    switch (request.name) {
      case "query":
        return finishDomCommand(command.id, request.name, {
          targetCount: nodes.length,
          nodes: nodes
            .slice(0, request.limit || 5)
            .map((node) => serializeDomNode(node)),
        });
      case "html":
        return finishDomCommand(command.id, request.name, {
          targetCount: nodes.length,
          output: first ? first.outerHTML : null,
          nodes: first ? [serializeDomNode(first, { includeHtml: true })] : [],
        });
      case "text":
        if (typeof request.text === "string" && first) {
          first.textContent = request.text;
        }
        return finishDomCommand(command.id, request.name, {
          targetCount: nodes.length,
          output: first?.textContent ?? null,
          nodes: first ? [serializeDomNode(first)] : [],
        });
      case "attr":
        if (!request.attrName) {
          throw new Error("Missing attrName");
        }
        if (request.attrValue === null) {
          first?.removeAttribute?.(request.attrName);
        } else if (typeof request.attrValue === "string" && first) {
          first.setAttribute(request.attrName, request.attrValue);
        }
        return finishDomCommand(command.id, request.name, {
          targetCount: nodes.length,
          output: first?.getAttribute?.(request.attrName) ?? null,
          nodes: first ? [serializeDomNode(first)] : [],
        });
      case "click":
        first?.click?.();
        return finishDomCommand(command.id, request.name, {
          targetCount: nodes.length,
          output: first ? "clicked" : "not-found",
          nodes: first ? [serializeDomNode(first)] : [],
        });
      case "inject": {
        if (!first) throw new Error("Target selector not found");
        const position = request.position || "afterend";
        const wrapper = document.createElement("div");
        wrapper.setAttribute("data-ravi-dom-injected", "true");
        wrapper.setAttribute("data-ravi-dom-command", command.id);
        wrapper.innerHTML = request.html || "<div>empty inject</div>";
        first.insertAdjacentElement(position, wrapper);
        return finishDomCommand(command.id, request.name, {
          targetCount: nodes.length,
          output: "injected",
          nodes: [serializeDomNode(wrapper, { includeHtml: true })],
        });
      }
      case "remove": {
        let removed = 0;
        for (const node of nodes) {
          node.remove();
          removed += 1;
        }
        return finishDomCommand(command.id, request.name, {
          targetCount: removed,
          output: `removed:${removed}`,
        });
      }
      case "outline": {
        const color = request.attrValue || "#ff4d4f";
        for (const node of nodes) {
          if (node instanceof HTMLElement) {
            node.dataset.raviDomOutline = "true";
            node.style.outline = `2px solid ${color}`;
            node.style.outlineOffset = "2px";
          }
        }
        return finishDomCommand(command.id, request.name, {
          targetCount: nodes.length,
          output: `outlined:${nodes.length}`,
          nodes: nodes
            .slice(0, request.limit || 5)
            .map((node) => serializeDomNode(node)),
        });
      }
      case "clear": {
        const injected = Array.from(
          document.querySelectorAll("[data-ravi-dom-injected='true']"),
        );
        const outlined = Array.from(
          document.querySelectorAll("[data-ravi-dom-outline='true']"),
        );
        for (const node of injected) node.remove();
        for (const node of outlined) {
          if (node instanceof HTMLElement) {
            node.style.outline = "";
            node.style.outlineOffset = "";
            delete node.dataset.raviDomOutline;
          }
        }
        return finishDomCommand(command.id, request.name, {
          targetCount: injected.length + outlined.length,
          output: { injected: injected.length, outlined: outlined.length },
        });
      }
      default:
        throw new Error(`Unsupported DOM command: ${request.name}`);
    }
  } catch (error) {
    return {
      id: command.id,
      ok: false,
      name: request.name,
      finishedAt: Date.now(),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function finishDomCommand(id, name, payload = {}) {
  return {
    id,
    ok: true,
    name,
    finishedAt: Date.now(),
    ...payload,
  };
}

function selectDomNodes(selector, request = {}) {
  if (!selector) return [];

  let nodes = [];
  try {
    nodes = Array.from(document.querySelectorAll(selector));
  } catch {
    return [];
  }

  if (request.visible) {
    nodes = nodes.filter(isVisibleElement);
  }

  const limit = request.limit ? Math.max(1, Number(request.limit)) : null;
  return limit ? nodes.slice(0, limit) : nodes;
}

function serializeDomNode(node, options = {}) {
  const attrs = {};
  if (node instanceof Element) {
    for (const attr of node.attributes) {
      attrs[attr.name] = attr.value;
    }
  }

  return {
    tag: node.tagName.toLowerCase(),
    text:
      typeof node.textContent === "string"
        ? node.textContent.trim().replace(/\s+/g, " ").slice(0, 200)
        : null,
    html:
      options.includeHtml && node instanceof Element
        ? node.outerHTML.slice(0, 2000)
        : null,
    path: buildNodePath(node),
    attrs,
  };
}

function getOrCreateClientId() {
  try {
    const existing = window.sessionStorage.getItem(CLIENT_ID_KEY);
    if (existing) return existing;
    const next = `wa-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    window.sessionStorage.setItem(CLIENT_ID_KEY, next);
    return next;
  } catch {
    return `wa-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }
}
