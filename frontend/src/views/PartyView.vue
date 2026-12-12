<script setup lang="ts">
import { t } from '@/i18n'
import { computed, ref, watch, onMounted, onUnmounted, nextTick, defineAsyncComponent } from 'vue'
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router'
import { useSocketStore } from '@/stores/socket'
import { usePartyStore, getClientId } from '@/stores/party'
import VideoPlayer from '@/components/VideoPlayer.vue'
import VideoControls from '@/components/VideoControls.vue'
import LanguageSelector from '@/components/LanguageSelector.vue'

// Async-loaded so they don't ship in the initial PartyView bundle.
// LibraryBrowser pulls in the full library tree + thumbnail helpers,
// EmojiPicker has its emoji table inline, and the modals are only
// opened on demand. hls.js is also large but lives inside VideoPlayer,
// which we deliberately keep sync so the video can start as soon as
// the route is mounted.
const LibraryBrowser = defineAsyncComponent(
  () => import('@/components/LibraryBrowser.vue'),
)
const JoinVoteModal = defineAsyncComponent(
  () => import('@/components/JoinVoteModal.vue'),
)
const JoinWaitingRoom = defineAsyncComponent(
  () => import('@/components/JoinWaitingRoom.vue'),
)
const EmbyLoginModal = defineAsyncComponent(
  () => import('@/components/EmbyLoginModal.vue'),
)
const AvatarSetupModal = defineAsyncComponent(
  () => import('@/components/AvatarSetupModal.vue'),
)
const VersionPickerModal = defineAsyncComponent(
  () => import('@/components/VersionPickerModal.vue'),
)
const AutoAdvanceModal = defineAsyncComponent(
  () => import('@/components/AutoAdvanceModal.vue'),
)
const ResumePromptModal = defineAsyncComponent(
  () => import('@/components/ResumePromptModal.vue'),
)
const AdminPanel = defineAsyncComponent(
  () => import('@/components/AdminPanel.vue'),
)
import LeavePartyConfirmModal from '@/components/LeavePartyConfirmModal.vue'
import { api } from '@/api/client'
import type { ServerToClientPayloads } from '@/types/socket.generated'
import { avatarUrl as fallbackAvatarUrl } from '@/utils/avatar'
import { copyToClipboard } from '@/utils/clipboard'
import { useAuthStore } from '@/stores/auth'
import { useAvatarStore } from '@/stores/avatar'
import { usePartyChat } from '@/composables/usePartyChat'
import { usePartyAdmin } from '@/composables/usePartyAdmin'
import { usePartyReconnect } from '@/composables/usePartyReconnect'
import { usePartyVoting } from '@/composables/usePartyVoting'
import { usePartyStream } from '@/composables/usePartyStream'
import { usePartyPlayback } from '@/composables/usePartyPlayback'
import { usePartyLifecycle } from '@/composables/usePartyLifecycle'
import { useChatPanelResize } from '@/composables/useChatPanelResize'
import { useChatAppearance } from '@/composables/useChatAppearance'
// Brand mark asset. Vite resolves this to a hashed URL at build time
// (and inlines small assets), so the WebP ships with cache-busting and
// no runtime path drift. Sits on top of the cyan->magenta gradient
// tile in `.brand-mark` -- the tile colour identity comes from CSS,
// the silhouette comes from this file.
import brandMarkUrl from '@/assets/brand-mark.webp'

const route = useRoute()
const router = useRouter()
const socket = useSocketStore()
const party = usePartyStore()
const auth = useAuthStore()
const avatar = useAvatarStore()
const {
  messages: chatMessages,
  input: chatInput,
  messagesEl: chatMessagesEl,
  showParticipants,
  showMobileChat,
  rateLimitError: chatRateLimitError,
  rateLimitRetryAfter: chatRateLimitRetryAfter,
  unsentDrafts: chatUnsentDrafts,
  attach: attachChat,
  dispose: disposeChat,
  send: sendChat,
  restoreDraft: restoreChatDraft,
  addSystemMessage,
  scrollToBottom: scrollChatToBottom,
} = usePartyChat(socket, party)

watch(showMobileChat, (visible) => {
  if (visible) scrollChatToBottom(true)
})
const {
  showAdminModal,
  adminTriggerBtn,
  adminModalShellRef,
  handleAdminModalKeydown,
} = usePartyAdmin(party)
const { attach: attachReconnect } = usePartyReconnect(socket, party, avatar, getClientId)
const { attach: attachVoting } = usePartyVoting(socket, party)
const {
  on: onPlaybackEvent,
  schedule: schedulePlayback,
  cancel: cancelPlaybackTimer,
  startInterval: startPlaybackInterval,
} = usePartyPlayback(socket)
const { on: onLifecycleEvent } = usePartyLifecycle(socket)

const showBecomeHostModal = ref(false)
const becomeHostBusy = ref(false)
const becomeHostError = ref<string | null>(null)
const showAvatarModal = ref(false)
const showHeaderMenu = ref(false)

// A superseded tab has to re-run the whole join to take the cookie
// back, and a reload is the cleanest way to do that: it re-mounts the
// player against a session that now points here again.
function reloadForParty() {
  window.location.reload()
}

/**
 * Resolve a member's avatar image source.
 *
 * Order of precedence:
 * 1. The member has a stored avatar (uploaded or gravatar) -> /api/avatar/{uuid}
 * 2. The member is the current host of this party AND no stored avatar -> /api/avatar/host/{party_id}
 * 3. Generated monsterid keyed off display name (legacy default).
 */
function avatarSrc(name: string): string {
  const uuid = party.members[name]
  if (uuid) return api.avatarSrc(uuid)
  if (auth.hostUsername && name === auth.hostUsername && party.partyId) {
    return api.hostAvatarSrc(party.partyId)
  }
  return fallbackAvatarUrl(name)
}

/**
 * Pick the avatar URL for a chat message bubble. Prefers the
 * `avatar_uuid` snapshot the server attached at emit time so a sender
 * who has since left the party still renders with their chosen
 * avatar.
 */
function chatAvatarSrc(msg: { username: string; avatar_uuid?: string | null }): string {
  if (msg.avatar_uuid) return api.avatarSrc(msg.avatar_uuid)
  return avatarSrc(msg.username)
}

const STORAGE_KEY = 'emby-watchparty-username'
function readSavedUsername(): string {
  try { return localStorage.getItem(STORAGE_KEY)?.trim() || '' } catch { return '' }
}
// Snapshot before startup awaits. A manually submitted name must not become
// a second automatic join merely because it was just saved to storage.
const savedUsernameAtMount = readSavedUsername()
const usernameInput = ref(savedUsernameAtMount)
const joined = ref(false)
const joining = ref(false)
const joinError = ref<string | null>(null)

// Seconds left before a viewer on a dead party is sent back to the start page.
// Long enough to read why they are being moved, short enough that nobody sits
// on a screen with nothing to do on it.
const PARTY_GONE_SECONDS = 8
const partyGoneCountdown = ref(PARTY_GONE_SECONDS)
let partyGoneTimer: ReturnType<typeof setInterval> | null = null

// The header Leave button and the route guard both funnel through this one
// dialog. A route change away from the party is a leave too, but it has to
// wait for the viewer's answer before it can proceed, so it is parked in
// `pendingLeaveNavigation` until the dialog resolves.
const showLeaveConfirm = ref(false)
const skipLeaveConfirm = ref(false)
let pendingLeaveNavigation: ((allowed: boolean) => void) | null = null

function requestLeave() {
  showHeaderMenu.value = false
  showLeaveConfirm.value = true
}

function cancelLeave() {
  showLeaveConfirm.value = false
  pendingLeaveNavigation?.(false)
  pendingLeaveNavigation = null
}

async function confirmLeave() {
  showLeaveConfirm.value = false
  const navigation = pendingLeaveNavigation
  pendingLeaveNavigation = null
  skipLeaveConfirm.value = true
  try {
    // Await so the session-clear request lands before any subsequent
    // navigation to /admin or /version reads /api/v2/auth/status.
    // The store treats server errors as best-effort; catching here keeps a
    // failed cleanup from stranding a navigation the viewer already approved.
    await party.leave().catch(() => undefined)
    if (navigation) {
      // Resume the route change that opened the dialog; its target is
      // wherever the viewer was already going.
      navigation(true)
    } else {
      await router.push('/')
    }
  } finally {
    skipLeaveConfirm.value = false
  }
}

// Server-driven exits (dissolved, rejected, not found) are not the viewer's
// choice, so they skip the dialog and never leave them stuck on a dead screen.
async function redirectAway() {
  skipLeaveConfirm.value = true
  try {
    await router.push('/')
  } finally {
    skipLeaveConfirm.value = false
  }
}

// Browser back/forward or any other route change away from this party asks
// first. Cancelling keeps the viewer on the party and leaves the session
// untouched. The admin and version-info pages are temporary views that
// deliberately keep the session (their back links return to the room), so
// visiting them is not a leave.
onBeforeRouteLeave((to) => {
  if (to?.name === 'admin' || to?.name === 'version') return true
  if (skipLeaveConfirm.value || !joined.value || !party.partyId) return true
  // A superseded tab or a party the server already dropped is not really
  // holding the session anymore; clearing the shared party cookie from here
  // would just disturb the tab that does.
  if (party.supersededBy || party.partyMissing) return true
  showLeaveConfirm.value = true
  return new Promise<boolean>((resolve) => {
    // A second back/forward press while the dialog is open must not orphan
    // the first navigation's promise. Abort the older attempt.
    pendingLeaveNavigation?.(false)
    pendingLeaveNavigation = resolve
  })
})

async function leaveForIndex() {
  if (partyGoneTimer) clearInterval(partyGoneTimer)
  partyGoneTimer = null
  // The party is already gone, so this is cleanup rather than a user leave and
  // must not ask for confirmation.
  skipLeaveConfirm.value = true
  try {
    // Clears the party-bound cookie on the way out. Without it the stale
    // binding follows the viewer to the next party they join.
    await party.leave()
    await router.push('/')
  } finally {
    skipLeaveConfirm.value = false
  }
}

// Starts on the transition into "gone", not on a timer set up front, because
// the party is usually fine and this state is normally never reached.
watch(() => party.partyMissing, (missing) => {
  if (!missing) {
    if (partyGoneTimer) clearInterval(partyGoneTimer)
    partyGoneTimer = null
    partyGoneCountdown.value = PARTY_GONE_SECONDS
    return
  }
  if (partyGoneTimer) return
  partyGoneCountdown.value = PARTY_GONE_SECONDS
  partyGoneTimer = setInterval(() => {
    partyGoneCountdown.value -= 1
    if (partyGoneCountdown.value <= 0) leaveForIndex()
  }, 1000)
})
// We only need the username modal when we have nothing to auto-join with.
// Without this flag, the modal flashes on every mount before the socket
// confirms the auto-join, even when localStorage has a saved name.
const awaitingAutoJoin = ref(!!savedUsernameAtMount)
const showLibrary = ref(false)
// The library is the host's tool. Guests join to watch, so never leave the
// panel open on a viewer who lost or never had the host role (a host can
// drop while someone else has the library open).
watch(() => auth.isHost, (host) => {
  if (!host) showLibrary.value = false
})
const {
  contentArea,
  width: chatWidth,
  minWidth: minChatWidth,
  maxWidth: maxChatWidth,
  style: chatWidthStyle,
  resizing: resizingChat,
  startResize: startChatResize,
  moveResize: moveChatResize,
  endResize: endChatResize,
  resetWidth: resetChatWidth,
  resizeWithKeyboard: resizeChatWithKeyboard,
} = useChatPanelResize()
const {
  style: chatAppearanceStyle,
} = useChatAppearance()
const selectionIsSlow = ref(false)
let selectionSlowTimer: ReturnType<typeof setTimeout> | null = null
const pendingSelection = computed(() => party.pendingVideoSelection)
const isSelectionOwner = computed(
  () => pendingSelection.value?.selected_by === getClientId(),
)
const selectionPreparing = computed(() => pendingSelection.value?.status === 'preparing')
// Artwork is requested blind: nothing in the selection payload says whether
// the item has a poster or a backdrop, so an item without either rendered a
// broken image to the whole room. Both fall back to the plain shaded panel.
const posterFailed = ref(false)
const backdropFailed = ref(false)
const selectionScreen = ref<HTMLElement | null>(null)
const selectionBackdrop = computed(() => pendingSelection.value && !backdropFailed.value
  ? api.imageUrl(pendingSelection.value.item_id, 'Backdrop', {
    maxWidth: 1600, maxHeight: 900, quality: 85,
  })
  : '')
const selectionPoster = computed(() => pendingSelection.value && !posterFailed.value
  ? api.imageUrl(pendingSelection.value.item_id, 'Primary', {
    maxWidth: 480, maxHeight: 720, quality: 90,
  })
  : '')

const selectionRuntime = computed(() => {
  const seconds = pendingSelection.value?.run_time_seconds
  if (!seconds) return ''
  const minutes = Math.round(seconds / 60)
  const hours = Math.floor(minutes / 60)
  const remainder = minutes % 60
  return hours
    ? remainder ? t('party.runtime_hours_minutes', { hours, minutes: remainder }) : t('party.runtime_hours', { hours })
    : t('party.runtime_minutes', { minutes })
})
const selectionEpisode = computed(() => {
  const selection = pendingSelection.value
  if (!selection || selection.item_type !== 'Episode') return ''
  const parts: string[] = []
  if (selection.season_number != null) parts.push(t('party.season_short', { number: selection.season_number }))
  if (selection.episode_number != null) parts.push(t('party.episode_short', { number: selection.episode_number }))
  return parts.join(' ')
})

watch(() => party.pendingVideoSelection, (selection, previous) => {
  if (selectionSlowTimer) clearTimeout(selectionSlowTimer)
  selectionSlowTimer = null
  selectionIsSlow.value = false
  if (selection?.item_id !== previous?.item_id) {
    posterFailed.value = false
    backdropFailed.value = false
  }
  if (selection) {
    showLibrary.value = false
    // The takeover replaces the whole video area, so move focus into it the
    // way the repo's modals do. Without this a keyboard or screen-reader user
    // is left on a control that is no longer on screen, and aria-live alone
    // does not announce a region that simply appeared.
    if (!previous) nextTick(() => selectionScreen.value?.focus())
    if (selection.status === 'preparing') {
      const elapsed = Math.max(0, Date.now() - Date.parse(selection.started_at))
      selectionSlowTimer = setTimeout(() => {
        selectionIsSlow.value = true
      }, Math.max(0, 10_000 - elapsed))
    }
  } else if (auth.isHost && previous && !party.currentVideo) {
    showLibrary.value = true
  }
})
const libraryLocation = ref('')
const libraryBrowser = ref<{ goToRoot: () => Promise<void> } | null>(null)
// Drives both the tooltip and the pill's own icon/tint, so the result of a
// click is visible without hovering. The design refresh moved the old
// "Copied!" button text into a title attribute, which never shows after a
// click -- the pointer is already stationary, so no new tooltip is raised.
const copyState = ref<'idle' | 'copied' | 'failed'>('idle')
const COPY_MESSAGES = computed(() => ({
  idle: t('party.copy_party_code'),
  copied: t('party.copied'),
  failed: t('party.copy_failed'),
} as const))
let copyResetTimer: ReturnType<typeof setTimeout> | null = null
const showVersionModal = ref(false)
const videoPlayer = ref<InstanceType<typeof VideoPlayer> | null>(null)
const currentTime = ref(0)
let pendingPauseTimer: ReturnType<typeof setTimeout> | null = null
let seekSettleTimer: ReturnType<typeof setTimeout> | null = null
let hasStarted = false
const {
  reloading: myStreamReloading,
  versionPickerState,
  resumePromptState,
  signalReady: onStreamReady,
  changeTextSubtitle: onChangeTextSubtitle,
  selectVideo,
  resumeSelection: onResume,
  startSelectionOver: onStartOver,
  cancelResume: onResumeCancel,
  pickVersion: onVersionPick,
  cancelVersionPick: onVersionPickCancel,
} = usePartyStream(socket, party, () => {
  hasStarted = false
  showLibrary.value = false
}, () => videoPlayer.value?.videoEl ?? null)

