import { io } from 'socket.io-client';
import { AVATAR_OPTIONS, renderAvatarSVG } from './avatar-renderer.js';
import { drawRoom, canvasToRoomCoords, setBuilderObjects, setRoomIsLobby, setRoomStyle, setTileNeighbors, setSelectedBuilderObjectId, edgeHotspotAtPoint, tileTransitionDirection, renderObjectThumbnail } from './room-renderer.js';
import { ROOM_STYLES, DEFAULT_ROOM_STYLE } from './room-styles.js';
import { advanceWalkPhase } from './animation.js';
import { getObjectAtPoint } from './room-objects.js';
import { getBuilderObjectAtPoint, buildInteractionActions, objectTypeIcon, cycleSelectedObjectId } from './builder-objects.js';
import { captureUndoableAction, buildUndoEmission } from './builder-undo.js';
import { resizeHandleAtPoint, computeResizeFromHandle, angleDegrees, computeDragRotation, toolbarIconsForObjectType } from './builder-manipulate.js';
import { snapPoint } from './builder-grid-snap.js';
import { showRadialMenu, dismissRadialMenu, hasActiveMenu } from './radial-menu.js';
import { initCombat, destroyCombat, isBlocking } from './combat-ui.js';
import { ATTACK_DURATIONS, computeAttackPhase, getPunchAngles, getKickAngles, getBlockAngles } from './attack-anim.js';
import { normalizeRooms, buildRoomMetaLine, canJoinRoom, normalizeRoomFilters } from './room-discovery.js';
import { buildMiniMapCells, normalizeTileList, neighborTileFlags } from './world-map.js';
import { clampProgress, computeScrollProgress, formatEstReadTime, renderBookContent, truncateSummary, validateBookInput } from './reader.js';
import { buildBookEntries, buildPlaylistEntries, filterEntries, pickInitialEntryId, summarizeLibrary } from './library.js';
import { appendDialogueTurn, characterTurn, formatSpeakerLabel, playerTurn } from './dialogue-log.js';
import { computeSyncPosition, formatDuration, sessionAppliesToItem, youtubeLinkPreviewState, validateMediaItemInput } from './media.js';
import {
  formatModeLabel, parseChoicesInput, resolveCharacterMode,
  validateKnowledgeDocumentInput, summarizeKnowledgeDocument,
  MAX_KNOWLEDGE_DOCUMENTS, isKnowledgeBaseFull,
  DEFAULT_CHARACTER_ROLE, characterRoleCardOptions,
  APPEARANCE_FIELDS, appearanceOptionCards,
} from './story.js';
import {
  canSendChatMessage,
  whisperRecipientOptions,
  recipientOptionsChanged,
  resolveRecipientSelection,
} from './chat.js';
import { ASSIGNABLE_ROLES, formatRoleLabel, canAssignRoles, canModerate } from './moderation.js';
import { FOCUSABLE_SELECTOR, getNextFocusIndex, isEscapeKey, isTextEntryElement } from './focus-trap.js';
import { loadExpandedAccordionRows, saveExpandedAccordionRows, toggleAccordionRow } from './builder-preferences.js';
import { CATALOG_ENTRIES, CATALOG_FILTER_CHIPS, filterCatalogEntries, CATALOG_COLOR_DOT_HEXES } from './builder-catalog.js';
import { isTileNearObjectBudget } from './builder-tile-budget.js';
import {
  NPC_BUBBLE_DURATION_MS, applyNpcMove, formatTourStatus, normalizeWaypointLabel, tourButtonState,
} from './npc-guide.js';
import {
  escapeStatusLabel, formatCountdown, isLowTime, puzzleAttemptMessage, formatLeaderboardEntry, doorAttemptMessage,
  formatGlobalLeaderboardEntry, puzzleTemplateFormValues, formatPuzzleAnalytics, puzzleDifficultySignal,
  validatePuzzleInput, puzzleTemplateCardOptions, puzzlePropCardOptions,
} from './escape-room.js';
import { bootstrapSession, createRefreshTokenStore, fetchProviders, logoutUser } from '../../src/auth-client.js';

const BUBBLE_DURATION = 6000;
const HOST_TOKENS_STORAGE_KEY = 'hobboverse-host-tokens';

// A room creator's identity is tied to their socket session, which changes
// on reconnect (page refresh, dropped connection). The server hands back a
// private hostToken on room:created; persisting it here and sending it back
// on room:join lets the creator reclaim ownership of their own room instead
// of permanently losing it.
function storeHostToken(roomId, hostToken) {
  if (!roomId || !hostToken) return;
  try {
    const tokens = JSON.parse(localStorage.getItem(HOST_TOKENS_STORAGE_KEY) || '{}');
    tokens[roomId] = hostToken;
    localStorage.setItem(HOST_TOKENS_STORAGE_KEY, JSON.stringify(tokens));
  } catch {
    // ignore storage failures (e.g. private browsing)
  }
}

function getHostToken(roomId) {
  try {
    const tokens = JSON.parse(localStorage.getItem(HOST_TOKENS_STORAGE_KEY) || '{}');
    return tokens[roomId] || undefined;
  } catch {
    return undefined;
  }
}

const state = {
  auth: null, // { accessToken, user } once bootstrapSession() resolves, else null
  avatar: {
    username: '',
    skinColor: AVATAR_OPTIONS.skinColors[0],
    gender: AVATAR_OPTIONS.gender[0],
    hair: AVATAR_OPTIONS.hair[0],
    beard: 'none',
    glasses: 'none',
    clothes: AVATAR_OPTIONS.clothes[0],
    accessory: 'none',
  },
  playerId: null,
  players: new Map(),
  activeBubbles: new Map(),
  walkPhases: new Map(),   // playerId → { phase, lastX, lastY }
  talkingUntil: new Map(), // playerId → timestamp ms
  blinkDelay: new Map(),   // playerId → css delay string
  actionStates: new Map(), // playerId → actionState string|null
  playerStamina: new Map(), // playerId → number 0-100
  playerBlocking: new Map(), // playerId → bool
  playerStunned: new Map(),  // playerId → stunnedUntil ms
  hitFlash: new Map(),       // playerId → expiry ms
  attackAnim: new Map(),     // playerId → { type, startMs, duration, facingRight }
  blockAnim: new Map(),      // playerId → { phase, entering, startMs }
  wasStunned: new Map(),     // playerId → bool (previous frame)
  wakingUpUntil: new Map(),  // playerId → timestamp ms
  chatMode: 'public',
  roomList: [],
  roomFilters: { topic: '', access: 'all', sort: 'newest' },
  currentRoomId: 'lobby',
  currentRoomStyle: DEFAULT_ROOM_STYLE,
  currentTile: { x: 0, y: 0 },
  roomTiles: [{ x: 0, y: 0 }],
  buildMode: false,
  builderState: { tiles: [], objects: [], zones: [], triggers: [] },
  builderVersions: [],
  selectedBuilderObjectId: null,
  lastBuilderAction: null,
  gridSnapEnabled: true,
  catalogFilterGroup: 'all',
  catalogSearchQuery: '',
  builderBooks: {},       // objectId → books[]
  readerModalObjectId: null,
  readerCurrentBook: null,
  readerCurrentProgress: 0,
  readerFilter: '',
  readerPendingResume: null,
  mediaFilter: '',
  dialogueLog: [],
  dialogueCharacterName: '',
  suppressReaderModalForBrowse: false,
  builderVideos: {},      // objectId → videos[]
  builderTracks: {},      // objectId → tracks[]
  mediaModalObjectId: null,
  mediaModalObjectType: null, // 'tv' | 'music_player'
  mediaCurrentItem: null,
  mediaSyncSession: null,
  mediaSyncSessions: new Map(), // objectId → session, kept fresh even while the modal is closed
  suppressMediaModalForBrowse: false,
  builderCharacters: {},  // objectId → character config
  builderStoryNodes: {},  // objectId → nodes[]
  editingKnowledgeDocId: null,  // docId currently being edited in the knowledge store form, or null
  // Book/Video/Track/Puzzle edit-in-place state (design doc
  // build_mode_ui_redesign_feature_design.md §8.7, Gap 1). None of these
  // four types has a true update event, so "Save Changes" removes then
  // re-adds with the same id -- see the *AddBtn click handlers below.
  editingBookId: null,
  editingVideoId: null,
  editingTrackId: null,
  editingPuzzleId: null,
  dialogueModalObjectId: null,
  dialogueCurrentNode: null,
  // AI character guided tours. NPC bubbles are keyed by objectId and kept
  // separate from `activeBubbles` (keyed by player id) because NPCs are room
  // objects, not players, and are rendered by a different function.
  npcBubbles: new Map(),  // objectId → { text, expiresAt }
  waypointPickMode: false,
  roomHostId: null,
  myRoomRole: 'participant',
  playerRoles: new Map(),  // playerId → role (populated via room:role:updated)
  mutedPlayers: new Set(), // playerId set (populated via room:moderation:muted)
  socket: null,
  keys: { ArrowUp: false, ArrowDown: false, ArrowLeft: false, ArrowRight: false },
  gameLoopId: null,
  // Escape room (design doc feature_designs/escape_room_feature_design.md).
  escapeStatus: { state: 'not_started', remainingMs: null, briefing: null },
  escapeStatusSyncedAtMs: null,
  escapeInventory: [],
  puzzles: [],
  puzzleTemplates: [],
  selectedPuzzleTemplateId: '',
  // Which prop shape the puzzle being authored will wear in the room
  // (escape_room_feature_design.md §5.4). '' means "no shape".
  selectedPuzzlePropType: '',

  // The AI character identity/appearance currently being edited. The role and
  // appearance pickers are buttons rather than <select>s, so their value can no
  // longer be read back out of the DOM -- it lives here instead.
  editingCharacterRole: DEFAULT_CHARACTER_ROLE,
  editingCharacterAppearance: null,
  puzzleModalPuzzleId: null,
};

const creatorScreen = document.getElementById('creator-screen');
const gameScreen = document.getElementById('game-screen');
const themeToggleBtn = document.getElementById('theme-toggle');
const loginLink = document.getElementById('login-link');
const avatarPreview = document.getElementById('avatar-preview');
const usernameInput = document.getElementById('username-input');
const enterRoomBtn = document.getElementById('enter-room-btn');
const roomCanvas = document.getElementById('room-canvas');
const playersLayer = document.getElementById('players-layer');
const tileTransitionOverlay = document.getElementById('tile-transition-overlay');
const builderObjectToolbar = document.getElementById('builder-object-toolbar');
const chatMessages = document.getElementById('chat-messages');
const chatForm = document.getElementById('chat-form');
const chatInput = document.getElementById('chat-input');
const recipientSelect = document.getElementById('recipient-select');
const recipientDropdown = document.getElementById('recipient-dropdown');
const onlineCount = document.getElementById('online-count');
const roomChooser = document.getElementById('room-chooser');
const roomChooserClose = document.getElementById('room-chooser-close');
const roomSwitchBtn = document.getElementById('room-switch-btn');
const roomListEl = document.getElementById('room-list');
const roomCreateName = document.getElementById('room-create-name');
const roomCreateTags = document.getElementById('room-create-tags');
const roomCreateStyle = document.getElementById('room-create-style');
if (roomCreateStyle) {
  roomCreateStyle.innerHTML = ROOM_STYLES.map(
    (style) => `<option value="${style.id}" title="${style.description}">${style.label}</option>`
  ).join('');
  roomCreateStyle.value = DEFAULT_ROOM_STYLE;
}
const roomCreateBtn = document.getElementById('room-create-btn');
const roomRefreshBtn = document.getElementById('room-refresh-btn');
const roomFilterTopic = document.getElementById('room-filter-topic');
const roomFilterAccess = document.getElementById('room-filter-access');
const roomFilterSort = document.getElementById('room-filter-sort');
const roomInviteCode = document.getElementById('room-invite-code');
const currentTileLabel = document.getElementById('current-tile-label');
const miniMapEl = document.getElementById('mini-map');
const buildModeToggle = document.getElementById('build-mode-toggle');
const buildControls = document.getElementById('build-controls');
const gridSnapPill = document.getElementById('grid-snap-pill');
const gridSnapToggle = document.getElementById('grid-snap-toggle');
const roomStyleSection = document.getElementById('room-style-section');
const roomStyleSwatchesEl = document.getElementById('room-style-swatches');
const configureControls = document.getElementById('configure-controls');
const configureBookshelfSection = document.getElementById('configure-bookshelf-section');
const configureTvSection = document.getElementById('configure-tv-section');
const configureMusicSection = document.getElementById('configure-music-section');
const configureCharacterSection = document.getElementById('configure-character-section');
const tileCloneBtn = document.getElementById('tile-clone-btn');
const tileDeleteBtn = document.getElementById('tile-delete-btn');
const tileLabelInput = document.getElementById('tile-label-input');
const tilePurposeSelect = document.getElementById('tile-purpose-select');
const tileConfigureBtn = document.getElementById('tile-configure-btn');
const catalogFilterChipsEl = document.getElementById('catalog-filter-chips');
const catalogSearchInput = document.getElementById('catalog-search-input');
const catalogGridEl = document.getElementById('catalog-grid');
const objectEditAnyoneInput = document.getElementById('object-edit-anyone-input');
const objectListEl = document.getElementById('object-list');
const zoneTypeSelect = document.getElementById('zone-type-select');
const zoneMinX = document.getElementById('zone-min-x');
const zoneMinY = document.getElementById('zone-min-y');
const zoneMaxX = document.getElementById('zone-max-x');
const zoneMaxY = document.getElementById('zone-max-y');
const zoneAddBtn = document.getElementById('zone-add-btn');
const zoneListEl = document.getElementById('zone-list');
const triggerZoneSelect = document.getElementById('trigger-zone-select');
const triggerEventInput = document.getElementById('trigger-event-input');
const triggerRepeatableInput = document.getElementById('trigger-repeatable-input');
const triggerAddBtn = document.getElementById('trigger-add-btn');
const triggerListEl = document.getElementById('trigger-list');
const versionSaveBtn = document.getElementById('version-save-btn');
const versionPublishBtn = document.getElementById('version-publish-btn');
const versionListEl = document.getElementById('version-list');
const moderationSection = document.getElementById('moderation-section');
const externalLinksField = document.getElementById('external-links-field');
const externalLinksInput = document.getElementById('external-links-input');
const moderationPlayerListEl = document.getElementById('moderation-player-list');
const auditLogBtn = document.getElementById('audit-log-btn');
const auditLogListEl = document.getElementById('audit-log-list');
const reportsBtn = document.getElementById('reports-btn');
const reportsListEl = document.getElementById('reports-list');
const bookShelfSelect = document.getElementById('book-shelf-select');
const bookTitleInput = document.getElementById('book-title-input');
const bookAuthorInput = document.getElementById('book-author-input');
const bookSummaryInput = document.getElementById('book-summary-input');
const bookContentTypeSelect = document.getElementById('book-content-type-select');
const bookContentInput = document.getElementById('book-content-input');
const bookErrorEl = document.getElementById('book-error');
const bookAddBtn = document.getElementById('book-add-btn');
const bookCancelBtn = document.getElementById('book-cancel-btn');
const bookListEl = document.getElementById('book-list');
const readerModal = document.getElementById('reader-modal');
const readerModalTitle = document.getElementById('reader-modal-title');
const readerModalClose = document.getElementById('reader-modal-close');
const readerBookList = document.getElementById('reader-book-list');
const readerBookCount = document.getElementById('reader-book-count');
const readerSearchInput = document.getElementById('reader-search-input');
const readerEmptyHint = document.getElementById('reader-empty-hint');
const readerBookView = document.getElementById('reader-book-view');
const readerBackBtn = document.getElementById('reader-back-btn');
const readerBookTitle = document.getElementById('reader-book-title');
const readerBookMeta = document.getElementById('reader-book-meta');
const readerBookProgressBar = document.getElementById('reader-book-progress-bar');
const readerBookProgressFill = document.getElementById('reader-book-progress-fill');
const readerBookContent = document.getElementById('reader-book-content');
const videoTvSelect = document.getElementById('video-tv-select');
const videoTitleInput = document.getElementById('video-title-input');
const videoYoutubeInput = document.getElementById('video-youtube-input');
const videoYoutubeThumb = document.getElementById('video-youtube-thumb');
const videoYoutubeHint = document.getElementById('video-youtube-hint');
const videoYoutubeError = document.getElementById('video-youtube-error');
const videoDescriptionInput = document.getElementById('video-description-input');
const videoAddBtn = document.getElementById('video-add-btn');
const videoCancelBtn = document.getElementById('video-cancel-btn');
const videoListEl = document.getElementById('video-list');
const trackPlayerSelect = document.getElementById('track-player-select');
const trackTitleInput = document.getElementById('track-title-input');
const trackArtistInput = document.getElementById('track-artist-input');
const trackYoutubeInput = document.getElementById('track-youtube-input');
const trackYoutubeThumb = document.getElementById('track-youtube-thumb');
const trackYoutubeHint = document.getElementById('track-youtube-hint');
const trackYoutubeError = document.getElementById('track-youtube-error');
const trackAddBtn = document.getElementById('track-add-btn');
const trackCancelBtn = document.getElementById('track-cancel-btn');
const trackListEl = document.getElementById('track-list');
const mediaModal = document.getElementById('media-modal');
const mediaModalTitle = document.getElementById('media-modal-title');
const mediaModalClose = document.getElementById('media-modal-close');
const mediaPlaylistList = document.getElementById('media-playlist-list');
const mediaItemCount = document.getElementById('media-item-count');
const mediaSearchInput = document.getElementById('media-search-input');
const mediaPlayerView = document.getElementById('media-player-view');
const mediaBackBtn = document.getElementById('media-back-btn');
const mediaItemTitle = document.getElementById('media-item-title');
const mediaItemMeta = document.getElementById('media-item-meta');
const mediaVideoFrame = document.getElementById('media-video-frame');
const mediaSyncStatus = document.getElementById('media-sync-status');
const mediaSyncToggleBtn = document.getElementById('media-sync-toggle-btn');
const characterNpcSelect = document.getElementById('character-npc-select');
const characterNameInput = document.getElementById('character-name-input');
const characterRoleCardsEl = document.getElementById('character-role-cards');
const characterStartNodeInput = document.getElementById('character-start-node-input');
const characterPortraitInput = document.getElementById('character-portrait-input');
const characterConfigureBtn = document.getElementById('character-configure-btn');
const characterAppearancePickersEl = document.getElementById('character-appearance-pickers');
const characterAppearancePreview = document.getElementById('character-appearance-preview');
const characterAppearanceBtn = document.getElementById('character-appearance-btn');
const characterKnowledgeBaseTitleInput = document.getElementById('character-knowledge-base-title-input');
const characterKnowledgeBaseTitleBtn = document.getElementById('character-knowledge-base-title-btn');
const knowledgeDocumentList = document.getElementById('knowledge-document-list');
const knowledgeDocumentCount = document.getElementById('knowledge-document-count');
const knowledgeDocumentTitleInput = document.getElementById('knowledge-document-title-input');
const knowledgeDocumentTypeSelect = document.getElementById('knowledge-document-type-select');
const knowledgeDocumentContentField = document.getElementById('knowledge-document-content-field');
const knowledgeDocumentContentInput = document.getElementById('knowledge-document-content-input');
const knowledgeDocumentUrlField = document.getElementById('knowledge-document-url-field');
const knowledgeDocumentUrlInput = document.getElementById('knowledge-document-url-input');
const knowledgeDocumentError = document.getElementById('knowledge-document-error');
const knowledgeDocumentAddBtn = document.getElementById('knowledge-document-add-btn');
const knowledgeDocumentCancelBtn = document.getElementById('knowledge-document-cancel-btn');
const knowledgeDocumentFormHeading = document.getElementById('knowledge-document-form-heading');
const characterApiUrlInput = document.getElementById('character-api-url-input');
const characterApiKeyInput = document.getElementById('character-api-key-input');
const characterGenerativeBtn = document.getElementById('character-generative-btn');
const characterGenerativeStatus = document.getElementById('character-generative-status');
const storyNodeIdInput = document.getElementById('story-node-id-input');
const storyNodeLineInput = document.getElementById('story-node-line-input');
const storyNodeChoicesInput = document.getElementById('story-node-choices-input');
const storyNodeAddBtn = document.getElementById('story-node-add-btn');
const storyNodeListEl = document.getElementById('story-node-list');
const dialogueModal = document.getElementById('dialogue-modal');
const dialogueModalTitle = document.getElementById('dialogue-modal-title');
const dialogueModalClose = document.getElementById('dialogue-modal-close');
const dialogueModeIndicator = document.getElementById('dialogue-mode-indicator');
const dialogueTranscript = document.getElementById('dialogue-transcript');
const dialogueCharacterLine = document.getElementById('dialogue-character-line');
const dialogueChoiceList = document.getElementById('dialogue-choice-list');
const dialogueAskForm = document.getElementById('dialogue-ask-form');
const dialogueAskInput = document.getElementById('dialogue-ask-input');
const dialogueAnswer = document.getElementById('dialogue-answer');
const dialogueRestartBtn = document.getElementById('dialogue-restart-btn');
const dialogueFollowBtn = document.getElementById('dialogue-follow-btn');
const dialogueUnfollowBtn = document.getElementById('dialogue-unfollow-btn');
const dialogueTourStatus = document.getElementById('dialogue-tour-status');
const waypointLabelInput = document.getElementById('waypoint-label-input');
const waypointPickBtn = document.getElementById('waypoint-pick-btn');
const waypointHereBtn = document.getElementById('waypoint-here-btn');
const waypointPickHint = document.getElementById('waypoint-pick-hint');
const waypointListEl = document.getElementById('waypoint-list');
const waypointClearBtn = document.getElementById('waypoint-clear-btn');

// ── Escape room ─────────────────────────────────────────────────────────
const escapeTimerPill = document.getElementById('escape-timer-pill');
const escapeTimerLabel = document.getElementById('escape-timer-label');
const escapeInventoryPill = document.getElementById('escape-inventory-pill');
const escapeInventoryLabel = document.getElementById('escape-inventory-label');
const escapeEnabledInput = document.getElementById('escape-enabled-input');
const escapeTimeLimitInput = document.getElementById('escape-time-limit-input');
const escapeBriefingInput = document.getElementById('escape-briefing-input');
const escapeTeamModeInput = document.getElementById('escape-team-mode-input');
const escapeSettingsSaveBtn = document.getElementById('escape-settings-save-btn');
const puzzleIdInput = document.getElementById('puzzle-id-input');
const puzzlePromptInput = document.getElementById('puzzle-prompt-input');
const puzzleAnswerInput = document.getElementById('puzzle-answer-input');
const puzzleMatchModeSelect = document.getElementById('puzzle-match-mode-select');
const puzzleHintsInput = document.getElementById('puzzle-hints-input');
const puzzleMaxAttemptsInput = document.getElementById('puzzle-max-attempts-input');
const puzzleRevealItemSelect = document.getElementById('puzzle-reveal-item-select');
const puzzleUnlockDoorSelect = document.getElementById('puzzle-unlock-door-select');
const puzzleAddBtn = document.getElementById('puzzle-add-btn');
const puzzleCancelBtn = document.getElementById('puzzle-cancel-btn');
const puzzleErrorEl = document.getElementById('puzzle-error');
const puzzleListEl = document.getElementById('puzzle-list');
const puzzleTemplateCardsEl = document.getElementById('puzzle-template-cards');
const puzzleShapeCardsEl = document.getElementById('puzzle-shape-cards');
const puzzleAnalyticsBtn = document.getElementById('puzzle-analytics-btn');
const puzzleAnalyticsListEl = document.getElementById('puzzle-analytics-list');
const escapeLeaderboardBtn = document.getElementById('escape-leaderboard-btn');
const escapeGlobalLeaderboardBtn = document.getElementById('escape-global-leaderboard-btn');
const escapeLeaderboardListEl = document.getElementById('escape-leaderboard-list');
const configureEscapeDoorSection = document.getElementById('configure-escape-door-section');
const configureItemSection = document.getElementById('configure-item-section');
const escapeDoorSelect = document.getElementById('escape-door-select');
const escapeDoorRequiredItemSelect = document.getElementById('escape-door-required-item-select');
const escapeDoorRequiredPuzzlesSelect = document.getElementById('escape-door-required-puzzles-select');
const escapeDoorDestXInput = document.getElementById('escape-door-dest-x-input');
const escapeDoorDestYInput = document.getElementById('escape-door-dest-y-input');
const escapeDoorConfigureBtn = document.getElementById('escape-door-configure-btn');
const hiddenItemSelect = document.getElementById('hidden-item-select');
const hiddenItemKindSelect = document.getElementById('hidden-item-kind-select');
const hiddenItemSingleUseInput = document.getElementById('hidden-item-single-use-input');
const hiddenItemConfigureBtn = document.getElementById('hidden-item-configure-btn');
const puzzleModal = document.getElementById('puzzle-modal');
const puzzleModalClose = document.getElementById('puzzle-modal-close');
const puzzleModalPrompt = document.getElementById('puzzle-modal-prompt');
const puzzleGuessForm = document.getElementById('puzzle-guess-form');
const puzzleGuessInput = document.getElementById('puzzle-guess-input');
const puzzleModalFeedback = document.getElementById('puzzle-modal-feedback');
const puzzleHintBtn = document.getElementById('puzzle-hint-btn');
const puzzleModalHint = document.getElementById('puzzle-modal-hint');
const escapeBriefingModal = document.getElementById('escape-briefing-modal');
const escapeBriefingClose = document.getElementById('escape-briefing-close');
const escapeBriefingText = document.getElementById('escape-briefing-text');
const escapeBriefingStartBtn = document.getElementById('escape-briefing-start-btn');
const escapeWinModal = document.getElementById('escape-win-modal');
const escapeWinClose = document.getElementById('escape-win-close');
const escapeWinText = document.getElementById('escape-win-text');
const escapeWinResetBtn = document.getElementById('escape-win-reset-btn');
const escapeExpiredModal = document.getElementById('escape-expired-modal');
const escapeExpiredClose = document.getElementById('escape-expired-close');
const escapeExpiredResetBtn = document.getElementById('escape-expired-reset-btn');

function initCreator() {
  buildColorSwatches();
  buildOptionButtons('gender-options', AVATAR_OPTIONS.gender, 'gender');
  buildOptionButtons('hair-options', AVATAR_OPTIONS.hair, 'hair');
  buildOptionButtons('beard-options', AVATAR_OPTIONS.beards, 'beard');
  buildOptionButtons('glasses-options', AVATAR_OPTIONS.glasses, 'glasses');
  buildOptionButtons('clothes-options', AVATAR_OPTIONS.clothes, 'clothes');
  buildOptionButtons('accessory-options', AVATAR_OPTIONS.accessories, 'accessory');
  usernameInput.addEventListener('input', () => {
    state.avatar.username = usernameInput.value.trim();
    enterRoomBtn.disabled = state.avatar.username.length === 0;
  });

  enterRoomBtn.addEventListener('click', enterRoom);
  updateAvatarPreview();
}