const versionInfo = ref({ version: '', codename: '' })
const visualViewportHeight = ref<number | null>(null)
const partyContainerStyle = computed(() =>
  visualViewportHeight.value !== null ? { height: `${visualViewportHeight.value}px` } : undefined,
)

function syncVisualViewport() {
  const vv = window.visualViewport
  if (!vv) return
  if (vv.height < window.innerHeight - 10) {
    visualViewportHeight.value = Math.round(vv.height)
    if (window.scrollY !== 0) window.scrollTo(0, 0)
  } else {
    visualViewportHeight.value = null
  }
}

onMounted(async () => {
  // Install listeners without capturing a cookie. The HTTP join owns the
  // connection after it has finished binding the browser's session.
  socket.prepare()
  party.setupListeners()
  attachReconnect()
  auth.attachSocketListeners()

  // App startup already refreshed auth. Binding the party refreshes it again
  // with the final cookie, so avoid an older response racing that new session.
  // Informational requests wait for join confirmation for the same reason.

  attachChat()
  syncVisualViewport()
  window.visualViewport?.addEventListener('resize', syncVisualViewport)
  window.visualViewport?.addEventListener('scroll', syncVisualViewport)
  attachVoting()

  // Playback sync handlers -- matching v1.6.0 deduplication
  onPlaybackEvent('play', (data: ServerToClientPayloads['play']) => {
    // Use nextTick to ensure the videoPlayer ref is bound. When the
    // store's play listener fires first and updates reactive state,
    // Vue may still be mid-render and the template ref is not yet
    // populated. Waiting for nextTick guarantees the ref reflects
    // the current DOM state before we call ve.play().
    nextTick(() => {
      const vp = videoPlayer.value
      if (!vp) return
      vp.isSyncing = true
      const ve = vp.videoEl
      const streamTime = toStreamTime(data.time)
      if (ve) {
        // If the server's time differs from our local position, we need
        // to seek. With HLS.js, just setting ve.currentTime may not
        // refresh the buffer at the new position if HLS.js has been
        // pre-fetching segments around the old position. Use stopLoad
        // + startLoad(new_time) to tell HLS.js to flush and reload at
        // the target position. Without this, setting currentTime can
        // leave the video stalled because HLS.js feeds segments for
        // the old position while the media element waits for frames
        // at the new one.
        if (Math.abs(ve.currentTime - streamTime) > 0.3) {
          const hls = vp.getHls?.()
          if (hls) {
            hls.stopLoad()
            ve.currentTime = streamTime
            hls.startLoad(streamTime)
          } else {
            ve.currentTime = streamTime
          }
        }
        ve.play().catch(() => {
          addSystemMessage(t('party.autoplay_blocked_by_browser_click_the_video_to_resume'))
        })

        // Stall-recovery: some race conditions leave the video element
        // in a "playing" state (paused=false) but with no actual frame
        // progression. After 1s, verify that currentTime has advanced
        // and if not, nudge HLS.js by re-seeking.
        const checkTime = ve.currentTime
        schedulePlayback(() => {
          if (!vp || !ve) return
          if (ve.paused) return  // user paused manually, don't touch
          if (ve.currentTime > checkTime + 0.1) return  // playing fine
          // Stalled -- nudge it. CRITICAL: this fires at 1000ms, but the
          // isSyncing set above was already released at 500ms, so the
          // stopLoad()/startLoad() re-seek here dispatches a native
          // `seeking` event that VideoPlayer would forward as a user
          // seek -> onVideoSeeked broadcasts 'seek' -> the server's
          // "seek during playback" path force-pauses the WHOLE room.
          // That is the "pauses right after play" loop. Re-assert
          // isSyncing around the nudge so VideoPlayer swallows the
          // synthetic seeking/seeked events (its onSeeking/onSeeked only
          // emit when isSyncing is false).
          vp.isSyncing = true
          const hls = vp.getHls?.()
          if (hls) {
            hls.stopLoad()
            hls.startLoad(ve.currentTime)
          }
          ve.play().catch(() => { })
          schedulePlayback(() => { if (vp) vp.isSyncing = false }, 500)
        }, 1000)
      }
      schedulePlayback(() => { if (vp) vp.isSyncing = false }, 500)
    })
    if (data.username) {
      // Each client tracks its own hasStarted, reset on every new
      // video selection. The first play we witness for this video
      // is "started"; subsequent plays are "resumed". Consistent
      // across all clients without server-side state because the
      // broadcast lands in roughly the same order everywhere.
      if (!hasStarted) {
        addSystemMessage(t('party.playback_started', { name: data.username }))
        hasStarted = true
      } else {
        addSystemMessage(t('party.playback_resumed', { name: data.username }))
      }
    }
  })

  onPlaybackEvent('pause', (data: ServerToClientPayloads['pause']) => {
    const vp = videoPlayer.value
    if (!vp) return
    vp.isSyncing = true
    const ve = vp.videoEl
    const streamTime = toStreamTime(data.time)
    if (ve) {
      ve.pause()
      if (Math.abs(ve.currentTime - streamTime) > 0.3) ve.currentTime = streamTime
    }
    schedulePlayback(() => { if (vp) vp.isSyncing = false }, 500)
    if (data.username) addSystemMessage(t('party.playback_paused', { name: data.username }))
  })

  onPlaybackEvent('seek', (data: ServerToClientPayloads['seek']) => {
    const vp = videoPlayer.value
    if (!vp) return
    vp.isSyncing = true
    const ve = vp.videoEl
    // Server sends media time, convert to stream-local time for this user
    const streamTime = toStreamTime(data.time)
    if (ve) {
      // Only re-seek if our position actually differs. The backend
      // broadcasts 'seek' to the whole room without skip_sid in the
      // was_playing branch, so the seeker receives their own seek
      // back. ve.currentTime is already at streamTime in that case;
      // assigning it again can fire a phantom 'seeked' event that
      // queues, runs after isSyncing has been released by
      // resumeAfterReadyCheck, and re-emits a seek -- which the
      // backend then broadcasts back, repeating the cycle every
      // ~500ms. The pause handler above already guards this way.
      if (Math.abs(ve.currentTime - streamTime) > 0.3) {
        ve.currentTime = streamTime
      }
      if (data.playing && data.wait_for_ready) {
        // Wait for buffer, then signal ready -- all_ready will trigger play
        const signalReady = () => {
          if (party.partyId) {
            socket.emit('stream_ready', { party_id: party.partyId })
          }
        }
        // Already buffered (seeker) -- signal immediately
        if (ve.readyState >= 3) {
          signalReady()
        } else {
          ve.addEventListener('canplay', signalReady, { once: true })
        }
      } else if (data.playing) {
        schedulePlayback(() => {
          ve.play().then(() => {
            if (vp) vp.isSyncing = false
          }).catch(() => {
            if (vp) vp.isSyncing = false
            addSystemMessage(t('party.autoplay_blocked_by_browser_click_the_video_to_resume'))
          })
        }, 500)
      } else {
        ve.pause()
        schedulePlayback(() => { if (vp) vp.isSyncing = false }, 300)
      }
    }
    if (data.username) addSystemMessage(t('party.playback_seeked', { name: data.username, time: formatTime(data.time) }))
  })

  onPlaybackEvent('force_pause_before_seek', () => {
    const vp = videoPlayer.value
    if (!vp) return
    isForcePausing = true
    vp.isSyncing = true
    const ve = vp.videoEl
    if (ve) ve.pause()
    // Only reset isForcePausing; let the seek handler own isSyncing
    schedulePlayback(() => { isForcePausing = false }, 2000)
  })

  // Auto-signal ready during a ready check if our video is already
  // buffered and we're not the user triggering a stream reload. Used
  // for select_video (initial load) -- the target user's VideoPlayer
  // is reloading and will emit `ready` when done, everyone else is
  // already buffered and can signal immediately. change_streams does
  // NOT trigger a ready check anymore (silent swap for the target user),
  // so this only runs on select_video / vote-pass restart flows.
  //
  // Must be one-shot per ready-check cycle: the server broadcasts
  // ready_check_update every time a user signals ready, so without a
  // one-shot guard we re-emit stream_ready on every broadcast and
  // create a spam cascade. The flag is reset when a new ready check
  // starts (detected by readyCheckActive going from false to true).
  let autoReadySignaled = false

  watch(() => party.readyCheckActive, (active) => {
    if (active) {
      autoReadySignaled = false
    }
  })

  onPlaybackEvent('ready_check_update', () => {
    if (autoReadySignaled) return
    const vp = videoPlayer.value
    if (!vp) return
    const ve = vp.videoEl
    if (!ve) return
    // Target user: stream is currently reloading. Skip -- VideoPlayer
    // will fire `ready` via onStreamReady when the new stream is ready.
    if (myStreamReloading.value) return
    // Non-target user: video already loaded, signal once and mark as done.
    if (ve.readyState >= 3 && party.partyId) {
      autoReadySignaled = true
      socket.emit('stream_ready', { party_id: party.partyId })
    }
  })

  onPlaybackEvent('drift_correction', (data: ServerToClientPayloads['drift_correction']) => {
    const vp = videoPlayer.value
    if (!vp) return
    const ve = vp.videoEl
    if (!ve || !ve.src || ve.readyState < 2) return
    if (vp.isSyncing || isUserSeeking) return

    const drift = Math.abs(ve.currentTime - data.time)
    if (drift < 1.0) return

    vp.isSyncing = true
    ve.currentTime = data.time
    // If the party is playing but our element is paused (e.g. a pause
    // emit was lost, or the browser paused us on tab-suspend), resume
    // together with the time correction. Wrapped in isSyncing so the
    // resulting native play event is swallowed and not re-broadcast.
    if (party.playbackState.playing && ve.paused && !ve.ended) {
      ve.play().catch(() => { })
    }
    schedulePlayback(() => { if (vp) vp.isSyncing = false }, 500)
  })

  // Heartbeat + local resync safety net. The party clock is
  // democratic: anyone can play/pause/seek and it broadcasts to all.
  // But a broadcast can still be missed (dropped emit, tab suspended,
  // OS media key that pauses the element without our handler firing),
  // leaving this client's <video> out of step with playbackState. The
  // props.playing watcher only fires on CHANGE, so a "party keeps
  // playing while we sit locally paused" state is never corrected by
  // it. This tick re-asserts the authoritative play/pause state each
  // interval, wrapped in isSyncing so the corrective play()/pause()
  // never re-emits and flaps.
  startPlaybackInterval(() => {
    const vp = videoPlayer.value
    const ve = vp?.videoEl
    if (!ve || !ve.src || ve.readyState < 2 || ve.ended) return
    if (vp.isSyncing || isUserSeeking || party.readyCheckActive) return
    // Do NOT correct while a local play/pause is still propagating: a
    // legitimate user pause debounces for 250ms in onVideoPause before
    // it emits, and playbackState.playing only flips once the server
    // broadcast lands (~another round-trip). During that window
    // playbackState.playing is STALE, so force-resuming here would undo
    // the user's own pause. pendingPauseTimer!=null means a pause is in
    // flight; skip this tick and let the broadcast settle the state.
    if (pendingPauseTimer) return

    // Re-assert playback ONLY in the one safe direction: the party is
    // playing but our element is paused (a dropped pause->play, a
    // tab-suspend, a stall the browser paused on). Force-resume, wrapped
    // in isSyncing so the resulting native play event is not re-emitted.
    //
    // We deliberately do NOT force-PAUSE in the other direction here.
    // Right after a local play there is a sub-second window where our
    // <video> is playing but playbackState.playing has not yet flipped
    // to true (the play broadcast is still in flight); a force-pause on
    // that stale state would fight the user's own play. Democratic
    // control means a real pause propagates on its own, so a "party
    // paused, we are playing" desync self-corrects via the pause
    // broadcast without needing a local force here.
    const shouldPlay = party.playbackState.playing
    if (shouldPlay && ve.paused) {
      vp.isSyncing = true
      ve.play().catch(() => { }).finally(() => {
        schedulePlayback(() => { if (vp) vp.isSyncing = false }, 300)
      })
      return
    }

    // In sync and playing -> report position for drift correction.
    if (!ve.paused && party.partyId) {
      socket.emit('heartbeat', { party_id: party.partyId, time: ve.currentTime })
    }
  }, 5000)

  // All users buffered after a seek -- resume playback together
  const resumeAfterReadyCheck = (data?: ServerToClientPayloads['all_ready']) => {
    const vp = videoPlayer.value
    if (!vp) return
    const ve = vp.videoEl
    if (ve && data?.time !== undefined) {
      const streamTime = toStreamTime(data.time)
      if (Math.abs(ve.currentTime - streamTime) > 0.1) {
        ve.currentTime = streamTime
      }
    }
    // Only resume if playback is supposed to be playing (seek ready check)
    // Initial video-selection ready check leaves the video paused at 0
    const shouldPlay = data?.playing !== undefined ? !!data.playing : party.playbackState.playing
    if (ve && shouldPlay) {
      ve.play().then(() => {
        if (vp) vp.isSyncing = false
      }).catch(() => {
        if (vp) vp.isSyncing = false
        addSystemMessage(t('party.autoplay_blocked_by_browser_click_the_video_to_resume'))
      })
    } else if (vp) {
      vp.isSyncing = false
    }
    isForcePausing = false
  }
  onPlaybackEvent('all_ready', resumeAfterReadyCheck)

  // Safety net: if the ready check overlay is dismissed by the client
  // timeout (15s) instead of a server all_ready, still resume playback
  watch(() => party.readyCheckActive, (active, wasActive) => {
    if (wasActive && !active) {
      resumeAfterReadyCheck()
    }
  })

  // Handle late joiner sync -- suppress emits during initial load
  // Drift correction will bring the late joiner to the right position
  onPlaybackEvent('sync_state', (data: ServerToClientPayloads['sync_state']) => {
    if (data.current_video) {
      isInitialSync = true
      schedulePlayback(() => {
        isInitialSync = false
      }, 3000)
    }
  })

  // Error handler -- redirect on invalid party
  onLifecycleEvent('error', (data: ServerToClientPayloads['error']) => {
    const msg = data?.message || t('party.unknown_error')
    if (msg.includes('not found')) {
      alert(t('party.party_not_found', { code: String(route.params.id) }))
      void redirectAway()
      return
    }
    if (!joined.value) {
      joinError.value = msg
      awaitingAutoJoin.value = true
    }
    // Same idea for a selection: emitSelection paints the loading screen
    // before the server has accepted the pick, and every refusal of
    // select_video arrives as one of these. Without taking the screen back
    // down here it stays up for good, with the library button disabled
    // behind it and Cancel refused because the server has no such selection.
    if (auth.isHost && party.abandonUnconfirmedSelection()) showLibrary.value = true
    addSystemMessage(t('party.error_message', { message: msg }))
  })

  // Binge-watching: end of season. Backend sent this after video_ended
  // for an episode that has no next episode in its season. Open the
  // library so the host can pick another season/series; everyone else
  // gets the system message so they understand why the player went
  // back to the lobby state.
  onLifecycleEvent('binge_finished', () => {
    addSystemMessage(t('party.season_finished_pick_another_from_the_library'))
    if (auth.isHost) showLibrary.value = true
  })

  // Cancel announcements -- the modal closes itself off the store
  // state, but a system message keeps the chat history coherent.
  onLifecycleEvent('auto_advance_cancelled', (data: ServerToClientPayloads['auto_advance_cancelled']) => {
    const by = data?.by_username
    if (by) {
      addSystemMessage(t('party.auto_advance_cancelled', { name: by }))
    }
  })

  // Late-joiner rejection: redirect home with a message
  onLifecycleEvent('join_rejected', (data: ServerToClientPayloads['join_rejected']) => {
    const msg = data?.message || t('party.the_party_declined_your_request_to_join')
    alert(msg)
    void redirectAway()
  })

  // Party was dissolved server-side (e.g. an admin disabled static
  // sessions while we were inside one). Clean up and redirect home.
  onLifecycleEvent('party_dissolved', async () => {
    alert(t('party.this_party_has_been_closed_by_an_administrator'))
    await party.leave()
    await redirectAway()
  })

  // Vote resolved as fail while we were the late joiner: the store
  // already cleared the pending state; here we just redirect.
  onLifecycleEvent('join_vote_resolved', (data: ServerToClientPayloads['join_vote_resolved']) => {
    // The store's listener runs first and sets pendingVote=null. We
    // only handle the redirect case here (late joiner got rejected).
    if (data.result === 'fail' && !party.partyId) {
      // If the store's leave() already ran, party.partyId is null.
      void redirectAway()
    }
  })

  // Resolve any persisted avatar uuid BEFORE registering the watcher
  // below. Without this, the IndexedDB-driven null -> uuid transition
  // would be the first watcher firing, and we'd have to gate it --
  // which previously caused first-time recover/upload events to never
  // broadcast (the user's first ever uuid change got eaten by the
  // "skip the initial load" guard).
  try { await avatar.load() } catch { /* ignore */ }

  // Now any change is a real user action (upload, gravatar, recover).
  // Tell the room so everyone re-renders without a page refresh.
  watch(() => avatar.uuid, (newUuid) => {
    if (!party.partyId) return
    socket.emit('update_avatar', {
      party_id: party.partyId!,
      avatar_uuid: newUuid,
    })
  })

  // Auto-join with saved username.
  //
  // Gated on this component's own `joined`, NOT on party.partyId. The store
  // deliberately survives unmount (see onUnmounted below), so after any in-app
  // navigation -- the Full Version Info link, Admin's "Back to Watch Party" --
  // partyId is still set on return while this component is freshly mounted and
  // has emitted no join_party. Nothing then reassigns party.users, the watcher
  // that sets `joined` never fires, and the user is stuck behind the "Joining
  // party..." overlay with no video, chat, controls or Leave button until they
  // reload the page.
  //
  // The double-join this guard was reaching for is already prevented by
  // savedUsernameAtMount being a mount-time snapshot.
  if (savedUsernameAtMount && !joined.value) {
    joinWithName(savedUsernameAtMount)
  }
})

onUnmounted(() => {
  window.visualViewport?.removeEventListener('resize', syncVisualViewport)
  window.visualViewport?.removeEventListener('scroll', syncVisualViewport)
  disposeChat()
  // Would otherwise keep ticking after the view is gone and push a route the
  // user has already navigated away from.
  if (partyGoneTimer) clearInterval(partyGoneTimer)
  partyGoneTimer = null
  if (copyResetTimer) clearTimeout(copyResetTimer)
  copyResetTimer = null
  if (selectionSlowTimer) clearTimeout(selectionSlowTimer)
  selectionSlowTimer = null
  if (pendingPauseTimer) {
    cancelPlaybackTimer(pendingPauseTimer)
    pendingPauseTimer = null
  }
  if (seekSettleTimer) {
    cancelPlaybackTimer(seekSettleTimer)
    seekSettleTimer = null
  }
  // Do NOT call party.leave() here. PartyView unmounts on every
  // navigation (e.g. clicking the Admin or Version links), and a full
  // leave would emit leave_party to the backend AND clear the session
  // cookie -- both of which kick the user out of the party for what is
  // really just a temporary view change. They should remain a party
  // member until they explicitly click "Leave" or the party is
  // dissolved server-side. Tab close / browser exit is handled by the
  // socket disconnect handler on the backend, which cleans up sids
  // naturally.
})

function formatTime(seconds: number): string {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.floor(seconds % 60)
  const pad = (n: number) => n < 10 ? '0' + n : '' + n
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
}

async function joinWithName(name: string) {
  if (joining.value || party.sessionRetryAfter > 0) return
  const id = route.params.id as string
  name = name.trim()
  usernameInput.value = name
  joinError.value = null
  awaitingAutoJoin.value = true
  joining.value = true
  if (name) {
    try { localStorage.setItem(STORAGE_KEY, name) } catch { /* Joining still works without storage. */ }
  }
  try {
    await party.join(id, name)
  } catch {
    joinError.value = t('party.could_not_join_the_party')
  } finally {
    joining.value = false
  }
  // joined=true is set when server confirms via user_joined
}

// Confirm join when server acknowledges
watch(() => party.users, (users) => {
  if (users.length > 0 && !joined.value) {
    joined.value = true
    awaitingAutoJoin.value = false
    joinError.value = null
    void api.version().then((v) => {
      versionInfo.value = { version: v.current_version || v.version || '', codename: v.codename || '' }
    }).catch(() => { /* ignore */ })
  }
}, { deep: true })

function submitJoin() {
  joinWithName(usernameInput.value.trim())
}

async function copyPartyId() {
  const id = (route.params.id as string) || ''
  const ok = await copyToClipboard(id)
  copyState.value = ok ? 'copied' : 'failed'
  // Restart the window on every click. Without this, a second click at 1.9s
  // inherits the first timer and the confirmation vanishes 100ms later.
  if (copyResetTimer) clearTimeout(copyResetTimer)
  copyResetTimer = setTimeout(() => {
    copyState.value = 'idle'
    copyResetTimer = null
  }, 2000)
}

let wasPlayingBeforeSeek = false

let isForcePausing = false
let isUserSeeking: boolean = false
let isInitialSync = false

// Throttling -- matching v1.6.0
let lastPlayBroadcast = 0
let lastPauseBroadcast = 0
const PLAY_PAUSE_THROTTLE = 300

// Emby's HLS playlists already report segment times relative to the
// full movie (even when StartTimeTicks is set, the playlist uses the
// original segment numbering where segment N = N * segment_duration
// seconds into the media). HLS.js's video.currentTime therefore IS
// the media time, and we don't need any offset translation.
function toMediaTime(streamTime: number): number {
  return streamTime
}

function toStreamTime(mediaTime: number): number {
  return mediaTime
}

function onVideoPlay() {
  // Skip when our own stream is mid-reload. After change_streams the
  // <video> element's src is replaced, which fires a synthetic play
  // once HLS.js auto-plays the new manifest. Broadcasting that to the
  // party would be a no-op at best and a "Andrew started playback"
  // chat spam at worst.
  if (!party.partyId || isForcePausing || isInitialSync) return
  // A reload-generated play only needs suppressing when the room was
  // already playing. If the room is paused, a playing media element is
  // a real local action (including one pressed during stream settling)
  // and must be broadcast instead of silently desynchronising this tab.
  if (myStreamReloading.value && party.playbackState.playing) return
  if (pendingPauseTimer) {
    cancelPlaybackTimer(pendingPauseTimer)
    pendingPauseTimer = null
  }
  const ve = videoPlayer.value?.videoEl
  if (!ve || ve.ended) return
  if (videoPlayer.value?.isSyncing || isUserSeeking) return

  const now = Date.now()
  if (now - lastPlayBroadcast < PLAY_PAUSE_THROTTLE) return
  lastPlayBroadcast = now

  wasPlayingBeforeSeek = true
  socket.emit('play', { party_id: party.partyId, time: toMediaTime(ve.currentTime) })
  // Chat message comes from the server-broadcast handler (socket.on
  // 'play'), which fires for every client including the sender. This
  // is the single source of truth for play/pause/seek system
  // messages -- a local fire here would double-print the line once
  // the broadcast lands.
  hasStarted = true
}

function onVideoPause() {
  // Same guard as onVideoPlay: change_streams replaces the <video>
  // src, which fires a native pause event. Without this check the
  // 250ms debounce would broadcast a real "pause" to the party,
  // pausing every other watcher because one user switched to PGS subs.
  if (!party.partyId || isForcePausing || isUserSeeking || isInitialSync || myStreamReloading.value) return
  const ve = videoPlayer.value?.videoEl
  if (!ve || ve.ended) return
  if (videoPlayer.value?.isSyncing) return

  if (pendingPauseTimer) cancelPlaybackTimer(pendingPauseTimer)
  pendingPauseTimer = schedulePlayback(() => {
    pendingPauseTimer = null
    if (!party.partyId || isForcePausing || isUserSeeking || isInitialSync || myStreamReloading.value) return
    if (videoPlayer.value?.isSyncing) return
    const currentVideoEl = videoPlayer.value?.videoEl
    if (!currentVideoEl || currentVideoEl.ended || !currentVideoEl.paused) return

    // Do NOT broadcast a pause that came from BUFFERING / a stall rather
    // than a real user action. When HLS.js runs out of buffered data the
    // browser fires a native `pause`, and readyState drops below
    // HAVE_FUTURE_DATA (3). Under the democratic control model any such
    // stray pause now propagates to the WHOLE room, so a single client's
    // buffering hiccup right after play would pause everyone -- the
    // "something keeps pausing right after anyone hits play" loop. A
    // genuine user pause leaves the element fully buffered (readyState
    // >= 3) and not in the buffering overlay. Suppress the emit
    // otherwise; the local stall recovers on its own and the heartbeat
    // resync re-asserts play state if the party is still playing.
    if (videoPlayer.value?.isBuffering || currentVideoEl.readyState < 3) return

    const now = Date.now()
    if (now - lastPauseBroadcast < PLAY_PAUSE_THROTTLE) return
    lastPauseBroadcast = now

    wasPlayingBeforeSeek = false
    socket.emit('pause', { party_id: party.partyId, time: toMediaTime(currentVideoEl.currentTime) })
    // Chat message handled by socket.on('pause') broadcast handler.
  }, 250)
}

function onVideoSeeking() {
  if (pendingPauseTimer) {
    cancelPlaybackTimer(pendingPauseTimer)
    pendingPauseTimer = null
  }
  // VideoPlayer's INTERNAL isSyncing gate already suppresses the
  // 'seeking' emit during synthetic seeks (HLS source swap, drift
  // correction, etc.), so we won't get called for those. Any seeking
  // event reaching this handler is a real user-initiated seek -- set
  // the flag unconditionally. The earlier guard on
  // `videoPlayer.value?.isSyncing` here was wrong: it tried to gate
  // again on the *parent-side* view of isSyncing, which can stay
  // truthy briefly after various sync events and ended up silently
  // blocking legitimate progress-bar drags.
  //
  // The stuck-flag risk is handled in onVideoSeeked, which always
  // schedules a 500ms clearSeekingFlag regardless of which early
  // return triggers.
  wasPlayingBeforeSeek = wasPlayingBeforeSeek || party.playbackState.playing
  isUserSeeking = true
}

function onVideoSeeked(_time: number) {
  // Always schedule clearing isUserSeeking, even on the early-return
  // paths below, so the flag can't get stuck across phantom or
  // synthetic seeks. The broadcast logic at the bottom only runs for
  // real user-initiated seeks.
  const clearSeekingFlag = () => {
    isUserSeeking = false
    seekSettleTimer = null
  }
  if (seekSettleTimer) cancelPlaybackTimer(seekSettleTimer)
  seekSettleTimer = schedulePlayback(clearSeekingFlag, 500)

  if (!party.partyId || isInitialSync) return

  // Phantom-seek guard. The reliable signal is whether onVideoSeeking
  // ran before this -- it only runs when VideoPlayer's internal
  // isSyncing was false (player not in attachStream / source-swap)
  // AND the browser actually dispatched a `seeking` event. Both
  // conditions together mean this is a user-initiated seek. Anything
  // else is a phantom from HLS.js segment alignment / drift correction.
  //
  // Earlier this used a delta-vs-lastNaturalTime comparison, which
  // was fragile: it depended on the browser firing `seeking` before
  // `timeupdate`. Chromium tends to fire timeupdate first with the
  // seek target, which clobbered lastNaturalTime and made the guard
  // reject every real seek.
  if (!isUserSeeking) return

  // Real user seek: extend the settle window and broadcast when it
  // expires. clearSeekingFlag still runs at the end so the flag clears
  // either way. The setTimeout debounces rapid scrubs (drag the
  // timeline a few times in a row) into one broadcast per pause.
  if (seekSettleTimer) cancelPlaybackTimer(seekSettleTimer)
  seekSettleTimer = schedulePlayback(() => {
    clearSeekingFlag()
    const ve = videoPlayer.value?.videoEl
    if (!ve) return

    const mediaTime = toMediaTime(ve.currentTime)
    socket.emit('seek', {
      party_id: party.partyId!,
      time: mediaTime,
      was_playing: wasPlayingBeforeSeek,
    })
    // Chat message handled by socket.on('seek') broadcast handler.
  }, 500)
}

let lastProgressReport = 0
const PROGRESS_INTERVAL = 10000 // 10 seconds

function onVideoTimeUpdate(time: number) {
  // HLS.js reports currentTime as the media position directly, even
  // for late-joiner streams with StartTimeTicks offsets.
  //
  // Throttle updates to the reactive ref to once per second. HLS.js
  // emits `timeupdate` ~4-5 times per second, which causes downstream
  // components (VideoControls with its computed showIntroButton) to
  // re-render that often and made the quality/subtitle dropdowns
  // flicker on some videos. We only need sub-second precision for
  // the intro skip button, and the chat/debug UI does not care.
  if (Math.abs(time - currentTime.value) >= 1) {
    currentTime.value = time
  }
  if (!party.partyId || isInitialSync) return
  const ve = videoPlayer.value?.videoEl
  if (!ve || !ve.src || ve.readyState < 2 || ve.paused) return
  const now = Date.now()
  if (now - lastProgressReport >= PROGRESS_INTERVAL) {
    lastProgressReport = now
    socket.emit('report_progress', { party_id: party.partyId, time: toMediaTime(time) })
  }
}