function buildColorSwatches() {
  const container = document.getElementById('skin-colors');
  AVATAR_OPTIONS.skinColors.forEach(color => {
    const swatch = document.createElement('button');
    swatch.type = 'button';
    swatch.className = 'color-swatch' + (color === state.avatar.skinColor ? ' selected' : '');
    swatch.style.backgroundColor = color;
    swatch.title = color;
    swatch.setAttribute('aria-label', `Skin color ${color}`);
    swatch.setAttribute('aria-pressed', String(color === state.avatar.skinColor));
    swatch.addEventListener('click', () => {
      state.avatar.skinColor = color;
      container.querySelectorAll('.color-swatch').forEach(s => {
        s.classList.remove('selected');
        s.setAttribute('aria-pressed', 'false');
      });
      swatch.classList.add('selected');
      swatch.setAttribute('aria-pressed', 'true');
      updateAvatarPreview();
    });
    container.appendChild(swatch);
  });
}

function buildOptionButtons(containerId, options, field) {
  const container = document.getElementById(containerId);
  options.forEach(option => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'option-btn' + (option === state.avatar[field] ? ' selected' : '');
    btn.textContent = option;
    btn.setAttribute('aria-pressed', String(option === state.avatar[field]));
    btn.addEventListener('click', () => {
      state.avatar[field] = option;
      container.querySelectorAll('.option-btn').forEach(b => {
        b.classList.remove('selected');
        b.setAttribute('aria-pressed', 'false');
      });
      btn.classList.add('selected');
      btn.setAttribute('aria-pressed', 'true');
      updateAvatarPreview();
    });
    container.appendChild(btn);
  });
}

function updateAvatarPreview() {
  avatarPreview.innerHTML = renderAvatarSVG(state.avatar, 'large');
}

function updateCharacterAppearancePreview() {
  if (!characterAppearancePreview) return;
  characterAppearancePreview.innerHTML = renderAvatarSVG(currentCharacterAppearance(), 'normal');
}

function currentCharacterAppearance() {
  return state.editingCharacterAppearance || defaultCharacterAppearance();
}

/**
 * Role picker. Each card spells out how the role changes the character's
 * replies and shows an example line, so the author can see what a role does
 * before committing to it.
 */
function renderCharacterRoleCards() {
  if (!characterRoleCardsEl) return;
  characterRoleCardsEl.innerHTML = '';
  characterRoleCardOptions(state.editingCharacterRole).forEach((option) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'character-role-card' + (option.active ? ' selected' : '');
    card.setAttribute('aria-pressed', String(option.active));
    card.setAttribute('aria-label', `Role: ${option.label}. ${option.description}`);
    card.title = option.description;

    const head = document.createElement('span');
    head.className = 'character-role-card-head';
    const icon = document.createElement('span');
    icon.className = 'character-role-card-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = option.icon;
    const label = document.createElement('span');
    label.className = 'character-role-card-label';
    label.textContent = option.label;
    head.append(icon, label);

    const description = document.createElement('span');
    description.className = 'character-role-card-desc';
    description.textContent = option.description;

    const sample = document.createElement('span');
    sample.className = 'character-role-card-sample';
    sample.textContent = `\u201c${option.sampleLine}\u201d`;

    card.append(head, description, sample);
    card.addEventListener('click', () => {
      state.editingCharacterRole = option.role;
      renderCharacterRoleCards();
    });
    characterRoleCardsEl.appendChild(card);
  });
}

/**
 * Appearance pickers. Every option renders a miniature of *this* character
 * wearing that option, so the author sees the exact change before clicking
 * rather than choosing an abstract word from a dropdown.
 */
function renderCharacterAppearancePickers() {
  if (!characterAppearancePickersEl) return;
  const appearance = currentCharacterAppearance();
  characterAppearancePickersEl.innerHTML = '';

  APPEARANCE_FIELDS.forEach((field) => {
    const row = document.createElement('div');
    row.className = 'appearance-picker';

    const heading = document.createElement('div');
    heading.className = 'appearance-picker-label';
    heading.textContent = field.label;
    row.appendChild(heading);

    const options = document.createElement('div');
    options.className = 'appearance-picker-options' + (field.isColor ? ' is-color' : '');

    appearanceOptionCards(field.key, appearance).forEach((option) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(option.active));
      btn.setAttribute('aria-label', `${field.label}: ${option.label}`);
      btn.title = option.label;

      if (field.isColor) {
        btn.className = 'appearance-color-swatch' + (option.active ? ' selected' : '');
        btn.style.backgroundColor = option.value;
      } else {
        btn.className = 'appearance-option' + (option.active ? ' selected' : '');
        const thumb = document.createElement('span');
        thumb.className = 'appearance-option-thumb';
        thumb.setAttribute('aria-hidden', 'true');
        thumb.innerHTML = renderAvatarSVG(option.appearance, 'normal');
        const caption = document.createElement('span');
        caption.className = 'appearance-option-caption';
        caption.textContent = option.label;
        btn.append(thumb, caption);
      }

      btn.addEventListener('click', () => {
        state.editingCharacterAppearance = option.appearance;
        // Re-render every row, not just this one: changing skin tone or body
        // type alters what the other rows' miniatures should be showing.
        renderCharacterAppearancePickers();
        updateCharacterAppearancePreview();
      });
      options.appendChild(btn);
    });

    row.appendChild(options);
    characterAppearancePickersEl.appendChild(row);
  });
}

function enterRoom() {
  if (!state.avatar.username) return;
  creatorScreen.classList.remove('active');
  gameScreen.classList.add('active');
  initGame();
  connectSocket();
}