function stopVideo() {
  if (!auth.isHost) return
  if (!party.partyId) return
  socket.emit('stop_video', { party_id: party.partyId })
}

// When the current video clears (anyone clicked Stop Video), pop the
// library open automatically so the next selection is one click away
// instead of two ("Browse Library" -> pick item).
watch(() => party.currentVideo, (newVal, oldVal) => {
  if (auth.isHost && oldVal && !newVal) {
    showLibrary.value = true
  }
  // Close the library for EVERY client when a video becomes active, not
  // just the selector. emitSelectVideo() only hides it locally on the
  // picker; this watcher fires symmetrically on all clients via the
  // store's video_selected handler, so spectators who had the library
  // open when someone picked a video get it closed too. Guard on the
  // item_id transition so re-selecting the same video (or metadata-only
  // updates) don't fight a user who just reopened the library.
  if (newVal?.item_id && newVal?.item_id !== oldVal?.item_id) {
    showLibrary.value = false
  }
  // Reset hasStarted whenever the video changes (any client, not just
  // the selector). Previously emitSelectVideo set hasStarted=false
  // only for the emitter, so on B/C the first play of the new video
  // announced "resumed" instead of "started". Watching the video id
  // on the store lands on every client symmetrically via the
  // video_selected broadcast the store applies.
  if (newVal?.item_id !== oldVal?.item_id) {
    hasStarted = false
  }
})

function onChangeStreams(opts: { audioIndex?: number; subtitleIndex?: number; quality?: string; mediaSourceId?: string }) {
  if (!party.partyId) return
  socket.emit('change_streams', {
    party_id: party.partyId,
    audio_index: opts.audioIndex,
    subtitle_index: opts.subtitleIndex,
    quality: opts.quality,
    media_source_id: opts.mediaSourceId,
  })
}

function onVideoEnded() {
  // The selector is the authoritative timekeeper for the party; they
  // also signal end-of-video so the backend gets exactly one ended
  // event per playthrough rather than one per user as each independent
  // stream finishes. The backend uses this as the trigger to stop all
  // per-user transcodes and (when binge-watching is on) queue the
  // auto-advance to the next episode.
  if (!party.partyId || !party.currentVideo) return
  // A stream being rebuilt fires a synthetic `ended` before the new manifest
  // attaches. onVideoPlay and onVideoPause both guard on this; this handler did
  // not, and it is the most destructive of the three: from the selector it
  // stops every viewer's transcode and clears the party's video, so one
  // viewer's quality or version change could end the film for the room.
  if (myStreamReloading.value) return
  const myClientId = getClientId()
  if (party.currentVideo.selected_by !== myClientId) return
  socket.emit('video_ended', { party_id: party.partyId })
}

function toggleBingeWatch() {
  if (!party.bingeWatch.available) return
  party.setBingeWatchActive(!party.bingeWatch.active)
}

function onSkipIntro(endTime: number) {
  // Match the 1.x flow: emit the seek and let the server-broadcast
  // drive the actual seek for everyone (including us). Doing a local
  // ve.currentTime = endTime *before* the emit caused two back-to-back
  // HLS buffer flushes -- one from the local seek and one from the
  // server's seek event -- which in some buffer states made HLS.js
  // bail and re-attach the stream from currentTime=0.
  if (!party.partyId) return
  const ve = videoPlayer.value?.videoEl
  socket.emit('seek', {
    party_id: party.partyId,
    time: endTime,
    was_playing: ve ? !ve.paused : true,
  })
}

function toggleLibrary() {
  // Guests are watch-only: browsing the library is the host's job. The
  // buttons are hidden for them, but keep the guard here too so no other
  // path can open the panel on a viewer.
  if (!auth.isHost) return
  // Whether the library panel is open is local to this viewer. It used to
  // broadcast to the room, which yanked the panel open or closed on every
  // other client whenever one person browsed.
  showLibrary.value = !showLibrary.value
}

function goToAllLibraries() {
  void libraryBrowser.value?.goToRoot()
}

function libraryButtonAction() {
  if (auth.isHost && auth.partyUnlocked) {
    toggleLibrary()
  } else if (!auth.partyUnlocked) {
    becomeHostError.value = null
    showBecomeHostModal.value = true
  }
}

async function submitBecomeHost(payload: { username: string; password: string }) {
  becomeHostBusy.value = true
  becomeHostError.value = null
  try {
    let data = await auth.becomeHost(payload.username, payload.password)

    // The HTTP session cookie can be missing/stale even when this tab is
    // already in the party over sockets. Rebind the party session once and
    // retry so "Become Host" still works.
    if (!data.success && (data.message || '').toLowerCase().includes('join a party before logging in')) {
      const rebound = await party.retrySession()
      if (rebound) {
        data = await auth.becomeHost(payload.username, payload.password)
      }
    }

    if (data.success) {
      showBecomeHostModal.value = false
      // Caller is now host. Pop the library open so they can pick.
      showLibrary.value = auth.isHost
    } else {
      becomeHostError.value = data.message || t('party.login_failed')
    }
  } catch (error: unknown) {
    becomeHostError.value = error instanceof Error && error.message
      ? error.message
      : t('party.login_failed')
  } finally {
    becomeHostBusy.value = false
  }
}
</script>