function initGame() {
  drawRoom(roomCanvas, { isLobby: state.currentRoomId === 'lobby', roomStyle: state.currentRoomStyle });
  updateBuildModeUi();
  renderMiniMap();
  updateCurrentTileLabel();

  roomCanvas.addEventListener('click', (e) => {
    if (objectDragJustCompleted) {
      // Suppress the synthetic click that follows a completed on-canvas
      // move/resize/rotate drag (§8.2/§8.3), same reasoning as the catalog
      // drag-to-place's own suppression flag: pointerup fires before click,
      // and without this the drag's release would ALSO reselect/move.
      objectDragJustCompleted = false;
      return;
    }
    const coords = canvasToRoomCoords(roomCanvas, e.clientX, e.clientY);

    // While picking a tour stop, a click means "drop the waypoint here" and
    // nothing else -- not select an object, not walk.
    if (state.waypointPickMode) {
      addCharacterWaypoint(coords.x, coords.y);
      setWaypointPickMode(false);
      return;
    }

    // In build mode, clicking any builder-placed object just selects it,
    // showing the floating selection toolbar (§8.1) -- it no longer
    // auto-opens the Configure Object panel; that now only happens when the
    // toolbar's own `tune` icon is clicked (§8.4), so a plain click can also
    // start a drag-to-move (§8.2) without immediately popping a panel over
    // the canvas. Clicking empty space while in build mode deselects.
    if (state.buildMode) {
      const target = getBuilderObjectAtPoint(currentTileBuilderObjects(), coords.x, coords.y);
      if (target) {
        selectBuilderObject(target.objectId);
        return;
      }
      clearBuilderObjectSelection();

      // Build-mode-only doorway/rail click shortcut (design doc §10.4): a
      // click on a *closed* rail (no neighbor tile yet on that edge) is a
      // shortcut for the same "Add Tile" action the Tiles panel's directional
      // buttons trigger. A click on an *open* doorway needs no special case
      // here -- it intentionally falls through to the normal click-to-move
      // handling below, which already walks the avatar there and crosses the
      // tile transition naturally.
      const hotspot = edgeHotspotAtPoint(coords.x, coords.y, neighborTileFlags(state.roomTiles, state.currentTile));
      if (hotspot && !hotspot.isOpen) {
        state.socket?.emit('room:tile:add', { direction: hotspot.edge });
        return;
      }
    }

    // If clicking on a hardcoded interactive lobby object, show its radial menu
    // (custom/user-built rooms start empty and have no fixed lobby furniture)
    const obj = state.currentRoomId === 'lobby' ? getObjectAtPoint(coords.x, coords.y) : null;
    if (obj) {
      showRadialMenu(playersLayer, coords.x, coords.y, obj, (action) => {
        state.socket?.emit('player:action', {
          actionState: action.actionState,
          target: action.target,
          teleport: action.actionState === 'on-table',
        });
      });
      return;  // don't move player
    }

    // If clicking on a builder-placed object, show its interaction menu (Phase E)
    const builderObj = getBuilderObjectAtPoint(currentTileBuilderObjects(), coords.x, coords.y);
    if (builderObj && builderObj.isInteractable && builderObj.interactions?.length) {
      const menuObj = {
        icon: objectTypeIcon(builderObj.objectType),
        label: builderObj.objectType,
        actions: buildInteractionActions(builderObj.interactions),
      };
      showRadialMenu(playersLayer, coords.x, coords.y, menuObj, (action) => {
        state.socket?.emit('room:object:interact', {
          objectId: builderObj.objectId,
          interactionType: action.interactionType,
        });
      });
      return;  // don't move player
    }

    // Otherwise move the player
    dismissRadialMenu();
    state.socket?.emit('player:move', coords);
    clearKeyboardDirection();
    spawnClickMarker(coords.x, coords.y);
  });

  // Escape dismisses the menu
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      dismissRadialMenu();
      if (state.buildMode) clearBuilderObjectSelection();
    }
  });

  // Build Mode keyboard-only selection/undo (design doc
  // feature_designs/build_mode_ui_redesign_feature_design.md §8.6/§13).
  // Tab/Shift+Tab cycles the selected builder object on the current tile;
  // Delete/Backspace removes the selected object (capturing its undo
  // snapshot first); Ctrl+Z/⌘Z reverts the single most recent mutation.
  window.addEventListener('keydown', (e) => {
    if (!state.buildMode || isTypingContext()) return;

    if (e.key === 'Tab') {
      const objects = currentTileBuilderObjects();
      if (!objects.length) return;
      e.preventDefault();
      selectBuilderObject(cycleSelectedObjectId(objects, state.selectedBuilderObjectId, e.shiftKey ? -1 : 1));
      return;
    }

    if ((e.key === 'Delete' || e.key === 'Backspace') && state.selectedBuilderObjectId) {
      const obj = state.builderState.objects.find((o) => o.objectId === state.selectedBuilderObjectId);
      if (!obj) return;
      e.preventDefault();
      state.lastBuilderAction = captureUndoableAction('delete', obj);
      state.socket?.emit('room:object:delete', { objectId: obj.objectId });
      clearBuilderObjectSelection();
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      const emission = buildUndoEmission(state.lastBuilderAction);
      if (!emission) return;
      e.preventDefault();
      state.socket?.emit(emission.event, emission.payload);
      state.lastBuilderAction = null;
      addSystemMessage('Undid last build action.');
    }
  });

  document.getElementById('mode-public').addEventListener('click', () => setChatMode('public'));
  document.getElementById('mode-private').addEventListener('click', () => setChatMode('private'));
  chatForm.addEventListener('submit', (e) => { e.preventDefault(); sendMessage(); });

  chatMessages.addEventListener('click', (evt) => {
    const btn = evt.target.closest('button.chat-report-btn');
    if (!btn) return;
    const messageId = btn.getAttribute('data-message-id');
    if (!messageId) return;
    const reason = window.prompt('Report this message. Reason (optional):', '') || '';
    state.socket?.emit('room:moderation:report', { targetType: 'chat_message', targetId: messageId, reason });
  });

  // Show talking animation while typing in chat box
  chatInput.addEventListener('input', () => {
    if (state.playerId && chatInput.value.trim()) {
      state.talkingUntil.set(state.playerId, Date.now() + 1500);
    }
  });

  roomChooserClose.addEventListener('click', () => {
    roomChooser.classList.add('hidden');
  });

  roomSwitchBtn?.addEventListener('click', () => {
    requestRoomList();
    roomChooser.classList.remove('hidden');
  });

  roomCreateBtn.addEventListener('click', () => {
    const name = roomCreateName.value.trim();
    if (!name) return;
    const topicTags = roomCreateTags.value
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    state.socket?.emit('room:create', {
      name,
      topicTags,
      access: 'public',
      maxUsers: 30,
      roomStyle: roomCreateStyle?.value || DEFAULT_ROOM_STYLE,
    });
  });

  roomRefreshBtn.addEventListener('click', () => {
    requestRoomList();
  });

  let roomFilterTopicDebounceTimer = null;
  roomFilterTopic?.addEventListener('input', () => {
    clearTimeout(roomFilterTopicDebounceTimer);
    roomFilterTopicDebounceTimer = setTimeout(() => requestRoomList(), 300);
  });
  roomFilterAccess?.addEventListener('change', () => requestRoomList());
  roomFilterSort?.addEventListener('change', () => requestRoomList());

  buildModeToggle?.addEventListener('click', () => {
    state.buildMode = !state.buildMode;
    updateBuildModeUi();
    if (state.buildMode) {
      state.socket?.emit('room:builder:request', {});
    } else {
      // Otherwise the next click in the room would silently drop a tour stop
      // instead of walking the player.
      setWaypointPickMode(false);
    }
  });

  buildControls?.querySelectorAll('button[data-dir]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!state.buildMode) return;
      const direction = btn.getAttribute('data-dir');
      if (!direction) return;
      state.socket?.emit('room:tile:add', { direction });
    });
  });

  // Room Builder panel tabs (design doc build_mode_ui_redesign_feature_design.md
  // §6.1): Furniture / Room & Doors / More.
  const builderTabButtons = buildControls?.querySelectorAll('.builder-tab') || [];
  builderTabButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-tab');
      builderTabButtons.forEach((b) => {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      buildControls?.querySelectorAll('.builder-tab-panel').forEach((panel) => {
        panel.classList.toggle('hidden', panel.getAttribute('data-tab-panel') !== target);
      });
    });
  });

  // "More" tab accordion (§6.1), expanded state persisted via
  // builder-preferences.js (§17 Decision D6).
  let expandedAccordionRows = loadExpandedAccordionRows(window.localStorage);
  buildControls?.querySelectorAll('.accordion-row-header').forEach((header) => {
    const rowId = header.closest('.accordion-row')?.getAttribute('data-accordion-row');
    const content = document.getElementById(header.getAttribute('aria-controls'));
    const applyExpanded = (expanded) => {
      header.setAttribute('aria-expanded', String(expanded));
      content?.classList.toggle('hidden', !expanded);
    };
    applyExpanded(rowId ? expandedAccordionRows.includes(rowId) : false);
    header.addEventListener('click', () => {
      if (!rowId) return;
      expandedAccordionRows = toggleAccordionRow(expandedAccordionRows, rowId);
      applyExpanded(expandedAccordionRows.includes(rowId));
      saveExpandedAccordionRows(window.localStorage, expandedAccordionRows);
    });
  });

  tileCloneBtn?.addEventListener('click', () => {
    state.socket?.emit('room:tile:clone', { direction: 'right' });
  });

  tileDeleteBtn?.addEventListener('click', () => {
    state.socket?.emit('room:tile:delete', { x: state.currentTile.x, y: state.currentTile.y });
  });

  tileConfigureBtn?.addEventListener('click', () => {
    state.socket?.emit('room:tile:configure', {
      x: state.currentTile.x,
      y: state.currentTile.y,
      label: tileLabelInput?.value || undefined,
      purposeTag: tilePurposeSelect?.value || undefined,
    });
  });

  // Furniture catalog grid (design doc §7.1): filter chips + search narrow
  // the same in-memory CATALOG_ENTRIES list; clicking (or Enter-activating,
  // since cards are native <button>s) a card places that object type at the
  // current avatar position -- the §7.2 keyboard/no-drag fallback path.
  // sizePreset/color/material are intentionally omitted so the server
  // applies the catalog's own defaults (§7.1's "one card per type" design).
  renderCatalogFilterChips();
  renderCatalogGrid();

  catalogFilterChipsEl?.addEventListener('click', (evt) => {
    const chip = evt.target.closest('button[data-group]');
    if (!chip) return;
    state.catalogFilterGroup = chip.getAttribute('data-group');
    renderCatalogFilterChips();
    renderCatalogGrid();
  });

  catalogSearchInput?.addEventListener('input', () => {
    state.catalogSearchQuery = catalogSearchInput.value || '';
    renderCatalogGrid();
  });

  catalogGridEl?.addEventListener('click', (evt) => {
    if (catalogDragJustCompleted) {
      // Suppress the synthetic click that follows a completed drag-placement
      // (pointerup fires before click) so the object isn't placed twice.
      catalogDragJustCompleted = false;
      return;
    }
    const card = evt.target.closest('button[data-object-type]');
    if (!card) return;
    const me = state.players.get(state.playerId);
    const { x, y } = snapPoint(
      { x: me?.position?.x ?? 400, y: me?.position?.y ?? 300 },
      state.gridSnapEnabled,
    );
    state.socket?.emit('room:object:create', {
      objectType: card.getAttribute('data-object-type'),
      x,
      y,
      editPermission: objectEditAnyoneInput?.checked ? 'anyone' : 'owner_only',
    });
  });

  // Pointer-based drag-to-place from a catalog card to the canvas (§7.2):
  // shared groundwork with future on-canvas dragging (§8.2). A plain
  // tap/click (no movement past CATALOG_DRAG_THRESHOLD) falls through to the
  // click handler above unchanged -- this only engages once the pointer has
  // actually moved, so mouse/touch users get drag-to-place while keyboard
  // users keep the Enter-activated click path with no extra listeners.
  const CATALOG_DRAG_THRESHOLD = 6;
  let catalogDrag = null;
  let catalogDragJustCompleted = false;

  catalogGridEl?.addEventListener('pointerdown', (evt) => {
    if (evt.button !== 0) return;
    const card = evt.target.closest('button[data-object-type]');
    if (!card) return;
    catalogDrag = {
      objectType: card.getAttribute('data-object-type'),
      pointerId: evt.pointerId,
      startX: evt.clientX,
      startY: evt.clientY,
      started: false,
      ghostEl: null,
    };
  });

  window.addEventListener('pointermove', (evt) => {
    if (!catalogDrag || evt.pointerId !== catalogDrag.pointerId) return;
    const dx = evt.clientX - catalogDrag.startX;
    const dy = evt.clientY - catalogDrag.startY;
    if (!catalogDrag.started) {
      if (Math.hypot(dx, dy) < CATALOG_DRAG_THRESHOLD) return;
      catalogDrag.started = true;
      catalogDrag.ghostEl = createCatalogDragGhost(catalogDrag.objectType);
      document.body.appendChild(catalogDrag.ghostEl);
    }
    positionCatalogDragGhost(catalogDrag.ghostEl, evt.clientX, evt.clientY);
    updateCatalogDragGhostTint(catalogDrag.ghostEl, evt.clientX, evt.clientY);
  });

  window.addEventListener('pointerup', (evt) => {
    if (!catalogDrag || evt.pointerId !== catalogDrag.pointerId) return;
    const { objectType, started, ghostEl } = catalogDrag;
    ghostEl?.remove();
    catalogDrag = null;
    if (!started) return; // plain tap/click, handled by the `click` listener above

    // The subsequent synthetic `click` only fires on catalogGridEl if the
    // pointerup target is still within it (down+up on the same element) --
    // a drop over the canvas releases outside catalogGridEl entirely, so no
    // `click` ever arrives there to consume this flag. Self-clear it on the
    // next tick regardless, so a drag dropped on the canvas can never
    // silently swallow some later, unrelated plain click on a card.
    catalogDragJustCompleted = true;
    setTimeout(() => { catalogDragJustCompleted = false; }, 0);

    const rect = roomCanvas.getBoundingClientRect();
    const overCanvas = evt.clientX >= rect.left && evt.clientX <= rect.right
      && evt.clientY >= rect.top && evt.clientY <= rect.bottom;
    if (!overCanvas) return; // dropped outside the canvas -- cancel, no event (§7.2)

    const coords = canvasToRoomCoords(roomCanvas, evt.clientX, evt.clientY);
    const { x, y } = snapPoint(coords, state.gridSnapEnabled);
    state.socket?.emit('room:object:create', {
      objectType,
      x,
      y,
      editPermission: objectEditAnyoneInput?.checked ? 'anyone' : 'owner_only',
    });
  });

  // A gesture can be interrupted (e.g. the browser takes over for a touch
  // scroll) without ever firing `pointerup` -- without this, the ghost
  // element would stay stuck on screen forever. Treat it the same as
  // dropping outside the canvas: cancel, no event.
  window.addEventListener('pointercancel', (evt) => {
    if (!catalogDrag || evt.pointerId !== catalogDrag.pointerId) return;
    catalogDrag.ghostEl?.remove();
    catalogDrag = null;
  });

  // On-canvas move/resize/rotate drag for the selected builder object
  // (design doc §8.2/§8.3), reusing the catalog drag-to-place's threshold +
  // self-clearing "just completed" flag + pointercancel-cleanup pattern
  // (§7.2) to distinguish a plain click-to-select from an actual drag. The
  // object is mutated in place each pointermove; room-renderer.js's own
  // requestAnimationFrame loop (not this code) picks the change up on the
  // very next frame once refreshCanvasBuilderObjects() re-hands it the
  // current tile's object list, so no extra redraw call is needed here.
  const OBJECT_DRAG_THRESHOLD = 6;
  let objectDrag = null;
  let objectDragJustCompleted = false;
  let rotateArmed = false;

  roomCanvas.addEventListener('pointerdown', (evt) => {
    if (evt.button !== 0 || !state.buildMode) return;
    const selected = selectedTileBuilderObject();
    if (!selected) return;
    const coords = canvasToRoomCoords(roomCanvas, evt.clientX, evt.clientY);

    if (rotateArmed) {
      rotateArmed = false;
      updateBuilderToolbarRotateArmed(false);
      const cx = selected.x + selected.width / 2;
      const cy = selected.y + selected.height / 2;
      objectDrag = {
        obj: selected,
        mode: 'rotate',
        pointerId: evt.pointerId,
        startClientX: evt.clientX,
        startClientY: evt.clientY,
        startRotation: selected.rotation || 0,
        startAngle: angleDegrees(cx, cy, coords.x, coords.y),
        moved: false,
      };
      return;
    }

    // Locked objects (§8.5) can be selected/viewed but not moved or resized
    // -- the toolbar is already reduced to a read-only `tune`, and there are
    // no resize handles drawn for them, but guard here too since a stale
    // handle-shaped pointerdown could otherwise still slip through.
    if (selected.isLocked) return;

    const handle = resizeHandleAtPoint(selected, coords.x, coords.y);
    if (handle) {
      objectDrag = {
        obj: selected,
        mode: 'resize',
        handle,
        pointerId: evt.pointerId,
        startClientX: evt.clientX,
        startClientY: evt.clientY,
        moved: false,
      };
      return;
    }

    // A pointerdown inside the selection box (but not on a handle) starts a
    // move -- only when it lands on the ALREADY-selected object, so a
    // pointerdown on a *different* object always falls through to the plain
    // `click` handler's re-selection instead of silently moving the wrong
    // thing.
    const target = getBuilderObjectAtPoint(currentTileBuilderObjects(), coords.x, coords.y);
    if (target?.objectId === selected.objectId) {
      objectDrag = {
        obj: selected,
        mode: 'move',
        pointerId: evt.pointerId,
        startClientX: evt.clientX,
        startClientY: evt.clientY,
        grabOffsetX: coords.x - selected.x,
        grabOffsetY: coords.y - selected.y,
        moved: false,
      };
    }
  });

  window.addEventListener('pointermove', (evt) => {
    if (!objectDrag || evt.pointerId !== objectDrag.pointerId) return;
    if (!objectDrag.moved) {
      const dx = evt.clientX - objectDrag.startClientX;
      const dy = evt.clientY - objectDrag.startClientY;
      if (Math.hypot(dx, dy) < OBJECT_DRAG_THRESHOLD) return;
      objectDrag.moved = true;
      // Captured now (before any mutation below) so undo restores exactly
      // what the object looked like before this drag, not a mid-drag value.
      objectDrag.priorAction = captureUndoableAction(objectDrag.mode, objectDrag.obj);
    }

    const coords = canvasToRoomCoords(roomCanvas, evt.clientX, evt.clientY);
    const obj = objectDrag.obj;
    if (objectDrag.mode === 'move') {
      const snapped = snapPoint(
        { x: coords.x - objectDrag.grabOffsetX, y: coords.y - objectDrag.grabOffsetY },
        state.gridSnapEnabled,
      );
      obj.x = snapped.x;
      obj.y = snapped.y;
    } else if (objectDrag.mode === 'resize') {
      const result = computeResizeFromHandle(obj, objectDrag.handle, coords.x, coords.y, { preserveAspect: evt.shiftKey });
      obj.x = result.x;
      obj.y = result.y;
      obj.width = result.width;
      obj.height = result.height;
    } else if (objectDrag.mode === 'rotate') {
      const cx = obj.x + obj.width / 2;
      const cy = obj.y + obj.height / 2;
      const currentAngle = angleDegrees(cx, cy, coords.x, coords.y);
      obj.rotation = computeDragRotation(objectDrag.startRotation, objectDrag.startAngle, currentAngle);
    }
    refreshCanvasBuilderObjects();
  });

  window.addEventListener('pointerup', (evt) => {
    if (!objectDrag || evt.pointerId !== objectDrag.pointerId) return;
    const { obj, mode, moved, priorAction } = objectDrag;
    objectDrag = null;
    if (!moved) return; // plain click on the selected object/handle -- no drag happened

    objectDragJustCompleted = true;
    setTimeout(() => { objectDragJustCompleted = false; }, 0);

    state.lastBuilderAction = priorAction;
    // Unlike the object-list row's plain <input>/<select> fields, this drag
    // already mutated `obj` in place for live visual feedback -- so unlike
    // those fields, a REJECTED mutation (e.g. no edit permission) needs an
    // explicit revert, not just an error toast, or the object would stay
    // stuck at the optimistic position/size/rotation nobody actually saved.
    // The ack callback receives the server's confirmed object on success
    // (every room:object:* handler in server/main.py returns it) or nothing
    // on the early-return error path.
    const revertIfRejected = (ack) => {
      if (ack || !priorAction) return;
      Object.assign(obj, priorAction.prior);
      refreshCanvasBuilderObjects();
    };
    if (mode === 'move') {
      state.socket?.emit('room:object:move', { objectId: obj.objectId, x: obj.x, y: obj.y }, revertIfRejected);
    } else if (mode === 'resize') {
      state.socket?.emit('room:object:resize', { objectId: obj.objectId, width: obj.width, height: obj.height }, revertIfRejected);
    } else if (mode === 'rotate') {
      state.socket?.emit('room:object:rotate', { objectId: obj.objectId, rotation: obj.rotation }, revertIfRejected);
    }
  });

  // Same "interrupted gesture" concern as the catalog drag's own
  // pointercancel handler -- except here the object was already mutated
  // in place for live visual feedback, so it also needs reverting (there is
  // no server round-trip to correct it, since no event was ever emitted).
  window.addEventListener('pointercancel', (evt) => {
    if (!objectDrag || evt.pointerId !== objectDrag.pointerId) return;
    if (objectDrag.moved && objectDrag.priorAction) {
      Object.assign(objectDrag.obj, objectDrag.priorAction.prior);
      refreshCanvasBuilderObjects();
    }
    objectDrag = null;
  });

  builderObjectToolbar?.addEventListener('click', (evt) => {
    const btn = evt.target.closest('button[data-toolbar-action]');
    // No extra "is this read-only" guard needed here: a read-only/locked
    // selection already renders with only the `tune` button visible (the
    // other 3 have `.hidden` applied by updateBuilderObjectToolbar), and
    // `tune` itself is meant to stay clickable in that state -- it opens
    // the config panel read-only-labeled as "View details", it doesn't
    // mutate anything.
    if (!btn || btn.classList.contains('hidden')) return;
    const selected = selectedTileBuilderObject();
    if (!selected) return;
    const action = btn.getAttribute('data-toolbar-action');
    if (action === 'rotate_right') {
      rotateArmed = !rotateArmed;
      updateBuilderToolbarRotateArmed(rotateArmed);
    } else if (action === 'tune') {
      selectBuilderObjectForConfiguration(selected);
    } else if (action === 'palette') {
      // No new popover (design doc §8.3's recolor is already implemented
      // via the object-list row's inline Color/Material <select>s, §17
      // Decision-style placement note) -- this just scrolls/focuses that
      // row's color select as a shortcut from the canvas.
      const colorSelect = objectListEl?.querySelector(`[data-object-id="${selected.objectId}"] select[data-field="color"]`);
      colorSelect?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      colorSelect?.focus();
    } else if (action === 'delete') {
      state.lastBuilderAction = captureUndoableAction('delete', selected);
      state.socket?.emit('room:object:delete', { objectId: selected.objectId });
      clearBuilderObjectSelection();
    }
  });

  roomStyleSwatchesEl?.addEventListener('click', (evt) => {
    const btn = evt.target.closest('button[data-style-id]');
    if (!btn) return;
    state.socket?.emit('room:style:set', { styleId: btn.getAttribute('data-style-id') });
  });

  gridSnapToggle?.addEventListener('click', () => {
    state.gridSnapEnabled = !state.gridSnapEnabled;
    updateGridSnapUi();
  });
  updateGridSnapUi();

  zoneAddBtn?.addEventListener('click', () => {
    state.socket?.emit('room:zone:create', {
      zoneType: zoneTypeSelect?.value || 'collision',
      minX: Number(zoneMinX?.value ?? 0),
      minY: Number(zoneMinY?.value ?? 0),
      maxX: Number(zoneMaxX?.value ?? 0),
      maxY: Number(zoneMaxY?.value ?? 0),
    });
  });

  zoneListEl?.addEventListener('click', (evt) => {
    const btn = evt.target.closest('button[data-action="delete"]');
    if (!btn) return;
    const zoneId = btn.getAttribute('data-zone-id');
    if (!zoneId) return;
    state.socket?.emit('room:zone:delete', { zoneId });
  });

  triggerAddBtn?.addEventListener('click', () => {
    const zoneId = triggerZoneSelect?.value;
    if (!zoneId) return;
    state.socket?.emit('room:trigger:create', {
      zoneId,
      eventType: triggerEventInput?.value || 'custom_event',
      repeatable: !!triggerRepeatableInput?.checked,
    });
  });

  triggerListEl?.addEventListener('click', (evt) => {
    const btn = evt.target.closest('button[data-action="delete"]');
    if (!btn) return;
    const triggerId = btn.getAttribute('data-trigger-id');
    if (!triggerId) return;
    state.socket?.emit('room:trigger:delete', { triggerId });
  });

  versionSaveBtn?.addEventListener('click', () => {
    state.socket?.emit('room:version:save', {});
  });

  versionPublishBtn?.addEventListener('click', () => {
    const latest = state.builderVersions[0];
    if (!latest) return;
    state.socket?.emit('room:version:publish', { versionNumber: latest.versionNumber });
  });

  externalLinksInput?.addEventListener('change', () => {
    state.socket?.emit('room:moderation:external_links:set', { allowed: !!externalLinksInput.checked });
  });

  moderationPlayerListEl?.addEventListener('change', (evt) => {
    const select = evt.target.closest('select.mod-role-select');
    if (!select) return;
    const targetId = select.getAttribute('data-player-id');
    if (!targetId) return;
    state.socket?.emit('room:role:assign', { targetId, role: select.value });
  });

  moderationPlayerListEl?.addEventListener('click', (evt) => {
    const btn = evt.target.closest('button[data-player-id]');
    if (!btn) return;
    const targetId = btn.getAttribute('data-player-id');
    if (!targetId) return;
    if (btn.classList.contains('mod-mute-btn')) {
      const event = state.mutedPlayers.has(targetId) ? 'room:moderation:unmute' : 'room:moderation:mute';
      state.socket?.emit(event, { targetId });
    } else if (btn.classList.contains('mod-kick-btn')) {
      state.socket?.emit('room:moderation:kick', { targetId });
    } else if (btn.classList.contains('mod-ban-btn')) {
      state.socket?.emit('room:moderation:ban', { targetId });
    }
  });

  auditLogBtn?.addEventListener('click', () => {
    if (auditLogListEl && !auditLogListEl.classList.contains('hidden')) {
      auditLogListEl.classList.add('hidden');
      return;
    }
    state.socket?.emit('room:moderation:audit_log:request', {}, (log) => {
      if (!auditLogListEl) return;
      const entries = Array.isArray(log) ? log : [];
      auditLogListEl.innerHTML = entries.length
        ? entries.map((entry) => `<li>${escapeHtml(entry.actorId)} → ${escapeHtml(entry.action)}${entry.targetId ? ` (${escapeHtml(entry.targetId)})` : ''}</li>`).join('')
        : '<li>No audit log entries yet.</li>';
      auditLogListEl.classList.remove('hidden');
    });
  });

  reportsBtn?.addEventListener('click', () => {
    if (reportsListEl && !reportsListEl.classList.contains('hidden')) {
      reportsListEl.classList.add('hidden');
      return;
    }
    state.socket?.emit('room:moderation:reports:request', {}, (reports) => {
      if (!reportsListEl) return;
      const entries = Array.isArray(reports) ? reports : [];
      reportsListEl.innerHTML = entries.length
        ? entries.map((r) => `<li>${escapeHtml(r.reporterId)} reported ${escapeHtml(r.targetType)} ${escapeHtml(r.targetId || '')}${r.reason ? `: ${escapeHtml(r.reason)}` : ''}</li>`).join('')
        : '<li>No reports yet.</li>';
      reportsListEl.classList.remove('hidden');
    });
  });

  objectListEl?.addEventListener('click', (evt) => {
    const btn = evt.target.closest('button[data-action]');
    if (!btn) return;
    const objectId = btn.getAttribute('data-object-id');
    const action = btn.getAttribute('data-action');
    if (!objectId || !action) return;
    if (action === 'lock') {
      const locked = btn.getAttribute('data-locked') === 'true';
      state.socket?.emit('room:object:lock', { objectId, locked: !locked });
    } else if (action === 'duplicate') {
      state.socket?.emit('room:object:duplicate', { objectId });
    } else if (action === 'delete') {
      const obj = state.builderState.objects.find((o) => o.objectId === objectId);
      if (obj) state.lastBuilderAction = captureUndoableAction('delete', obj);
      state.socket?.emit('room:object:delete', { objectId });
    } else if (action === 'front' || action === 'back') {
      state.socket?.emit('room:object:layer', { objectId, action });
    }
  });

  objectListEl?.addEventListener('change', (evt) => {
    const input = evt.target.closest('input[data-field], select[data-field]');
    if (!input) return;
    const row = input.closest('[data-object-id]');
    const objectId = row?.getAttribute('data-object-id');
    const field = input.getAttribute('data-field');
    if (!objectId) return;
    if (field === 'editPermission') {
      state.socket?.emit('room:object:permission', {
        objectId,
        editPermission: input.checked ? 'anyone' : 'owner_only',
      });
      return;
    }
    const priorObj = state.builderState.objects.find((o) => o.objectId === objectId);
    if (field === 'color' || field === 'material') {
      const other = row.querySelector(`select[data-field="${field === 'color' ? 'material' : 'color'}"]`);
      const color = field === 'color' ? input.value : (other?.value || undefined);
      const material = field === 'material' ? input.value : (other?.value || undefined);
      if (priorObj) state.lastBuilderAction = captureUndoableAction('style', priorObj);
      state.socket?.emit('room:object:style', { objectId, color: color || undefined, material: material || undefined });
      return;
    }
    const value = Number(input.value);
    if (Number.isNaN(value)) return;
    if (field === 'x' || field === 'y') {
      const other = row.querySelector(`input[data-field="${field === 'x' ? 'y' : 'x'}"]`);
      const x = field === 'x' ? value : Number(other?.value ?? 0);
      const y = field === 'y' ? value : Number(other?.value ?? 0);
      if (priorObj) state.lastBuilderAction = captureUndoableAction('move', priorObj);
      state.socket?.emit('room:object:move', { objectId, x, y });
    } else if (field === 'width' || field === 'height') {
      const other = row.querySelector(`input[data-field="${field === 'width' ? 'height' : 'width'}"]`);
      const width = field === 'width' ? value : Number(other?.value ?? 1);
      const height = field === 'height' ? value : Number(other?.value ?? 1);
      if (priorObj) state.lastBuilderAction = captureUndoableAction('resize', priorObj);
      state.socket?.emit('room:object:resize', { objectId, width, height });
    } else if (field === 'rotation') {
      if (priorObj) state.lastBuilderAction = captureUndoableAction('rotate', priorObj);
      state.socket?.emit('room:object:rotate', { objectId, rotation: value });
    }
  });

  versionListEl?.addEventListener('click', (evt) => {
    const btn = evt.target.closest('button[data-action="rollback"]');
    if (!btn) return;
    const versionNumber = Number(btn.getAttribute('data-version'));
    if (Number.isNaN(versionNumber)) return;
    state.socket?.emit('room:version:rollback', { versionNumber });
  });

  bookShelfSelect?.addEventListener('change', () => {
    exitBookEditMode();
    const objectId = bookShelfSelect.value;
    if (!objectId) {
      renderBuilderBookList();
      return;
    }
    state.suppressReaderModalForBrowse = true;
    state.socket?.emit('room:object:interact', { objectId, interactionType: 'browse_books' });
  });

  bookAddBtn?.addEventListener('click', () => {
    const objectId = bookShelfSelect?.value;
    if (!objectId) return;
    const title = bookTitleInput?.value?.trim();
    const contentBody = bookContentInput?.value?.trim();
    const validation = validateBookInput({ title, contentBody });
    if (!validation.valid) {
      showBookFormError(validation.error);
      return;
    }
    const editingBookId = state.editingBookId;
    const applyAdd = () => {
      const bookId = editingBookId || `book-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
      state.socket?.emit('room:book:add', {
        objectId,
        bookId,
        title,
        author: bookAuthorInput?.value || undefined,
        summary: bookSummaryInput?.value || undefined,
        contentType: bookContentTypeSelect?.value || 'inline',
        contentBody,
      }, (book) => {
        if (!book) return;
        state.builderBooks[objectId] = [...(state.builderBooks[objectId] || []), book];
        renderBuilderBookList();
      });
      if (editingBookId) exitBookEditMode();
      else showBookFormError('');
      if (bookTitleInput) bookTitleInput.value = '';
      if (bookAuthorInput) bookAuthorInput.value = '';
      if (bookSummaryInput) bookSummaryInput.value = '';
      if (bookContentInput) bookContentInput.value = '';
    };
    if (editingBookId) {
      state.socket?.emit('room:book:remove', { objectId, bookId: editingBookId }, (removed) => {
        if (!removed) return;
        state.builderBooks[objectId] = (state.builderBooks[objectId] || []).filter((b) => b.bookId !== editingBookId);
        applyAdd();
      });
    } else {
      applyAdd();
    }
  });

  bookCancelBtn?.addEventListener('click', () => exitBookEditMode());

  bookListEl?.addEventListener('click', (evt) => {
    const editBtn = evt.target.closest('button[data-action="edit-book"]');
    if (editBtn) {
      const objectId = bookShelfSelect?.value;
      const bookId = editBtn.getAttribute('data-book-id');
      const book = (state.builderBooks[objectId] || []).find((b) => b.bookId === bookId);
      if (book) enterBookEditMode(book);
      return;
    }
    const btn = evt.target.closest('button[data-action="remove-book"]');
    if (!btn) return;
    const objectId = bookShelfSelect?.value;
    const bookId = btn.getAttribute('data-book-id');
    if (!objectId || !bookId) return;
    state.socket?.emit('room:book:remove', { objectId, bookId }, (removed) => {
      if (!removed) return;
      state.builderBooks[objectId] = (state.builderBooks[objectId] || []).filter((b) => b.bookId !== bookId);
      renderBuilderBookList();
    });
    if (state.editingBookId === bookId) exitBookEditMode();
  });


  readerModalClose?.addEventListener('click', closeReaderModal);

  // Below the stacking breakpoint the two panes sit one above the other, so
  // "back to shelf" is a scroll rather than a view switch.
  readerBackBtn?.addEventListener('click', () => {
    saveCurrentReadingProgress();
    readerBookList?.scrollIntoView({ block: 'start' });
  });

  readerSearchInput?.addEventListener('input', () => {
    state.readerFilter = readerSearchInput.value;
    renderReaderSidebar();
  });

  readerBookList?.addEventListener('click', (evt) => {
    const li = evt.target.closest('li[data-book-id]');
    if (!li || !state.readerModalObjectId) return;
    const objectId = state.readerModalObjectId;
    const books = state.builderBooks[objectId] || [];
    const book = books.find((b) => b.bookId === li.getAttribute('data-book-id'));
    if (book) openReaderBookView(objectId, book, book.progress ?? 0);
  });

  videoTvSelect?.addEventListener('change', () => {
    exitVideoEditMode();
    const objectId = videoTvSelect.value;
    if (!objectId) {
      renderBuilderVideoList();
      return;
    }
    state.suppressMediaModalForBrowse = true;
    state.socket?.emit('room:object:interact', { objectId, interactionType: 'open_playlist' });
  });

  videoAddBtn?.addEventListener('click', () => {
    const objectId = videoTvSelect?.value;
    if (!objectId) return;
    const title = videoTitleInput?.value?.trim();
    const validation = validateMediaItemInput({ title, youtubeInput: videoYoutubeInput?.value?.trim() });
    if (!validation.valid) {
      addSystemMessage(validation.error);
      return;
    }
    const { youtubeVideoId } = validation;
    const editingVideoId = state.editingVideoId;
    const applyAdd = () => {
      const videoId = editingVideoId || `video-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
      state.socket?.emit('room:media:video:add', {
        objectId, videoId, title, youtubeVideoId, description: videoDescriptionInput?.value || undefined,
      }, (video) => {
        if (!video) return;
        state.builderVideos[objectId] = [...(state.builderVideos[objectId] || []), video];
        renderBuilderVideoList();
      });
      if (editingVideoId) exitVideoEditMode();
      if (videoTitleInput) videoTitleInput.value = '';
      if (videoYoutubeInput) videoYoutubeInput.value = '';
      if (videoDescriptionInput) videoDescriptionInput.value = '';
      updateYoutubeLinkPreview('', videoYoutubeThumb, videoYoutubeHint, videoYoutubeError);
    };
    if (editingVideoId) {
      state.socket?.emit('room:media:video:remove', { objectId, videoId: editingVideoId }, (removed) => {
        if (!removed) return;
        state.builderVideos[objectId] = (state.builderVideos[objectId] || []).filter((v) => v.videoId !== editingVideoId);
        applyAdd();
      });
    } else {
      applyAdd();
    }
  });

  videoCancelBtn?.addEventListener('click', () => exitVideoEditMode());

  videoYoutubeInput?.addEventListener('input', () => {
    updateYoutubeLinkPreview(videoYoutubeInput.value, videoYoutubeThumb, videoYoutubeHint, videoYoutubeError);
  });

  videoListEl?.addEventListener('click', (evt) => {
    const editBtn = evt.target.closest('button[data-action="edit-video"]');
    if (editBtn) {
      const objectId = videoTvSelect?.value;
      const videoId = editBtn.getAttribute('data-video-id');
      const video = (state.builderVideos[objectId] || []).find((v) => v.videoId === videoId);
      if (video) enterVideoEditMode(video);
      return;
    }
    const btn = evt.target.closest('button[data-action="remove-video"]');
    if (!btn) return;
    const objectId = videoTvSelect?.value;
    const videoId = btn.getAttribute('data-video-id');
    if (!objectId || !videoId) return;
    state.socket?.emit('room:media:video:remove', { objectId, videoId }, (removed) => {
      if (!removed) return;
      state.builderVideos[objectId] = (state.builderVideos[objectId] || []).filter((v) => v.videoId !== videoId);
      renderBuilderVideoList();
    });
    if (state.editingVideoId === videoId) exitVideoEditMode();
  });


  trackPlayerSelect?.addEventListener('change', () => {
    exitTrackEditMode();
    const objectId = trackPlayerSelect.value;
    if (!objectId) {
      renderBuilderTrackList();
      return;
    }
    state.suppressMediaModalForBrowse = true;
    state.socket?.emit('room:object:interact', { objectId, interactionType: 'view_playlist' });
  });

  trackAddBtn?.addEventListener('click', () => {
    const objectId = trackPlayerSelect?.value;
    if (!objectId) return;
    const title = trackTitleInput?.value?.trim();
    const validation = validateMediaItemInput({ title, youtubeInput: trackYoutubeInput?.value?.trim() });
    if (!validation.valid) {
      addSystemMessage(validation.error);
      return;
    }
    const { youtubeVideoId } = validation;
    const editingTrackId = state.editingTrackId;
    const applyAdd = () => {
      const trackId = editingTrackId || `track-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
      state.socket?.emit('room:media:track:add', {
        objectId, trackId, title, youtubeVideoId, artist: trackArtistInput?.value || undefined,
      }, (track) => {
        if (!track) return;
        state.builderTracks[objectId] = [...(state.builderTracks[objectId] || []), track];
        renderBuilderTrackList();
      });
      if (editingTrackId) exitTrackEditMode();
      if (trackTitleInput) trackTitleInput.value = '';
      if (trackArtistInput) trackArtistInput.value = '';
      if (trackYoutubeInput) trackYoutubeInput.value = '';
      updateYoutubeLinkPreview('', trackYoutubeThumb, trackYoutubeHint, trackYoutubeError);
    };
    if (editingTrackId) {
      state.socket?.emit('room:media:track:remove', { objectId, trackId: editingTrackId }, (removed) => {
        if (!removed) return;
        state.builderTracks[objectId] = (state.builderTracks[objectId] || []).filter((t) => t.trackId !== editingTrackId);
        applyAdd();
      });
    } else {
      applyAdd();
    }
  });

  trackCancelBtn?.addEventListener('click', () => exitTrackEditMode());

  trackYoutubeInput?.addEventListener('input', () => {
    updateYoutubeLinkPreview(trackYoutubeInput.value, trackYoutubeThumb, trackYoutubeHint, trackYoutubeError);
  });

  trackListEl?.addEventListener('click', (evt) => {
    const editBtn = evt.target.closest('button[data-action="edit-track"]');
    if (editBtn) {
      const objectId = trackPlayerSelect?.value;
      const trackId = editBtn.getAttribute('data-track-id');
      const track = (state.builderTracks[objectId] || []).find((t) => t.trackId === trackId);
      if (track) enterTrackEditMode(track);
      return;
    }
    const btn = evt.target.closest('button[data-action="remove-track"]');
    if (!btn) return;
    const objectId = trackPlayerSelect?.value;
    const trackId = btn.getAttribute('data-track-id');
    if (!objectId || !trackId) return;
    state.socket?.emit('room:media:track:remove', { objectId, trackId }, (removed) => {
      if (!removed) return;
      state.builderTracks[objectId] = (state.builderTracks[objectId] || []).filter((t) => t.trackId !== trackId);
      renderBuilderTrackList();
    });
    if (state.editingTrackId === trackId) exitTrackEditMode();
  });


  mediaModalClose?.addEventListener('click', closeMediaModal);

  mediaBackBtn?.addEventListener('click', () => {
    mediaPlaylistList?.scrollIntoView({ block: 'start' });
  });

  mediaSearchInput?.addEventListener('input', () => {
    state.mediaFilter = mediaSearchInput.value;
    renderMediaSidebar();
  });

  mediaPlaylistList?.addEventListener('click', (evt) => {
    const li = evt.target.closest('li[data-item-id]');
    if (!li || !state.mediaModalObjectId) return;
    const objectId = state.mediaModalObjectId;
    const objectType = state.mediaModalObjectType;
    const itemId = li.getAttribute('data-item-id');
    const items = objectType === 'tv' ? (state.builderVideos[objectId] || []) : (state.builderTracks[objectId] || []);
    const item = items.find((i) => (objectType === 'tv' ? i.videoId : i.trackId) === itemId);
    if (item) openMediaPlayerView(objectId, objectType, item, state.mediaSyncSessions.get(objectId) ?? null);
  });

  mediaSyncToggleBtn?.addEventListener('click', () => {
    const objectId = state.mediaModalObjectId;
    if (!objectId) return;
    const mode = mediaSyncToggleBtn.dataset.mode;
    if (mode === 'start') {
      if (!state.mediaCurrentItem) return;
      const itemId = state.mediaModalObjectType === 'tv' ? state.mediaCurrentItem.videoId : state.mediaCurrentItem.trackId;
      state.socket?.emit('room:media:sync:start', { objectId, itemId });
    } else if (mode === 'join') {
      state.socket?.emit('room:media:sync:join', { objectId });
    } else if (mode === 'leave') {
      state.socket?.emit('room:media:sync:leave', { objectId });
    } else if (mode === 'end') {
      state.socket?.emit('room:media:sync:end', { objectId });
    }
  });

  characterNpcSelect?.addEventListener('change', () => {
    // A stop picked on the map belongs to whichever character was selected
    // when picking started, so switching characters must cancel it.
    setWaypointPickMode(false);
    renderCharacterConfigFields();
    renderBuilderStoryNodeList();
  });

  characterConfigureBtn?.addEventListener('click', () => {
    const objectId = characterNpcSelect?.value;
    const name = characterNameInput?.value?.trim();
    const role = state.editingCharacterRole;
    const startNodeId = characterStartNodeInput?.value?.trim();
    if (!objectId || !name || !startNodeId) {
      addSystemMessage('Enter a name and start node ID for this character.');
      return;
    }
    state.socket?.emit('room:character:configure', {
      objectId, name, role, startNodeId, portraitUrl: characterPortraitInput?.value || undefined,
    }, (character) => {
      if (!character) return;
      state.builderCharacters[objectId] = character;
    });
  });

  characterAppearanceBtn?.addEventListener('click', () => {
    const objectId = characterNpcSelect?.value;
    if (!objectId) {
      addSystemMessage('Select an AI character first.');
      return;
    }
    const appearance = currentCharacterAppearance();
    state.socket?.emit('room:character:appearance', { objectId, appearance }, (character) => {
      if (!character) return;
      state.builderCharacters[objectId] = character;
      renderAiCharacters();
    });
  });


  characterKnowledgeBaseTitleBtn?.addEventListener('click', () => {
    const objectId = characterNpcSelect?.value;
    if (!objectId) return;
    const title = characterKnowledgeBaseTitleInput?.value?.trim() || null;
    state.socket?.emit('room:character:knowledge_base:title:set', { objectId, title }, (character) => {
      if (!character) return;
      state.builderCharacters[objectId] = character;
      renderCharacterConfigFields();
    });
  });

  knowledgeDocumentTypeSelect?.addEventListener('change', () => {
    updateKnowledgeDocumentFormFields();
  });

  knowledgeDocumentAddBtn?.addEventListener('click', () => {
    const objectId = characterNpcSelect?.value;
    if (!objectId) return;
    const docId = state.editingKnowledgeDocId;
    const documentCount = state.builderCharacters[objectId]?.knowledgeBase?.documents?.length ?? 0;
    if (!docId && isKnowledgeBaseFull(documentCount)) {
      if (knowledgeDocumentError) {
        knowledgeDocumentError.textContent = `Knowledge base is full (${MAX_KNOWLEDGE_DOCUMENTS} documents). Remove a document to add a new one.`;
        knowledgeDocumentError.classList.remove('hidden');
      }
      return;
    }
    const title = knowledgeDocumentTitleInput?.value ?? '';
    const docType = knowledgeDocumentTypeSelect?.value ?? 'text';
    const content = knowledgeDocumentContentInput?.value ?? '';
    const url = knowledgeDocumentUrlInput?.value ?? '';
    const validation = validateKnowledgeDocumentInput({ title, docType, content, url });
    if (!validation.valid) {
      if (knowledgeDocumentError) {
        knowledgeDocumentError.textContent = validation.error;
        knowledgeDocumentError.classList.remove('hidden');
      }
      return;
    }
    knowledgeDocumentError?.classList.add('hidden');
    const eventName = docId
      ? 'room:character:knowledge_base:document:update'
      : 'room:character:knowledge_base:document:add';
    const payload = {
      objectId,
      title: title.trim(),
      docType,
      content: docType === 'link' ? undefined : content.trim(),
      url: docType === 'link' ? url.trim() : undefined,
    };
    if (docId) payload.docId = docId;
    state.socket?.emit(eventName, payload, (character) => {
      if (!character) return;
      state.builderCharacters[objectId] = character;
      exitKnowledgeDocumentEditMode();
      renderCharacterConfigFields();
    });
  });


  knowledgeDocumentCancelBtn?.addEventListener('click', () => {
    const objectId = characterNpcSelect?.value;
    exitKnowledgeDocumentEditMode();
    renderKnowledgeDocumentList(objectId ? state.builderCharacters[objectId] : null);
  });

  knowledgeDocumentList?.addEventListener('click', (event) => {
    const objectId = characterNpcSelect?.value;
    if (!objectId) return;
    const moveBtn = event.target.closest('[data-move-doc-id]');
    if (moveBtn) {
      const docId = moveBtn.dataset.moveDocId;
      const direction = moveBtn.dataset.moveDirection;
      state.socket?.emit('room:character:knowledge_base:document:reorder', { objectId, docId, direction }, (character) => {
        if (!character) return;
        state.builderCharacters[objectId] = character;
        renderCharacterConfigFields();
      });
      return;
    }
    const editBtn = event.target.closest('[data-edit-doc-id]');
    if (editBtn) {
      const docId = editBtn.dataset.editDocId;
      const character = state.builderCharacters[objectId];
      const doc = character?.knowledgeBase?.documents?.find((d) => d.docId === docId);
      if (doc) enterKnowledgeDocumentEditMode(doc);
      return;
    }
    const removeBtn = event.target.closest('[data-doc-id]');
    if (!removeBtn) return;
    const docId = removeBtn.dataset.docId;
    if (!docId) return;
    state.socket?.emit('room:character:knowledge_base:document:remove', { objectId, docId }, (character) => {
      if (!character) return;
      state.builderCharacters[objectId] = character;
      if (state.editingKnowledgeDocId === docId) exitKnowledgeDocumentEditMode();
      renderCharacterConfigFields();
    });
  });



  characterGenerativeBtn?.addEventListener('click', () => {
    const objectId = characterNpcSelect?.value;
    if (!objectId) return;
    state.socket?.emit('room:character:generative:configure', {
      objectId, apiBaseUrl: characterApiUrlInput?.value || undefined, apiKey: characterApiKeyInput?.value || undefined,
    }, (character) => {
      if (!character) return;
      state.builderCharacters[objectId] = character;
      if (characterApiKeyInput) characterApiKeyInput.value = '';
    });
  });

  storyNodeAddBtn?.addEventListener('click', () => {
    const objectId = characterNpcSelect?.value;
    const nodeId = storyNodeIdInput?.value?.trim();
    const characterLine = storyNodeLineInput?.value?.trim();
    if (!objectId || !nodeId || !characterLine) {
      addSystemMessage('Enter a node ID and character line.');
      return;
    }
    const choices = parseChoicesInput(storyNodeChoicesInput?.value);
    state.socket?.emit('room:character:node:add', {
      objectId, nodeId, characterLine, choices,
    }, (node) => {
      if (!node) return;
      state.builderStoryNodes[objectId] = [...(state.builderStoryNodes[objectId] || []), node];
      renderBuilderStoryNodeList();
    });
    if (storyNodeIdInput) storyNodeIdInput.value = '';
    if (storyNodeLineInput) storyNodeLineInput.value = '';
    if (storyNodeChoicesInput) storyNodeChoicesInput.value = '';
  });

  waypointPickBtn?.addEventListener('click', () => {
    if (!characterNpcSelect?.value) {
      addSystemMessage('Select an AI character first.');
      return;
    }
    setWaypointPickMode(!state.waypointPickMode);
  });

  waypointHereBtn?.addEventListener('click', () => {
    const me = state.players[state.myId];
    if (!me) return;
    setWaypointPickMode(false);
    addCharacterWaypoint(me.position.x, me.position.y);
  });

  waypointClearBtn?.addEventListener('click', () => {
    const objectId = characterNpcSelect?.value;
    if (!objectId) return;
    state.socket?.emit('room:character:waypoint:clear', { objectId }, () => renderWaypointList());
  });

  waypointListEl?.addEventListener('click', (evt) => {
    const btn = evt.target.closest('button[data-waypoint-action]');
    const objectId = characterNpcSelect?.value;
    if (!btn || !objectId) return;
    const waypointId = btn.getAttribute('data-waypoint-id');
    const action = btn.getAttribute('data-waypoint-action');
    const event = action === 'remove' ? 'room:character:waypoint:remove' : 'room:character:waypoint:reorder';
    const payload = action === 'remove'
      ? { objectId, waypointId }
      : { objectId, waypointId, direction: action };
    state.socket?.emit(event, payload, () => renderWaypointList());
  });

  dialogueModalClose?.addEventListener('click', closeDialogueModal);

  dialogueChoiceList?.addEventListener('click', (evt) => {
    const btn = evt.target.closest('button[data-choice-index]');
    if (!btn || !state.dialogueModalObjectId) return;
    const choiceIndex = Number(btn.getAttribute('data-choice-index'));
    const chosenText = btn.textContent;
    state.socket?.emit('room:character:talk', {
      objectId: state.dialogueModalObjectId, choiceIndex,
    }, (result) => {
      if (!result) return;
      if (result.knowledgeCheckPassed === false) {
        addSystemMessage("You haven't figured that out yet.");
        return;
      }
      renderDialogueNode(result.node, result.mode);
      recordDialogueTurn(playerTurn(chosenText));
    });
  });

  dialogueAskForm?.addEventListener('submit', (evt) => {
    evt.preventDefault();
    const objectId = state.dialogueModalObjectId;
    const userMessage = dialogueAskInput?.value?.trim();
    if (!objectId || !userMessage) return;
    if (dialogueAnswer) dialogueAnswer.textContent = 'Thinking...';
    recordDialogueTurn(playerTurn(userMessage));
    state.socket?.timeout(15000).emit('room:character:ask', { objectId, userMessage }, (timeoutErr, result) => {
      if (timeoutErr || !result) {
        if (dialogueAnswer) dialogueAnswer.textContent = 'No response from the character. Please try again.';
        return;
      }
      if (dialogueAnswer) dialogueAnswer.textContent = '';
      recordDialogueTurn(characterTurn(result.answer));
      if (dialogueModeIndicator) {
        dialogueModeIndicator.textContent = formatModeLabel(result.mode);
        dialogueModeIndicator.classList.toggle('generative', result.mode === 'generative');
      }
    });
    if (dialogueAskInput) dialogueAskInput.value = '';
  });


  dialogueRestartBtn?.addEventListener('click', () => {
    const objectId = state.dialogueModalObjectId;
    if (!objectId) return;
    state.dialogueLog = [];
    state.dialogueCurrentNode = null;
    renderDialogueTranscript();
    state.socket?.emit('room:object:interact', { objectId, interactionType: 'start_mission' });
  });

  dialogueFollowBtn?.addEventListener('click', () => {
    const objectId = state.dialogueModalObjectId;
    if (!objectId) return;
    state.socket?.emit('room:character:tour:start', { objectId }, (tour) => {
      if (!tour) return;
      applyTourToObject(objectId, tour);
      updateDialogueTourButtons();
      addSystemMessage('Follow the guide!');
      // Get out of the way so the learner can actually walk after the guide.
      closeDialogueModal();
    });
  });

  dialogueUnfollowBtn?.addEventListener('click', () => {
    const objectId = state.dialogueModalObjectId;
    if (!objectId) return;
    state.socket?.emit('room:character:tour:stop', { objectId }, (tour) => {
      applyTourToObject(objectId, tour);
      updateDialogueTourButtons();
    });
  });

  // ── Escape room ──────────────────────────────────────────────────────
  escapeSettingsSaveBtn?.addEventListener('click', () => {
    const minutes = Number(escapeTimeLimitInput?.value || 0);
    if (!minutes || minutes <= 0) {
      addSystemMessage('Enter a positive time limit in minutes.');
      return;
    }
    state.socket?.emit('room:escape:configure', {
      enabled: !!escapeEnabledInput?.checked,
      timeLimitMs: minutes * 60_000,
      briefing: escapeBriefingInput?.value || undefined,
      teamMode: !!escapeTeamModeInput?.checked,
    }, () => refreshEscapeStatus());
  });

  puzzleTemplateCardsEl?.addEventListener('click', (evt) => {
    const card = evt.target.closest('button[data-template-id]');
    if (!card) return;
    state.selectedPuzzleTemplateId = card.getAttribute('data-template-id');
    const template = state.puzzleTemplates.find((t) => t.templateId === state.selectedPuzzleTemplateId);
    const values = puzzleTemplateFormValues(template);
    if (puzzlePromptInput) puzzlePromptInput.value = values.prompt;
    if (puzzleHintsInput) puzzleHintsInput.value = values.hints;
    if (puzzleMatchModeSelect) puzzleMatchModeSelect.value = values.matchMode;
    // Only a placeholder: the creator always authors their own answer.
    if (puzzleAnswerInput) puzzleAnswerInput.placeholder = values.answerPlaceholder || 'a piano';
    // Each template is paired 1:1 with a prop shape, so picking "Number Lock"
    // should pre-select the digital lock -- but only as a default the creator
    // can immediately override in the shape picker below.
    state.selectedPuzzlePropType = template?.propType || '';
    renderPuzzleTemplateCards();
    renderPuzzleShapeCards();
  });

  puzzleShapeCardsEl?.addEventListener('click', (evt) => {
    const card = evt.target.closest('button[data-prop-type]');
    if (!card) return;
    state.selectedPuzzlePropType = card.getAttribute('data-prop-type');
    renderPuzzleShapeCards();
  });

  puzzleAddBtn?.addEventListener('click', () => {
    const puzzleId = puzzleIdInput?.value?.trim();
    const prompt = puzzlePromptInput?.value?.trim();
    const answer = puzzleAnswerInput?.value?.trim();
    const templateId = state.selectedPuzzleTemplateId || undefined;
    const validation = validatePuzzleInput({ puzzleId, prompt, answer, templateId });
    if (!validation.valid) {
      showPuzzleFormError(validation.error);
      return;
    }
    const editingPuzzleId = state.editingPuzzleId;
    const hints = (puzzleHintsInput?.value || '').split('\n').map((h) => h.trim()).filter(Boolean);
    const maxAttemptsRaw = puzzleMaxAttemptsInput?.value;
    const applyAdd = () => {
      state.socket?.emit('room:puzzle:add', {
        puzzleId, prompt: prompt || undefined, answer, templateId,
        hints: hints.length ? hints : undefined,
        matchMode: puzzleMatchModeSelect?.value || 'exact',
        maxAttempts: maxAttemptsRaw ? Number(maxAttemptsRaw) : undefined,
        revealItemId: puzzleRevealItemSelect?.value || undefined,
        unlockDoorId: puzzleUnlockDoorSelect?.value || undefined,
        propType: state.selectedPuzzlePropType || undefined,
      }, (puzzle) => {
        if (!puzzle) return;
        // Give the puzzle a body (escape_room_feature_design.md §5.4). This
        // reuses the ordinary, fully-validated `room:object:create` path
        // rather than adding a server-side auto-spawn, so tile budget,
        // permissions and placement rules all still apply -- and binding
        // `config.puzzleId` is what grows the prop its "Solve" interaction.
        // Creation only: an edit is a remove+re-add of the same puzzle id, so
        // the existing prop stays bound and must not be duplicated.
        if (!editingPuzzleId && puzzle.propType) {
          const me = state.players.get(state.playerId);
          const { x, y } = snapPoint(
            { x: me?.position?.x ?? 400, y: me?.position?.y ?? 300 },
            state.gridSnapEnabled,
          );
          state.socket?.emit('room:object:create', {
            objectType: puzzle.propType,
            x,
            y,
            editPermission: objectEditAnyoneInput?.checked ? 'anyone' : 'owner_only',
            config: { puzzleId: puzzle.puzzleId },
          });
        }
        refreshPuzzleList();
      });
      if (editingPuzzleId) exitPuzzleEditMode();
      else {
        showPuzzleFormError('');
        if (puzzleIdInput) puzzleIdInput.value = '';
        if (puzzlePromptInput) puzzlePromptInput.value = '';
        if (puzzleAnswerInput) puzzleAnswerInput.value = '';
        if (puzzleHintsInput) puzzleHintsInput.value = '';
        if (puzzleMaxAttemptsInput) puzzleMaxAttemptsInput.value = '';
        state.selectedPuzzleTemplateId = '';
        state.selectedPuzzlePropType = '';
        renderPuzzleTemplateCards();
        renderPuzzleShapeCards();
      }
    };
    if (editingPuzzleId) {
      state.socket?.emit('room:puzzle:remove', { puzzleId: editingPuzzleId }, (removed) => {
        if (!removed) return;
        applyAdd();
      });
    } else {
      applyAdd();
    }
  });

  puzzleCancelBtn?.addEventListener('click', () => exitPuzzleEditMode());

  puzzleListEl?.addEventListener('click', (evt) => {
    const editBtn = evt.target.closest('button[data-action="edit-puzzle"]');
    if (editBtn) {
      const puzzleId = editBtn.getAttribute('data-puzzle-id');
      const puzzle = state.puzzles.find((p) => p.puzzleId === puzzleId);
      if (puzzle) enterPuzzleEditMode(puzzle);
      return;
    }
    const btn = evt.target.closest('button[data-action="remove-puzzle"]');
    if (!btn) return;
    const puzzleId = btn.getAttribute('data-puzzle-id');
    if (!puzzleId) return;
    state.socket?.emit('room:puzzle:remove', { puzzleId }, (removed) => {
      if (!removed) return;
      refreshPuzzleList();
    });
    if (state.editingPuzzleId === puzzleId) exitPuzzleEditMode();
  });


  escapeLeaderboardBtn?.addEventListener('click', () => {
    state.socket?.emit('room:escape:leaderboard:list', {}, (entries) => {
      renderEscapeLeaderboard(entries || []);
    });
  });

  escapeGlobalLeaderboardBtn?.addEventListener('click', () => {
    state.socket?.emit('room:escape:leaderboard:global', {}, (entries) => {
      renderEscapeLeaderboard(entries || [], { global: true });
    });
  });

  puzzleAnalyticsBtn?.addEventListener('click', () => {
    state.socket?.emit('room:puzzle:analytics', {}, (stats) => {
      renderPuzzleAnalytics(stats || []);
    });
  });

  escapeDoorSelect?.addEventListener('change', renderEscapeDoorFields);

  escapeDoorConfigureBtn?.addEventListener('click', () => {
    const objectId = escapeDoorSelect?.value;
    if (!objectId) return;
    const destX = escapeDoorDestXInput?.value;
    const destY = escapeDoorDestYInput?.value;
    const requiredPuzzleIds = escapeDoorRequiredPuzzlesSelect
      ? Array.from(escapeDoorRequiredPuzzlesSelect.selectedOptions).map((opt) => opt.value)
      : [];
    state.socket?.emit('room:door:configure', {
      objectId,
      requiredItemId: escapeDoorRequiredItemSelect?.value || undefined,
      requiredPuzzleIds,
      destinationTile: destX !== '' && destY !== '' && destX != null && destY != null
        ? { x: Number(destX), y: Number(destY) } : undefined,
    }, (door) => {
      if (!door) return;
      addSystemMessage('Door settings saved.');
    });
  });

  hiddenItemSelect?.addEventListener('change', renderItemFields);

  hiddenItemConfigureBtn?.addEventListener('click', () => {
    const objectId = hiddenItemSelect?.value;
    if (!objectId) return;
    state.socket?.emit('room:item:configure', {
      objectId,
      itemKind: hiddenItemKindSelect?.value || undefined,
      singleUse: !!hiddenItemSingleUseInput?.checked,
    }, (item) => {
      if (!item) return;
      addSystemMessage('Item settings saved.');
    });
  });

  escapeTimerPill?.addEventListener('click', () => {
    if (state.escapeStatus.state === 'not_started') openEscapeBriefingModal();
  });

  escapeBriefingClose?.addEventListener('click', closeEscapeBriefingModal);
  escapeBriefingStartBtn?.addEventListener('click', () => {
    state.socket?.emit('room:escape:start', {}, (status) => {
      if (!status) return;
      applyEscapeStatus(status);
      closeEscapeBriefingModal();
      addSystemMessage('Escape started! Good luck.');
    });
  });

  escapeWinClose?.addEventListener('click', closeEscapeWinModal);
  escapeWinResetBtn?.addEventListener('click', () => {
    state.socket?.emit('room:escape:reset', {}, (ok) => {
      if (!ok) return;
      closeEscapeWinModal();
      refreshEscapeStatus();
    });
  });

  escapeExpiredClose?.addEventListener('click', closeEscapeExpiredModal);
  escapeExpiredResetBtn?.addEventListener('click', () => {
    state.socket?.emit('room:escape:reset', {}, (ok) => {
      if (!ok) return;
      closeEscapeExpiredModal();
      refreshEscapeStatus();
    });
  });

  puzzleModalClose?.addEventListener('click', closePuzzleModal);
  puzzleGuessForm?.addEventListener('submit', (evt) => {
    evt.preventDefault();
    const puzzleId = state.puzzleModalPuzzleId;
    const guess = puzzleGuessInput?.value?.trim();
    if (!puzzleId || !guess) return;
    state.socket?.emit('room:puzzle:attempt', { puzzleId, guess }, (result) => {
      if (!result) return;
      if (puzzleModalFeedback) puzzleModalFeedback.textContent = puzzleAttemptMessage(result);
      if (result.correct) refreshInventory();
    });
    if (puzzleGuessInput) puzzleGuessInput.value = '';
  });

  puzzleHintBtn?.addEventListener('click', () => {
    const puzzleId = state.puzzleModalPuzzleId;
    if (!puzzleId) return;
    state.socket?.emit('room:puzzle:hint', { puzzleId }, (result) => {
      if (!result) return;
      if (puzzleModalHint) {
        puzzleModalHint.textContent = result.hint ? `Hint: ${result.hint}` : 'No more hints available.';
      }
    });
  });

  let progressSaveTimer = null;

  readerBookContent?.addEventListener('scroll', () => {
    if (!state.readerModalObjectId || !state.readerCurrentBook || !readerBookContent) return;
    state.readerCurrentProgress = computeScrollProgress(
      readerBookContent.scrollTop, readerBookContent.scrollHeight, readerBookContent.clientHeight,
    );
    if (readerBookProgressFill) {
      readerBookProgressFill.style.width = `${Math.round(state.readerCurrentProgress * 100)}%`;
    }
    clearTimeout(progressSaveTimer);
    progressSaveTimer = setTimeout(saveCurrentReadingProgress, 800);
  });

  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);

  state.gameLoopId = setInterval(() => {
    renderPlayers();
    pruneExpiredBubbles();
    updateEscapeHud();
    updateBuilderObjectToolbar();
  }, 33);
}

function onKeyDown(e) {
  if (!state.keys.hasOwnProperty(e.key)) return;
  if (isTypingContext()) return;
  // Hand keyboard focus back to the game before moving. The build panel's
  // dropdowns/checkboxes keep DOM focus long after the user is done with
  // them, and while they held focus the arrow key would also silently change
  // the dropdown's value instead of walking. The preventDefault() below stops
  // that value change; the blur stops focus lingering for the next keypress.
  releaseNonTypingFocus();
  e.preventDefault();
  state.keys[e.key] = true;
  emitDirection();
}

function onKeyUp(e) {
  if (!state.keys.hasOwnProperty(e.key)) return;
  if (isTypingContext()) return;
  state.keys[e.key] = false;
  emitDirection();
}

function releaseNonTypingFocus() {
  const active = document.activeElement;
  if (!active || active === document.body) return;
  // Never fight an open modal's focus trap.
  if (activeModal) return;
  active.blur?.();
}

function isTypingContext() {
  return isTextEntryElement(document.activeElement);
}

function getDirectionFromKeys() {
  let x = 0;
  let y = 0;
  if (state.keys.ArrowLeft) x -= 1;
  if (state.keys.ArrowRight) x += 1;
  if (state.keys.ArrowUp) y -= 1;
  if (state.keys.ArrowDown) y += 1;
  return { x, y };
}

function emitDirection() {
  const dir = getDirectionFromKeys();
  state.socket?.emit('player:direction', dir);
}

function clearKeyboardDirection() {
  Object.keys(state.keys).forEach(k => { state.keys[k] = false; });
  state.socket?.emit('player:direction', { x: 0, y: 0 });
}

function setChatMode(mode) {
  state.chatMode = mode;
  document.querySelectorAll('.mode-btn').forEach(btn => {
    const isActive = btn.dataset.mode === mode;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', String(isActive));
  });
  recipientSelect.classList.toggle('hidden', mode === 'public');
}

function connectSocket() {
  // `auth.token` is only enforced server-side when AUTH_REQUIRE_SOCKET_AUTH
  // is set (design doc §16.1); omitting it here for an anonymous/logged-out
  // player is a no-op against the default (disabled) config.
  state.socket = io(window.location.origin, {
    transports: ['websocket', 'polling'],
    auth: state.auth?.accessToken ? { token: state.auth.accessToken } : {},
  });

  state.socket.on('connect', () => {
    state.playerId = state.socket.id;
    state.socket.emit('player:join', { avatar: state.avatar });
    requestRoomList();
    roomChooser.classList.remove('hidden');

    // Init combat bindings once socket is ready
    initCombat({
      socket:        state.socket,
      getMyId:       () => state.playerId,
      getMyPos:      () => state.players.get(state.playerId)?.position ?? null,
      getPlayers:    () => state.players,
      onAttackStart: (playerId, type, startMs, duration, facingRight) => {
        state.attackAnim.set(playerId, { type, startMs, duration, facingRight: facingRight ?? true });
      },
    });
  });

  state.socket.on('player:joined', (data) => {
    state.playerId = data.id;
    state.players.set(data.id, { id: data.id, avatar: data.avatar, position: data.position });
    state.playerStamina.set(data.id, data.stamina ?? 100);
    state.currentRoomId = 'lobby';
    setRoomIsLobby(true);
    state.currentTile = data.tile || { x: 0, y: 0 };
    renderMiniMap();
    updateCurrentTileLabel();
    refreshCanvasBuilderObjects();
    renderPlayers();
  });

  state.socket.on('room:list', (payload) => {
    state.roomFilters = normalizeRoomFilters(payload.filters || state.roomFilters);
    state.roomList = normalizeRooms(payload.rooms || []);
    renderRoomList();
  });

  // Another client created/joined/left a room; refresh using our own
  // current filters instead of receiving someone else's unfiltered list.
  state.socket.on('room:list:changed', () => {
    if (!roomChooser.classList.contains('hidden')) {
      requestRoomList();
    }
  });

  state.socket.on('room:created', (room) => {
    addSystemMessage(`Created room: ${room.name}`);
    storeHostToken(room.id, room.hostToken);
    state.socket?.emit('room:join', { roomId: room.id, hostToken: room.hostToken });
    requestRoomList();
  });

  function applyJoinedRoomState(payload) {
    state.currentRoomId = payload.roomId || 'lobby';
    state.currentRoomStyle = payload.roomStyle || DEFAULT_ROOM_STYLE;
    setRoomIsLobby(state.currentRoomId === 'lobby');
    setRoomStyle(state.currentRoomStyle);
    state.currentTile = payload.currentTile || { x: 0, y: 0 };
    state.roomTiles = normalizeTileList(payload.tiles || [{ x: 0, y: 0 }]);
    state.roomHostId = payload.hostId || null;
    state.myRoomRole = payload.myRole || 'participant';
    state.playerRoles = new Map();
    state.mutedPlayers = new Set();
    updateMutedChatUi();
    // Build mode is scoped to the room the user was building in; leaving it
    // "on" after switching rooms falsely implies building is still active.
    state.buildMode = false;
    updateBuildModeUi();
    clearSceneStateForRoomSwitch();
    roomChooser.classList.add('hidden');
    renderMiniMap();
    updateCurrentTileLabel();
    refreshCanvasBuilderObjects();
    renderModerationPanel();
    refreshEscapeStatus();
    refreshInventory();
    refreshPuzzleList();
    refreshPuzzleTemplates();
    roomStyleSection?.classList.toggle('hidden', state.currentRoomId === 'lobby');
    renderRoomStyleSwatches();
  }

  state.socket.on('room:joined', (payload) => {
    applyJoinedRoomState(payload);
    addSystemMessage(`Joined room: ${state.currentRoomId}`);
    requestRoomList();
  });

  state.socket.on('room:role:updated', (payload) => {
    if (!payload?.targetId) return;
    state.playerRoles.set(payload.targetId, payload.role);
    if (payload.targetId === state.playerId) state.myRoomRole = payload.role;
    renderModerationPanel();
  });

  state.socket.on('room:moderation:muted', (payload) => {
    if (!payload?.targetId) return;
    if (payload.muted) state.mutedPlayers.add(payload.targetId);
    else state.mutedPlayers.delete(payload.targetId);
    if (payload.targetId === state.playerId) updateMutedChatUi();
    renderModerationPanel();
  });

  state.socket.on('room:moderation:removed', (payload) => {
    applyJoinedRoomState({ ...payload, roomId: payload?.newRoomId });
    addSystemMessage(payload?.reason === 'banned' ? 'You were banned from that room.' : 'You were removed from that room.');
    requestRoomList();
  });

  state.socket.on('room:moderation:external_links', (payload) => {
    if (externalLinksInput) externalLinksInput.checked = payload?.allowed !== false;
  });

  state.socket.on('room:tiles', (payload) => {
    if (payload.roomId !== state.currentRoomId) return;
    state.roomTiles = normalizeTileList(payload.tiles || []);
    renderMiniMap();
  });

  state.socket.on('room:builder:state', (payload) => {
    if (payload.roomId !== state.currentRoomId) return;
    if (payload.roomStyle) {
      state.currentRoomStyle = payload.roomStyle;
      setRoomStyle(state.currentRoomStyle);
      renderRoomStyleSwatches();
    }
    state.builderState = {
      tiles: payload.tiles || [],
      objects: payload.objects || [],
      zones: payload.zones || [],
      triggers: payload.triggers || [],
    };
    // The selected object may have just been deleted (by this user or
    // another builder) -- drop a now-stale selection instead of leaving the
    // canvas highlight/keyboard shortcuts pointed at nothing.
    if (state.selectedBuilderObjectId && !state.builderState.objects.some((o) => o.objectId === state.selectedBuilderObjectId)) {
      clearBuilderObjectSelection();
    }
    for (const obj of state.builderState.objects) {
      if (obj.objectType === 'ai_character' && obj.character) {
        state.builderCharacters[obj.objectId] = obj.character;
      }
    }
    renderBuilderObjectList();
    renderBuilderZoneList();
    renderBuilderTriggerList();
    refreshCanvasBuilderObjects();
    renderCharacterConfigFields();
    renderWaypointList();
    updateDialogueTourButtons();
    renderEscapeDoorSelect();
    renderHiddenItemSelect();
    renderPuzzleAuthoringSelects();
  });

  // Guided tours move an AI character every game tick. That arrives on its
  // own lightweight event rather than a full builder-state rebroadcast,
  // which would ship every object/zone/trigger in the room 30x a second.
  state.socket.on('room:npc:moved', (payload) => {
    if (payload.roomId !== state.currentRoomId) return;
    const next = applyNpcMove(state.builderState.objects, payload);
    if (next === state.builderState.objects) return;
    state.builderState.objects = next;
    refreshCanvasBuilderObjects();
    if (payload.finished) updateDialogueTourButtons();
  });

  state.socket.on('room:npc:say', (payload) => {
    if (payload.roomId !== state.currentRoomId) return;
    state.npcBubbles.set(payload.objectId, {
      text: payload.text,
      expiresAt: Date.now() + NPC_BUBBLE_DURATION_MS,
    });
    renderAiCharacters();
  });

  state.socket.on('room:builder:versions', (payload) => {
    if (payload.roomId !== state.currentRoomId) return;
    state.builderVersions = payload.versions || [];
    renderBuilderVersionList();
  });

  state.socket.on('room:builder:rollback', (payload) => {
    if (payload.roomId !== state.currentRoomId) return;
    addSystemMessage(`Rolled back room to a previous saved draft.`);
  });

  state.socket.on('room:object:interacted', (payload) => {
    handleObjectInteractionResult(payload);
  });

  state.socket.on('room:escape:won', (payload) => {
    applyEscapeStatus({ state: 'won', remainingMs: state.escapeStatus.remainingMs });
    openEscapeWinModal(payload?.displayName);
    refreshInventory();
  });

  state.socket.on('room:escape:expired', () => {
    applyEscapeStatus({ state: 'expired', remainingMs: 0 });
    openEscapeExpiredModal();
  });

  state.socket.on('room:media:sync:updated', (payload) => {
    // Keep the per-object session cache fresh even if this room's modal for
    // that object isn't currently open, so reopening the playlist later
    // reflects the real server-side session instead of a stale local value.
    if (payload.session) state.mediaSyncSessions.set(payload.objectId, payload.session);
    else state.mediaSyncSessions.delete(payload.objectId);
    if (payload.objectId !== state.mediaModalObjectId) return;
    updateMediaSyncUi(payload.session);
  });

  state.socket.on('combat:hit', (evt) => {
    const now = Date.now();
    state.playerStamina.set(evt.targetId,   evt.targetStamina);
    state.playerStamina.set(evt.attackerId, evt.attackerStamina ?? state.playerStamina.get(evt.attackerId) ?? 100);
    state.hitFlash.set(evt.targetId, now + 460);
    // Compute facingRight for remote/AI attackers from their current positions
    const attackerPos = state.players.get(evt.attackerId)?.position;
    const targetPos   = state.players.get(evt.targetId)?.position;
    const facingRight = !attackerPos || !targetPos || targetPos.x >= attackerPos.x;
    const duration = ATTACK_DURATIONS[evt.type] ?? 480;
    state.attackAnim.set(evt.attackerId, { type: evt.type, startMs: now, duration, facingRight });
    if (evt.stunnedUntil > 0) state.playerStunned.set(evt.targetId, evt.stunnedUntil);
    renderPlayers();
  });

  state.socket.on('room:state', (data) => {
    data.players.forEach(p => {
      const existing = state.players.get(p.id);
      if (existing) {
        existing.position    = p.position;
        existing.avatar      = p.avatar;
        existing.actionState = p.actionState ?? null;
        existing.tile        = p.tile ?? existing.tile ?? { x: 0, y: 0 };
      } else {
        state.players.set(p.id, p);
      }
      state.actionStates.set(p.id,   p.actionState  ?? null);
      state.playerStamina.set(p.id,  p.stamina       ?? 100);
      state.playerBlocking.set(p.id, p.blocking      ?? false);
      if (p.stunnedUntil > 0) state.playerStunned.set(p.id, p.stunnedUntil);
      if (p.role) state.playerRoles.set(p.id, p.role);
      if (p.muted) state.mutedPlayers.add(p.id);
      else state.mutedPlayers.delete(p.id);
    });
    updateMutedChatUi();
    const me = state.players.get(state.playerId);
    if (me?.tile) {
      const previousTile = state.currentTile;
      const tileChanged = me.tile.x !== previousTile.x || me.tile.y !== previousTile.y;
      state.currentTile = me.tile;
      if (tileChanged) {
        playTileTransition(tileTransitionDirection(previousTile, me.tile));
        // A selection made on the old tile shouldn't silently carry over --
        // its object isn't even drawn once the canvas shows the new tile.
        clearBuilderObjectSelection();
      }
      updateCurrentTileLabel();
      renderMiniMap();
      refreshCanvasBuilderObjects();
    }
    renderPlayers();
    updateOnlineCount();
    updateRecipientList();
    renderModerationPanel();
  });

  state.socket.on('player:entered', (data) => {
    state.players.set(data.id, data);
    renderPlayers();
    updateOnlineCount();
    updateRecipientList();
    addSystemMessage(`${data.avatar.username} entered the lounge`);
  });

  state.socket.on('player:left', (data) => {
    const player = state.players.get(data.id);
    if (player) addSystemMessage(`${player.avatar.username} left the lounge`);
    state.players.delete(data.id);
    state.activeBubbles.delete(data.id);
    state.walkPhases.delete(data.id);
    state.talkingUntil.delete(data.id);
    state.blinkDelay.delete(data.id);
    state.actionStates.delete(data.id);
    state.playerStamina.delete(data.id);
    state.playerBlocking.delete(data.id);
    state.playerStunned.delete(data.id);
    state.hitFlash.delete(data.id);
    state.attackAnim.delete(data.id);
    state.wasStunned.delete(data.id);
    state.wakingUpUntil.delete(data.id);
    renderPlayers();
    updateOnlineCount();
    updateRecipientList();
  });

  state.socket.on('chat:message', (msg) => {
    appendChatMessage(msg);
    showBubble(msg.senderId, msg.text, msg.type);
  });

  state.socket.on('chat:history', (messages) => {
    messages.forEach(msg => {
      appendChatMessage(msg);
      showBubble(msg.senderId, msg.text, msg.type, msg.timestamp);
    });
  });

  state.socket.on('chat:bubbles', (bubbles) => {
    bubbles.forEach(b => showBubble(b.senderId, b.text, b.type, b.timestamp));
  });

  state.socket.on('error', (err) => {
    console.error('Server error:', err.message);
    addSystemMessage(`⚠ ${err.message}`);
  });

  // Block animation for remote players
  state.socket.on('combat:block_update', (evt) => {
    if (evt.blocking) {
      state.blockAnim.set(evt.playerId, { phase: 0, entering: true, startMs: Date.now() });
    } else {
      const current = state.blockAnim.get(evt.playerId);
      if (current) {
        state.blockAnim.set(evt.playerId, { phase: current.phase, entering: false, startMs: Date.now() });
      }
    }
  });
}

function showBubble(senderId, text, type, timestamp) {
  const now = Date.now();
  state.activeBubbles.set(senderId, {
    text,
    type,
    addedAt: now,
    expiresAt: (timestamp || now) + BUBBLE_DURATION,
  });
  // Mark the sender as talking for 3 seconds
  state.talkingUntil.set(senderId, now + 3000);
  renderPlayers();
}

function spawnClickMarker(x, y) {
  const el = document.createElement('div');
  el.className = 'click-marker';
  el.style.left = `${x}px`;
  el.style.top  = `${y}px`;
  el.innerHTML = `<svg viewBox="0 0 36 36" fill="none" xmlns="http://www.w3.org/2000/svg">
    <circle cx="18" cy="18" r="14" stroke="#ff6b9d" stroke-width="2.5" stroke-dasharray="5 3"/>
    <circle cx="18" cy="18" r="5" fill="#ff6b9d" opacity="0.85"/>
    <circle cx="18" cy="18" r="2" fill="white"/>
  </svg>`;
  playersLayer.appendChild(el);
  el.addEventListener('animationend', () => el.remove());
}

function pruneExpiredBubbles() {
  const now = Date.now();
  let changed = false;
  for (const [id, bubble] of state.activeBubbles) {
    if (bubble.expiresAt <= now) {
      state.activeBubbles.delete(id);
      changed = true;
    }
  }
  if (changed) renderPlayers();

  let npcChanged = false;
  for (const [id, bubble] of state.npcBubbles) {
    if (bubble.expiresAt <= now) {
      state.npcBubbles.delete(id);
      npcChanged = true;
    }
  }
  if (npcChanged) renderAiCharacters();
}

function renderPlayers() {
  const sorted = [...state.players.values()].sort((a, b) => a.position.y - b.position.y);
  const now = Date.now();

  // ── remove elements for players who have left ────────────────────────────
  // Scoped to exclude .room-npc: those are AI-character avatar overlays
  // (see renderAiCharacters()) which share this same '.room-player' base
  // class and layer but are keyed by `dataset.oid`, not `dataset.pid`. Before
  // this exclusion, every call here found `el.dataset.pid` undefined for an
  // NPC element and deleted it immediately -- and since this function runs
  // ~30x/sec (see the setInterval game loop below) as well as on every
  // room:state broadcast, the NPC's avatar was destroyed within milliseconds
  // of renderAiCharacters() creating it, so it never had a chance to paint.
  // The only thing left visible was its (independent, canvas-drawn) contact
  // shadow -- i.e. "AI characters are just a shadow".
  for (const el of [...playersLayer.querySelectorAll('.room-player:not(.room-npc)')]) {
    if (!state.players.has(el.dataset.pid)) el.remove();
  }

  // ── update / create each player element in sorted z-order ────────────────
  for (let i = 0; i < sorted.length; i++) {
    const player = sorted[i];

    // walk phase
    let wt = state.walkPhases.get(player.id);
    if (!wt) {
      wt = { phase: 0, lastX: player.position.x, lastY: player.position.y };
      state.walkPhases.set(player.id, wt);
    }
    const moved = player.position.x !== wt.lastX || player.position.y !== wt.lastY;
    wt.phase = advanceWalkPhase(wt.phase, moved);
    wt.lastX = player.position.x;
    wt.lastY = player.position.y;

    const talking = (state.talkingUntil.get(player.id) || 0) > now;
    const actionState = state.actionStates.get(player.id) ?? player.actionState ?? null;

    // ── block animation phase ────────────────────────────────────────────────
    const isLocalPlayer = player.id === state.playerId;
    const isCurrentlyBlocking = isLocalPlayer ? isBlocking() : (state.playerBlocking.get(player.id) ?? false);
    // Advance block phase (200ms enter, 150ms exit)
    let ba = state.blockAnim.get(player.id);
    if (isCurrentlyBlocking && (!ba || !ba.entering)) {
      ba = { phase: ba?.phase ?? 0, entering: true, startMs: now };
      state.blockAnim.set(player.id, ba);
    } else if (!isCurrentlyBlocking && ba?.entering) {
      ba = { phase: ba.phase, entering: false, startMs: now };
      state.blockAnim.set(player.id, ba);
    }
    let blockPhase = 0;
    if (ba) {
      const elapsed = now - ba.startMs;
      if (ba.entering) {
        blockPhase = Math.min(1, ba.phase + elapsed / 200);
      } else {
        blockPhase = Math.max(0, ba.phase - elapsed / 150);
        if (blockPhase === 0) state.blockAnim.delete(player.id);
      }
      if (ba.entering) ba.phase = blockPhase; // update for next frame
    }

    if (!state.blinkDelay.has(player.id)) {
      state.blinkDelay.set(player.id, `${(Math.random() * 4).toFixed(2)}s`);
    }
    const blinkDelay = state.blinkDelay.get(player.id);

    // ── find or create the wrapper div ──────────────────────────────────────
    let el = playersLayer.querySelector(`[data-pid="${CSS.escape(player.id)}"]`);
    const isNew = !el;
    if (isNew) {
      el = document.createElement('div');
      el.dataset.pid = player.id;
    }

    el.className = 'room-player' + (player.id === state.playerId ? ' is-self' : '');
    el.style.left = `${player.position.x}px`;
    el.style.top  = `${player.position.y}px`;
    // z-index uses the actual y-coordinate (not just a rank among players)
    // so players correctly interleave in depth with AI-character avatar
    // overlays (see renderAiCharacters()), which share this same layer and
    // z-index scale.
    el.style.zIndex = Math.round(player.position.y);

    // ── bubble: only touch the DOM when content changes ─────────────────────
    const bubble = state.activeBubbles.get(player.id);
    let bubbleEl = el.querySelector('.speech-bubble');

    if (bubble) {
      const lockIcon = bubble.type === 'private' ? '<span class="bubble-lock">🔒</span>' : '';
      const desiredText = lockIcon + escapeHtml(bubble.text);
      // Diff against a stored key of the SOURCE text rather than against
      // `bubbleEl.innerHTML`: the browser re-serializes innerHTML without
      // escaping quotes, so comparing to our (correctly quote-escaped)
      // `desiredText` would mismatch on every tick for any message
      // containing an apostrophe, defeating the whole point of this check.
      const bubbleKey = `${bubble.type}\u0000${bubble.text}`;

      if (!bubbleEl) {
        // First appearance — create and animate in
        bubbleEl = document.createElement('div');
        bubbleEl.className = 'speech-bubble' + (bubble.type === 'private' ? ' private' : '');
        bubbleEl.innerHTML = desiredText;
        bubbleEl.dataset.bubbleKey = bubbleKey;
        el.insertBefore(bubbleEl, el.firstChild);
      } else if (bubbleEl.dataset.bubbleKey !== bubbleKey) {
        // Text updated (shouldn't happen often) — update in place, no animation restart
        bubbleEl.innerHTML = desiredText;
        bubbleEl.dataset.bubbleKey = bubbleKey;
      }
    } else if (bubbleEl) {
      // Bubble expired — fade out then remove
      bubbleEl.classList.add('fading');
      bubbleEl.addEventListener('animationend', () => bubbleEl.remove(), { once: true });
    }

    // ── avatar SVG ───────────────────────────────────────────────────────────
    const blocking    = state.playerBlocking.get(player.id) ?? false;
    const stunnedUntil = state.playerStunned.get(player.id) ?? 0;
    const stunned     = stunnedUntil > now;
    const isHit       = (state.hitFlash.get(player.id) ?? 0) > now;

    // Compute smooth attack angles from timing data
    const attackInfo = state.attackAnim.get(player.id);
    let attackAngles = null;
    if (attackInfo && !stunned) {
      const phase = computeAttackPhase(attackInfo.startMs, now, attackInfo.duration);
      if (phase < 1) {
        const facingRight = attackInfo.facingRight ?? true;
        attackAngles = attackInfo.type === 'kick'
          ? getKickAngles(phase, facingRight)
          : getPunchAngles(phase, facingRight);
      }
    }

    // If not attacking, use block angles if blocking
    if (!attackAngles && blockPhase > 0) {
      const ba_ = getBlockAngles(blockPhase);
      attackAngles = { ...ba_, leftLegAngle: 0, rightLegAngle: 0 };
    }

    // KO / wake-up class management
    const prevStunned = state.wasStunned.get(player.id) ?? false;
    state.wasStunned.set(player.id, stunned);
    if (prevStunned && !stunned) {
      state.wakingUpUntil.set(player.id, now + 800);
    }
    const isWakingUp = (state.wakingUpUntil.get(player.id) ?? 0) > now;
    if (stunned)    el.classList.add('is-ko');
    else            el.classList.remove('is-ko');
    if (isWakingUp) el.classList.add('is-waking-up');
    else            el.classList.remove('is-waking-up');

    const newSvg = renderAvatarSVG(
      player.avatar, 'normal',
      (stunned || isWakingUp) ? 0 : wt.phase,
      talking, actionState, false, attackAngles
    );
    let svgEl = el.querySelector('.avatar-svg');
    if (svgEl && svgEl._svgSrc === newSvg) {
      // Identical markup (idle tick): keep the existing node so its CSS
      // animations (blink / eye glance / lip chatter) are NOT restarted from
      // keyframe 0 every 33ms. Only the runtime-driven classes need refreshing.
      svgEl.classList.toggle('is-talking', talking);
      svgEl.classList.toggle('avatar-hit', isHit && !stunned);
    } else {
      const tmp = document.createElement('div');
      tmp.innerHTML = newSvg;
      const newSvgEl = tmp.firstElementChild;
      newSvgEl._svgSrc = newSvg;
      if (!stunned && !isWakingUp) {
        newSvgEl.style.animationDelay = blinkDelay;
        newSvgEl.querySelectorAll('.eye-l, .eye-r').forEach(eye => {
          eye.style.animationDelay = blinkDelay;
        });
      }
      if (talking)              newSvgEl.classList.add('is-talking');
      if (isHit && !stunned)    newSvgEl.classList.add('avatar-hit');
      // No `avatar-ko-pose` class here: the KO look is driven entirely by the
      // parent's `.room-player.is-ko`, which already styles `.avatar-svg`.

      if (svgEl) {
        el.replaceChild(newSvgEl, svgEl);
      } else {
        el.appendChild(newSvgEl);
      }
    }

    // ── KO ♥ ZZZ indicator ─────────────────────────────────────────────────
    let zzzEl = el.querySelector('.ko-zzz');
    if (stunned && !zzzEl) {
      zzzEl = document.createElement('span');
      zzzEl.className = 'ko-zzz';
      zzzEl.textContent = '💤';
      el.appendChild(zzzEl);
    } else if (!stunned && zzzEl) {
      zzzEl.remove();
    }

    // ── stamina bar ──────────────────────────────────────────────────────────
    const stamina = state.playerStamina.get(player.id) ?? 100;
    let barWrap = el.querySelector('.stamina-bar');
    if (!barWrap) {
      barWrap = document.createElement('div');
      barWrap.className = 'stamina-bar';
      barWrap.innerHTML = '<div class="stamina-fill"></div>';
      el.appendChild(barWrap);
    }
    const fill = barWrap.querySelector('.stamina-fill');
    fill.style.width = `${Math.max(0, stamina)}%`;
    fill.style.background = stamina > 60
      ? 'var(--md-success)'
      : stamina > 25
        ? 'var(--md-warning)'
        : 'var(--md-error)';
    barWrap.title = `${Math.round(stamina)} HP`;

    // ── name tag ────────────────────────────────────────────────────────────
    let nameEl = el.querySelector('.player-name');
    if (!nameEl) {
      nameEl = document.createElement('span');
      nameEl.className = 'player-name';
      el.appendChild(nameEl);
    }
    nameEl.textContent = stunned ? `KO  ${player.avatar.username}` : player.avatar.username;

    // ── self indicator ──────────────────────────────────────────────────────
    if (player.id === state.playerId && !el.querySelector('.self-indicator')) {
      const si = document.createElement('span');
      si.className = 'self-indicator';
      el.appendChild(si);
    }

    if (isNew) playersLayer.appendChild(el);
  }
}

function sendMessage() {
  const text = chatInput.value.trim();
  if (!text) return;
  if (!canSendChatMessage(state.mutedPlayers, state.playerId)) {
    addSystemMessage('You are muted in this room and cannot send messages.');
    return;
  }

  const payload = { text, type: state.chatMode };
  if (state.chatMode === 'private') {
    const recipientId = recipientDropdown.value;
    if (!recipientId) return;
    payload.recipientId = recipientId;
  }

  state.socket.emit('chat:send', payload);
  chatInput.value = '';
}

function updateMutedChatUi() {
  const muted = !canSendChatMessage(state.mutedPlayers, state.playerId);
  if (chatInput) {
    chatInput.disabled = muted;
    chatInput.placeholder = muted ? 'You are muted in this room...' : 'Say something...';
  }
}


function appendChatMessage(msg) {
  const el = document.createElement('div');
  el.className = 'chat-message' + (msg.type === 'private' ? ' private' : '');
  const time = new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const tag = msg.type === 'private' ? '<span class="msg-tag">whisper</span>' : '';
  const reportBtn = msg.senderId !== state.playerId
    ? `<button type="button" class="chat-report-btn" data-message-id="${escapeHtml(msg.id || '')}" title="Report message">⚑</button>`
    : '';
  el.innerHTML = `<span class="msg-time">${time}</span>` +
    `<span class="msg-sender">${escapeHtml(msg.senderName)}</span>` +
    `<span class="msg-text">${escapeHtml(msg.text)}</span>${tag}${reportBtn}`;
  chatMessages.appendChild(el);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

function addSystemMessage(text) {
  const el = document.createElement('div');
  el.className = 'chat-message system';
  el.textContent = text;
  chatMessages.appendChild(el);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

function updateOnlineCount() {
  onlineCount.textContent = `${state.players.size} online`;
}

// Options currently rendered into #recipient-dropdown, so we can tell a real
// roster change from the many no-op refreshes driven by movement ticks.
let renderedRecipientOptions = [];

function updateRecipientList() {
  const options = whisperRecipientOptions(state.players, state.playerId);
  if (!recipientOptionsChanged(renderedRecipientOptions, options)) return;
  renderedRecipientOptions = options;

  // `room:state` fires on every tick in which anyone moved, so blowing the
  // <select> away here used to clear the user's chosen recipient mid-whisper
  // -- sendMessage() then bailed on the empty value and the message vanished.
  const previousValue = recipientDropdown.value;
  recipientDropdown.innerHTML = '<option value="">Select player...</option>';
  for (const { id, label } of options) {
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = label;
    recipientDropdown.appendChild(opt);
  }
  recipientDropdown.value = resolveRecipientSelection(options, previousValue);
}

function clearSceneStateForRoomSwitch() {
  state.players.clear();
  state.activeBubbles.clear();
  state.npcBubbles.clear();
  state.walkPhases.clear();
  state.talkingUntil.clear();
  state.blinkDelay.clear();
  state.actionStates.clear();
  state.playerStamina.clear();
  state.playerBlocking.clear();
  state.playerStunned.clear();
  state.hitFlash.clear();
  state.attackAnim.clear();
  state.blockAnim.clear();
  state.wasStunned.clear();
  state.wakingUpUntil.clear();
  playersLayer.innerHTML = '';
  chatMessages.innerHTML = '';
}

let _tileTransitionTimeout = null;

/** Plays the directional "swoosh" wipe over the room whenever the local
 * player's tile changes (e.g. walking through the top edge into a
 * builder-added neighbor tile), so the instant server-side teleport to the
 * opposite edge of the new tile reads as intentional travel to another room
 * instead of the avatar abruptly jumping/disappearing. */
function playTileTransition(direction) {
  if (!tileTransitionOverlay || !direction) return;
  tileTransitionOverlay.classList.remove('direction-top', 'direction-bottom', 'direction-left', 'direction-right');
  // Force a reflow so re-triggering the same direction back-to-back (e.g.
  // walking back and forth across a tile boundary) restarts the animation
  // instead of the class-add being a no-op.
  void tileTransitionOverlay.offsetWidth;
  tileTransitionOverlay.classList.add(`direction-${direction}`);
  clearTimeout(_tileTransitionTimeout);
  _tileTransitionTimeout = setTimeout(() => {
    tileTransitionOverlay.classList.remove(`direction-${direction}`);
  }, 450);
}

function updateCurrentTileLabel() {
  if (!currentTileLabel) return;
  currentTileLabel.textContent = `Tile (${state.currentTile.x}, ${state.currentTile.y})`;
  renderBuilderObjectList();
  renderBuilderZoneList();
  renderBuilderTriggerList();
  renderBookShelfSelect();
  renderVideoTvSelect();
  renderTrackPlayerSelect();
  renderCharacterNpcSelect();
  renderModerationPanel();
  // The previously-configured object may not exist on the new tile, so
  // collapse the configure panel back to its hidden/empty state.
  resetConfigureControlsSelection();
}

function updateBuildModeUi() {
  if (!buildModeToggle || !buildControls) return;
  buildModeToggle.classList.toggle('active', state.buildMode);
  buildModeToggle.setAttribute('aria-pressed', String(state.buildMode));
  buildModeToggle.textContent = `Build Mode: ${state.buildMode ? 'On' : 'Off'}`;
  buildControls.classList.toggle('hidden', !state.buildMode);
  gridSnapPill?.classList.toggle('hidden', !state.buildMode);
  if (!state.buildMode) clearBuilderObjectSelection();
  resetConfigureControlsSelection();
}

// Build Mode on-canvas/keyboard selection (design doc
// feature_designs/build_mode_ui_redesign_feature_design.md section 8.1/13). A
// thin wrapper keeping `state.selectedBuilderObjectId` and the renderer's
// canvas highlight (`setSelectedBuilderObjectId`) in sync, since every
// selection entry point (canvas click, Tab-cycle, clearing) needs both.
function selectBuilderObject(objectId) {
  state.selectedBuilderObjectId = objectId || null;
  setSelectedBuilderObjectId(objectId || null);
  updateBuilderObjectToolbar();
}

function clearBuilderObjectSelection() {
  selectBuilderObject(null);
}

/** Shows/hides/positions the floating selection toolbar (§8.1) and picks which of its 4
 * icon buttons are visible for the current selection (§8.4's tune-only-if-configurable,
 * §8.5's locked/no-permission reduction) -- called on every selection change plus every
 * game-loop tick (see the setInterval below) so it tracks a live move/resize/rotate drag. */
function updateBuilderObjectToolbar() {
  if (!builderObjectToolbar) return;
  const obj = state.buildMode ? selectedTileBuilderObject() : null;
  if (!obj) {
    builderObjectToolbar.classList.add('hidden');
    return;
  }
  const icons = toolbarIconsForObjectType(obj.objectType, { isLocked: obj.isLocked });
  if (!icons.length) {
    builderObjectToolbar.classList.add('hidden');
    return;
  }
  builderObjectToolbar.classList.remove('hidden');
  builderObjectToolbar.classList.toggle('read-only', Boolean(obj.isLocked));
  for (const btn of builderObjectToolbar.querySelectorAll('button[data-toolbar-action]')) {
    const action = btn.getAttribute('data-toolbar-action');
    btn.classList.toggle('hidden', !icons.includes(action));
    if (action === 'tune') {
      const label = obj.isLocked ? 'View details' : 'Edit details';
      btn.title = label;
      btn.setAttribute('aria-label', label);
    }
  }
  builderObjectToolbar.style.left = `${obj.x + obj.width / 2}px`;
  builderObjectToolbar.style.top = `${obj.y - 12}px`;
}

/** Toggles the rotate_right button's "armed" highlight while a toolbar-armed rotate-drag
 * (§8.3) is waiting for the next canvas pointerdown to spin the selected object. */
function updateBuilderToolbarRotateArmed(armed) {
  const btn = builderObjectToolbar?.querySelector('button[data-toolbar-action="rotate_right"]');
  btn?.classList.toggle('armed', armed);
}

// Room Style picker (design doc section 11). Renders the 5 ROOM_STYLES as
// clickable gradient swatch cards built straight from each style's own
// backdrop/wall/floor colors -- no thumbnail canvas needed for a flat
// gradient preview, unlike the per-object-type thumbnails in section 9.
function renderRoomStyleSwatches() {
  if (!roomStyleSwatchesEl) return;
  roomStyleSwatchesEl.innerHTML = ROOM_STYLES.map((style) => `
    <button type="button" class="room-style-swatch${style.id === state.currentRoomStyle ? ' active' : ''}"
      data-style-id="${style.id}" title="${escapeHtml(style.description)}" aria-label="${escapeHtml(style.label)}"
      style="background: linear-gradient(160deg, ${style.wallTop} 0%, ${style.wallBottom} 45%, ${style.floorLight} 100%);">
      <span>${escapeHtml(style.label)}</span>
    </button>
  `).join('');
}

function updateGridSnapUi() {
  if (!gridSnapToggle) return;
  gridSnapToggle.setAttribute('aria-pressed', String(state.gridSnapEnabled));
  const icon = gridSnapToggle.querySelector('.material-symbols-outlined');
  if (icon) icon.textContent = state.gridSnapEnabled ? 'grid_on' : 'grid_off';
}

// Live YouTube link preview (design doc section 8.7): called on every
// `input` event on a YouTube URL/ID field, and once more (with an empty
// value) after the field is cleared on successful Add, so the preview never
// lingers stale. Reuses the same `youtubeLinkPreviewState` rule the Add
// button's own validation uses -- just surfaced immediately instead of only
// on submit.
function updateYoutubeLinkPreview(value, thumbEl, hintEl, errorEl) {
  const preview = youtubeLinkPreviewState(value);
  if (thumbEl) {
    thumbEl.classList.toggle('hidden', preview.status !== 'valid');
    thumbEl.src = preview.status === 'valid' ? preview.thumbnailUrl : '';
  }
  if (hintEl) {
    hintEl.textContent = preview.status === 'valid' ? 'Valid video' : '';
    hintEl.classList.toggle('hidden', preview.status !== 'valid');
    hintEl.classList.toggle('builder-hint-success', preview.status === 'valid');
  }
  if (errorEl) {
    errorEl.textContent = preview.status === 'invalid' ? 'Enter a full YouTube URL or an 11-character video ID' : '';
    errorEl.classList.toggle('hidden', preview.status !== 'invalid');
  }
}

// The configure-object panel is only meaningful once you've clicked a
// configurable object (bookshelf/tv/music player/AI character) while in
// build mode -- see selectBuilderObjectForConfiguration(). Until then, and
// whenever the tile/build-mode context changes, keep it fully hidden.
function resetConfigureControlsSelection() {
  configureBookshelfSection?.classList.add('hidden');
  configureTvSection?.classList.add('hidden');
  configureMusicSection?.classList.add('hidden');
  configureCharacterSection?.classList.add('hidden');
  configureEscapeDoorSection?.classList.add('hidden');
  configureItemSection?.classList.add('hidden');
  configureControls?.classList.add('hidden');
}

// Reveals #configure-controls scoped to a single clicked builder object,
// reusing each object type's existing <select> + "change" handler so the
// object's fields/lists load exactly as if it had been picked from the
// dropdown manually. Returns true if the object type is configurable.
function selectBuilderObjectForConfiguration(obj) {
  const configByType = {
    bookshelf: { select: bookShelfSelect, section: configureBookshelfSection, refresh: renderBookShelfSelect },
    tv: { select: videoTvSelect, section: configureTvSection, refresh: renderVideoTvSelect },
    music_player: { select: trackPlayerSelect, section: configureMusicSection, refresh: renderTrackPlayerSelect },
    ai_character: { select: characterNpcSelect, section: configureCharacterSection, refresh: renderCharacterNpcSelect },
    escape_door: { select: escapeDoorSelect, section: configureEscapeDoorSection, refresh: renderEscapeDoorSelect },
    hidden_item: { select: hiddenItemSelect, section: configureItemSection, refresh: renderHiddenItemSelect },
  };
  const config = configByType[obj.objectType];
  if (!config || !config.select) return false;

  config.refresh();
  config.select.value = obj.objectId;
  config.select.dispatchEvent(new Event('change'));

  for (const entry of Object.values(configByType)) {
    entry.section?.classList.toggle('hidden', entry.section !== config.section);
  }
  configureControls?.classList.remove('hidden');
  config.section?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  return true;
}


// AI characters always render at a fixed avatar size (see renderAiCharacters()),
// so choosing a size preset at creation time is moot for that type -- there
// is no size control left in the catalog grid to hide, though (§7.1: size
// preset is always the catalog's own default, chosen post-placement via the
// object-list row's Width/Height fields instead).

function renderCatalogFilterChips() {
  if (!catalogFilterChipsEl) return;
  catalogFilterChipsEl.innerHTML = CATALOG_FILTER_CHIPS.map((chip) => `
    <button type="button" class="catalog-filter-chip${chip.group === state.catalogFilterGroup ? ' active' : ''}"
      data-group="${chip.group}" role="tab" aria-selected="${chip.group === state.catalogFilterGroup}">${escapeHtml(chip.label)}</button>
  `).join('');
}

function renderCatalogGrid() {
  if (!catalogGridEl) return;
  const entries = filterCatalogEntries(CATALOG_ENTRIES, {
    group: state.catalogFilterGroup,
    search: state.catalogSearchQuery,
  });
  catalogGridEl.innerHTML = '';
  if (entries.length === 0) {
    catalogGridEl.innerHTML = '<p class="builder-empty-hint">No matching furniture.</p>';
    return;
  }
  entries.forEach((entry) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'catalog-card';
    card.dataset.objectType = entry.objectType;
    card.setAttribute('role', 'option');
    card.title = entry.label;
    const thumb = renderObjectThumbnail({ objectType: entry.objectType, color: undefined, size: 56 });
    if (thumb) {
      thumb.className = 'catalog-card-thumb';
      card.appendChild(thumb);
    }
    const label = document.createElement('span');
    label.className = 'catalog-card-label';
    label.textContent = entry.label;
    card.appendChild(label);
    const dots = document.createElement('span');
    dots.className = 'catalog-card-dots';
    dots.innerHTML = CATALOG_COLOR_DOT_HEXES.map((hex) => `<i style="background:${hex}"></i>`).join('');
    card.appendChild(dots);
    catalogGridEl.appendChild(card);
  });
}

// Placement-preview ghost for §7.2's pointer-based drag-to-place: a
// 60%-opacity thumbnail (the same renderObjectThumbnail canvas sprite used
// on the card itself) that follows the cursor via fixed positioning, plus an
// amber tint while over the canvas if the current tile is at/near its
// MAX_OBJECTS_PER_TILE budget -- never a red/green overlap-block tint, since
// no such server rule exists (§7.2 correction).
function createCatalogDragGhost(objectType) {
  const ghostEl = document.createElement('div');
  ghostEl.className = 'catalog-drag-ghost';
  const thumb = renderObjectThumbnail({ objectType, color: undefined, size: 56 });
  if (thumb) ghostEl.appendChild(thumb);
  return ghostEl;
}

function positionCatalogDragGhost(ghostEl, clientX, clientY) {
  if (!ghostEl) return;
  ghostEl.style.left = `${clientX}px`;
  ghostEl.style.top = `${clientY}px`;
}

function updateCatalogDragGhostTint(ghostEl, clientX, clientY) {
  if (!ghostEl) return;
  const rect = roomCanvas.getBoundingClientRect();
  const overCanvas = clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
  const nearBudget = overCanvas && isTileNearObjectBudget(state.builderState.objects, state.currentTile);
  ghostEl.classList.toggle('budget-warning', nearBudget);
}

function tileKey(tile) {
  if (Array.isArray(tile)) return `${tile[0]},${tile[1]}`;
  return `${tile?.x ?? 0},${tile?.y ?? 0}`;
}

function currentTileBuilderObjects() {
  const currentKey = tileKey(state.currentTile);
  return state.builderState.objects.filter((obj) => tileKey(obj.tile) === currentKey);
}

/** The currently selected builder object on the current tile, or null (design doc §8.2/§8.3:
 * the on-canvas move/resize/rotate drags and the floating toolbar all need this same lookup). */
function selectedTileBuilderObject() {
  if (!state.selectedBuilderObjectId) return null;
  return currentTileBuilderObjects().find((o) => o.objectId === state.selectedBuilderObjectId) || null;
}

function refreshCanvasBuilderObjects() {
  setBuilderObjects(currentTileBuilderObjects());
  renderAiCharacters();
}

function defaultCharacterAppearance() {
  return {
    skinColor: AVATAR_OPTIONS.skinColors[0],
    gender: AVATAR_OPTIONS.gender[0],
    hair: AVATAR_OPTIONS.hair[0],
    beard: 'none',
    glasses: 'none',
    clothes: AVATAR_OPTIONS.clothes[0],
    accessory: 'none',
  };
}

// AI characters are rendered as DOM avatar overlays (reusing the same
// renderAvatarSVG used for players) so they share the avatar's shape,
// instead of a Canvas-drawn sprite.
function renderAiCharacters() {
  const objects = currentTileBuilderObjects().filter((obj) => obj.objectType === 'ai_character');
  const activeIds = new Set(objects.map((obj) => obj.objectId));

  for (const el of [...playersLayer.querySelectorAll('.room-npc')]) {
    if (!activeIds.has(el.dataset.oid)) el.remove();
  }

  for (const obj of objects) {
    const character = obj.character;
    const appearance = character?.appearance || defaultCharacterAppearance();
    const name = character?.name || 'AI Character';

    let el = playersLayer.querySelector(`.room-npc[data-oid="${CSS.escape(obj.objectId)}"]`);
    const isNew = !el;
    if (isNew) {
      el = document.createElement('div');
      el.className = 'room-player room-npc';
      el.dataset.oid = obj.objectId;
      const nameEl = document.createElement('span');
      nameEl.className = 'player-name';
      el.appendChild(nameEl);
      playersLayer.appendChild(el);
    }

    el.style.left = `${obj.x + obj.width / 2}px`;
    el.style.top = `${obj.y + obj.height}px`;
    // Match the y-coordinate based z-index used by renderPlayers() so NPCs
    // correctly interleave in depth with players walking in front of/behind
    // them, instead of always rendering above or below every player.
    el.style.zIndex = Math.round(obj.y + obj.height);

    const tmp = document.createElement('div');
    tmp.innerHTML = renderAvatarSVG(appearance, 'normal');
    const newSvgEl = tmp.firstElementChild;
    // Stagger NPC blinks too (same pattern as players) so a room full of
    // characters doesn't blink in perfect unison.
    newSvgEl.style.animationDelay = `${(obj.objectId.length % 7) * 0.6}s`;
    newSvgEl.querySelectorAll('.eye-l, .eye-r').forEach(eye => {
      eye.style.animationDelay = `${(obj.objectId.length % 7) * 0.6}s`;
    });
    const svgEl = el.querySelector('.avatar-svg');
    if (svgEl) el.replaceChild(newSvgEl, svgEl);
    else el.insertBefore(newSvgEl, el.firstChild);

    el.querySelector('.player-name').textContent = name;

    // Waypoint notes are spoken as a bubble above the character so a tour
    // reads as narration rather than silent walking.
    const bubble = state.npcBubbles.get(obj.objectId);
    let bubbleEl = el.querySelector('.npc-bubble');
    if (bubble) {
      if (!bubbleEl) {
        bubbleEl = document.createElement('div');
        bubbleEl.className = 'npc-bubble';
        el.appendChild(bubbleEl);
      }
      bubbleEl.textContent = bubble.text;
    } else if (bubbleEl) {
      bubbleEl.remove();
    }
  }
}

// Post-placement recolor/re-material options for each object-list row
// (design doc §8.3's swatch popover, implemented here as inline <select>s
// consistent with the existing x/y/rotation/width/height row-field pattern
// rather than a floating popover). The Furniture tab's catalog grid (§7.1)
// has no creation-time color/material choice of its own -- every object is
// created with the catalog's own default and recolored here afterward.
const OBJECT_COLOR_OPTIONS = [
  { value: '', label: '—' },
  { value: 'natural-wood', label: 'Natural Wood' },
  { value: 'dark-wood', label: 'Dark Wood' },
  { value: 'white', label: 'White' },
  { value: 'black', label: 'Black' },
  { value: 'navy', label: 'Navy' },
  { value: 'forest-green', label: 'Forest Green' },
  { value: 'burgundy', label: 'Burgundy' },
  { value: 'gold-accent', label: 'Gold Accent' },
];
const OBJECT_MATERIAL_OPTIONS = [
  { value: '', label: '—' },
  { value: 'wood', label: 'Wood' },
  { value: 'metal', label: 'Metal' },
  { value: 'fabric', label: 'Fabric' },
  { value: 'glass', label: 'Glass' },
  { value: 'stone', label: 'Stone' },
];

function renderBuilderObjectList() {
  if (!objectListEl) return;
  const currentKey = tileKey(state.currentTile);
  const objects = state.builderState.objects.filter((obj) => tileKey(obj.tile) === currentKey);

  if (objects.length === 0) {
    objectListEl.innerHTML = '<li class="builder-empty-hint">No objects on this tile yet.</li>';
    return;
  }

  objectListEl.innerHTML = objects.map((obj) => {
    const locked = !!obj.isLocked;
    return `
      <li class="builder-object-row" data-object-id="${escapeHtml(obj.objectId)}">
        <div class="builder-object-row-header">
          <span>${escapeHtml(obj.objectType)}</span>
          <div class="builder-object-row-actions">
            <button type="button" class="builder-icon-btn ${locked ? 'active' : ''}" data-action="lock" data-object-id="${escapeHtml(obj.objectId)}" data-locked="${locked}" aria-label="Toggle lock" title="Lock/unlock">
              <span class="material-symbols-outlined" aria-hidden="true">${locked ? 'lock' : 'lock_open'}</span>
            </button>
            <button type="button" class="builder-icon-btn" data-action="front" data-object-id="${escapeHtml(obj.objectId)}" aria-label="Bring to front" title="Bring to front">
              <span class="material-symbols-outlined" aria-hidden="true">flip_to_front</span>
            </button>
            <button type="button" class="builder-icon-btn" data-action="back" data-object-id="${escapeHtml(obj.objectId)}" aria-label="Send to back" title="Send to back">
              <span class="material-symbols-outlined" aria-hidden="true">flip_to_back</span>
            </button>
            <button type="button" class="builder-icon-btn" data-action="duplicate" data-object-id="${escapeHtml(obj.objectId)}" aria-label="Duplicate" title="Duplicate">
              <span class="material-symbols-outlined" aria-hidden="true">content_copy</span>
            </button>
            <button type="button" class="builder-icon-btn" data-action="delete" data-object-id="${escapeHtml(obj.objectId)}" aria-label="Delete" title="Delete">
              <span class="material-symbols-outlined" aria-hidden="true">delete</span>
            </button>
          </div>
        </div>
        <div class="builder-object-row-meta">
          ${obj.sizePreset ? `<span class="builder-object-chip">${escapeHtml(obj.sizePreset)}</span>` : ''}
          ${obj.color ? `<span class="builder-object-chip">${escapeHtml(obj.color)}</span>` : ''}
          ${obj.material ? `<span class="builder-object-chip">${escapeHtml(obj.material)}</span>` : ''}
          ${obj.objectType === 'hidden_item' ? '<span class="builder-object-chip hidden-item-badge">Hidden until revealed</span>' : ''}
          <label class="builder-checkbox-field">
            <input type="checkbox" data-field="editPermission" ${obj.editPermission === 'anyone' ? 'checked' : ''} />
            <span>Anyone can edit</span>
          </label>
        </div>
        <div class="builder-object-row-fields">
          <label>X<input type="number" data-field="x" value="${obj.x}" ${locked ? 'disabled' : ''} /></label>
          <label>Y<input type="number" data-field="y" value="${obj.y}" ${locked ? 'disabled' : ''} /></label>
          <label>Rotation<input type="number" data-field="rotation" value="${obj.rotation ?? 0}" ${locked ? 'disabled' : ''} /></label>
          <label>Width<input type="number" data-field="width" value="${obj.width}" min="1" ${locked ? 'disabled' : ''} /></label>
          <label>Height<input type="number" data-field="height" value="${obj.height}" min="1" ${locked ? 'disabled' : ''} /></label>
          <label>Color
            <select data-field="color" ${locked ? 'disabled' : ''}>
              ${OBJECT_COLOR_OPTIONS.map((opt) => `<option value="${opt.value}" ${obj.color === opt.value ? 'selected' : ''}>${opt.label}</option>`).join('')}
            </select>
          </label>
          <label>Material
            <select data-field="material" ${locked ? 'disabled' : ''}>
              ${OBJECT_MATERIAL_OPTIONS.map((opt) => `<option value="${opt.value}" ${obj.material === opt.value ? 'selected' : ''}>${opt.label}</option>`).join('')}
            </select>
          </label>
        </div>
      </li>`;
  }).join('');
}

// ─── Phase F: Bookshelf reader ─────────────────────────────────────────────

function renderBookShelfSelect() {
  if (!bookShelfSelect) return;
  const currentKey = tileKey(state.currentTile);
  const shelves = state.builderState.objects.filter(
    (obj) => tileKey(obj.tile) === currentKey && obj.objectType === 'bookshelf',
  );
  const previousValue = bookShelfSelect.value;
  bookShelfSelect.innerHTML = shelves.length
    ? shelves.map((s) => `<option value="${escapeHtml(s.objectId)}">${escapeHtml(s.objectId)}</option>`).join('')
    : '<option value="">No bookshelves on this tile</option>';
  if (shelves.some((s) => s.objectId === previousValue)) {
    bookShelfSelect.value = previousValue;
  }
  renderBuilderBookList();
}

function renderBuilderBookList() {
  if (!bookListEl) return;
  const objectId = bookShelfSelect?.value;
  const books = objectId ? (state.builderBooks[objectId] || []) : [];
  if (books.length === 0) {
    bookListEl.innerHTML = '<li class="builder-empty-hint">No books on this shelf yet.</li>';
    return;
  }
  bookListEl.innerHTML = books.map((b) => `
    <li class="builder-object-row">
      <div class="builder-object-row-header">
        <span>${escapeHtml(b.title)}</span>
        <div class="builder-object-row-actions">
          <button type="button" class="builder-icon-btn" data-action="edit-book" data-book-id="${escapeHtml(b.bookId)}" aria-label="Edit book" title="Edit book">
            <span class="material-symbols-outlined" aria-hidden="true">edit</span>
          </button>
          <button type="button" class="builder-icon-btn" data-action="remove-book" data-book-id="${escapeHtml(b.bookId)}" aria-label="Remove book" title="Remove book">
            <span class="material-symbols-outlined" aria-hidden="true">delete</span>
          </button>
        </div>
      </div>
    </li>`).join('');
}

function showBookFormError(message) {
  if (!bookErrorEl) return;
  bookErrorEl.textContent = message;
  bookErrorEl.classList.toggle('hidden', !message);
}

function enterBookEditMode(book) {
  state.editingBookId = book.bookId;
  if (bookTitleInput) bookTitleInput.value = book.title || '';
  if (bookAuthorInput) bookAuthorInput.value = book.author || '';
  if (bookSummaryInput) bookSummaryInput.value = book.summary || '';
  if (bookContentTypeSelect) bookContentTypeSelect.value = book.contentType || 'inline';
  if (bookContentInput) bookContentInput.value = book.contentBody || '';
  showBookFormError('');
  if (bookAddBtn) bookAddBtn.textContent = 'Save Changes';
  bookCancelBtn?.classList.remove('hidden');
}

function exitBookEditMode() {
  state.editingBookId = null;
  if (bookTitleInput) bookTitleInput.value = '';
  if (bookAuthorInput) bookAuthorInput.value = '';
  if (bookSummaryInput) bookSummaryInput.value = '';
  if (bookContentTypeSelect) bookContentTypeSelect.value = 'inline';
  if (bookContentInput) bookContentInput.value = '';
  showBookFormError('');
  if (bookAddBtn) bookAddBtn.textContent = 'Add Book to Shelf';
  bookCancelBtn?.classList.add('hidden');
}

// ─── Escape room ────────────────────────────────────────────────────────

function refreshEscapeStatus() {
  state.socket?.emit('room:escape:status', {}, (status) => {
    if (!status) return;
    applyEscapeStatus(status);
  });
}

function applyEscapeStatus(status) {
  // room:escape:start/won/expired responses don't repeat the briefing text
  // (only room:escape:status does), so keep whatever briefing we already
  // know about instead of losing it on the next status update.
  state.escapeStatus = { briefing: state.escapeStatus.briefing, ...status };
  state.escapeStatusSyncedAtMs = performance.now();
  updateEscapeHud();
}

// Called every game-loop tick (33ms) so the countdown reads smoothly between
// the periodic authoritative `room:escape:status` syncs, mirroring how
// `renderPlayers()` interpolates between `room:state` syncs.
function updateEscapeHud() {
  const configured = state.escapeStatus.remainingMs != null;
  escapeTimerPill?.classList.toggle('hidden', !configured);
  escapeInventoryPill?.classList.toggle('hidden', !configured);
  if (!configured) return;
  let remainingMs = state.escapeStatus.remainingMs;
  if (state.escapeStatus.state === 'in_progress' && state.escapeStatusSyncedAtMs != null) {
    remainingMs = Math.max(0, state.escapeStatus.remainingMs - (performance.now() - state.escapeStatusSyncedAtMs));
  }
  if (escapeTimerLabel) escapeTimerLabel.textContent = formatCountdown(remainingMs);
  escapeTimerPill?.classList.toggle('low-time', isLowTime(remainingMs));
}

function refreshInventory() {
  state.socket?.emit('room:inventory:list', {}, (items) => {
    state.escapeInventory = items || [];
    if (escapeInventoryLabel) {
      const count = state.escapeInventory.length;
      escapeInventoryLabel.textContent = `${count} item${count === 1 ? '' : 's'}`;
    }
  });
}

function refreshPuzzleList() {
  state.socket?.emit('room:puzzle:list', {}, (puzzles) => {
    state.puzzles = puzzles || [];
    renderPuzzleList();
    renderPuzzleAuthoringSelects();
    renderEscapeDoorFields();
  });
}

function renderPuzzleList() {
  if (!puzzleListEl) return;
  if (state.puzzles.length === 0) {
    puzzleListEl.innerHTML = '<li class="builder-empty-hint">No puzzles yet.</li>';
    return;
  }
  puzzleListEl.innerHTML = state.puzzles.map((p) => `
    <li class="builder-object-row">
      <div class="builder-object-row-header">
        <span>${escapeHtml(p.puzzleId)}</span>
        <div class="builder-object-row-actions">
          <button type="button" class="builder-icon-btn" data-action="edit-puzzle" data-puzzle-id="${escapeHtml(p.puzzleId)}" aria-label="Edit puzzle" title="Edit puzzle">
            <span class="material-symbols-outlined" aria-hidden="true">edit</span>
          </button>
          <button type="button" class="builder-icon-btn" data-action="remove-puzzle" data-puzzle-id="${escapeHtml(p.puzzleId)}" aria-label="Remove puzzle" title="Remove puzzle">
            <span class="material-symbols-outlined" aria-hidden="true">delete</span>
          </button>
        </div>
      </div>
      <div class="builder-object-row-meta">${escapeHtml(p.prompt)}</div>
    </li>`).join('');
}

function showPuzzleFormError(message) {
  if (!puzzleErrorEl) return;
  puzzleErrorEl.textContent = message;
  puzzleErrorEl.classList.toggle('hidden', !message);
}

// Puzzle answers are never sent back to any client (server/game/puzzle.py
// to_public_dict strips the `answer` field), so unlike Book/Video/Track the
// answer field cannot be pre-filled -- it stays blank with a placeholder
// that explains it must be re-entered to save. puzzleId is also the record
// key AND a normally-editable field here, so it's disabled while editing.
function enterPuzzleEditMode(puzzle) {
  state.editingPuzzleId = puzzle.puzzleId;
  if (puzzleIdInput) { puzzleIdInput.value = puzzle.puzzleId; puzzleIdInput.disabled = true; }
  if (puzzlePromptInput) puzzlePromptInput.value = puzzle.prompt || '';
  if (puzzleAnswerInput) { puzzleAnswerInput.value = ''; puzzleAnswerInput.placeholder = 'Re-enter the answer to save changes'; }
  if (puzzleMatchModeSelect) puzzleMatchModeSelect.value = puzzle.matchMode || 'exact';
  if (puzzleHintsInput) puzzleHintsInput.value = (puzzle.hints || []).join('\n');
  if (puzzleMaxAttemptsInput) puzzleMaxAttemptsInput.value = puzzle.maxAttempts ?? '';
  if (puzzleRevealItemSelect) puzzleRevealItemSelect.value = puzzle.revealItemId || '';
  if (puzzleUnlockDoorSelect) puzzleUnlockDoorSelect.value = puzzle.unlockDoorId || '';
  state.selectedPuzzleTemplateId = '';
  // Unlike the answer, propType *is* in the public payload, so an edit can
  // pre-fill it -- otherwise saving would silently strip the puzzle's shape.
  state.selectedPuzzlePropType = puzzle.propType || '';
  renderPuzzleTemplateCards();
  renderPuzzleShapeCards();
  showPuzzleFormError('');
  if (puzzleAddBtn) puzzleAddBtn.textContent = 'Save Changes';
  puzzleCancelBtn?.classList.remove('hidden');
}

function exitPuzzleEditMode() {
  state.editingPuzzleId = null;
  if (puzzleIdInput) { puzzleIdInput.value = ''; puzzleIdInput.disabled = false; }
  if (puzzlePromptInput) puzzlePromptInput.value = '';
  if (puzzleAnswerInput) { puzzleAnswerInput.value = ''; puzzleAnswerInput.placeholder = 'a piano'; }
  if (puzzleMatchModeSelect) puzzleMatchModeSelect.value = 'exact';
  if (puzzleHintsInput) puzzleHintsInput.value = '';
  if (puzzleMaxAttemptsInput) puzzleMaxAttemptsInput.value = '';
  if (puzzleRevealItemSelect) puzzleRevealItemSelect.value = '';
  if (puzzleUnlockDoorSelect) puzzleUnlockDoorSelect.value = '';
  state.selectedPuzzleTemplateId = '';
  state.selectedPuzzlePropType = '';
  renderPuzzleTemplateCards();
  renderPuzzleShapeCards();
  showPuzzleFormError('');
  if (puzzleAddBtn) puzzleAddBtn.textContent = 'Add Puzzle';
  puzzleCancelBtn?.classList.add('hidden');
}

function renderEscapeLeaderboard(entries, { global = false } = {}) {
  if (!escapeLeaderboardListEl) return;
  if (entries.length === 0) {
    escapeLeaderboardListEl.innerHTML = '<li class="builder-empty-hint">No completions yet.</li>';
    return;
  }
  const format = global ? formatGlobalLeaderboardEntry : formatLeaderboardEntry;
  escapeLeaderboardListEl.innerHTML = entries.map((entry, index) =>
    `<li class="builder-object-row">${escapeHtml(format(entry, index + 1))}</li>`).join('');
}

// Attempt analytics (design doc §14 Phase 3). Host-only on the server; the
// panel simply renders whatever the host is allowed to read.
function renderPuzzleAnalytics(stats) {
  if (!puzzleAnalyticsListEl) return;
  if (!stats.length) {
    puzzleAnalyticsListEl.innerHTML = '<li class="builder-empty-hint">No puzzles yet.</li>';
    return;
  }
  puzzleAnalyticsListEl.innerHTML = stats.map((s) => {
    const guesses = (s.commonWrongGuesses || [])
      .map((g) => `${g.guess} (${g.count})`).join(', ');
    return `
    <li class="builder-object-row">
      <div class="builder-object-row-header">
        <span>${escapeHtml(s.puzzleId)}</span>
        <span class="builder-object-row-meta">${escapeHtml(puzzleDifficultySignal(s))}</span>
      </div>
      <div class="builder-object-row-meta">${escapeHtml(formatPuzzleAnalytics(s))}</div>
      ${guesses ? `<div class="builder-object-row-meta">Common wrong: ${escapeHtml(guesses)}</div>` : ''}
    </li>`;
  }).join('');
}

function refreshPuzzleTemplates() {
  state.socket?.emit('room:puzzle:templates', {}, (templates) => {
    state.puzzleTemplates = templates || [];
    renderPuzzleTemplateCards();
    // The shape picker is static content (it doesn't depend on the template
    // list), but this is the first point at which the puzzle form is live,
    // so it's where the picker gets its initial paint.
    renderPuzzleShapeCards();
  });
}

function renderPuzzleTemplateCards() {
  if (!puzzleTemplateCardsEl) return;
  const cards = puzzleTemplateCardOptions(state.puzzleTemplates, state.selectedPuzzleTemplateId);
  puzzleTemplateCardsEl.innerHTML = cards.map((c) => `
    <button type="button" class="puzzle-template-card${c.active ? ' active' : ''}" data-template-id="${escapeHtml(c.templateId)}" role="option" aria-selected="${c.active}">
      <span class="puzzle-template-card__label">${escapeHtml(c.label)}</span>
      <span class="puzzle-template-card__description">${escapeHtml(c.description)}</span>
    </button>`).join('');
}

/** The shape picker (escape_room_feature_design.md §5.4). Each card previews
 * the *actual* prop sprite via `renderObjectThumbnail`, so what the creator
 * picks here is literally what appears in the room -- no separate icon set to
 * drift out of sync with the canvas. The thumbnail canvas is appended rather
 * than templated in, since it's a DOM node, not markup. */
function renderPuzzleShapeCards() {
  if (!puzzleShapeCardsEl) return;
  const cards = puzzlePropCardOptions(state.selectedPuzzlePropType);
  puzzleShapeCardsEl.innerHTML = cards.map((c) => `
    <button type="button" class="puzzle-shape-card${c.active ? ' active' : ''}" data-prop-type="${escapeHtml(c.propType)}" role="option" aria-selected="${c.active}" title="${escapeHtml(c.description)}" aria-label="${escapeHtml(c.label)}: ${escapeHtml(c.description)}">
      <span class="puzzle-shape-card__preview" data-preview-for="${escapeHtml(c.propType)}"></span>
      <span class="puzzle-shape-card__label">${escapeHtml(c.label)}</span>
    </button>`).join('');
  cards.forEach((c) => {
    if (!c.propType) return;
    const slot = puzzleShapeCardsEl.querySelector(`[data-preview-for="${c.propType}"]`);
    const thumb = renderObjectThumbnail({ objectType: c.propType, size: 40 });
    if (slot && thumb) slot.appendChild(thumb);
  });
}

// Door/item "Configure" selects mirror renderBookShelfSelect: scoped to the
// current tile, matching the existing per-object-type config panel pattern.
function renderEscapeDoorSelect() {
  if (!escapeDoorSelect) return;
  const currentKey = tileKey(state.currentTile);
  const doors = state.builderState.objects.filter(
    (obj) => tileKey(obj.tile) === currentKey && obj.objectType === 'escape_door',
  );
  const previousValue = escapeDoorSelect.value;
  escapeDoorSelect.innerHTML = doors.length
    ? doors.map((d) => `<option value="${escapeHtml(d.objectId)}">${escapeHtml(d.objectId)}</option>`).join('')
    : '<option value="">No escape doors on this tile</option>';
  if (doors.some((d) => d.objectId === previousValue)) escapeDoorSelect.value = previousValue;
  renderEscapeDoorFields();
}

function renderEscapeDoorFields() {
  const obj = findBuilderObject(escapeDoorSelect?.value);
  const config = obj?.config || {};
  if (escapeDoorRequiredItemSelect) {
    const items = state.builderState.objects.filter((o) => o.objectType === 'hidden_item');
    escapeDoorRequiredItemSelect.innerHTML = '<option value="">None</option>'
      + items.map((i) => `<option value="${escapeHtml(i.objectId)}">${escapeHtml(i.objectId)}</option>`).join('');
    escapeDoorRequiredItemSelect.value = config.requiredItemId || '';
  }
  if (escapeDoorRequiredPuzzlesSelect) {
    escapeDoorRequiredPuzzlesSelect.innerHTML = state.puzzles
      .map((p) => `<option value="${escapeHtml(p.puzzleId)}">${escapeHtml(p.puzzleId)}</option>`).join('');
    const required = new Set(config.requiredPuzzleIds || []);
    Array.from(escapeDoorRequiredPuzzlesSelect.options).forEach((opt) => { opt.selected = required.has(opt.value); });
  }
  if (escapeDoorDestXInput) escapeDoorDestXInput.value = config.destinationTile?.x ?? '';
  if (escapeDoorDestYInput) escapeDoorDestYInput.value = config.destinationTile?.y ?? '';
}

function renderHiddenItemSelect() {
  if (!hiddenItemSelect) return;
  const currentKey = tileKey(state.currentTile);
  const items = state.builderState.objects.filter(
    (obj) => tileKey(obj.tile) === currentKey && obj.objectType === 'hidden_item',
  );
  const previousValue = hiddenItemSelect.value;
  hiddenItemSelect.innerHTML = items.length
    ? items.map((i) => `<option value="${escapeHtml(i.objectId)}">${escapeHtml(i.objectId)}</option>`).join('')
    : '<option value="">No hidden items on this tile</option>';
  if (items.some((i) => i.objectId === previousValue)) hiddenItemSelect.value = previousValue;
  renderItemFields();
}

function renderItemFields() {
  const obj = findBuilderObject(hiddenItemSelect?.value);
  const config = obj?.config || {};
  if (hiddenItemKindSelect) hiddenItemKindSelect.value = config.itemKind || 'key';
  if (hiddenItemSingleUseInput) hiddenItemSingleUseInput.checked = config.singleUse !== false;
}

// Puzzle authoring's reveal-item/unlock-door pickers are room-wide (a puzzle
// may unlock a door on a different tile), unlike the per-tile door/item
// config selects above.
function renderPuzzleAuthoringSelects() {
  if (puzzleRevealItemSelect) {
    const items = state.builderState.objects.filter((o) => o.objectType === 'hidden_item');
    const previous = puzzleRevealItemSelect.value;
    puzzleRevealItemSelect.innerHTML = '<option value="">None</option>'
      + items.map((i) => `<option value="${escapeHtml(i.objectId)}">${escapeHtml(i.objectId)}</option>`).join('');
    if (items.some((i) => i.objectId === previous)) puzzleRevealItemSelect.value = previous;
  }
  if (puzzleUnlockDoorSelect) {
    const doors = state.builderState.objects.filter((o) => o.objectType === 'escape_door');
    const previous = puzzleUnlockDoorSelect.value;
    puzzleUnlockDoorSelect.innerHTML = '<option value="">None</option>'
      + doors.map((d) => `<option value="${escapeHtml(d.objectId)}">${escapeHtml(d.objectId)}</option>`).join('');
    if (doors.some((d) => d.objectId === previous)) puzzleUnlockDoorSelect.value = previous;
  }
}

function openEscapeBriefingModal() {
  if (escapeBriefingText) {
    escapeBriefingText.textContent = state.escapeStatus.briefing || 'Find your way out before time runs out!';
  }
  escapeBriefingModal?.classList.remove('hidden');
  if (escapeBriefingModal) activateModal(escapeBriefingModal, closeEscapeBriefingModal);
}

function closeEscapeBriefingModal() {
  escapeBriefingModal?.classList.add('hidden');
  if (escapeBriefingModal) deactivateModal(escapeBriefingModal);
}

function openEscapeWinModal(displayName) {
  if (escapeWinText) escapeWinText.textContent = `${displayName || 'You'} escaped the room!`;
  escapeWinModal?.classList.remove('hidden');
  if (escapeWinModal) activateModal(escapeWinModal, closeEscapeWinModal);
}

function closeEscapeWinModal() {
  escapeWinModal?.classList.add('hidden');
  if (escapeWinModal) deactivateModal(escapeWinModal);
}

function openEscapeExpiredModal() {
  escapeExpiredModal?.classList.remove('hidden');
  if (escapeExpiredModal) activateModal(escapeExpiredModal, closeEscapeExpiredModal);
}

function closeEscapeExpiredModal() {
  escapeExpiredModal?.classList.add('hidden');
  if (escapeExpiredModal) deactivateModal(escapeExpiredModal);
}

function openPuzzleModal(puzzle) {
  state.puzzleModalPuzzleId = puzzle?.puzzleId || null;
  if (puzzleModalPrompt) puzzleModalPrompt.textContent = puzzle?.prompt || '';
  if (puzzleModalFeedback) puzzleModalFeedback.textContent = '';
  if (puzzleModalHint) puzzleModalHint.textContent = '';
  if (puzzleGuessInput) puzzleGuessInput.value = '';
  puzzleModal?.classList.remove('hidden');
  if (puzzleModal) activateModal(puzzleModal, closePuzzleModal);
}

function closePuzzleModal() {
  puzzleModal?.classList.add('hidden');
  state.puzzleModalPuzzleId = null;
  if (puzzleModal) deactivateModal(puzzleModal);
}

// ─── Modal accessibility: focus trap + Escape-to-close ─────────────────────
// Shared by the reader/media/dialogue modals (all use the `.reader-modal`
// markup pattern with role="dialog"/aria-modal in index.html).
let activeModal = null; // { el, onClose, previousFocus }

function getModalFocusableElements(modalEl) {
  return Array.from(modalEl.querySelectorAll(FOCUSABLE_SELECTOR));
}

function handleModalKeydown(evt) {
  if (!activeModal) return;
  if (isEscapeKey(evt.key)) {
    evt.preventDefault();
    activeModal.onClose();
    return;
  }
  if (evt.key !== 'Tab') return;
  const focusable = getModalFocusableElements(activeModal.el);
  if (!focusable.length) return;
  evt.preventDefault();
  const currentIndex = focusable.indexOf(document.activeElement);
  const nextIndex = getNextFocusIndex(currentIndex, focusable.length, { shiftKey: evt.shiftKey });
  focusable[nextIndex].focus();
}

function activateModal(modalEl, onClose) {
  activeModal = { el: modalEl, onClose, previousFocus: document.activeElement };
  const focusable = getModalFocusableElements(modalEl);
  (focusable[0] || modalEl).focus();
  document.addEventListener('keydown', handleModalKeydown);
}

function deactivateModal(modalEl) {
  if (!activeModal || activeModal.el !== modalEl) return;
  document.removeEventListener('keydown', handleModalKeydown);
  const previousFocus = activeModal.previousFocus;
  activeModal = null;
  previousFocus?.focus?.();
}

function openReaderModal(objectId) {
  state.readerModalObjectId = objectId;
  state.readerCurrentBook = null;
  state.readerFilter = '';
  if (readerSearchInput) readerSearchInput.value = '';
  readerModal?.classList.remove('hidden');
  if (readerModalTitle) readerModalTitle.textContent = 'Bookshelf';
  if (readerModal) activateModal(readerModal, closeReaderModal);
}

function closeReaderModal() {
  saveCurrentReadingProgress();
  readerModal?.classList.add('hidden');
  state.readerModalObjectId = null;
  state.readerCurrentBook = null;
  if (readerModal) deactivateModal(readerModal);
}

function renderLibraryEntries(listEl, entries, idAttribute) {
  if (!listEl) return;
  if (!entries.length) {
    listEl.innerHTML = '<li class="builder-empty-hint">Nothing here.</li>';
    return;
  }
  listEl.innerHTML = entries.map((entry) => `
    <li class="reader-book-list-item${entry.isActive ? ' active' : ''}" role="option" aria-selected="${entry.isActive}" ${idAttribute}="${escapeHtml(entry.id)}">
      <span class="reader-book-list-item-ordinal">${entry.ordinal}</span>
      <div class="reader-book-list-item-body">
        <div class="reader-book-list-item-title">${escapeHtml(entry.title)}</div>
        ${entry.meta ? `<div class="reader-book-list-item-meta">${escapeHtml(entry.meta)}</div>` : ''}
        ${entry.summary ? `<div class="reader-book-list-item-summary">${escapeHtml(entry.summary)}</div>` : ''}
        ${entry.status ? `<span class="reader-book-list-item-status">${escapeHtml(entry.status)}</span>` : ''}
        ${entry.progress > 0 ? `<div class="reader-book-list-item-progress"><div style="width:${Math.round(entry.progress * 100)}%"></div></div>` : ''}
      </div>
    </li>`).join('');
}

function renderReaderSidebar() {
  const books = state.builderBooks[state.readerModalObjectId] || [];
  const entries = buildBookEntries(books, { activeId: state.readerCurrentBook?.bookId ?? null });
  const visible = filterEntries(entries, state.readerFilter);
  if (readerBookCount) readerBookCount.textContent = summarizeLibrary('book', entries.length, visible.length);
  renderLibraryEntries(readerBookList, visible, 'data-book-id');
}

/** Renders the shelf sidebar and, on first open, drops the reader straight
 * into a book -- with both panes visible there is no list-only state worth
 * showing the visitor. */
function renderReaderBookList(objectId, books) {
  state.readerModalObjectId = objectId;
  state.builderBooks[objectId] = books;
  if (!state.readerCurrentBook) {
    const resume = state.readerPendingResume;
    state.readerPendingResume = null;
    const entries = buildBookEntries(books);
    const initialId = pickInitialEntryId(entries, resume?.bookId ?? null);
    const book = books.find((b) => b.bookId === initialId);
    if (book) {
      const progress = book.bookId === resume?.bookId ? (resume.progress ?? 0) : (book.progress ?? 0);
      openReaderBookView(objectId, book, progress);
      return;
    }
  }
  renderReaderSidebar();
  updateReaderEmptyState();
}

function updateReaderEmptyState() {
  const hasBook = !!state.readerCurrentBook;
  readerEmptyHint?.classList.toggle('hidden', hasBook);
  readerBookTitle?.classList.toggle('hidden', !hasBook);
  readerBookMeta?.classList.toggle('hidden', !hasBook);
  readerBookProgressBar?.classList.toggle('hidden', !hasBook);
  readerBookContent?.classList.toggle('hidden', !hasBook);
}

function openReaderBookView(objectId, book, initialProgress = 0) {
  saveCurrentReadingProgress();
  state.readerModalObjectId = objectId;
  state.readerCurrentBook = book;
  state.readerCurrentProgress = clampProgress(initialProgress);
  if (readerModalTitle) readerModalTitle.textContent = 'Bookshelf';
  if (readerBookTitle) readerBookTitle.textContent = book.title;
  if (readerBookMeta) {
    readerBookMeta.textContent = [book.author, formatEstReadTime(book.estReadMinutes)].filter(Boolean).join(' \u00b7 ');
  }
  if (readerBookProgressFill) {
    readerBookProgressFill.style.width = `${Math.round(state.readerCurrentProgress * 100)}%`;
  }
  if (readerBookContent) {
    readerBookContent.innerHTML = renderBookContent(book);
    readerBookContent.scrollTop = 0;
  }
  renderReaderSidebar();
  updateReaderEmptyState();
}

// "Resume reading" still needs the whole shelf fetched, otherwise the sidebar
// would sit empty beside the resumed book.
function openReaderWithResume(objectId, resumePayload) {
  openReaderModal(objectId);
  state.readerPendingResume = resumePayload?.book
    ? { bookId: resumePayload.book.bookId, progress: resumePayload.progress ?? 0 }
    : null;
  state.suppressReaderModalForBrowse = false;
  state.socket?.emit('room:object:interact', { objectId, interactionType: 'browse_books' });
}

function saveCurrentReadingProgress() {
  if (!state.readerModalObjectId || !state.readerCurrentBook) return;
  state.socket?.emit('room:book:progress:save', {
    objectId: state.readerModalObjectId,
    bookId: state.readerCurrentBook.bookId,
    progress: state.readerCurrentProgress ?? 0,
  });
}

// ─── Phase G: TV / music media player ──────────────────────────────────────

function renderVideoTvSelect() {
  if (!videoTvSelect) return;
  const currentKey = tileKey(state.currentTile);
  const tvs = state.builderState.objects.filter(
    (obj) => tileKey(obj.tile) === currentKey && obj.objectType === 'tv',
  );
  const previousValue = videoTvSelect.value;
  videoTvSelect.innerHTML = tvs.length
    ? tvs.map((s) => `<option value="${escapeHtml(s.objectId)}">${escapeHtml(s.objectId)}</option>`).join('')
    : '<option value="">No TVs on this tile</option>';
  if (tvs.some((s) => s.objectId === previousValue)) {
    videoTvSelect.value = previousValue;
  }
  renderBuilderVideoList();
}

function renderBuilderVideoList() {
  if (!videoListEl) return;
  const objectId = videoTvSelect?.value;
  const videos = objectId ? (state.builderVideos[objectId] || []) : [];
  if (videos.length === 0) {
    videoListEl.innerHTML = '<li class="builder-empty-hint">No videos on this TV yet.</li>';
    return;
  }
  videoListEl.innerHTML = videos.map((v) => `
    <li class="builder-object-row">
      <div class="builder-object-row-header">
        <span>${escapeHtml(v.title)}</span>
        <div class="builder-object-row-actions">
          <button type="button" class="builder-icon-btn" data-action="edit-video" data-video-id="${escapeHtml(v.videoId)}" aria-label="Edit video" title="Edit video">
            <span class="material-symbols-outlined" aria-hidden="true">edit</span>
          </button>
          <button type="button" class="builder-icon-btn" data-action="remove-video" data-video-id="${escapeHtml(v.videoId)}" aria-label="Remove video" title="Remove video">
            <span class="material-symbols-outlined" aria-hidden="true">delete</span>
          </button>
        </div>
      </div>
    </li>`).join('');
}

function enterVideoEditMode(video) {
  state.editingVideoId = video.videoId;
  if (videoTitleInput) videoTitleInput.value = video.title || '';
  if (videoYoutubeInput) videoYoutubeInput.value = video.youtubeVideoId || '';
  if (videoDescriptionInput) videoDescriptionInput.value = video.description || '';
  updateYoutubeLinkPreview(videoYoutubeInput?.value || '', videoYoutubeThumb, videoYoutubeHint, videoYoutubeError);
  if (videoAddBtn) videoAddBtn.textContent = 'Save Changes';
  videoCancelBtn?.classList.remove('hidden');
}

function exitVideoEditMode() {
  state.editingVideoId = null;
  if (videoTitleInput) videoTitleInput.value = '';
  if (videoYoutubeInput) videoYoutubeInput.value = '';
  if (videoDescriptionInput) videoDescriptionInput.value = '';
  updateYoutubeLinkPreview('', videoYoutubeThumb, videoYoutubeHint, videoYoutubeError);
  if (videoAddBtn) videoAddBtn.textContent = 'Add Video to TV';
  videoCancelBtn?.classList.add('hidden');
}

function renderTrackPlayerSelect() {
  if (!trackPlayerSelect) return;
  const currentKey = tileKey(state.currentTile);
  const players = state.builderState.objects.filter(
    (obj) => tileKey(obj.tile) === currentKey && obj.objectType === 'music_player',
  );
  const previousValue = trackPlayerSelect.value;
  trackPlayerSelect.innerHTML = players.length
    ? players.map((s) => `<option value="${escapeHtml(s.objectId)}">${escapeHtml(s.objectId)}</option>`).join('')
    : '<option value="">No music players on this tile</option>';
  if (players.some((s) => s.objectId === previousValue)) {
    trackPlayerSelect.value = previousValue;
  }
  renderBuilderTrackList();
}

function renderBuilderTrackList() {
  if (!trackListEl) return;
  const objectId = trackPlayerSelect?.value;
  const tracks = objectId ? (state.builderTracks[objectId] || []) : [];
  if (tracks.length === 0) {
    trackListEl.innerHTML = '<li class="builder-empty-hint">No tracks on this player yet.</li>';
    return;
  }
  trackListEl.innerHTML = tracks.map((t) => `
    <li class="builder-object-row">
      <div class="builder-object-row-header">
        <span>${escapeHtml(t.title)}</span>
        <div class="builder-object-row-actions">
          <button type="button" class="builder-icon-btn" data-action="edit-track" data-track-id="${escapeHtml(t.trackId)}" aria-label="Edit track" title="Edit track">
            <span class="material-symbols-outlined" aria-hidden="true">edit</span>
          </button>
          <button type="button" class="builder-icon-btn" data-action="remove-track" data-track-id="${escapeHtml(t.trackId)}" aria-label="Remove track" title="Remove track">
            <span class="material-symbols-outlined" aria-hidden="true">delete</span>
          </button>
        </div>
      </div>
    </li>`).join('');
}

function enterTrackEditMode(track) {
  state.editingTrackId = track.trackId;
  if (trackTitleInput) trackTitleInput.value = track.title || '';
  if (trackArtistInput) trackArtistInput.value = track.artist || '';
  if (trackYoutubeInput) trackYoutubeInput.value = track.youtubeVideoId || '';
  updateYoutubeLinkPreview(trackYoutubeInput?.value || '', trackYoutubeThumb, trackYoutubeHint, trackYoutubeError);
  if (trackAddBtn) trackAddBtn.textContent = 'Save Changes';
  trackCancelBtn?.classList.remove('hidden');
}

function exitTrackEditMode() {
  state.editingTrackId = null;
  if (trackTitleInput) trackTitleInput.value = '';
  if (trackArtistInput) trackArtistInput.value = '';
  if (trackYoutubeInput) trackYoutubeInput.value = '';
  updateYoutubeLinkPreview('', trackYoutubeThumb, trackYoutubeHint, trackYoutubeError);
  if (trackAddBtn) trackAddBtn.textContent = 'Add Track to Player';
  trackCancelBtn?.classList.add('hidden');
}

function openMediaModal(objectId, objectType) {
  state.mediaModalObjectId = objectId;
  state.mediaModalObjectType = objectType;
  state.mediaCurrentItem = null;
  state.mediaFilter = '';
  if (mediaSearchInput) mediaSearchInput.value = '';
  mediaModal?.classList.remove('hidden');
  if (mediaModalTitle) mediaModalTitle.textContent = objectType === 'tv' ? 'TV Playlist' : 'Music Playlist';
  if (mediaModal) activateModal(mediaModal, closeMediaModal);
}

function closeMediaModal() {
  mediaModal?.classList.add('hidden');
  state.mediaModalObjectId = null;
  state.mediaModalObjectType = null;
  state.mediaCurrentItem = null;
  state.mediaSyncSession = null;
  if (mediaVideoFrame) mediaVideoFrame.innerHTML = '';
  if (mediaModal) deactivateModal(mediaModal);
}

function currentMediaItems() {
  const objectId = state.mediaModalObjectId;
  return state.mediaModalObjectType === 'tv'
    ? (state.builderVideos[objectId] || [])
    : (state.builderTracks[objectId] || []);
}

/** A direct watch/play interaction returns one item, not the playlist, so
 * fetch the rest to fill the sidebar beside it. */
function ensurePlaylistLoaded(objectId, objectType) {
  if (currentMediaItems().length > 0) return;
  state.suppressMediaModalForBrowse = true;
  state.socket?.emit('room:object:interact', {
    objectId,
    interactionType: objectType === 'tv' ? 'open_playlist' : 'view_playlist',
  });
}

function currentMediaItemId(item) {
  if (!item) return null;
  return state.mediaModalObjectType === 'tv' ? item.videoId : item.trackId;
}

function renderMediaSidebar() {
  const objectType = state.mediaModalObjectType;
  const entries = buildPlaylistEntries(objectType, currentMediaItems(), {
    activeId: currentMediaItemId(state.mediaCurrentItem),
  });
  const visible = filterEntries(entries, state.mediaFilter);
  if (mediaItemCount) {
    mediaItemCount.textContent = summarizeLibrary(
      objectType === 'tv' ? 'video' : 'track', entries.length, visible.length,
    );
  }
  renderLibraryEntries(mediaPlaylistList, visible, 'data-item-id');
}

/** Renders the playlist sidebar and, on first open, starts the first item so
 * the player pane is never an empty box next to a full playlist. */
function renderMediaPlaylist(objectType, items) {
  state.mediaModalObjectType = objectType;
  if (objectType === 'tv') state.builderVideos[state.mediaModalObjectId] = items;
  else state.builderTracks[state.mediaModalObjectId] = items;
  if (!state.mediaCurrentItem) {
    const initialId = pickInitialEntryId(buildPlaylistEntries(objectType, items), null);
    const item = items.find((i) => (objectType === 'tv' ? i.videoId : i.trackId) === initialId);
    if (item) {
      openMediaPlayerView(state.mediaModalObjectId, objectType, item, state.mediaSyncSessions.get(state.mediaModalObjectId) ?? null);
      return;
    }
  }
  renderMediaSidebar();
}

function openMediaPlayerView(objectId, objectType, item, syncSession) {
  state.mediaModalObjectId = objectId;
  state.mediaModalObjectType = objectType;
  state.mediaCurrentItem = item;
  mediaModal?.classList.remove('hidden');
  if (mediaModalTitle) mediaModalTitle.textContent = objectType === 'tv' ? 'TV' : 'Music Player';

  if (!item) {
    if (mediaItemTitle) mediaItemTitle.textContent = objectType === 'tv' ? 'No videos yet' : 'No tracks yet';
    if (mediaItemMeta) mediaItemMeta.textContent = '';
    if (mediaVideoFrame) mediaVideoFrame.innerHTML = '';
    updateMediaSyncUi(null);
    renderMediaSidebar();
    return;
  }

  if (mediaItemTitle) mediaItemTitle.textContent = item.title;
  if (mediaItemMeta) {
    mediaItemMeta.textContent = objectType === 'tv'
      ? (item.description ? truncateSummary(item.description) : '')
      : [item.artist, formatDuration(item.durationSeconds)].filter(Boolean).join(' \u00b7 ');
  }
  if (mediaVideoFrame) {
    mediaVideoFrame.innerHTML = `<iframe src="https://www.youtube.com/embed/${encodeURIComponent(item.youtubeVideoId)}" title="${escapeHtml(item.title)}" allow="autoplay; encrypted-media" allowfullscreen></iframe>`;
  }
  updateMediaSyncUi(syncSession);
  renderMediaSidebar();
}

function updateMediaSyncUi(session) {
  const currentItemId = state.mediaCurrentItem
    ? (state.mediaModalObjectType === 'tv' ? state.mediaCurrentItem.videoId : state.mediaCurrentItem.trackId)
    : null;
  const applicableSession = sessionAppliesToItem(session, currentItemId) ? session : null;
  state.mediaSyncSession = applicableSession;
  if (!mediaSyncStatus || !mediaSyncToggleBtn) return;

  if (!applicableSession) {
    mediaSyncStatus.textContent = '';
    mediaSyncToggleBtn.textContent = 'Watch Together';
    mediaSyncToggleBtn.classList.remove('active');
    mediaSyncToggleBtn.dataset.mode = 'start';
    mediaSyncToggleBtn.disabled = !state.mediaCurrentItem;
    return;
  }

  const myId = state.playerId;
  const isHost = applicableSession.hostId === myId;
  const isParticipant = applicableSession.participants.includes(myId);
  const others = applicableSession.participants.filter((id) => id !== myId).length;
  const position = formatDuration(computeSyncPosition(applicableSession, Date.now()));

  mediaSyncStatus.textContent = isParticipant
    ? `${applicableSession.isPlaying ? 'Playing' : 'Paused'} together \u00b7 ${position}${others > 0 ? ` \u00b7 ${others} other${others === 1 ? '' : 's'}` : ''}`
    : `${applicableSession.participants.length} watching together \u00b7 ${position}`;

  mediaSyncToggleBtn.disabled = false;
  mediaSyncToggleBtn.classList.toggle('active', isParticipant);
  if (isParticipant) {
    mediaSyncToggleBtn.textContent = isHost ? 'End for Everyone' : 'Leave';
    mediaSyncToggleBtn.dataset.mode = isHost ? 'end' : 'leave';
  } else {
    mediaSyncToggleBtn.textContent = 'Join Watch Together';
    mediaSyncToggleBtn.dataset.mode = 'join';
  }
}

// ─── Phase H: AI story characters ──────────────────────────────────────────

function renderModerationPanel() {
  if (!moderationSection) return;
  const canMod = canModerate(state.myRoomRole);
  moderationSection.classList.toggle('hidden', !canMod);
  if (!canMod) return;

  const canAssign = canAssignRoles(state.myRoomRole);
  if (externalLinksField) externalLinksField.classList.toggle('hidden', !canAssign);

  if (!moderationPlayerListEl) return;
  const rows = [];
  for (const [id, player] of state.players) {
    if (id === state.playerId) continue;
    const role = id === state.roomHostId ? 'owner' : (state.playerRoles.get(id) || 'participant');
    const muted = state.mutedPlayers.has(id);
    const username = escapeHtml(player.avatar?.username || id);
    const roleControls = canAssign && role !== 'owner'
      ? `<select class="mod-role-select" data-player-id="${id}">
          ${ASSIGNABLE_ROLES.map((r) => `<option value="${r}" ${r === role ? 'selected' : ''}>${formatRoleLabel(r)}</option>`).join('')}
        </select>`
      : `<span class="builder-object-chip">${formatRoleLabel(role)}</span>`;
    const actionButtons = role === 'owner' ? '' : `
        <button type="button" class="builder-primary-btn mod-mute-btn" data-player-id="${id}">${muted ? 'Unmute' : 'Mute'}</button>
        <button type="button" class="builder-primary-btn mod-kick-btn" data-player-id="${id}">Kick</button>
        <button type="button" class="builder-primary-btn mod-ban-btn" data-player-id="${id}">Ban</button>`;
    rows.push(`
      <li class="builder-object-row">
        <div class="builder-object-row-meta"><strong>${username}</strong>${roleControls}</div>
        <div class="builder-object-row-meta">${actionButtons}</div>
      </li>`);
  }
  moderationPlayerListEl.innerHTML = rows.join('') || '<li>No other players in this room.</li>';
}

function renderCharacterNpcSelect() {
  if (!characterNpcSelect) return;
  const currentKey = tileKey(state.currentTile);
  const npcs = state.builderState.objects.filter(
    (obj) => tileKey(obj.tile) === currentKey && obj.objectType === 'ai_character',
  );
  const previousValue = characterNpcSelect.value;
  characterNpcSelect.innerHTML = npcs.length
    ? npcs.map((s) => `<option value="${escapeHtml(s.objectId)}">${escapeHtml(s.objectId)}</option>`).join('')
    : '<option value="">No AI characters on this tile</option>';
  if (npcs.some((s) => s.objectId === previousValue)) {
    characterNpcSelect.value = previousValue;
  }
  renderCharacterConfigFields();
  renderBuilderStoryNodeList();
}

function renderCharacterConfigFields() {
  const objectId = characterNpcSelect?.value;
  const character = objectId ? state.builderCharacters[objectId] : null;
  if (characterNameInput) characterNameInput.value = character?.name || '';
  state.editingCharacterRole = character?.role || DEFAULT_CHARACTER_ROLE;
  renderCharacterRoleCards();
  if (characterStartNodeInput) characterStartNodeInput.value = character?.startNodeId || '';
  if (characterPortraitInput) characterPortraitInput.value = character?.portraitUrl || '';
  state.editingCharacterAppearance = character?.appearance || defaultCharacterAppearance();
  renderCharacterAppearancePickers();
  updateCharacterAppearancePreview();
  if (characterKnowledgeBaseTitleInput) characterKnowledgeBaseTitleInput.value = character?.knowledgeBase?.title || '';
  exitKnowledgeDocumentEditMode();
  renderKnowledgeDocumentList(character);
  updateKnowledgeDocumentFormFields();
  if (characterApiUrlInput) characterApiUrlInput.value = character?.apiBaseUrl || '';
  updateGenerativeStatus(character);
  renderWaypointList();
}

// Surface whether this character will actually answer free-form questions.
// The API key is never echoed back by the server (it is write-only), so
// without this the panel gives no clue that generative mode is configured.
function updateGenerativeStatus(character) {
  if (!characterGenerativeStatus) return;
  const enabled = !!character?.generativeEnabled;
  characterGenerativeStatus.textContent = enabled
    ? 'Generative mode is ON — this character answers free-form questions using its knowledge documents.'
    : 'Generative mode is OFF — this character only follows its scripted conversation triggers.';
  characterGenerativeStatus.classList.toggle('is-on', enabled);
}

function updateKnowledgeDocumentFormFields() {
  const isLink = (knowledgeDocumentTypeSelect?.value ?? 'text') === 'link';
  knowledgeDocumentContentField?.classList.toggle('hidden', isLink);
  knowledgeDocumentUrlField?.classList.toggle('hidden', !isLink);
}

function enterKnowledgeDocumentEditMode(doc) {
  state.editingKnowledgeDocId = doc.docId;
  if (knowledgeDocumentTitleInput) knowledgeDocumentTitleInput.value = doc.title || '';
  if (knowledgeDocumentTypeSelect) knowledgeDocumentTypeSelect.value = doc.docType || 'text';
  if (knowledgeDocumentContentInput) knowledgeDocumentContentInput.value = doc.content || '';
  if (knowledgeDocumentUrlInput) knowledgeDocumentUrlInput.value = doc.url || '';
  updateKnowledgeDocumentFormFields();
  knowledgeDocumentError?.classList.add('hidden');
  if (knowledgeDocumentFormHeading) knowledgeDocumentFormHeading.textContent = 'Edit Document';
  if (knowledgeDocumentAddBtn) {
    knowledgeDocumentAddBtn.textContent = 'Update Document';
    knowledgeDocumentAddBtn.disabled = false;
  }
  knowledgeDocumentCancelBtn?.classList.remove('hidden');
}

function exitKnowledgeDocumentEditMode() {
  state.editingKnowledgeDocId = null;
  if (knowledgeDocumentTitleInput) knowledgeDocumentTitleInput.value = '';
  if (knowledgeDocumentContentInput) knowledgeDocumentContentInput.value = '';
  if (knowledgeDocumentUrlInput) knowledgeDocumentUrlInput.value = '';
  if (knowledgeDocumentTypeSelect) knowledgeDocumentTypeSelect.value = 'text';
  updateKnowledgeDocumentFormFields();
  knowledgeDocumentError?.classList.add('hidden');
  if (knowledgeDocumentFormHeading) knowledgeDocumentFormHeading.textContent = 'Add Document';
  if (knowledgeDocumentAddBtn) knowledgeDocumentAddBtn.textContent = 'Add Document';
  knowledgeDocumentCancelBtn?.classList.add('hidden');
}

function renderKnowledgeDocumentList(character) {
  if (!knowledgeDocumentList) return;
  const documents = character?.knowledgeBase?.documents || [];
  knowledgeDocumentList.innerHTML = documents.length
    ? documents.map((doc, index) => `
        <li class="kb-doc">
          <div class="kb-doc__meta">
            <span class="kb-doc__tag kb-doc__tag--${escapeHtml(doc.docType)}">${escapeHtml(doc.docType)}</span>
            <strong>${escapeHtml(doc.title)}</strong>
          </div>
          <div class="kb-doc__preview">${escapeHtml(summarizeKnowledgeDocument(doc))}</div>
          <div class="kb-doc__actions">
            <button type="button" class="kb-doc__action" data-move-doc-id="${escapeHtml(doc.docId)}" data-move-direction="up" ${index === 0 ? 'disabled' : ''}>Up</button>
            <button type="button" class="kb-doc__action" data-move-doc-id="${escapeHtml(doc.docId)}" data-move-direction="down" ${index === documents.length - 1 ? 'disabled' : ''}>Down</button>
            <button type="button" class="kb-doc__action" data-edit-doc-id="${escapeHtml(doc.docId)}">Edit</button>
            <button type="button" class="kb-doc__action kb-doc__action--danger" data-doc-id="${escapeHtml(doc.docId)}">Remove</button>
          </div>
        </li>`).join('')
    : '<li class="kb-empty-hint">No documents yet.</li>';
  if (knowledgeDocumentCount) {
    const full = isKnowledgeBaseFull(documents.length);
    knowledgeDocumentCount.textContent = `${documents.length} / ${MAX_KNOWLEDGE_DOCUMENTS} documents`;
    knowledgeDocumentCount.classList.toggle('kb-count--full', full);
  }
  if (knowledgeDocumentAddBtn && !state.editingKnowledgeDocId) {
    knowledgeDocumentAddBtn.disabled = isKnowledgeBaseFull(documents.length);
  }
}




function renderBuilderStoryNodeList() {
  if (!storyNodeListEl) return;
  const objectId = characterNpcSelect?.value;
  const nodes = objectId ? (state.builderStoryNodes[objectId] || []) : [];
  if (nodes.length === 0) {
    storyNodeListEl.innerHTML = '<li class="builder-empty-hint">No story nodes yet.</li>';
    return;
  }
  storyNodeListEl.innerHTML = nodes.map((n) => `
    <li class="builder-object-row">
      <div class="builder-object-row-header">
        <span>${escapeHtml(n.nodeId)}</span>
      </div>
      <div class="builder-object-row-meta">${escapeHtml(n.characterLine)}</div>
    </li>`).join('');
}

function openDialogueModal(objectId, character, node, mode) {
  state.dialogueModalObjectId = objectId;
  state.dialogueLog = [];
  state.dialogueCharacterName = character?.name || '';
  dialogueModal?.classList.remove('hidden');
  if (dialogueModalTitle) dialogueModalTitle.textContent = character?.name || 'Character';
  if (dialogueAnswer) dialogueAnswer.textContent = '';
  if (dialogueAskInput) dialogueAskInput.value = '';
  renderDialogueTranscript();
  renderDialogueNode(node, mode);
  updateDialogueTourButtons();
  if (dialogueModal) activateModal(dialogueModal, closeDialogueModal);
}

function recordDialogueTurn(turn) {
  state.dialogueLog = appendDialogueTurn(state.dialogueLog, turn);
  renderDialogueTranscript();
}

function renderDialogueTranscript() {
  if (!dialogueTranscript) return;
  dialogueTranscript.innerHTML = state.dialogueLog.map((turn) => `
    <div class="dialogue-turn ${turn.speaker}">
      <div class="dialogue-turn-speaker">${escapeHtml(formatSpeakerLabel(turn.speaker, state.dialogueCharacterName))}</div>
      <div class="dialogue-turn-text">${escapeHtml(turn.text)}</div>
    </div>`).join('');
  dialogueTranscript.scrollTop = dialogueTranscript.scrollHeight;
}

// ── AI character guided tours ────────────────────────────────────────────

function findBuilderObject(objectId) {
  return state.builderState.objects.find((obj) => obj.objectId === objectId) || null;
}

function updateDialogueTourButtons() {
  const object = findBuilderObject(state.dialogueModalObjectId);
  const { follow, stop } = tourButtonState(object, state.myId);
  dialogueFollowBtn?.classList.toggle('hidden', !follow);
  dialogueUnfollowBtn?.classList.toggle('hidden', !stop);
  if (dialogueTourStatus) dialogueTourStatus.textContent = stop ? formatTourStatus(object?.tour) : '';
}

function applyTourToObject(objectId, tour) {
  const object = findBuilderObject(objectId);
  if (object) object.tour = tour || null;
}

function setWaypointPickMode(enabled) {
  state.waypointPickMode = !!enabled;
  roomCanvas?.classList.toggle('waypoint-picking', state.waypointPickMode);
  waypointPickHint?.classList.toggle('hidden', !state.waypointPickMode);
  if (waypointPickBtn) waypointPickBtn.textContent = state.waypointPickMode ? 'Cancel Picking' : 'Pick Spot on Map';
}

function addCharacterWaypoint(x, y) {
  const objectId = characterNpcSelect?.value;
  if (!objectId) return;
  let label;
  try {
    label = normalizeWaypointLabel(waypointLabelInput?.value);
  } catch (err) {
    addSystemMessage(err.message);
    return;
  }
  state.socket?.emit('room:character:waypoint:add', { objectId, x, y, label }, (waypoints) => {
    if (!waypoints) return;
    if (waypointLabelInput) waypointLabelInput.value = '';
    renderWaypointList(waypoints);
  });
}

function renderWaypointList(waypoints) {
  if (!waypointListEl) return;
  const objectId = characterNpcSelect?.value;
  const list = waypoints || findBuilderObject(objectId)?.waypoints || [];

  waypointClearBtn?.classList.toggle('hidden', list.length === 0);

  if (list.length === 0) {
    waypointListEl.innerHTML = '<li class="builder-empty-hint">No tour stops yet.</li>';
    return;
  }

  waypointListEl.innerHTML = list.map((wp) => `
    <li class="builder-object-row">
      <div class="waypoint-row-body">
        <span class="waypoint-label">${escapeHtml(wp.label || 'Unnamed stop')}</span>
        <span class="waypoint-coords">${Math.round(wp.x)}, ${Math.round(wp.y)}</span>
        <span class="waypoint-actions">
          <button type="button" data-waypoint-action="up" data-waypoint-id="${escapeHtml(wp.waypointId)}" aria-label="Move stop earlier" title="Move earlier">
            <span class="material-symbols-outlined" aria-hidden="true">arrow_upward</span>
          </button>
          <button type="button" data-waypoint-action="down" data-waypoint-id="${escapeHtml(wp.waypointId)}" aria-label="Move stop later" title="Move later">
            <span class="material-symbols-outlined" aria-hidden="true">arrow_downward</span>
          </button>
          <button type="button" data-waypoint-action="remove" data-waypoint-id="${escapeHtml(wp.waypointId)}" aria-label="Remove stop" title="Remove">
            <span class="material-symbols-outlined" aria-hidden="true">delete</span>
          </button>
        </span>
      </div>
    </li>`).join('');
}

function closeDialogueModal() {
  dialogueModal?.classList.add('hidden');
  state.dialogueModalObjectId = null;
  state.dialogueCurrentNode = null;
  state.dialogueLog = [];
  if (dialogueModal) deactivateModal(dialogueModal);
}

function renderDialogueNode(node, mode) {
  // The line that was on screen becomes transcript before it is replaced, so
  // a branching conversation reads as a conversation.
  const previousLine = state.dialogueCurrentNode?.characterLine;
  if (previousLine && previousLine !== node?.characterLine) {
    recordDialogueTurn(characterTurn(previousLine));
  }
  state.dialogueCurrentNode = node || null;
  if (dialogueModeIndicator) {
    dialogueModeIndicator.textContent = formatModeLabel(mode);
    dialogueModeIndicator.classList.toggle('generative', mode === 'generative');
  }
  if (dialogueCharacterLine) {
    dialogueCharacterLine.textContent = node?.characterLine || 'Ask me a question and I\'ll do my best to help!';
  }
  if (!dialogueChoiceList) return;
  const choices = node?.choices || [];
  dialogueChoiceList.innerHTML = choices.length
    ? choices.map((choice, index) => `
        <li>
          <button type="button" class="builder-primary-btn" data-choice-index="${index}">${escapeHtml(choice.text)}</button>
        </li>`).join('')
    : '';
}

function handleObjectInteractionResult(result) {
  if (!result) return;
  if (result.interactionType === 'browse_books') {
    state.builderBooks[result.objectId] = result.payload.books;
    if (bookShelfSelect?.value === result.objectId) renderBuilderBookList();
    if (state.suppressReaderModalForBrowse) {
      state.suppressReaderModalForBrowse = false;
      return;
    }
    openReaderModal(result.objectId);
    renderReaderBookList(result.objectId, result.payload.books);
    return;
  }
  if (result.interactionType === 'resume_reading') {
    openReaderWithResume(result.objectId, result.payload);
    return;
  }
  if (result.interactionType === 'open_playlist') {
    state.builderVideos[result.objectId] = result.payload.videos;
    if (videoTvSelect?.value === result.objectId) renderBuilderVideoList();
    if (state.suppressMediaModalForBrowse) {
      state.suppressMediaModalForBrowse = false;
      if (state.mediaModalObjectId === result.objectId) renderMediaSidebar();
      return;
    }
    openMediaModal(result.objectId, 'tv');
    renderMediaPlaylist('tv', result.payload.videos);
    return;
  }
  if (result.interactionType === 'watch_video') {
    if (result.payload.syncSession) state.mediaSyncSessions.set(result.objectId, result.payload.syncSession);
    else state.mediaSyncSessions.delete(result.objectId);
    openMediaPlayerView(result.objectId, 'tv', result.payload.video, result.payload.syncSession);
    ensurePlaylistLoaded(result.objectId, 'tv');
    return;
  }
  if (result.interactionType === 'view_playlist') {
    state.builderTracks[result.objectId] = result.payload.tracks;
    if (trackPlayerSelect?.value === result.objectId) renderBuilderTrackList();
    if (state.suppressMediaModalForBrowse) {
      state.suppressMediaModalForBrowse = false;
      if (state.mediaModalObjectId === result.objectId) renderMediaSidebar();
      return;
    }
    openMediaModal(result.objectId, 'music_player');
    renderMediaPlaylist('music_player', result.payload.tracks);
    return;
  }
  if (result.interactionType === 'play_track') {
    if (result.payload.syncSession) state.mediaSyncSessions.set(result.objectId, result.payload.syncSession);
    else state.mediaSyncSessions.delete(result.objectId);
    openMediaPlayerView(result.objectId, 'music_player', result.payload.track, result.payload.syncSession);
    ensurePlaylistLoaded(result.objectId, 'music_player');
    return;
  }
  if (result.interactionType === 'talk' || result.interactionType === 'start_mission') {
    openDialogueModal(result.objectId, result.payload.character, result.payload.node, result.payload.mode);
    return;
  }
  if (result.interactionType === 'ask_hint') {
    openDialogueModal(result.objectId, result.payload.character, null, resolveCharacterMode(result.payload.character));
    return;
  }
  if (result.interactionType === 'attempt_open') {
    addSystemMessage(doorAttemptMessage(result.payload));
    if (result.payload?.opened) refreshEscapeStatus();
    return;
  }
  if (result.interactionType === 'pick_up') {
    addSystemMessage(result.payload?.granted ? 'Picked up an item!' : 'Could not pick that up.');
    if (result.payload?.granted) refreshInventory();
    return;
  }
  if (result.interactionType === 'solve_puzzle') {
    openPuzzleModal(result.payload.puzzle);
    return;
  }
  addSystemMessage(`${result.label || 'Interaction'} triggered.`);
}

function renderBuilderZoneList() {
  if (!zoneListEl) return;
  const currentKey = tileKey(state.currentTile);
  const zones = state.builderState.zones.filter((zone) => tileKey(zone.tile) === currentKey);

  if (zones.length === 0) {
    zoneListEl.innerHTML = '<li class="builder-empty-hint">No zones on this tile yet.</li>';
  } else {
    zoneListEl.innerHTML = zones.map((zone) => `
      <li class="builder-object-row" data-zone-id="${escapeHtml(zone.zoneId)}">
        <div class="builder-object-row-header">
          <span>${escapeHtml(zone.zoneType)} (${zone.minX}, ${zone.minY} → ${zone.maxX}, ${zone.maxY})</span>
          <button type="button" class="builder-icon-btn" data-action="delete" data-zone-id="${escapeHtml(zone.zoneId)}" aria-label="Delete zone" title="Delete zone">
            <span class="material-symbols-outlined" aria-hidden="true">delete</span>
          </button>
        </div>
      </li>`).join('');
  }

  if (triggerZoneSelect) {
    const previous = triggerZoneSelect.value;
    triggerZoneSelect.innerHTML = zones.map((zone) =>
      `<option value="${escapeHtml(zone.zoneId)}">${escapeHtml(zone.zoneId)} (${escapeHtml(zone.zoneType)})</option>`
    ).join('');
    if (zones.some((zone) => zone.zoneId === previous)) {
      triggerZoneSelect.value = previous;
    }
  }
}

function renderBuilderTriggerList() {
  if (!triggerListEl) return;
  const currentKey = tileKey(state.currentTile);
  const triggers = state.builderState.triggers.filter((trigger) => tileKey(trigger.tile) === currentKey);

  if (triggers.length === 0) {
    triggerListEl.innerHTML = '<li class="builder-empty-hint">No triggers on this tile yet.</li>';
    return;
  }

  triggerListEl.innerHTML = triggers.map((trigger) => `
    <li class="builder-object-row" data-trigger-id="${escapeHtml(trigger.triggerId)}">
      <div class="builder-object-row-header">
        <span>${escapeHtml(trigger.eventType)} · zone ${escapeHtml(trigger.zoneId)}${trigger.repeatable ? ' (repeatable)' : ''}</span>
        <button type="button" class="builder-icon-btn" data-action="delete" data-trigger-id="${escapeHtml(trigger.triggerId)}" aria-label="Delete trigger" title="Delete trigger">
          <span class="material-symbols-outlined" aria-hidden="true">delete</span>
        </button>
      </div>
    </li>`).join('');
}

function renderBuilderVersionList() {
  if (!versionListEl) return;
  if (state.builderVersions.length === 0) {
    versionListEl.innerHTML = '<li class="builder-empty-hint">No saved drafts yet.</li>';
    return;
  }

  versionListEl.innerHTML = state.builderVersions.map((version) => `
    <li class="builder-version-row ${version.isActive ? 'is-active' : ''}">
      <span>v${version.versionNumber}${version.isActive ? ' · published' : ''}</span>
      <button type="button" data-action="rollback" data-version="${version.versionNumber}">Rollback</button>
    </li>`).join('');
}

function renderMiniMap() {
  // The room canvas's doorway/rail graphics (design doc §10) are driven by
  // the very same tile-neighbour data the mini-map draws from, so both are
  // refreshed together here. This deliberately runs BEFORE the mini-map's
  // own early return: the canvas doorways are a separate feature, and a
  // missing/renamed `#mini-map` element must never silently freeze them.
  setTileNeighbors(neighborTileFlags(state.roomTiles, state.currentTile));
  if (!miniMapEl) return;
  const cells = buildMiniMapCells(state.roomTiles, state.currentTile);
  miniMapEl.innerHTML = '';
  cells.forEach((cell) => {
    const node = document.createElement('span');
    node.className = 'mini-map-cell';
    if (cell.active) node.classList.add('active');
    if (cell.current) node.classList.add('current');
    node.title = `(${cell.x}, ${cell.y})`;
    miniMapEl.appendChild(node);
  });
}

function renderRoomList() {
  if (!roomListEl) return;
  if (!state.roomList.length) {
    roomListEl.innerHTML = '<div class="room-card"><p>No rooms yet. Create the first one.</p></div>';
    return;
  }

  roomListEl.innerHTML = '';
  state.roomList.forEach((room) => {
    const card = document.createElement('div');
    card.className = 'room-card';
    const isCurrent = room.id === state.currentRoomId;
    const joinable = canJoinRoom(room);
    const joinDisabled = isCurrent || !joinable;
    const joinLabel = isCurrent ? 'Current Room' : (joinable ? 'Join Room' : 'Room Full');
    const inviteHint = room.access === 'invite' ? 'Invite code required' : '';
    const tags = Array.isArray(room.tags)
      ? room.tags.filter(Boolean).slice(0, 3)
      : String(room.tags || '').split(',').map((t) => t.trim()).filter(Boolean).slice(0, 3);
    card.innerHTML = `
      <div class="room-card-head">
        <h4>${escapeHtml(room.name)}</h4>
        ${room.access === 'invite' ? '<span class="room-card-badge" title="Invite-only room"><span class="material-symbols-outlined" aria-hidden="true">lock</span>Invite</span>' : ''}
      </div>
      <p>${escapeHtml(buildRoomMetaLine(room))}</p>
      ${tags.length ? `<div class="room-card-tags">${tags.map((t) => `<span class="room-card-tag">${escapeHtml(t)}</span>`).join('')}</div>` : ''}
      ${inviteHint ? `<p class="room-card-hint">${escapeHtml(inviteHint)}</p>` : ''}
      <div class="room-card-actions">
        <button class="room-join-btn" data-room-id="${escapeHtml(room.id)}" ${joinDisabled ? 'disabled' : ''}>${joinLabel}</button>
      </div>
    `;

    if (isCurrent) card.classList.add('current');

    const joinBtn = card.querySelector('.room-join-btn');
    if (!joinDisabled) {
      joinBtn.addEventListener('click', () => {
        const inviteCode = room.access === 'invite' ? (roomInviteCode?.value.trim() || undefined) : undefined;
        state.socket?.emit('room:join', { roomId: room.id, inviteCode, hostToken: getHostToken(room.id) });
      });
    }

    roomListEl.appendChild(card);
  });
}

function getRoomFiltersFromUi() {
  return normalizeRoomFilters({
    topic: roomFilterTopic?.value,
    access: roomFilterAccess?.value,
    sort: roomFilterSort?.value,
  });
}

function requestRoomList() {
  if (!state.socket) return;
  state.roomFilters = getRoomFiltersFromUi();
  state.socket.emit('room:list', state.roomFilters);
}

/** HTML-escapes `text` for interpolation into an innerHTML template.
 *
 * SECURITY: this must escape quotes, not just `&<>`. The old implementation
 * was `div.textContent = text; return div.innerHTML`, which leaves `"` and
 * `'` intact -- safe in element-text position but NOT in attribute position,
 * and several call sites interpolate into attributes (e.g. the YouTube
 * `<iframe ... title="${escapeHtml(item.title)}">`). A room-host-supplied
 * title of `" srcdoc="&lt;img src=x onerror=...&gt;` could break out of the
 * `title` attribute and inject an `srcdoc` attribute; because srcdoc's value
 * is HTML-entity-decoded before being parsed as a document, even the
 * `&lt;`-escaped payload would execute -- stored XSS. Escaping quotes here
 * closes that for every call site at once. */
function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const THEME_STORAGE_KEY = 'hobboverse-theme';

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);

  const meta = document.querySelector('meta[name="theme-color"]');
  meta?.setAttribute('content', theme === 'light' ? '#fffbff' : '#16111c');

  if (!themeToggleBtn) return;
  const icon = themeToggleBtn.querySelector('.material-symbols-outlined');
  if (icon) icon.textContent = theme === 'light' ? 'dark_mode' : 'light_mode';
  themeToggleBtn.setAttribute('aria-pressed', String(theme === 'light'));
  themeToggleBtn.setAttribute('aria-label', theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode');
}

function initTheme() {
  let stored = null;
  try {
    stored = localStorage.getItem(THEME_STORAGE_KEY);
  } catch {
    stored = null;
  }

  const prefersLight = window.matchMedia?.('(prefers-color-scheme: light)').matches;
  const theme = stored === 'light' || stored === 'dark' ? stored : (prefersLight ? 'light' : 'dark');
  applyTheme(theme);

  themeToggleBtn?.addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // ignore storage failures (e.g. private browsing)
    }
    applyTheme(next);
  });
}