<template>
  <div v-if="socket.connectionError"
    class="session-banner flex items-center justify-center flex-wrap gap-2 px-4 py-2 bg-[rgba(255,70,90,0.15)] text-[#ff9aa8] border-b border-[rgba(255,70,90,0.35)] text-[0.9rem] font-medium z-[100]"
    role="alert" aria-live="assertive">
    <span>{{ socket.connectionError }}</span>
    <span v-if="socket.connectionRetryAfter > 0">
      {{ t('party.reconnect_in', { count: socket.connectionRetryAfter }) }}
    </span>
  </div>
  <!-- Auto-join spinner: shown when we have a saved username and are
       waiting on the socket to confirm the join. Suppresses the name
       modal flash-of-stale-UI on every mount / refresh. -->
  <div v-if="!joined && awaitingAutoJoin"
    class="modal-overlay fixed inset-0 flex items-center justify-center bg-black/75 z-[1000]">
    <LanguageSelector class="join-language-selector absolute top-4 right-4" />
    <!-- A party that no longer exists is not a retryable failure. Retrying it
         can never succeed, so the old card left the viewer pressing a button
         that was guaranteed to do nothing, with no route out of the page. This
         says what happened and takes them back on its own. Reached by a stale
         link, and by every link after the server restarts. -->
    <div v-if="party.partyMissing"
      class="bg-bg-secondary border border-[var(--border-subtle)] rounded-[var(--radius-lg)] p-8 text-center max-w-[400px] w-[90%] shadow-[var(--shadow-lg)]">
      <h2 class="mb-2">{{ t('party.this_party_no_longer_exists') }}</h2>
      <p class="text-text-secondary leading-[1.5] mb-4 text-[0.9rem]">
        {{ t('party.gone_detail') }}
      </p>
      <p class="my-4 mb-2 text-text-muted text-[0.85rem] tabular-nums" role="status">
        {{ t('party.return_in', { count: partyGoneCountdown }) }}
      </p>
      <button
        class="inline-flex items-center justify-center gap-6 px-7 py-[7px] text-[13px] font-medium text-bg-deep bg-accent border-0 rounded-[5px] cursor-pointer whitespace-nowrap transition hover:bg-[#7b9fd4]"
        type="button" @click="leaveForIndex">
        {{ t('party.go_now') }}
      </button>
    </div>
    <div v-else-if="joinError || party.sessionError"
      class="bg-bg-secondary border border-[var(--border-subtle)] rounded-[var(--radius-lg)] p-8 text-center max-w-[400px] w-[90%] shadow-[var(--shadow-lg)]">
      <h2 class="mb-2">{{ t('party.could_not_join_party') }}</h2>
      <p class="mb-4 text-[0.9rem] text-text-secondary" role="alert">{{ joinError || party.sessionError }}</p>
      <input v-model="usernameInput" @keypress.enter="submitJoin" :placeholder="t('party.your_name_optional')"
        :aria-label="t('party.your_name_optional')" :disabled="joining" type="text"
        class="mb-4 text-center w-full px-4 py-[10px] text-[13px] bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-[var(--radius-md)] text-text-primary outline-none transition" />
      <button
        class="inline-flex items-center justify-center gap-6 px-7 py-[7px] text-[13px] font-medium text-bg-deep bg-accent border-0 rounded-[5px] cursor-pointer whitespace-nowrap transition hover:bg-[#7b9fd4] disabled:opacity-50 disabled:cursor-not-allowed"
        :disabled="joining || party.sessionRetrying || party.sessionRetryAfter > 0" @click="submitJoin">
        {{ joining || party.sessionRetrying
          ? t('party.retrying')
          : party.sessionRetryAfter > 0
            ? t('party.retry_in', { count: party.sessionRetryAfter })
            : t('party.retry') }}
      </button>
    </div>
    <div v-else
      class="bg-bg-secondary border border-[var(--border-subtle)] rounded-[var(--radius-lg)] p-8 text-center max-w-[400px] w-[90%] shadow-[var(--shadow-lg)] flex flex-col items-center gap-2">
      <span
        class="inline-block w-8 h-8 border-[3px] border-white/20 border-t-accent rounded-full animate-[spin_0.8s_linear_infinite]" />
      <p class="text-text-secondary text-[0.9rem] m-0">{{ t('party.joining_party') }}</p>
    </div>
  </div>

  <!-- Username modal -->
  <div v-else-if="!joined"
    class="modal-overlay fixed inset-0 flex items-center justify-center bg-black/75 z-[1000]">
    <LanguageSelector class="join-language-selector absolute top-4 right-4" />
    <div
      class="bg-bg-secondary border border-[var(--border-subtle)] rounded-[var(--radius-lg)] p-8 text-center max-w-[400px] w-[90%] shadow-[var(--shadow-lg)]">
      <h2 class="mb-2">{{ t('party.join_watch_party') }}</h2>
      <p class="mb-4 text-[0.9rem] text-text-secondary">{{ t('party.enter_your_name_or_leave_blank_for_random_name') }}
      </p>
      <input v-model="usernameInput" :disabled="joining || party.sessionRetrying || party.sessionRetryAfter > 0"
        @keypress.enter="submitJoin" :placeholder="t('party.your_name_optional')" type="text" autofocus
        class="mb-4 text-center w-full px-4 py-[10px] text-[13px] bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-[var(--radius-md)] text-text-primary outline-none transition disabled:opacity-50 disabled:cursor-not-allowed" />
      <button
        class="inline-flex items-center justify-center gap-6 px-7 py-[7px] text-[13px] font-medium text-bg-deep bg-accent border-0 rounded-[5px] cursor-pointer whitespace-nowrap transition hover:bg-[#7b9fd4] disabled:opacity-50 disabled:cursor-not-allowed"
        :disabled="joining || party.sessionRetrying || party.sessionRetryAfter > 0" @click="submitJoin">
        {{ joining || party.sessionRetrying
          ? t('party.retrying')
          : party.sessionRetryAfter > 0
            ? t('party.retry_in', { count: party.sessionRetryAfter })
            : t('party.join') }}
      </button>
    </div>
  </div>

  <!-- Party room -->
  <div v-if="joined" class="party-container flex flex-col h-screen h-dvh bg-bg-primary"
    :class="{ 'library-open': showLibrary }" :style="partyContainerStyle">
    <!-- Reconnecting banner: shown when the socket has dropped and
         socket.io-client is attempting to reconnect. Without this, a
         mid-party disconnect looks identical to a healthy connection
         (playback keeps rolling but pause/play events silently no-op).
         Only shows AFTER we've been connected at least once, so it
         does not flash during the initial handshake. -->
    <div v-if="socket.reconnecting"
      class="reconnect-banner flex items-center justify-center gap-2 px-4 py-2 bg-[rgba(255,170,0,0.15)] text-[#ffcf6b] border-b border-[rgba(255,170,0,0.35)] text-[0.9rem] font-medium z-[100]"
      role="status" aria-live="polite">
      <span
        class="spinner spinner-inline inline-block w-3.5 h-3.5 border-2 border-[rgba(255,207,107,0.3)] border-t-[#ffcf6b] rounded-full animate-[spin_0.8s_linear_infinite]" />
      {{ t('party.reconnecting_to_party') }}
    </div>
    <!-- Superseded banner: another tab in this browser joined a
         different party and took over the shared session cookie, so
         this tab's video has stopped. Only one party can hold the
         cookie at a time, so reloading makes this tab active again at
         the cost of the other one. Without this the video just stalls
         with no explanation anywhere in the UI. -->
    <div v-if="party.supersededBy"
      class="session-banner flex items-center justify-center flex-wrap gap-2 px-4 py-2 bg-[rgba(255,70,90,0.15)] text-[#ff9aa8] border-b border-[rgba(255,70,90,0.35)] text-[0.9rem] font-medium z-[100]"
      role="alert" aria-live="assertive">
      <span>
        {{ t('party.superseded', { code: party.supersededBy }) }}
      </span>
      <button
        class="px-2 py-0.5 bg-[rgba(255,70,90,0.2)] text-[#ff9aa8] border border-[rgba(255,70,90,0.45)] rounded-[var(--radius-sm)] text-[0.85rem] font-semibold cursor-pointer hover:bg-[rgba(255,70,90,0.32)] disabled:opacity-60 disabled:cursor-default"
        @click="reloadForParty">
        {{ t('party.resume_here', { code: party.supersededBy }) }}
      </button>
    </div>
    <!-- Session banner: the party-bound cookie could not be minted, so
         every protected HTTP route (including /hls) will 401. Chat and
         the participant list still work over the socket, so without
         this the party looks healthy and only the video is dead --
         which is close to undiagnosable from a bug report. -->
    <div v-if="party.sessionError"
      class="session-banner flex items-center justify-center flex-wrap gap-2 px-4 py-2 bg-[rgba(255,70,90,0.15)] text-[#ff9aa8] border-b border-[rgba(255,70,90,0.35)] text-[0.9rem] font-medium z-[100]"
      role="alert" aria-live="assertive">
      <!-- Lead with the fixed sentence. `sessionError` may hold whatever the
           upstream returned, and a proxy's 502 is an entire HTML page, which
           previously replaced this guidance rather than accompanying it. -->
      <span>
        {{ t('party.authentication_failed_detail') }}
        <span v-if="party.sessionError"
          class="inline-block max-w-full overflow-hidden text-ellipsis whitespace-nowrap align-bottom opacity-85">
          ({{ party.sessionError }})
        </span>
      </span>
      <button
        class="px-2 py-0.5 bg-[rgba(255,70,90,0.2)] text-[#ff9aa8] border border-[rgba(255,70,90,0.45)] rounded-[var(--radius-sm)] text-[0.85rem] font-semibold cursor-pointer hover:bg-[rgba(255,70,90,0.32)] disabled:opacity-60 disabled:cursor-default"
        :disabled="party.sessionRetrying || party.sessionRetryAfter > 0" @click="party.retrySession()">
        {{ party.sessionRetrying
          ? t('party.retrying')
          : party.sessionRetryAfter > 0
            ? t('party.retry_in', { count: party.sessionRetryAfter })
            : t('party.retry') }}
      </button>
    </div>
    <header
      class="flex items-center gap-4 p-1 bg-(--bg-glass) justify-between border-b border-[var(--border-subtle)] z-10 min-w-0">
      <div class="flex items-center flex-start gap-3.5 min-w-0">
        <button v-if="versionInfo.version"
          class="inline-flex items-center gap-2.5 p-0 border-0 bg-transparent text-inherit cursor-pointer min-w-0"
          @click="showVersionModal = true" :title="`Watch Party ${versionInfo.codename || ''}`.trim()">
          <span class="brand-mark" aria-hidden="true">
            <img :src="brandMarkUrl" alt="" class="brand-mark-img" />
          </span>
        </button>
        <div class="flex items-center gap-2.5 min-w-0">
          <button
            class="relative inline-flex items-center gap-2 px-2.5 py-1.5 text-[12px] bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-[5px] cursor-pointer whitespace-nowrap transition"
            :class="{ 'border-[rgba(52,211,153,0.4)]': copyState === 'copied', 'border-[rgba(244,63,94,0.4)]': copyState === 'failed' }"
            @click="copyPartyId" :title="COPY_MESSAGES[copyState]" :aria-label="t('party.copy_party_code')">
            <span class="text-text-muted font-medium">{{ t('party.code') }}</span>
            <code class="font-mono text-[12px] font-semibold text-text-primary"
              :class="{ 'text-accent-green': copyState === 'copied', 'text-[#fb7185]': copyState === 'failed' }">{{ route.params.id }}</code>
            <span class="inline-flex items-center justify-center text-text-muted ml-0.5 transition-colors"
              :class="{ 'text-accent-green': copyState === 'copied' }" aria-hidden="true">
              <svg v-if="copyState === 'copied'" viewBox="0 0 24 24" width="12" height="12" fill="none"
                stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <path d="M20 6L9 17l-5-5" />
              </svg>
              <svg v-else-if="copyState === 'failed'" viewBox="0 0 24 24" width="12" height="12" fill="none"
                stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
                <path d="M18 6L6 18M6 6l12 12" />
              </svg>
              <svg v-else viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2">
                <rect x="9" y="9" width="13" height="13" rx="2" />
                <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" />
              </svg>
            </span>
            <span class="absolute w-px h-px overflow-hidden" role="status">
              {{ copyState === 'idle' ? '' : COPY_MESSAGES[copyState] }}
            </span>
          </button>
          <span v-if="auth.hostUsername"
            class="text-[12px] text-text-muted whitespace-nowrap overflow-hidden text-ellipsis max-w-[220px]"
            :title="t('party.host', { name: auth.hostUsername })">
            {{ t('party.host', { name: auth.hostUsername }) }}
          </span>
        </div>
      </div>

      <div class="header-actions flex items-center justify-end gap-2 min-w-0"
        @keydown.escape.window="showHeaderMenu = false">
        <button type="button" class="header-menu-toggle" :aria-expanded="showHeaderMenu" aria-label="Menu"
          @click="showHeaderMenu = !showHeaderMenu">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"
            stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <line x1="4" y1="7" x2="20" y2="7" />
            <line x1="4" y1="12" x2="20" y2="12" />
            <line x1="4" y1="17" x2="20" y2="17" />
          </svg>
        </button>

        <div v-if="showHeaderMenu" class="header-menu-backdrop" @click="showHeaderMenu = false" />
        <div class="header-actions-main" :class="{ 'header-actions-main-open': showHeaderMenu }">
          <div class="header-menu-watchers">
            <span>{{ t('party.watching', { count: party.userCount }) }}</span>
          </div>
          <button @click="showMobileChat = !showMobileChat; showHeaderMenu = false"
            class="inline-flex items-center gap-1.5 p-1.5 text-[13px] font-medium border rounded-[5px] cursor-pointer whitespace-nowrap transition"
            :class="showMobileChat ? 'text-accent bg-[var(--accent-primary-dim)] border-[rgba(123, 159, 212,0.25)]' : 'text-text-primary bg-(--bg-surface) border-(--border-subtle)'">{{
              t('party.chat') }}</button>
          <button @click="libraryButtonAction(); showHeaderMenu = false"
            class="inline-flex items-center gap-1.5 p-1.5 text-[13px] font-medium text-text-primary bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-[5px] cursor-pointer whitespace-nowrap transition"
            :class="{ 'bg-[var(--accent-primary-dim)] text-accent border-[rgba(123, 159, 212,0.25)]': !(selectionPreparing || (auth.isHost && !auth.partyUnlocked)), 'opacity-55 cursor-not-allowed': selectionPreparing || (auth.isHost && !auth.partyUnlocked) }"
            :disabled="selectionPreparing || (auth.isHost && !auth.partyUnlocked)">
            <template v-if="selectionPreparing">{{ t('party.preparing_video') }}</template>
            <template v-else-if="auth.isHost && !auth.partyUnlocked">{{ t('party.restoring_host') }}</template>
            <template v-else-if="auth.partyUnlocked">
              {{ showLibrary ? t('party.hide_library') : t('party.browse_library') }}
            </template>
            <template v-else>{{ t('party.login_to_become_host') }}</template>
          </button>

          <button v-if="auth.isHost && party.currentVideo && !pendingSelection"
            @click="stopVideo(); showHeaderMenu = false"
            class="inline-flex items-center gap-1.5 p-1.5 text-[13px] font-medium text-text-primary bg-(--bg-surface) border border-(--border-subtle) rounded-[5px] cursor-pointer whitespace-nowrap transition">{{
              t('party.stop_video') }}</button>

          <div class="inline-flex items-center gap-0.5 ml-1">
            <button v-if="auth.isAdmin" ref="adminTriggerBtn" type="button"
              class="w-[34px] h-[34px] inline-flex items-center justify-center p-0 bg-transparent border border-transparent rounded-lg text-text-muted cursor-pointer transition hover:bg(--bg-surface)"
              :title="t('party.open_admin', { provider: auth.mediaServerName })" :aria-label="t('party.admin')"
              @click="showAdminModal = true; showHeaderMenu = false">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"
                stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="3" />
                <path
                  d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 01-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09a1.65 1.65 0 00-1-1.51 1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09a1.65 1.65 0 001.51-1 1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06a1.65 1.65 0 001.82.33h0a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51h0a1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06a1.65 1.65 0 00-.33 1.82v0a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z" />
              </svg>
            </button>

            <button type="button"
              class="w-[34px] h-[34px] inline-flex items-center justify-center p-0 bg-transparent border border-transparent rounded-lg text-text-muted cursor-pointer transition hover:bg-(--bg-surface)"
              :class="{ 'text-accent': party.hidden }" :disabled="!auth.isHost" :aria-pressed="party.hidden" :title="!auth.isHost
                ? (party.hidden
                  ? t('party.hidden_from_active_parties_only_the_host_can_change')
                  : t('party.listed_in_active_parties_only_the_host_can_change'))
                : (party.hidden
                  ? t('party.hidden_from_active_parties_anyone_with_the_code_can')
                  : t('party.listed_in_active_parties_click_to_hide_it'))"
              :aria-label="party.hidden ? t('party.party_is_hidden_from_active_parties') : t('party.party_is_listed_in_active_parties')"
              @click="party.setHidden(!party.hidden); showHeaderMenu = false">
              <svg v-if="party.hidden" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"
                stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path
                  d="M17.94 17.94A10.07 10.07 0 0112 20c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19m-6.72-1.07a3 3 0 11-4.24-4.24" />
                <path d="M1 1l22 22" />
              </svg>
              <svg v-else viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"
                stroke-linecap="round" stroke-linejoin="round">
                <path d="M1 12s4-8 11-8 11 8-4 8-11 8-11-8-11-8z" />
                <circle cx="12" cy="12" r="3" />
              </svg>
            </button>

            <button @click="requestLeave()"
              class="inline-flex items-center gap-1.5 p-1.5 hover:bg-(--bg-surface) text-[13px] font-medium text-[#fb7185] bg-transparent border border-transparent rounded-[5px] cursor-pointer whitespace-nowrap transition"
              :title="t('party.leave_party')">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"
                stroke-linecap="round" stroke-linejoin="round">
                <path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9" />
              </svg>
              <span>{{ t('party.leave') }}</span>
            </button>
          </div>
        </div>
      </div>
    </header>

    <header v-if="showLibrary" class="mobile-library-header md:hidden flex">
      <button type="button" class="mobile-library-btn" @click="goToAllLibraries">
        {{ t('party.all_libraries') }}
      </button>
      <span class="mobile-library-location" :title="libraryLocation || t('party.libraries')">
        {{ libraryLocation || t('party.libraries') }}
      </span>
      <button type="button" class="mobile-library-btn" @click="toggleLibrary">
        {{ t('party.hide_library') }}
      </button>
    </header>

    <div ref="contentArea" class="party-content grid flex-1 min-h-[0] overflow-hidden relative"
      :class="{ 'is-chat-resizing': resizingChat, 'chat-hidden': !showMobileChat }" :style="chatWidthStyle">
      <!-- Library panel -->
      <LibraryBrowser v-if="showLibrary" ref="libraryBrowser"
        class="min-w-0 min-h-0 bg-[var(--bg-primary)] border-r border-[var(--border-subtle)] overflow-y-auto p-[var(--space-md)] [overflow-anchor:auto]"
        @select-video="selectVideo" @navigation-change="libraryLocation = $event" />

      <div class="video-and-chat">
        <!-- Video area -->
        <main class="video-area flex-1 min-w-0 flex flex-col overflow-hidden min-h-[0] bg-[var(--bg-deep)]">
          <section v-if="pendingSelection" ref="selectionScreen" tabindex="-1"
            class="relative flex-1 min-h-0 flex items-center overflow-y-auto md:overflow-hidden bg-[var(--bg-deep)] bg-center bg-cover bg-no-repeat isolate"
            :class="{ 'video-selection-failed': pendingSelection.status === 'failed' }"
            :style="{ '--selection-backdrop': selectionBackdrop ? `url(${selectionBackdrop})` : 'none', backgroundImage: 'var(--selection-backdrop)' }"
            :aria-live="pendingSelection.status === 'failed' ? 'assertive' : 'polite'">
            <img v-if="selectionBackdrop" class="absolute w-px h-px opacity-0 pointer-events-none"
              :src="selectionBackdrop" alt="" aria-hidden="true" @error="backdropFailed = true" />
            <div class="absolute inset-0 -z-[1]"
              :style="{ background: 'linear-gradient(90deg, rgba(6, 7, 13, .98) 0%, rgba(6, 7, 13, .82) 48%, rgba(6, 7, 13, .45) 100%), linear-gradient(0deg, rgba(6, 7, 13, .9), transparent 55%)' }" />
            <div
              class="w-full max-w-[940px] grid items-center gap-[clamp(24px,5vw,64px)] p-[clamp(28px,6vw,80px)] [grid-template-columns:minmax(150px,250px)_minmax(0,1fr)] min-w-0">
              <img v-if="selectionPoster"
                class="w-full aspect-[2/3] object-cover rounded-[5px] bg-white/[0.06] shadow-[0_24px_70px_rgba(0,0,0,.55)]"
                :src="selectionPoster" :alt="t('party.poster', { title: pendingSelection.title })"
                @error="posterFailed = true" />
              <div v-else
                class="w-full aspect-[2/3] object-cover rounded-[5px] bg-white/[0.06] shadow-[0_24px_70px_rgba(0,0,0,.55)]"
                aria-hidden="true" />
              <div class="video-selection-copy min-w-0">
                <p v-if="pendingSelection.series_name"
                  class="m-0 text-accent text-[0.85rem] font-bold">
                  {{ pendingSelection.series_name }}
                </p>
                <h2 class="mt-1 mb-3 text-text-primary leading-[1.02] text-[clamp(2rem,5vw,4.5rem)] text-balance">{{
                  pendingSelection.title }}</h2>
                <div class="flex flex-wrap gap-x-[18px] gap-y-2 text-text-secondary">
                  <span v-if="selectionEpisode">{{ selectionEpisode }}</span>
                  <span v-if="pendingSelection.production_year">{{ pendingSelection.production_year }}</span>
                  <span v-if="selectionRuntime">{{ selectionRuntime }}</span>
                </div>
                <template v-if="pendingSelection.status === 'preparing'">
                  <div class="flex items-center gap-3 mt-[30px] text-text-primary text-[1.05rem] font-semibold"
                    role="status">
                    <span
                      class="w-[22px] h-[22px] border-[3px] border-white/25 border-t-accent rounded-full animate-[spin_.8s_linear_infinite]"
                      aria-hidden="true" />
                    <span>{{ t('party.preparing_video') }}</span>
                  </div>
                  <p v-if="selectionIsSlow" class="mt-3 mb-0 text-text-muted">
                    {{ t('party.taking_longer_than_expected_media_server_is_still_working') }}
                  </p>
                  <button v-if="isSelectionOwner" type="button"
                    class="mt-5 p-0 text-text-secondary bg-transparent border-0 border-b border-current cursor-pointer hover:text-text-primary"
                    data-action="cancel-preparing-selection" @click="party.cancelVideoSelection()">
                    {{ t('party.cancel_and_return_to_library') }}
                  </button>
                </template>
                <template v-else>
                  <p class="mt-7 mb-0 text-[#ffb4b4] text-[1.05rem]" role="alert">
                    {{ pendingSelection.error || t('party.could_not_start_this_video') }}
                  </p>
                  <div v-if="isSelectionOwner" class="flex flex-wrap gap-3 mt-[22px]">
                    <button type="button"
                      class="inline-flex items-center justify-center gap-6 px-7 py-[7px] text-[13px] font-medium text-bg-deep bg-accent border-0 rounded-[5px] cursor-pointer whitespace-nowrap transition hover:bg-[#7b9fd4]"
                      data-action="retry-selection" @click="party.retryVideoSelection()">
                      {{ t('party.retry') }}
                    </button>
                    <button type="button"
                      class="inline-flex items-center justify-center gap-6 px-7 py-[7px] text-[13px] font-medium text-text-primary bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-[5px] cursor-pointer whitespace-nowrap transition hover:bg-[var(--bg-surface-hover)] border-[var(--border-hover)]"
                      data-action="cancel-selection" @click="party.cancelVideoSelection()">
                      {{ t('party.back_to_library') }}
                    </button>
                  </div>
                  <div v-else class="flex flex-wrap gap-3 mt-[22px]">
                    <p class="mt-3 mb-0 text-text-muted">
                      {{ t('party.waiting_for_selection', { name: pendingSelection.selected_by_username }) }}
                    </p>
                    <button type="button"
                      class="inline-flex items-center justify-center gap-6 px-7 py-[7px] text-[13px] font-medium text-text-primary bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-[5px] cursor-pointer whitespace-nowrap transition hover:bg-[var(--bg-surface-hover)] border-[var(--border-hover)]"
                      data-action="dismiss-selection" @click="party.dismissVideoSelection()">
                      {{ t('party.dismiss') }}
                    </button>
                  </div>
                </template>
              </div>
            </div>
          </section>
          <div v-else-if="!party.currentVideo"
            class="flex-1 flex flex-col items-center justify-center gap-[var(--space-sm)] md:gap-[var(--space-md)] px-[var(--space-md)] py-4 md:py-[var(--space-2xl)] text-center overflow-y-auto">
            <template v-if="auth.partyUnlocked">
              <h2 class="text-text-secondary font-normal">{{ t('party.no_video_selected') }}</h2>
              <p v-if="auth.isHost" class="text-text-muted">{{ t('party.browse_the_library_and_select_a_video_to_start')
                }}</p>
              <p v-else class="text-text-muted">{{ t('party.waiting_for_host_to_choose_a_video') }}</p>
              <button v-if="auth.isHost" @click="toggleLibrary"
                class="inline-flex items-center justify-center gap-6 px-7 py-[7px] text-[13px] font-medium text-bg-deep bg-accent border-0 rounded-[5px] cursor-pointer whitespace-nowrap transition hover:bg-[#7b9fd4]">{{
                  t('party.browse_library') }}</button>
            </template>
            <template v-else-if="auth.isHost">
              <h2 class="text-text-secondary font-normal">{{ t('party.restoring_host_session') }}</h2>
              <p class="text-text-muted">{{ t('party.your_host_session_is_being_restored_the_library_will') }}</p>
            </template>
            <template v-else>
              <h2 class="text-text-secondary font-normal">{{ t('party.party_is_locked') }}</h2>
              <p class="text-text-muted">{{ t(auth.mediaServerName === 'Emby' ? 'party.locked_login_emby' :
                'party.locked_login', { provider: auth.mediaServerName }) }}</p>
              <button @click="libraryButtonAction"
                class="inline-flex items-center justify-center gap-6 px-7 py-[7px] text-[13px] font-medium text-bg-deep bg-accent border-0 rounded-[5px] cursor-pointer whitespace-nowrap transition hover:bg-[#7b9fd4]">{{
                  t('party.login_to_become_host') }}</button>
            </template>
          </div>
          <div v-else class="relative flex-1 min-h-0 flex flex-col">
            <div v-if="party.videoSelectionIssue && !party.videoSelectionIssue.affected"
              class="flex items-center justify-between gap-4 px-4 py-2.5 text-[#ffe3b0] border-b border-[rgba(255,190,90,.35)] bg-[rgba(114,67,0,.92)]"
              role="alert">
              <span>{{ t('party.failed_users', {
                names: party.videoSelectionIssue.failedUsers.join(', '), count:
                  party.videoSelectionIssue.failedUsers.length
              }) }}</span>
              <span class="flex gap-2 shrink-0">
                <!-- Restarts the whole room, so say so. The server resumes it at
                   the party's current position rather than the offset the
                   original pick used, but everyone still gets a fresh
                   transcode and a ready check. -->
                <button v-if="party.currentVideo.selected_by === getClientId()" type="button"
                  class="text-inherit bg-transparent border border-current rounded-[7px] px-2.5 py-[5px] cursor-pointer"
                  data-action="retry-for-everyone" @click="party.retryVideoSelection()">
                  {{ t('party.restart_for_everyone') }}
                </button>
                <button type="button"
                  class="text-inherit bg-transparent border border-current rounded-[7px] px-2.5 py-[5px] cursor-pointer"
                  data-action="dismiss-selection-issue" @click="party.dismissVideoSelection()">
                  {{ t('party.dismiss') }}
                </button>
              </span>
            </div>
            <div v-if="party.readyCheckActive"
              class="absolute inset-0 z-10 flex items-center justify-center bg-black/70">
              <div class="text-center text-white p-6">
                <span
                  class="inline-block w-8 h-8 border-[3px] border-white/30 border-t-white rounded-full animate-[spin_0.8s_linear_infinite] mb-2" />
                <p>{{ t('party.waiting_for_everyone_to_load') }}</p>
                <ul class="list-none p-0 mt-2">
                  <li v-for="u in party.waitingUsers" :key="u" class="text-text-muted">{{ u }}</li>
                  <li v-for="u in party.readyUsers" :key="u" class="text-[#4caf50]">{{ u }}</li>
                </ul>
              </div>
            </div>
            <VideoPlayer ref="videoPlayer" :stream-url="party.myStreamUrl || ''" :title="party.currentVideo.title"
              :playing="party.playbackState.playing" :stream-offset="party.streamOffset" @play="onVideoPlay"
              @pause="onVideoPause" @seeking="onVideoSeeking" @seeked="onVideoSeeked" @timeupdate="onVideoTimeUpdate"
              @ended="onVideoEnded" @ready="onStreamReady">
              <template #settings>
                <VideoControls :party-id="party.partyId!" :item-id="party.currentVideo.item_id"
                  :stream-url="party.myStreamUrl || ''" :quality="party.currentVideo.quality || '1080p-high'"
                  :current-time="currentTime" :media-source-id="party.currentVideo.media_source_id ?? undefined"
                  :audio-index="party.currentVideo.audio_index ?? null"
                  :subtitle-index="party.currentVideo.subtitle_index ?? null"
                  :run-time-seconds="party.currentVideo.run_time_seconds ?? undefined"
                  :binge-available="party.bingeWatch.available" :binge-active="party.bingeWatch.active"
                  :binge-visible="auth.isHost && party.currentVideo.item_type === 'Episode'"
                  @change-streams="onChangeStreams" @change-text-subtitle="onChangeTextSubtitle"
                  @skip-intro="onSkipIntro" @toggle-binge="toggleBingeWatch" />
              </template>
            </VideoPlayer>
            <!-- Auto-advance countdown overlays the video, centered.
               Lives inside video-wrapper so it pins to the player
               element and never bleeds onto the chat / topbar / seekbar. -->
            <AutoAdvanceModal />
          </div>
        </main>

        <!-- Chat -->
        <div v-if="showMobileChat" id="party-chat-panel"
          class="party-chat-panel w-auto min-w-0 min-h-0 overflow-hidden flex flex-col bg-(--bg-secondary) border-l border-(--border-subtle)"
          :class="{ hidden: showLibrary }" :style="chatAppearanceStyle">
          <div
            class="chat-header shrink-0 p-[var(--space-sm)_var(--space-md)] border-b border-[var(--border-subtle)] flex justify-between items-center bg-[var(--bg-secondary)]">
            <h3 class="m-0 text-[0.95rem] font-medium">{{ t('party.chat') }}</h3>
            <div class="flex items-center gap-[var(--space-sm)]">
              <button type="button"
                class="flex items-center gap-[var(--space-xs)] border-0 bg-transparent p-0 text-inherit cursor-pointer font-[inherit]"
                :title="showParticipants ? t('party.hide_participants') : t('party.show_participants')"
                :aria-expanded="showParticipants"
                :aria-label="showParticipants ? t('party.hide_participants') : t('party.show_participants')"
                @click="showParticipants = !showParticipants">
                <span
                  class="bg-[var(--accent-primary-dim)] text-[var(--accent-primary)] px-[0.55rem] py-[0.1rem] rounded-full text-[0.75rem] font-bold">{{
                    party.userCount }}</span>
                <span class="participant-arrow text-[0.7rem] text-text-muted transition-transform"
                  :class="{ 'rotate-180': showParticipants }">&#9662;</span>
              </button>
              <button class="chat-close-btn" type="button" @click="showMobileChat = false"
                :title="t('party.close_chat')" :aria-label="t('party.close_chat')">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"
                  stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </div>
          </div>
          <div v-if="showParticipants"
            class="shrink-0 max-h-[40%] overflow-y-auto border-b border-[var(--border-subtle)] p-[var(--space-xs)_var(--space-md)] bg-[var(--bg-surface)]">
            <div class="flex">
              <button
                class="inline-flex items-center justify-center gap-6 px-7 py-[7px] text-[13px] font-medium text-text-primary bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-[5px] cursor-pointer whitespace-nowrap transition hover:bg-[var(--bg-surface-hover)] border-[var(--border-hover)] btn-ghost btn-small"
                @click.stop="showAvatarModal = true">
                {{ t('party.my_avatar') }}
              </button>
            </div>
            <div v-for="user in party.users" :key="user"
              class="flex items-center gap-[var(--space-sm)] p-[var(--space-xs)_0] text-[0.85rem] text-text-secondary"
              :class="{ 'text-[var(--accent-primary)] font-bold': user === party.username }">
              <img :src="avatarSrc(user)" class="w-[22px] h-[22px] rounded-full shrink-0" :alt="user" />
              <span>{{ user }}</span>
              <span v-if="user === party.username" class="font-normal text-[0.75rem] text-text-muted">{{ t('party.you')
                }}</span>
            </div>
          </div>

          <div
            ref="chatMessagesEl"
            class="chat-messages flex-1 min-h-0 overflow-y-auto p-[var(--space-sm)_var(--space-md)] font-[family-name:var(--chat-font-family,var(--font-sans))] text-[length:var(--chat-font-size,14px)] leading-[1.5)] bg-[var(--bg-deep)]"
            role="status" aria-live="polite" aria-relevant="additions text">
            <div v-for="(msg, i) in chatMessages" :key="i"
              :class="['mb-[var(--space-xs)] px-[var(--space-xs)]', { 'system-msg': msg.system }]">
              <template v-if="msg.system">
                <div class="flex justify-center px-[var(--space-xs)]">
                  <div
                    class="inline-flex items-center gap-6 p-1 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-full text-text-muted text-[0.88em] font-medium max-w-full text-center">
                    <svg class="text-[var(--accent-primary)] shrink-0" viewBox="0 0 24 24" width="12" height="12"
                      fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
                      aria-hidden="true">
                      <polyline points="20 6 9 17 4 12" />
                    </svg>
                    <span>{{ msg.message }}</span>
                  </div>
                </div>
              </template>
              <template v-else>
                <div class="flex items-end gap-[var(--space-sm)]"
                  :class="{ 'justify-end': msg.username === party.username }">
                  <img v-if="msg.username !== party.username" :src="chatAvatarSrc(msg)"
                    class="w-[28px] h-[28px] mt-[1px] rounded-full shrink-0" :alt="msg.username" />
                  <div
                    class="flex flex-col gap-[2px] px-2 py-1 rounded-[var(--radius-md)] max-w-[75%] min-w-0 break-words text-inherit"
                    :class="{ 'bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-bl-[var(--radius-sm)]': msg.username !== party.username, 'bg-[var(--accent-primary-dim)] border border-[var(--border-accent)] rounded-br-[var(--radius-sm)]': msg.username === party.username }">
                    <strong class="text-[0.88em] font-bold"
                      :class="{ 'text-[var(--accent-primary)]': msg.username !== party.username, 'text-[var(--accent-secondary)]': msg.username === party.username }">{{
                        msg.username }}</strong>
                    <span>{{ msg.message }}</span>
                  </div>
                  <img v-if="msg.username === party.username" :src="chatAvatarSrc(msg)"
                    class="w-[28px] h-[28px] mt-[1px] rounded-full shrink-0" :alt="msg.username" />
                </div>
              </template>
            </div>
          </div>
          <div
            class="chat-composer-wrap shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-secondary)] p-[var(--space-sm)]">
            <div
              class="chat-composer flex items-center gap-2 bg-[var(--bg-surface)] p-1.5 rounded-[5px] border border-[var(--border-subtle)] transition">
              <input v-model="chatInput" @keypress.enter="sendChat" :placeholder="t('party.type_a_message')"
                class="chat-composer-input flex-1 min-w-0 p-2 bg-transparent border-0 font-[family-name:var(--chat-font-family,var(--font-sans))] text-[length:var(--chat-font-size,14px)] text-text-primary outline-none" />
              <button @click="sendChat"
                class="chat-send-btn rounded-[5px] grid p-2.5 bg-accent place-items-center text-[var(--bg-deep)] border-0 shrink-0 cursor-pointer transition hover:bg-[#7b9fd4] disabled:opacity-45 disabled:cursor-not-allowed"
                :title="t('party.send')" :aria-label="t('party.send_message')" :disabled="chatRateLimitRetryAfter > 0">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5"
                  stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <line x1="22" y1="2" x2="11" y2="13" />
                  <polygon points="22 2 15 22 11 13 2 9 22 2" />
                </svg>
              </button>
            </div>

            <p v-if="chatRateLimitError" class="text-[var(--color-danger)]" role="alert">
              {{ chatRateLimitError }}
              <span v-if="chatRateLimitRetryAfter > 0">
                {{ t('party.retry_in_sentence', { count: chatRateLimitRetryAfter }) }}
              </span>
            </p>
            <div v-if="chatUnsentDrafts.length" class="flex flex-wrap items-center gap-1 mt-[1px] text-[0.78rem]">
              <span class="text-[var(--text-muted)]">{{ t('party.not_sent_tap_to_restore') }}</span>
              <button v-for="(draft, index) in chatUnsentDrafts" :key="`${index}-${draft}`" type="button"
                class="max-w-full overflow-hidden text-ellipsis whitespace-nowrap px-2 py-0.5 border border-white/20 rounded-full bg-white/[0.06] text-inherit cursor-pointer disabled:cursor-not-allowed disabled:opacity-55"
                :disabled="!!chatInput" :title="draft" @click="restoreChatDraft(index)">
                {{ draft }}
              </button>
            </div>
          </div>
        </div>
        <button v-if="showMobileChat" class="hidden" :aria-label="t('party.close_chat')"
          @click="showMobileChat = false" />
      </div>
    </div>
  </div>

  <!-- Version Modal -->
  <div v-if="showVersionModal"
    class="modal-overlay fixed inset-0 flex items-center justify-center bg-black/75 z-[1000]"
    @click.self="showVersionModal = false">
    <div
      class="max-w-[420px] w-[90%] p-[var(--space-xl)] text-center bg-[var(--bg-glass)] border border-[var(--border-subtle)] rounded-[var(--radius-md)]">
      <div class="flex justify-between items-center mb-[var(--space-md)]">
        <h2 class="m-0 text-[1.1rem]">Emby Watch Party</h2>
        <span class="text-accent">{{ t('party.by') }} <a href="https://github.com/oratorian" target="_blank"
            rel="noopener noreferrer">Oratorian</a></span>
        <button @click="showVersionModal = false"
          class="inline-flex items-center justify-center gap-6 px-7 py-[7px] text-[13px] font-medium text-text-secondary border border-transparent rounded-[5px] cursor-pointer whitespace-nowrap transition hover:text-text-primary hover:bg-[var(--bg-surface)]">{{
            t('party.close') }}</button>
      </div>
      <div class="py-[var(--space-md)]">
        <div class="text-[2rem] font-bold font-mono">v{{ versionInfo.version }}</div>
        <div class="text-text-secondary text-[1rem] mt-[var(--space-xs)]">"{{ versionInfo.codename }}"</div>
      </div>
      <div
        class="mt-[var(--space-md)] pt-[var(--space-md)] border-t border-[var(--border-subtle)] text-[0.85rem] flex justify-center gap-[var(--space-sm)] flex-wrap">
        <a href="https://github.com/Oratorian/emby-watchparty" target="_blank" rel="noopener">GitHub</a>
        <span class="text-text-muted">&middot;</span>
        <a href="https://discord.gg/RWUpxq9xsA" target="_blank" rel="noopener">Discord</a>
        <span class="text-text-muted">&middot;</span>
        <a href="https://ko-fi.com/jedziah" target="_blank" rel="noopener">Ko-fi</a>
        <span class="text-text-muted">&middot;</span>
        <router-link to="/version" @click="showVersionModal = false">{{ t('party.full_version_info') }}</router-link>
      </div>
    </div>
  </div>

  <!-- Leaving the party happens only after this confirmation, whether the
       viewer pressed Leave or navigated away from the party. -->
  <LeavePartyConfirmModal v-if="showLeaveConfirm" @confirm="confirmLeave" @cancel="cancelLeave" />

  <!-- Late-joiner vote modal (existing users) -->
  <JoinVoteModal />

  <!-- Late-joiner waiting room (the joiner themselves) -->
  <JoinWaitingRoom />

  <!-- Avatar setup / recovery -->
  <AvatarSetupModal v-if="showAvatarModal" @close="showAvatarModal = false" />

  <!-- Multi-version picker. Pops up only when the host clicked a
       library item with more than one Emby alternate source. -->
  <VersionPickerModal v-if="versionPickerState" :item-name="versionPickerState.item.Name"
    :versions="versionPickerState.versions" @select="onVersionPick" @cancel="onVersionPickCancel" />

  <!-- Resume-from-last-position prompt. Pops up when the host clicked
       a library item that has UserData.PlaybackPositionTicks > 0 and
       Played === false; intercepts the select flow long enough for
       the host to choose Resume vs Start over before the multi-version
       picker (if any) and the actual select_video emit. -->
  <ResumePromptModal v-if="resumePromptState" :title="resumePromptState.item.Name"
    :resume-seconds="resumePromptState.resumeSeconds" :run-time-seconds="resumePromptState.runTimeSeconds"
    @resume="onResume" @start-over="onStartOver" @cancel="onResumeCancel" />

  <!-- Become host (any party member can promote themselves) -->
  <EmbyLoginModal v-if="showBecomeHostModal" :title="t('party.login_to_become_host')"
    :description="t('party.host_description', { provider: auth.mediaServerName })" :provider-name="auth.mediaServerName"
    :submit-label="t('party.become_host')" :busy="becomeHostBusy" :error-message="becomeHostError"
    @submit="submitBecomeHost" @cancel="showBecomeHostModal = false" />

  <!-- Admin panel modal. Mounted over PartyView so the router does NOT
       unmount VideoPlayer / the HLS.js instance, which would otherwise
       restart the local stream from the transcode's original offset.
       See onUnmounted comment above for the sibling rationale. -->
  <div v-if="showAdminModal"
    class="fixed inset-0 flex items-center justify-center bg-[rgba(0,0,0,0.7)] p-[var(--space-lg)] z-[10000]"
    @click.self="showAdminModal = false">
    <div ref="adminModalShellRef"
      class="relative w-full max-w-[1100px] max-h-[90vh] flex flex-col rounded-[var(--radius-lg)] outline-none"
      role="dialog" aria-modal="true" :aria-label="t('party.admin_panel')" tabindex="-1"
      @keydown.capture="handleAdminModalKeydown">
      <div
        class="flex items-center justify-between p-[var(--space-md)_var(--space-lg)] border-b border-[var(--border-subtle)] flex-shrink-0">
        <h2 class="m-0">{{ t('party.admin_panel') }}</h2>
        <button type="button"
          class="inline-flex items-center justify-center gap-6 px-7 py-[7px] text-[13px] font-medium text-text-secondary border border-transparent rounded-[5px] cursor-pointer whitespace-nowrap transition hover:text-text-primary hover:bg-[var(--bg-surface)] btn-small btn-ghost"
          :aria-label="t('party.close_admin_panel')" @click="showAdminModal = false">{{ t('party.close') }}</button>
      </div>
      <div class="p-[var(--space-lg)] overflow-y-auto flex-1">
        <AdminPanel @unauthorized="showAdminModal = false" />
      </div>
    </div>
  </div>