initTheme();
initCreator();
initAuthSession();

// Restores a session from a stored refresh token (design doc §19's
// "no in-app account UI yet" gap): shows the signed-in player's name on
// the global-controls cluster instead of the generic "Sign in" link, and
// makes the access token available to connectSocket() for §16's optional
// Socket.IO auth. Also enforces AUTH_ALLOW_GUEST_ACCESS=false by sending an
// anonymous visitor to the login page instead of leaving them on the
// creator screen. Runs after initCreator() kicks off the render, and does
// not block it -- when guest access is allowed (the default), an
// anonymous visitor sees the normal creator screen immediately regardless
// of how long this takes; only a guest-disabled deployment redirects, and
// only once this resolves (a real access boundary still lives server-side
// -- see AUTH_REQUIRE_SOCKET_AUTH -- this is just the UI following suit).
async function initAuthSession() {
  const refreshTokenStore = createRefreshTokenStore();
  const [session, providers] = await Promise.all([
    bootstrapSession(fetch, refreshTokenStore),
    fetchProviders(fetch).catch(() => ({ allow_guest_access: true })),
  ]);

  if (session) {
    state.auth = session;
    if (!loginLink) return;
    const icon = loginLink.querySelector('.material-symbols-outlined');
    if (icon) icon.textContent = 'logout';
    loginLink.removeAttribute('href');
    loginLink.setAttribute('role', 'button');
    loginLink.title = `Sign out (${session.user.display_name})`;
    loginLink.setAttribute('aria-label', `Sign out of ${session.user.display_name}'s account`);
    loginLink.addEventListener('click', async (event) => {
      event.preventDefault();
      try {
        await logoutUser(fetch, state.auth?.accessToken);
      } catch {
        // Best-effort: the local session is cleared either way below, so a
        // player is never stuck "logged in" in the UI just because the
        // logout request itself failed (e.g. the access token had already
        // expired by the time they clicked).
      }
      refreshTokenStore.clear();
      window.location.reload();
    });
    return;
  }

  if (providers.allow_guest_access === false) {
    const redirectTarget = encodeURIComponent(window.location.pathname + window.location.search);
    window.location.href = `/login.html?redirect=${redirectTarget}`;
  }
}