</template>

<style scoped>
@reference "../assets/main.css";

/* Rules migrated to template utilities; keep only non-utility selectors/complex states. */
.party-gone p {
  @apply text-text-secondary leading-[1.5];
}

.party-gone-countdown {
  font-variant-numeric: tabular-nums;
}

.chat-unsent {
  @apply flex flex-wrap items-center gap-1 mt-1 text-[0.78rem];
}

.chat-unsent-label {
  color: var(--text-muted);
}

.chat-unsent-chip {
  @apply max-w-full overflow-hidden text-ellipsis whitespace-nowrap px-2 py-0.5 border border-white/20 rounded-full bg-white/[0.06] text-inherit cursor-pointer;
}

.chat-unsent-chip:disabled {
  @apply cursor-not-allowed opacity-55;
}


.party-header {
  @apply grid items-center gap-4 px-5 py-2.5 bg-[var(--bg-glass)] border-b border-[var(--border-subtle)] z-10 min-w-0;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
}

.header-brand {
  @apply flex items-center gap-3.5 min-w-0;
}

.brand {
  @apply inline-flex items-center gap-2.5 p-0 border-0 bg-transparent text-inherit cursor-pointer min-w-0 no-underline;
}

.brand-mark {
  @apply w-9 h-9 rounded-[11px] inline-flex items-center justify-center border border-white/[0.08] shrink-0 overflow-hidden;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25), inset 0 1px 0 rgba(255, 255, 255, 0.15);
  background: var(--bg-surface);
  transition: transform 150ms ease, box-shadow 150ms ease, color 150ms ease;
}

.brand-mark-img {
  @apply w-full h-full object-cover block saturate-[1.05] brightness-[1.02];
}

.brand:hover .brand-mark {
  @apply -translate-y-px;
  box-shadow: 0 6px 16px rgba(0, 0, 0, 0.35), 0 0 0 1px rgba(123, 159, 212, 0.25), inset 0 1px 0 rgba(255, 255, 255, 0.2);
}

.header-meta {
  @apply flex items-center gap-2.5 min-w-0;
}

.party-pill {
  @apply relative inline-flex items-center gap-2 px-2.5 py-1.5 text-[12px] bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-[5px] cursor-pointer whitespace-nowrap transition;
}

.party-pill:hover {
  @apply bg-[var(--bg-surface-hover)] border-[var(--border-hover)];
}

.party-pill-label {
  @apply text-text-muted font-medium;
}

.party-pill-code {
  @apply font-mono text-[12px] font-semibold text-text-primary;
}

.party-pill-copy {
  @apply inline-flex items-center justify-center text-text-muted ml-0.5 transition-colors;
}

.party-pill:hover .party-pill-copy {
  @apply text-text-secondary;
}

.party-pill-status {
  @apply absolute w-px h-px overflow-hidden;
  clip: rect(0 0 0 0);
}

.party-pill.is-copied {
  border-color: rgba(52, 211, 153, 0.4);
}

.party-pill.is-copied .party-pill-copy,
.party-pill.is-copied .party-pill-code {
  @apply text-accent-green;
}

.party-pill.is-failed {
  border-color: rgba(244, 63, 94, 0.4);
}

.party-pill.is-failed .party-pill-copy,
.party-pill.is-failed .party-pill-code {
  color: #fb7185;
}

.host-badge {
  @apply text-[12px] text-text-muted whitespace-nowrap overflow-hidden text-ellipsis max-w-[220px];
}

.header-status {
  @apply flex items-center justify-center gap-2.5 min-w-0;
}

.viewer-chip {
  @apply inline-flex items-center gap-2 text-[12px] text-text-muted;
}

.viewer-avatars {
  @apply inline-flex items-center;
}

.av {
  @apply w-[26px] h-[26px] rounded-full border-2 border-bg-primary -ml-1.5 inline-flex items-center justify-center object-cover shrink-0 text-[10px] font-bold text-white;
  background: var(--accent-primary);
}

.av:first-child {
  @apply ml-0;
}

.av-more {
  background: var(--accent-primary);
}

.header-actions {
  @apply flex items-center justify-end gap-2 min-w-0;
}

.chip-btn {
  @apply inline-flex items-center gap-1.5 px-3.5 py-[7px] text-[13px] font-medium text-text-primary bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-[5px] cursor-pointer whitespace-nowrap transition;
}

.chip-btn:hover {
  @apply bg-[var(--bg-surface-hover)] border-[var(--border-hover)];
}

.chip-btn:disabled {
  @apply opacity-55 cursor-not-allowed;
}

.chip-btn-primary-action {
  @apply bg-[var(--accent-primary-dim)] text-accent;
  border-color: rgba(123, 159, 212, 0.25);
}

.chip-btn-primary-action:hover:not(:disabled) {
  background: rgba(123, 159, 212, 0.22);
  border-color: rgba(123, 159, 212, 0.4);
  box-shadow: none;
}

.chip-btn-warn {
  @apply bg-[var(--accent-amber-dim)] text-accent-amber;
  border-color: rgba(251, 191, 36, 0.25);
}

.chip-btn-warn:hover {
  background: rgba(251, 191, 36, 0.2);
}

.header-utility {
  @apply inline-flex items-center gap-0.5 ml-1;
}

.ico-btn {
  @apply w-[34px] h-[34px] inline-flex items-center justify-center p-0 bg-transparent border border-transparent rounded-lg text-text-muted cursor-pointer transition;
}

.ico-btn:hover {
  @apply text-text-primary bg-[var(--bg-surface)] border-[var(--border-subtle)];
}

.ico-btn-active {
  @apply text-accent;
}

.btn-leave {
  @apply inline-flex items-center gap-1.5 px-2.5 py-[7px] ml-1.5 text-[13px] font-medium text-[#fb7185] bg-transparent border border-transparent rounded-[5px] cursor-pointer whitespace-nowrap transition;
}

.btn-leave:hover {
  background: rgba(244, 63, 94, 0.1);
  border-color: rgba(244, 63, 94, 0.2);
}

.mobile-library-header {
  @apply hidden;
}

.mobile-library-btn {
  @apply border-0 bg-transparent text-accent text-[0.85rem] font-semibold px-2 py-1.5 rounded-[var(--radius-sm)] cursor-pointer whitespace-nowrap;
}

.mobile-library-btn:hover {
  @apply bg-[var(--bg-surface)];
}

.mobile-library-btn:focus-visible {
  outline: 2px solid var(--accent-primary);
  outline-offset: 2px;
}

.mobile-library-location {
  @apply min-w-0 flex-1 text-center text-[0.8rem] text-text-secondary whitespace-nowrap overflow-hidden text-ellipsis;
}

.party-content {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  flex: 1;
  min-height: 0;
  overflow: hidden;
  position: relative;
}

/* ─── Library Panel ─── */
.library-panel {
  min-width: 0;
  min-height: 0;
  background: var(--bg-primary);
  border-right: 1px solid var(--border-subtle);
  overflow-y: auto;
  padding: var(--space-md);
  overflow-anchor: auto;
}

/* ─── Video Area ─── */
.video-area {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  min-height: 0;
  background: var(--bg-deep);
}

/* Browsing takes the player's place without unmounting its active stream. */
.library-open .video-and-chat,
.library-open .video-area {
  display: none;
}

.no-video {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-md);
  padding: var(--space-2xl) var(--space-md);
}

.no-video h2 {
  color: var(--text-secondary);
  font-weight: 400;
}

.no-video p {
  color: var(--text-muted);
}

.video-selection-screen {
  @apply relative flex-1 min-h-0 flex items-center overflow-hidden bg-bg-deep bg-center bg-cover bg-no-repeat;
  --selection-backdrop: none;
  isolation: isolate;
  background-image: var(--selection-backdrop);
}

.video-selection-shade {
  @apply absolute inset-0 -z-[1];
  background: linear-gradient(90deg, rgba(6, 7, 13, .98) 0%, rgba(6, 7, 13, .82) 48%, rgba(6, 7, 13, .45) 100%), linear-gradient(0deg, rgba(6, 7, 13, .9), transparent 55%);
}

.video-selection-content {
  @apply w-full max-w-[940px] grid items-center;
  gap: clamp(24px, 5vw, 64px);
  padding: clamp(28px, 6vw, 80px);
  grid-template-columns: minmax(150px, 250px) minmax(0, 1fr);
}

.video-selection-poster {
  @apply w-full aspect-[2/3] object-cover rounded-[5px] bg-white/[0.06];
  box-shadow: 0 24px 70px rgba(0, 0, 0, .55);
}

.video-selection-copy {
  @apply min-w-0;
}

.video-selection-copy h2 {
  @apply mt-1 mb-3 text-text-primary leading-[1.02];
  font-size: clamp(2rem, 5vw, 4.5rem);
  text-wrap: balance;
}

.video-selection-series {
  @apply m-0 text-accent text-[0.85rem] font-bold uppercase;
}

.video-selection-meta {
  @apply flex flex-wrap gap-x-[18px] gap-y-2 text-text-secondary;
}

.video-selection-meta span+span::before {
  content: '•';
  margin-right: 18px;
  color: var(--text-muted);
}

.video-selection-status {
  @apply flex items-center gap-3 mt-[30px] text-text-primary text-[1.05rem] font-semibold;
}

.video-selection-status .spinner {
  @apply w-[22px] h-[22px] border-[3px] border-white/25 border-t-accent rounded-full animate-[spin_.8s_linear_infinite];
}

.video-selection-slow,
.video-selection-waiting {
  @apply mt-3 mb-0 text-text-muted;
}

.video-selection-cancel {
  @apply mt-5 p-0 text-text-secondary bg-transparent border-0 border-b border-current cursor-pointer;
}

.video-selection-cancel:hover {
  @apply text-text-primary;
}

.video-selection-error {
  @apply mt-7 mb-0 text-[#ffb4b4] text-[1.05rem];
}

.video-selection-actions {
  @apply flex flex-wrap gap-3 mt-[22px];
}

.video-selection-issue {
  @apply flex items-center justify-between gap-4 px-4 py-2.5 text-[#ffe3b0] border-b;
  border-color: rgba(255, 190, 90, .35);
  background: rgba(114, 67, 0, .92);
}

.video-selection-issue button {
  @apply text-inherit bg-transparent border border-current rounded-[7px] px-2.5 py-[5px] cursor-pointer;
}

.video-selection-issue-actions {
  @apply flex gap-2 shrink-0;
}

.video-selection-screen:focus {
  outline: none;
}

.video-selection-screen:focus-visible {
  outline: 2px solid var(--accent, #5ee7f7);
  outline-offset: -4px;
}

.video-selection-poster-empty {
  @apply block;
}

.video-selection-backdrop-probe {
  @apply absolute w-px h-px opacity-0 pointer-events-none;
}

@media (max-width: 680px) {
  .video-selection-content {
    grid-template-columns: 108px minmax(0, 1fr);
    gap: 20px;
    padding: 24px 18px;
  }

  .video-selection-copy h2 {
    font-size: clamp(1.7rem, 8vw, 2.6rem);
  }

  .video-selection-meta span+span::before {
    display: none;
  }
}

.video-wrapper {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.ready-check-overlay {
  @apply absolute inset-0 z-10 flex items-center justify-center bg-black/70;
}

.ready-check-box {
  @apply text-center text-white p-6;
}

.ready-check-box .spinner {
  @apply inline-block w-8 h-8 border-[3px] border-white/30 border-t-white rounded-full animate-[spin_0.8s_linear_infinite] mb-2;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.ready-check-box ul {
  @apply list-none p-0 mt-2;
}

.ready-check-box li.ready {
  color: var(--color-success, #4caf50);
}

.ready-check-box li.waiting {
  @apply text-text-muted;
}

.video-info {
  padding: var(--space-sm) var(--space-md);
  /* Same glass surface as the controls strip directly above and the
     library / chat / topbar on either side. */
  background: rgba(11, 14, 28, 0.55);
  border-top: 1px solid var(--border-subtle);
}

.video-info h3 {
  margin: 0 0 var(--space-xs);
  font-size: 1rem;
}

.video-overview {
  font-size: 0.9rem;
  color: var(--text-primary);
  opacity: 0.75;
  margin: 0;
  max-height: 2.5em;
  overflow: hidden;
  line-height: 1.4;
}

/* ─── Chat Panel ─── */
.chat-panel {
  position: relative;
  width: auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-primary);
  border-left: 1px solid var(--border-subtle);
}

.chat-resize-handle {
  position: absolute;
  inset: 0 auto 0 -6px;
  width: 12px;
  z-index: 2;
  cursor: col-resize;
  touch-action: none;
}

.chat-resize-handle::after {
  content: '';
  position: absolute;
  top: calc(50% - 24px);
  left: 4px;
  width: 3px;
  height: 48px;
  border-radius: 3px;
  background: var(--border-subtle);
}

.chat-resize-handle:hover::after,
.chat-resize-handle:focus-visible::after,
.is-chat-resizing .chat-resize-handle::after {
  background: var(--accent-primary);
}

.chat-resize-handle:focus-visible {
  outline: 2px solid var(--accent-primary);
  outline-offset: -2px;
}

.is-chat-resizing,
.is-chat-resizing :deep(*) {
  cursor: col-resize !important;
  user-select: none;
}

.chat-header {
  padding: var(--space-sm) var(--space-md);
  border-bottom: 1px solid var(--border-subtle);
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.chat-header h3 {
  margin: 0;
  font-size: 0.95rem;
  font-weight: 500;
}

.chat-header-actions {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
}

.participant-toggle {
  display: flex;
  align-items: center;
  gap: var(--space-xs);
  border: 0;
  background: transparent;
  padding: 0;
  color: inherit;
  cursor: pointer;
  font: inherit;
}

.participant-toggle:hover .participant-count-badge {
  box-shadow: 0 0 0 3px var(--accent-primary-dim);
}

.participant-toggle:focus-visible {
  outline: 2px solid var(--accent-primary);
  outline-offset: 3px;
  border-radius: var(--radius-full);
}

.participant-count-badge {
  background: var(--accent-primary-dim);
  color: var(--accent-primary);
  padding: 0.1rem 0.55rem;
  border-radius: var(--radius-full);
  font-size: 0.75rem;
  font-weight: 600;
}

.participant-arrow {
  font-size: 0.7rem;
  color: var(--text-muted);
  transition: transform var(--transition-fast);
}

.participant-arrow.open {
  transform: rotate(180deg);
}

.chat-close-btn {
  display: none;
  background: transparent;
  color: var(--text-secondary);
  border: 1px solid var(--border-subtle);
  border-radius: 5px;
  padding: 5px;
  width: 30px;
  height: 30px;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  font-family: var(--font-sans);
  cursor: pointer;
  transition: background var(--transition-fast), border-color var(--transition-fast), color var(--transition-fast);
}

.chat-close-btn:hover {
  background: var(--bg-surface);
  border-color: var(--border-hover);
  color: var(--text-primary);
}

.participant-list {
  border-bottom: 1px solid var(--border-subtle);
  padding: var(--space-xs) var(--space-md);
  background: var(--bg-surface);
}

.participant-item {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  padding: var(--space-xs) 0;
  font-size: 0.85rem;
  color: var(--text-secondary);
}

.participant-self {
  color: var(--accent-primary);
  font-weight: 600;
}

.you-label {
  font-weight: 400;
  font-size: 0.75rem;
  color: var(--text-muted);
}

.chat-messages {
  flex: 1;
  overflow-y: auto;
  padding: var(--space-sm) var(--space-md);
  font-family: var(--chat-font-family, var(--font-sans));
  font-size: var(--chat-font-size, 14px);
  line-height: 1.5;
}

.chat-msg {
  margin-bottom: var(--space-xs);
  padding: var(--space-xs) 0;
}

.msg-bubble-row {
  display: flex;
  align-items: flex-end;
  gap: var(--space-sm);
}

.msg-bubble-row.msg-self {
  justify-content: flex-end;
}

.msg-bubble {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: var(--space-sm) var(--space-md);
  border-radius: var(--radius-md);
  max-width: 75%;
  min-width: 0;
  word-break: break-word;
  font-size: inherit;
}

.bubble-other {
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-bottom-left-radius: var(--radius-sm);
}

.bubble-self {
  background: var(--accent-primary-dim);
  border: 1px solid var(--border-accent);
  border-bottom-right-radius: var(--radius-sm);
}

.msg-bubble strong {
  font-size: 0.88em;
  font-weight: 600;
}

.bubble-other strong {
  color: var(--accent-primary);
}

.bubble-self strong {
  color: var(--accent-secondary);
}

/* Avatars */
.avatar {
  border-radius: var(--radius-full);
  flex-shrink: 0;
}

.avatar-sm {
  width: 22px;
  height: 22px;
}

.avatar-chat {
  width: 28px;
  height: 28px;
  margin-top: 1px;
}

/* System message: centered pill bubble with a cyan icon. The outer
   .chat-msg row is normally left-aligned for user messages; the inline
   flex on .sys-msg + align-self:center inside a flex column keeps the
   pill centred within the message stream regardless. */
.system-msg {
  display: flex;
  justify-content: center;
  padding: var(--space-xs) 0;
}

.sys-msg {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-full);
  color: var(--text-muted);
  font-size: 0.88em;
  font-weight: 500;
  max-width: 100%;
  text-align: center;
}

.sys-msg svg {
  color: var(--accent-primary);
  flex-shrink: 0;
}

.chat-input {
  padding: var(--space-sm) var(--space-md);
  border-top: 1px solid var(--border-subtle);
}

/* Unified composer pill: emoji trigger on the left, bare input in the
   middle, gradient send button on the right. Focus-within lifts the
   surface and adds a cyan ring so the whole pill reads as one focused
   element rather than three competing controls. */
.chat-composer {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 6px 5px 8px;
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: 5px;
  transition: background var(--transition-fast), border-color var(--transition-fast), box-shadow var(--transition-fast);
}

.chat-composer:focus-within {
  background: var(--bg-surface-hover);
  border-color: rgba(123, 159, 212, 0.4);
  box-shadow: 0 0 0 3px rgba(123, 159, 212, 0.08);
}

/* The global input rule has several type exclusions. The panel ID keeps
   these composer overrides stronger without changing other form controls. */
#party-chat-panel .chat-composer-input {
  flex: 1;
  min-width: 0;
  /* Override the global input chip styling -- the surface/border live
     on the composer pill now, the input itself is bare. */
  padding: 6px 4px;
  background: none;
  border: 0;
  border-radius: 0;
  font-family: var(--chat-font-family, var(--font-sans));
  font-size: var(--chat-font-size, 14px);
  color: var(--text-primary);
}

#party-chat-panel .chat-composer-input:focus {
  background: none;
  border: 0;
  box-shadow: none;
}

.chat-composer-send {
  width: 30px;
  height: 30px;
  border-radius: 5px;
  display: grid;
  place-items: center;
  background: var(--accent-primary);
  color: var(--bg-deep);
  border: 0;
  box-shadow: 0 2px 8px rgba(123, 159, 212, 0.3);
  cursor: pointer;
  flex-shrink: 0;
  transition: transform var(--transition-fast), box-shadow var(--transition-fast);
}

.chat-composer-send:hover {
  transform: translateY(-1px);
  box-shadow: 0 4px 12px rgba(123, 159, 212, 0.4);
}

.chat-composer-send:active {
  transform: translateY(0);
}

.chat-composer-send:disabled {
  opacity: 0.45;
  cursor: not-allowed;
  transform: none;
  box-shadow: none;
}

/* ─── Version Modal ─── */
.version-modal {
  max-width: 420px;
  width: 90%;
  padding: var(--space-xl);
  text-align: center;
}

.version-modal-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: var(--space-md);
}

.version-modal-header h2 {
  font-size: 1.1rem;
  margin: 0;
}

.version-modal-body {
  padding: var(--space-md) 0;
}

.version-number {
  font-size: 2rem;
  font-weight: 700;
  font-family: var(--font-mono);
}

.version-codename-display {
  color: var(--accent-secondary);
  font-size: 1rem;
  margin-top: var(--space-xs);
}

.version-modal-links {
  margin-top: var(--space-md);
  padding-top: var(--space-md);
  border-top: 1px solid var(--border-subtle);
  font-size: 0.85rem;
  display: flex;
  justify-content: center;
  gap: var(--space-sm);
  flex-wrap: wrap;
}

.version-modal-links .dot {
  color: var(--text-muted);
}

.chat-backdrop {
  display: none;
}

/* Browser zoom and compact desktop windows can leave fewer than 1,100
   CSS pixels even on a physically large monitor. A permanent 320px chat
   column then starves the player and makes the controls wrap vertically.
   Use the existing chat drawer at this intermediate breakpoint while
   retaining the normal desktop library layout. */
@media (max-width: 1280px) {
  .party-header {
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas:
      "brand actions"
      "status actions";
    align-items: start;
  }

  .header-brand {
    grid-area: brand;
  }

  .header-status {
    grid-area: status;
    justify-content: flex-start;
  }

  .header-actions {
    grid-area: actions;
    justify-content: flex-end;
  }

  .chat-resize-handle {
    display: none;
  }

  .brand-name {
    display: none;
  }
}

.header-actions {
  position: relative;
}

.header-menu-toggle {
  display: inline-flex;
  width: 34px;
  height: 34px;
  align-items: center;
  justify-content: center;
  padding: 0;
  background: transparent;
  border: 1px solid var(--border-subtle);
  border-radius: 5px;
  color: var(--text-muted);
  cursor: pointer;
}

.header-menu-backdrop {
  display: block;
  position: fixed;
  inset: 0;
  z-index: 20;
}

.header-actions-main {
  display: none;
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  z-index: 30;
  min-width: 220px;
  padding: 10px;
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
  background: rgba(11, 14, 28, 0.96);
  border: 1px solid var(--border-subtle);
  border-radius: 5px;
  box-shadow: var(--shadow-lg);
}

.header-actions-main.header-actions-main-open {
  display: flex;
}

.header-actions-main>.inline-flex {
  width: 100%;
  justify-content: flex-start;
}

.header-menu-watchers {
  display: block;
  padding: 4px 2px 8px;
  font-size: 12px;
  color: var(--text-muted);
  border-bottom: 1px solid var(--border-subtle);
}

.chat-close-btn {
  display: inline-flex;
}

.video-and-chat {
  display: flex;
  flex-direction: row;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.video-area :deep(.video-player) {
  flex: 1 1 0%;
  min-height: 0;
  width: 100%;
  height: 100%;
}

#party-chat-panel {
  flex: 0 0 auto;
  width: clamp(280px, var(--chat-panel-width, 360px), 42vw);
  height: 100%;
  min-width: 0;
  min-height: 0;
  border-left: 1px solid var(--border-subtle);
  border-top: 0;
}

@media (max-width: 760px) {
  .video-and-chat {
    flex-direction: column;
  }

  .video-area {
    flex: 0 0 auto;
    width: 100%;
    aspect-ratio: 16 / 9;
    min-height: min(140px, 40%);
    max-height: 45%;
  }

  .chat-hidden .video-area {
    flex: 1 1 0%;
    aspect-ratio: auto;
    min-height: 0;
    max-height: none;
  }

  .library-open .party-header {
    display: none;
  }

  .leave-label {
    display: none;
  }

  .mobile-library-header {
    display: flex;
    align-items: center;
    gap: var(--space-sm);
    flex-shrink: 0;
    min-height: calc(52px + var(--safe-top));
    padding: var(--safe-top) max(var(--space-sm), var(--safe-right)) 0 max(var(--space-sm), var(--safe-left));
    background: rgba(11, 14, 28, 0.92);
    border-bottom: 1px solid var(--border-subtle);
    z-index: 10;
  }

  .mobile-library-btn {
    flex-shrink: 0;
    min-height: 36px;
    padding: 6px 10px;
    border: 1px solid var(--border-subtle);
    border-radius: 5px;
    background: var(--bg-surface);
    color: var(--text-primary);
    font: 600 12px var(--font-sans);
    cursor: pointer;
  }

  .mobile-library-location {
    min-width: 0;
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-align: center;
    color: var(--text-secondary);
    font-size: 12px;
  }

  .library-panel {
    width: 100%;
    min-width: 0;
    height: 100%;
    overflow-x: hidden;
    border-right: 0;
  }

  #party-chat-panel {
    flex: 1 1 0%;
    width: 100%;
    max-width: none;
    height: auto;
    min-height: 0;
    border-left: 0;
    border-top: 1px solid var(--border-subtle);
  }

  .chat-composer-wrap {
    padding-bottom: max(var(--space-sm), var(--safe-bottom));
  }
}

/* Admin Panel Modal. z-index 10000 sits above every existing modal
   (JoinWaitingRoom at 9500 is the current ceiling) and leaves the
   10000-19999 band reserved for admin-context sub-modals. */
.admin-modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.7);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-lg);
  z-index: 10000;
}

.admin-modal-shell {
  position: relative;
  width: 100%;
  max-width: 1100px;
  max-height: 90vh;
  display: flex;
  flex-direction: column;
  border-radius: var(--radius-lg);
  outline: none;
}

.admin-modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--space-md) var(--space-lg);
  border-bottom: 1px solid var(--border-subtle);
  flex-shrink: 0;
}

.admin-modal-header h2 {
  margin: 0;
}

.admin-modal-body {
  padding: var(--space-lg);
  overflow-y: auto;
  flex: 1 1 auto;
}
</style>
