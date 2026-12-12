<script setup lang="ts">
import { computed, ref, watch, onMounted, onBeforeUnmount } from 'vue'
import Hls from 'hls.js'
import { t } from '@/i18n'
import { usePartyStore } from '@/stores/party'

const party = usePartyStore()

const props = defineProps<{
  streamUrl: string
  title: string
  playing: boolean
  // Media time at which this stream begins. For late joiners the backend
  // starts Emby transcoding at this position via StartTimeTicks, so the
  // resulting HLS stream's currentTime=0 corresponds to media position
  // streamOffset. HLS.js should NOT be told to seek to streamOffset --
  // that would double-offset and land at 2x the intended position.
  streamOffset?: number
  // Stream index of the viewer's selected text subtitle track, or null/-1
  // when subtitles are off. The track itself lives on the <video> element
  // (created by usePartyStream); VideoPlayer only paints its cues, in an
  // overlay it can lift clear of the control bar. See the subtitle overlay
  // section below.
  activeSubtitleIndex?: number | null
}>()

const emit = defineEmits<{
  play: []
  pause: []
  seeking: []
  seeked: [currentTime: number]
  timeupdate: [currentTime: number]
  ended: []
  ready: []
  'autoplay-blocked': []
}>()

const videoEl = ref<HTMLVideoElement | null>(null)
const rootEl = ref<HTMLElement | null>(null)
const settingsRootEl = ref<HTMLElement | null>(null)
const volumeGroupEl = ref<HTMLElement | null>(null)
const isBuffering = ref(false)
const isSyncing = ref(false)

// ─── Custom chrome state ────────────────────────────────────────────
// The native controls cannot be themed, so the player owns a small set
// of refs that mirror the media element and drive the glass control bar.
const isPlaying = ref(false)
const currentTime = ref(0)
const duration = ref(0)
const bufferedPercent = ref(0)
const volume = ref(1)
const isMuted = ref(false)
const isFullscreen = ref(false)
const controlsVisible = ref(true)
// Distance from the player's bottom edge to just above the control bar
// (bar height + its own bottom offset + a gap), measured from the live bar
// so the subtitle overlay clears it in inline, fullscreen and mobile
// layouts alike. Published to CSS as --controls-lift on the root element.
const controlsLift = ref(64)
const isScrubbing = ref(false)
const settingsOpen = ref(false)
const playbackRate = ref(1)
const volumePopoverOpen = ref(false)
const volumeDragging = ref(false)
// Last pointer type seen over the player. Clicks carry no pointerType, so
// onVideoClick needs this to tell a touch tap (reveal controls only) from
// a mouse click (toggle play). It must not gate auto-hide: touch follows
// the same hide timer as mouse, or the chrome stays up forever.
const lastPointerType = ref('mouse')

const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2]
const CONTROLS_HIDE_DELAY = 2600
const VOLUME_POPOVER_GRACE = 160
let hideTimer: ReturnType<typeof setTimeout> | null = null
let volumeCloseTimer: ReturnType<typeof setTimeout> | null = null

const hasDuration = computed(() => Number.isFinite(duration.value) && duration.value > 0)
const progressPercent = computed(() => {
  if (!hasDuration.value) return 0
  return Math.min(100, Math.max(0, (currentTime.value / duration.value) * 100))
})
const volumePercent = computed(() => (isMuted.value ? 0 : volume.value * 100))
const timelineStyle = computed(() => ({
  '--progress': `${progressPercent.value}%`,
  '--buffered': `${Math.max(progressPercent.value, bufferedPercent.value)}%`,
}))
const playerStyle = computed(() => ({
  '--controls-lift': `${controlsLift.value}px`,
}))
const currentTimeLabel = computed(() => formatTime(currentTime.value))
const durationLabel = computed(() => (hasDuration.value ? formatTime(duration.value) : '0:00'))

function formatTime(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '0:00'
  const total = Math.floor(value)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const pad = (part: number) => part.toString().padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`
}

function updateBuffered() {
  const video = videoEl.value
  const ranges = video?.buffered
  if (!video || !ranges || !ranges.length || !hasDuration.value) return
  let end = 0
  for (let index = 0; index < ranges.length; index += 1) {
    const start = ranges.start(index)
    const rangeEnd = ranges.end(index)
    if (start <= video.currentTime + 0.5 && video.currentTime <= rangeEnd + 0.5) {
      end = rangeEnd
      break
    }
  }
  if (!end) end = ranges.end(ranges.length - 1)
  bufferedPercent.value = Math.min(100, Math.max(0, (end / duration.value) * 100))
}

function syncFromVideo() {
  const video = videoEl.value
  if (!video) return
  if (!isScrubbing.value) currentTime.value = video.currentTime
  duration.value = Number.isFinite(video.duration) ? video.duration : 0
  volume.value = video.volume
  isMuted.value = video.muted || video.volume === 0
  playbackRate.value = video.playbackRate || 1
  isPlaying.value = !video.paused && !video.ended
  updateBuffered()
}

// ─── Control visibility ─────────────────────────────────────────────
function clearHideTimer() {
  if (hideTimer) {
    clearTimeout(hideTimer)
    hideTimer = null
  }
}

function scheduleHide() {
  clearHideTimer()
  if (!isPlaying.value || isScrubbing.value || settingsOpen.value || volumePopoverOpen.value) return
  hideTimer = setTimeout(() => {
    hideTimer = null
    // Re-check at fire time: scrubbing / an open settings or volume popover
    // / a pause since scheduling all keep the chrome up. Those paths each
    // reschedule on their own way out (onScrubEnd, the settingsOpen watcher,
    // closeVolumePopover), so dropping the hide here is safe.
    if (!isPlaying.value || isScrubbing.value || settingsOpen.value || volumePopoverOpen.value) {
      return
    }
    controlsVisible.value = false
  }, CONTROLS_HIDE_DELAY)
}

function showControls(pointerType: string | PointerEvent | FocusEvent | KeyboardEvent | Event | undefined = lastPointerType.value) {
  const resolved = typeof pointerType === 'string'
    ? pointerType
    : (pointerType as PointerEvent | undefined)?.pointerType || lastPointerType.value
  if (resolved) lastPointerType.value = resolved
  controlsVisible.value = true
  if (isPlaying.value) scheduleHide()
}

// ─── Playback actions ───────────────────────────────────────────────
let suppressNextVideoClick = false

function notePointerType(event: PointerEvent) {
  lastPointerType.value = event.pointerType || 'mouse'
}

function isTouchPointer(pointerType = lastPointerType.value) {
  return pointerType === 'touch' || pointerType === 'pen'
}

function togglePlay() {
  const video = videoEl.value
  if (!video) return
  showControls()
  if (video.paused || video.ended) {
    video.play().catch(() => {
      emit('autoplay-blocked')
    })
  } else {
    video.pause()
  }
}

function onVideoPointerDown(event: PointerEvent) {
  notePointerType(event)
  if (!isTouchPointer(event.pointerType)) return

  // On touch screens, the first tap should reveal controls instead of
  // immediately pausing playback for the whole party.
  if (!controlsVisible.value) {
    suppressNextVideoClick = true
    showControls()
    return
  }

  // When controls are already visible, keep taps from toggling playback;
  // pause/play is handled by the explicit control button.
  suppressNextVideoClick = true
  showControls()
}

function onVideoClick() {
  if (suppressNextVideoClick) {
    suppressNextVideoClick = false
    return
  }
  if (isTouchPointer()) {
    showControls()
    return
  }
  togglePlay()
}

function toggleMute() {
  const video = videoEl.value
  if (!video) return
  if (video.muted || video.volume === 0) {
    video.muted = false
    if (video.volume === 0) video.volume = 1
  } else {
    video.muted = true
  }
  syncFromVideo()
}

function onVolumeInput(event: Event) {
  const video = videoEl.value
  if (!video) return
  const value = Number((event.target as HTMLInputElement).value)
  video.volume = Math.min(1, Math.max(0, value))
  video.muted = video.volume === 0
  syncFromVideo()
}

function seekTo(seconds: number) {
  const video = videoEl.value
  if (!video || !Number.isFinite(seconds)) return
  const max = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : seconds
  video.currentTime = Math.max(0, Math.min(seconds, max))
  currentTime.value = video.currentTime
  showControls()
}

function seekBy(seconds: number) {
  const video = videoEl.value
  if (!video) return
  seekTo(video.currentTime + seconds)
}

function onTimelineInput(event: Event) {
  const value = Number((event.target as HTMLInputElement).value)
  seekTo(value)
}

function onScrubStart() {
  isScrubbing.value = true
  clearHideTimer()
  controlsVisible.value = true
}

function onScrubEnd() {
  isScrubbing.value = false
  scheduleHide()
}

// ─── Fullscreen + speed menu ────────────────────────────────────────
async function toggleFullscreen() {
  const root = rootEl.value
  if (!root) return
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen()
      return
    }
    if (root.requestFullscreen) {
      await root.requestFullscreen()
      return
    }
    const video = videoEl.value as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null
    video?.webkitEnterFullscreen?.()
  } catch {
    // Fullscreen can be denied by browser policy; keep the player usable.
  }
}

function onFullscreenChange() {
  isFullscreen.value = document.fullscreenElement === rootEl.value
  showControls()
  // The bar gains a 20px bottom inset in fullscreen, which a height-only
  // ResizeObserver cannot see.
  measureControlsLift()
}

function toggleSettings() {
  settingsOpen.value = !settingsOpen.value
  showControls()
}

function closeSettings() {
  settingsOpen.value = false
  scheduleHide()
}

function setPlaybackRate(rate: number) {
  const video = videoEl.value
  if (video) video.playbackRate = rate
  playbackRate.value = rate
  showControls()
}

function onDocumentPointerDown(event: PointerEvent) {
  if (settingsOpen.value && settingsRootEl.value && !settingsRootEl.value.contains(event.target as Node)) {
    settingsOpen.value = false
  }
}

// ─── Volume popover ─────────────────────────────────────────────────
// The flyout is state-driven rather than CSS :focus-within so that a
// mouse click cannot pin it open forever: it closes on focus loss, on
// pointer leave, and whenever the rest of the chrome hides.
function clearVolumeCloseTimer() {
  if (volumeCloseTimer) {
    clearTimeout(volumeCloseTimer)
    volumeCloseTimer = null
  }
}

function openVolumePopover() {
  clearVolumeCloseTimer()
  volumePopoverOpen.value = true
}

function closeVolumePopover() {
  clearVolumeCloseTimer()
  volumeDragging.value = false
  volumePopoverOpen.value = false
  scheduleHide()
}

function scheduleVolumeClose() {
  clearVolumeCloseTimer()
  if (volumeDragging.value) return
  volumeCloseTimer = setTimeout(() => {
    volumeCloseTimer = null
    if (volumeDragging.value) return
    const group = volumeGroupEl.value
    const active = document.activeElement
    // Mouse focus on a range input is invisible once the flyout is gone, so
    // release it and give keyboard shortcuts (Space, arrows) back to the player.
    if (group && active instanceof HTMLElement && group.contains(active) && !active.matches(':focus-visible')) {
      active.blur()
    }
    volumePopoverOpen.value = false
    scheduleHide()
  }, VOLUME_POPOVER_GRACE)
}

function onVolumePointerDown() {
  volumeDragging.value = true
  openVolumePopover()
}

function onVolumePointerUp() {
  volumeDragging.value = false
  if (!volumeGroupEl.value?.matches(':hover')) scheduleVolumeClose()
}

function onVolumeFocusOut(event: FocusEvent) {
  const group = volumeGroupEl.value
  if (!group) return
  const next = event.relatedTarget as Node | null
  if (next && group.contains(next)) return
  // While the pointer still rests on the control, hover keeps it visible.
  if (group.matches(':hover')) return
  closeVolumePopover()
}

// ─── Keyboard shortcuts ─────────────────────────────────────────────
function onKeydown(event: KeyboardEvent) {
  const target = event.target as HTMLElement | null
  if (target?.closest('button, a, input, textarea, select, [contenteditable="true"]')) return

  const key = event.key.toLowerCase()
  if (key === ' ' || key === 'spacebar' || key === 'k') {
    event.preventDefault()
    togglePlay()
  } else if (event.key === 'ArrowLeft') {
    event.preventDefault()
    seekBy(-10)
  } else if (event.key === 'ArrowRight') {
    event.preventDefault()
    seekBy(10)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    const video = videoEl.value
    if (video) {
      video.volume = Math.min(1, video.volume + 0.05)
      video.muted = false
      syncFromVideo()
    }
  } else if (event.key === 'ArrowDown') {
    event.preventDefault()
    const video = videoEl.value
    if (video) {
      video.volume = Math.max(0, video.volume - 0.05)
      syncFromVideo()
    }
  } else if (key === 'm') {
    event.preventDefault()
    toggleMute()
  } else if (key === 'f') {
    event.preventDefault()
    void toggleFullscreen()
  } else if (key === 'home') {
    event.preventDefault()
    seekTo(0)
  } else if (key === 'end') {
    event.preventDefault()
    if (hasDuration.value) seekTo(duration.value)
  }
}

watch(isPlaying, (playing) => {
  if (playing) {
    scheduleHide()
  } else {
    clearHideTimer()
    controlsVisible.value = true
  }
})

watch([isScrubbing, settingsOpen], () => {
  if (isScrubbing.value || settingsOpen.value) clearHideTimer()
  else scheduleHide()
})

// ─── Subtitle overlay ───────────────────────────────────────────────
// Native cue rendering paints inside the <video> box at its bottom edge,
// underneath the control bar, and CSS cannot move it (transform/bottom on
// ::cue are ignored; padding the video would resize the picture instead).
// So the player paints the selected track's cues itself: the track stays
// mode 'hidden' (loaded, cues evaluated, not browser-painted) and this
// overlay shows the active cues, sitting at the bottom normally and
// lifting above the control bar while the bar is visible (see
// --controls-lift in the stylesheet). The selected track is identified by
// activeSubtitleIndex, matched against the <track> elements usePartyStream
// appended to the video element; every other track stays 'hidden' as a
// preload so switching remains instant.
//
// Picture-in-picture and iOS-style native fullscreen show only the video
// element, never this overlay, so in those surfaces the track is handed
// back to native painting ('showing') and the overlay empties.
const subtitleOverlayEl = ref<HTMLElement | null>(null)
const controlsEl = ref<HTMLElement | null>(null)
const hasSubtitles = ref(false)
const nativeSubtitleSurface = ref(false)
let activeSubtitleTrack: TextTrack | null = null
let activeSubtitleElement: HTMLTrackElement | null = null
let subtitleSignature = ''
let subtitleObserver: MutationObserver | null = null
let controlsObserver: ResizeObserver | null = null

function measureControlsLift() {
  const el = controlsEl.value
  if (!el) return
  const bottom = parseFloat(window.getComputedStyle(el).bottom) || 0
  // 10px of breathing room between the bar's top edge and the captions.
  controlsLift.value = el.offsetHeight + bottom + 10
}

function onSubtitleCueChange() {
  refreshSubtitleOverlay()
}

function refreshSubtitleOverlay() {
  const overlay = subtitleOverlayEl.value
  if (!overlay) return
  const track = nativeSubtitleSurface.value ? null : activeSubtitleTrack
  const cues = track?.activeCues ? Array.from(track.activeCues) : []
  const cueText = (cue: TextTrackCue) => ('text' in cue ? String((cue as { text: unknown }).text ?? '') : '')
  const signature = cues.map((cue) => `${cue.startTime}:${cue.endTime}:${cueText(cue)}`).join('|')
  // timeupdate also calls this (some engines skip cuechange for hidden
  // tracks), so skip the rebuild when the active set has not changed.
  if (signature === subtitleSignature && hasSubtitles.value === (cues.length > 0)) return
  subtitleSignature = signature
  overlay.replaceChildren()
  cues.forEach((cue, index) => {
    if (index > 0) overlay.appendChild(document.createElement('br'))
    const span = document.createElement('span')
    span.className = 'subtitle-cue'
    if ('getCueAsHTML' in cue) {
      span.appendChild((cue as VTTCue).getCueAsHTML().cloneNode(true))
    } else {
      span.textContent = cueText(cue)
    }
    overlay.appendChild(span)
  })
  hasSubtitles.value = cues.length > 0
}

function resolveActiveSubtitleTrack(): { element: HTMLTrackElement; track: TextTrack } | null {
  const video = videoEl.value
  if (!video || props.activeSubtitleIndex == null || props.activeSubtitleIndex < 0) return null
  for (const element of Array.from(video.querySelectorAll('track'))) {
    const trackElement = element as HTMLTrackElement
    if (trackElement.kind !== 'subtitles' || !trackElement.track) continue
    // Same index-in-URL match usePartyStream uses to address a track.
    const match = trackElement.src.match(/\/subtitles\/[^/]+\/(\d+)/)
    if (match?.[1] && parseInt(match[1], 10) === props.activeSubtitleIndex) {
      return { element: trackElement, track: trackElement.track }
    }
  }
  return null
}

function detachSubtitleTrack() {
  if (activeSubtitleTrack) activeSubtitleTrack.removeEventListener('cuechange', onSubtitleCueChange)
  if (activeSubtitleElement) activeSubtitleElement.removeEventListener('load', onSubtitleCueChange)
  activeSubtitleTrack = null
  activeSubtitleElement = null
  subtitleSignature = ''
  const overlay = subtitleOverlayEl.value
  if (overlay) overlay.replaceChildren()
  hasSubtitles.value = false
}

function syncActiveSubtitleTrack() {
  const resolved = resolveActiveSubtitleTrack()
  if (resolved && resolved.track === activeSubtitleTrack && resolved.element === activeSubtitleElement) {
    applySubtitleTrackMode()
    refreshSubtitleOverlay()
    return
  }
  detachSubtitleTrack()
  if (!resolved) return
  activeSubtitleTrack = resolved.track
  activeSubtitleElement = resolved.element
  applySubtitleTrackMode()
  activeSubtitleTrack.addEventListener('cuechange', onSubtitleCueChange)
  activeSubtitleElement.addEventListener('load', onSubtitleCueChange)
  refreshSubtitleOverlay()
}

function applySubtitleTrackMode() {
  if (!activeSubtitleTrack) return
  const desired: TextTrackMode = nativeSubtitleSurface.value ? 'showing' : 'hidden'
  if (activeSubtitleTrack.mode !== desired) {
    try {
      activeSubtitleTrack.mode = desired
    } catch {
      // A track still being torn down by a stream switch; the next sync
      // (mutation / track-list change) re-applies the mode.
    }
  }
}

function onEnterNativeSubtitleSurface() {
  if (nativeSubtitleSurface.value) return
  nativeSubtitleSurface.value = true
  syncActiveSubtitleTrack()
}

function onLeaveNativeSubtitleSurface() {
  if (!nativeSubtitleSurface.value) return
  nativeSubtitleSurface.value = false
  subtitleSignature = ''
  syncActiveSubtitleTrack()
}

function onTextTracksChange() {
  syncActiveSubtitleTrack()
}

watch(() => props.activeSubtitleIndex, () => {
  syncActiveSubtitleTrack()
})

let hls: Hls | null = null

function releasePlaybackSync(video: HTMLVideoElement) {
  setTimeout(() => {
    isSyncing.value = false
    // A viewer can press Play as soon as the native controls become
    // usable, before the short stream-settle guard expires. The native
    // play event is intentionally suppressed during that guard, so
    // reconcile the visible local state once it releases instead of
    // silently leaving the rest of the party paused.
    if (!props.playing && !video.paused && !video.ended) emit('play')
  }, 500)
}

function destroyHls() {
  if (hls) {
    hls.destroy()
    hls = null
  }
}

function attachStream(url: string) {
  const video = videoEl.value
  if (!video || !url) return

  destroyHls()
  isBuffering.value = true
  readyEmitted = false
  // Suppress outgoing play/pause/seek events until the new stream has
  // loaded and the media element settles. Otherwise native 'seeked'
  // events fired during loadSource/attachMedia bubble up as user seeks
  // and create feedback loops across clients.
  isSyncing.value = true

  // iPhone and iPad always have a native HLS stack. Keep other browsers,
  // including Android Chrome and desktop Safari, on Hls.js whenever their
  // MediaSource support is usable; canPlayType() alone is too broad.
  const prefersNativeHls = /iPad|iPhone/.test(navigator.userAgent)

  if (!prefersNativeHls && Hls.isSupported()) {
    const hlsConfig: Partial<Hls['config']> = {
      enableWorker: true,
      lowLatencyMode: false,
      backBufferLength: 90,
      fragLoadingTimeOut: 20000,
      fragLoadingMaxRetry: 4,
      fragLoadingRetryDelay: 1000,
      manifestLoadingTimeOut: 10000,
      levelLoadingTimeOut: 10000,
      // Subtitle handling lives outside HLS.js. Text subs are preloaded
      // as side-channel <track> elements via /api/v2/items/.../subtitles/..., and PGS
      // subs are burned into the video by Emby. The manifest no longer
      // carries subtitle entries (1.6.6 backend backport). Disable HLS.js's
      // native text-track features so it does not subscribe to
      // textTracks 'change' events and try to coordinate with our
      // externally-managed <track> elements -- that coordination caused
      // phantom seeks during playback whenever a sub was set to 'showing'.
      enableWebVTT: false,
      renderTextTracksNatively: false,
    }
    // For late joiners, the backend already offsets the Emby transcode via
    // StartTimeTicks, so the stream's currentTime=0 corresponds to the
    // correct media position. Do NOT set hls.startPosition -- that would
    // double-apply the offset.
    hls = new Hls(hlsConfig)
    hls.attachMedia(video)
    // `once`, deliberately. MEDIA_ATTACHED fires on every attachMedia, and
    // hls.js re-attaches during its own error recovery:
    //
    //   recoverMediaError() { detachMedia(); attachMedia(media); startLoad(time) }
    //
    // That startLoad(time) restores the playhead correctly. With a sticky
    // listener the re-attach then called loadSource() again, and loadSource
    // is the only thing that fires MANIFEST_LOADING, whose handler does
    // `lastCurrentTime = startPosition = 0`. So the library recovered the
    // position and we immediately threw it away, restarting from the top of
    // the stream and broadcasting that as a seek to the whole party.
    //
    // Nothing is lost by firing once: attachStream() destroys the instance
    // and builds a new one for every stream change, so a legitimate reload
    // gets its own listener.
    hls.once(Hls.Events.MEDIA_ATTACHED, () => {
      hls!.loadSource(url)
    })
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      isBuffering.value = false
      emitReadyOnce()
      // Keep isSyncing true until the media element has settled after
      // load (canplay + a short debounce to absorb native seeked events
      // fired during initial frame decode). Also resume playback if the
      // party is in a playing state -- the props.playing watcher doesn't
      // fire when the value stays the same across stream reloads.
      const releaseSync = () => {
        // Only auto-play if the party wants to play AND there is no
        // active ready check. During a ready check, playback is
        // coordinated by the server via all_ready + play events; we
        // must not jump ahead.
        if (props.playing && !party.readyCheckActive) {
          video.play().catch(() => {
            emit('autoplay-blocked')
          })
        }
        releasePlaybackSync(video)
      }
      if (video.readyState >= 3) {
        releaseSync()
      } else {
        video.addEventListener('canplay', releaseSync, { once: true })
      }
    })
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (data.fatal) {
        switch (data.type) {
          case Hls.ErrorTypes.NETWORK_ERROR:
            hls?.startLoad()
            break
          case Hls.ErrorTypes.MEDIA_ERROR:
            hls?.recoverMediaError()
            break
          default:
            destroyHls()
            break
        }
      }
    })
  } else {
    // Native HLS path (Safari/iOS), plus the final fallback when neither
    // native capability probing nor Hls.js reports support. Attaching the
    // playlist is safer than leaving the player without a source.
    video.src = url
    video.addEventListener(
      'loadedmetadata',
      () => {
        isBuffering.value = false
        // Same guard as the hls.js branch above and the props.playing
        // watcher below: during a ready check the server coordinates the
        // start via all_ready + play, so starting here jumps ahead of
        // everyone else. This branch was missing it, which made iPhone and
        // iPad the only clients that broke the ready check, on the path
        // that is hardest to notice by hand.
        if (props.playing && !party.readyCheckActive) {
          video.play().catch(() => {
            emit('autoplay-blocked')
          })
        }
        emitReadyOnce()
        releasePlaybackSync(video)
      },
      { once: true },
    )
  }
}

// Fallback: emit 'ready' when the video element itself reports enough data.
// This catches cases where HLS.js's MANIFEST_PARSED fired before listeners
// were attached, or where the initial 'ready' emit got lost.
let readyEmitted = false
function emitReadyOnce() {
  if (!readyEmitted) {
    readyEmitted = true
    emit('ready')
  }
}

function onPlay() {
  isPlaying.value = true
  if (!isSyncing.value) emit('play')
}

function onPause() {
  isPlaying.value = false
  if (!isSyncing.value) emit('pause')
}

function onSeeking() {
  if (!isSyncing.value) emit('seeking')
}

function onSeeked() {
  // A seek can land inside a cue without any cuechange in engines that
  // skip it for hidden tracks; the signature check makes this cheap.
  refreshSubtitleOverlay()
  if (!isSyncing.value && videoEl.value) emit('seeked', videoEl.value.currentTime)
}

function onTimeupdate() {
  refreshSubtitleOverlay()
  syncFromVideo()
  if (!isSyncing.value && videoEl.value) {
    emit('timeupdate', videoEl.value.currentTime)
  }
}

function onEnded() {
  isPlaying.value = false
  emit('ended')
}

function onWaiting() {
  isBuffering.value = true
}

function onCanPlay() {
  isBuffering.value = false
  syncFromVideo()
  // Safety net: if MANIFEST_PARSED fired before listeners were attached
  // (or for whatever reason didn't emit), ensure ready is signaled when
  // the video element reaches HAVE_FUTURE_DATA
  emitReadyOnce()
}

function onLoadedMetadata() {
  syncFromVideo()
}

function onPlaying() {
  isBuffering.value = false
  isPlaying.value = true
}

function onProgress() {
  updateBuffered()
}

function onVolumeChange() {
  syncFromVideo()
}

function onRateChange() {
  syncFromVideo()
}

watch(
  () => props.streamUrl,
  (url) => {
    attachStream(url)
  },
)

watch(
  () => props.playing,
  (shouldPlay) => {
    const video = videoEl.value
    if (!video) return
    // Don't force play during a ready check -- the server coordinates
    // playback via all_ready + play events, we must not jump ahead.
    if (party.readyCheckActive) return
    if (shouldPlay) {
      video.play().catch(() => {
        emit('autoplay-blocked')
      })
    } else {
      video.pause()
    }
  },
)

onMounted(() => {
  document.addEventListener('fullscreenchange', onFullscreenChange)
  document.addEventListener('pointerdown', onDocumentPointerDown)
  measureControlsLift()
  if (controlsEl.value && typeof ResizeObserver !== 'undefined') {
    controlsObserver = new ResizeObserver(() => measureControlsLift())
    controlsObserver.observe(controlsEl.value)
  }
  window.addEventListener('resize', measureControlsLift)
  const video = videoEl.value
  if (video) {
    // Tracks are appended/removed by usePartyStream after async fetches,
    // and the selected index can be set before its element exists, so
    // re-resolve whenever the video's children change.
    subtitleObserver = new MutationObserver(() => syncActiveSubtitleTrack())
    subtitleObserver.observe(video, { childList: true })
    if (typeof video.textTracks?.addEventListener === 'function') {
      video.textTracks.addEventListener('change', onTextTracksChange)
    }
    video.addEventListener('enterpictureinpicture', onEnterNativeSubtitleSurface)
    video.addEventListener('leavepictureinpicture', onLeaveNativeSubtitleSurface)
    // iOS-style native fullscreen is the only surface where the overlay
    // cannot follow the video; hand painting back to the browser there.
    const nativeVideo = video as HTMLElement
    nativeVideo.addEventListener('webkitbeginfullscreen', onEnterNativeSubtitleSurface)
    nativeVideo.addEventListener('webkitendfullscreen', onLeaveNativeSubtitleSurface)
    syncActiveSubtitleTrack()
  }
  if (props.streamUrl) {
    attachStream(props.streamUrl)
  }
})

onBeforeUnmount(() => {
  isSyncing.value = true
  clearHideTimer()
  clearVolumeCloseTimer()
  document.removeEventListener('fullscreenchange', onFullscreenChange)
  document.removeEventListener('pointerdown', onDocumentPointerDown)
  window.removeEventListener('resize', measureControlsLift)
  controlsObserver?.disconnect()
  subtitleObserver?.disconnect()
  detachSubtitleTrack()
  const videoElRef = videoEl.value
  if (videoElRef) {
    if (typeof videoElRef.textTracks?.removeEventListener === 'function') {
      videoElRef.textTracks.removeEventListener('change', onTextTracksChange)
    }
    videoElRef.removeEventListener('enterpictureinpicture', onEnterNativeSubtitleSurface)
    videoElRef.removeEventListener('leavepictureinpicture', onLeaveNativeSubtitleSurface)
    const nativeVideo = videoElRef as HTMLElement
    nativeVideo.removeEventListener('webkitbeginfullscreen', onEnterNativeSubtitleSurface)
    nativeVideo.removeEventListener('webkitendfullscreen', onLeaveNativeSubtitleSurface)
  }
  destroyHls()
  const video = videoEl.value
  if (video?.hasAttribute('src')) {
    video.removeAttribute('src')
    video.load()
  }
})

defineExpose({ videoEl, isSyncing, isBuffering, getHls: () => hls })
</script>

<template>
  <div ref="rootEl" class="video-player" :style="playerStyle" :class="{
    'is-idle': !controlsVisible,
    'is-playing': isPlaying,
    'is-fullscreen': isFullscreen,
    'is-scrubbing': isScrubbing,
  }" @pointerdown="notePointerType" @pointermove="showControls" @pointerleave="scheduleHide" @focusin="showControls"
    @keydown="onKeydown">
    <video id="videoElement" ref="videoEl" :title="title" tabindex="0" playsinline @play="onPlay" @pause="onPause"
      @seeking="onSeeking" @seeked="onSeeked" @timeupdate="onTimeupdate" @ended="onEnded" @waiting="onWaiting"
      @canplay="onCanPlay" @loadedmetadata="onLoadedMetadata" @durationchange="onLoadedMetadata" @playing="onPlaying"
      @progress="onProgress" @volumechange="onVolumeChange" @ratechange="onRateChange" @pointerdown="onVideoPointerDown"
      @click="onVideoClick" @dblclick="toggleFullscreen" />

    <div class="player-scrim" aria-hidden="true" />

    <Transition name="center-fade">
      <div v-if="isBuffering" class="buffering-indicator" role="status" aria-live="polite">
        <span class="buffering-ring" aria-hidden="true" />
        <span>{{ t('player_buffering') }}</span>
      </div>
    </Transition>

    <Transition name="center-fade">
      <button v-if="!isPlaying && !isBuffering" type="button" class="center-play p-2" :aria-label="t('player_play')"
        @click.stop="togglePlay">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M8 5v14l11-7z" />
        </svg>
      </button>
    </Transition>

    <!-- Cues are painted here instead of natively so they can lift clear
         of the control bar (bottom transition tied to .is-idle below).
         Contents are managed imperatively from the active cues. -->
    <div v-show="hasSubtitles" ref="subtitleOverlayEl" class="subtitle-overlay" aria-hidden="true" />

    <div ref="controlsEl" class="player-controls flex flex-row items-center gap-1 p-1">
      <button type="button" class="icon-btn p-0.5" :title="isPlaying ? t('player_pause') : t('player_play')"
        :aria-label="isPlaying ? t('player_pause') : t('player_play')" @click="togglePlay">
        <svg v-if="isPlaying" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z" />
        </svg>
        <svg v-else viewBox="0 0 24 24" aria-hidden="true">
          <path d="M8 5v14l11-7z" />
        </svg>
      </button>

      <div class="timeline-row flex-1">
        <span class="time current">{{ currentTimeLabel }}</span>
        <div class="timeline">
          <input class="timeline-slider" type="range" min="0" :max="hasDuration ? duration : 1" step="0.1"
            :value="currentTime" :style="timelineStyle" :disabled="!hasDuration" :aria-label="t('player_seek')"
            :aria-valuetext="`${currentTimeLabel} / ${durationLabel}`" @input="onTimelineInput"
            @pointerdown="onScrubStart" @pointerup="onScrubEnd" @pointercancel="onScrubEnd" @keydown="showControls" />
        </div>
        <span class="time duration">{{ durationLabel }}</span>
      </div>

      <div class="control-cluster end flex flex-row items-center gap-1">
        <div ref="volumeGroupEl" class="volume-group" @pointerenter="openVolumePopover"
          @pointerleave="scheduleVolumeClose" @focusin="openVolumePopover" @focusout="onVolumeFocusOut">
          <button type="button" class="icon-btn p-0.5" :title="isMuted ? t('player_unmute') : t('player_mute')"
            :aria-label="isMuted ? t('player_unmute') : t('player_mute')" :aria-expanded="volumePopoverOpen"
            @click="toggleMute">
            <svg v-if="isMuted || volume === 0" viewBox="0 0 24 24" aria-hidden="true">
              <path
                d="M4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4zm5 8c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71z" />
            </svg>
            <svg v-else viewBox="0 0 24 24" aria-hidden="true">
              <path
                d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z" />
            </svg>
          </button>
          <div class="volume-popover" :class="{ open: volumePopoverOpen }">
            <span class="volume-value">{{ Math.round(volumePercent) }}%</span>
            <input class="volume-slider" type="range" min="0" max="1" step="0.01" orient="vertical"
              :value="isMuted ? 0 : volume" :style="{ '--volume': `${volumePercent}%` }"
              :aria-label="t('player_volume')" @input="onVolumeInput" @pointerdown="onVolumePointerDown"
              @pointerup="onVolumePointerUp" @pointercancel="onVolumePointerUp" />
          </div>
        </div>

        <div ref="settingsRootEl" class="settings-root">
          <button type="button" class="icon-btn p-0.5" :title="t('player_settings')" :aria-label="t('player_settings')"
            :aria-expanded="settingsOpen" @click="toggleSettings">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path
                d="M19.14 12.94a7.43 7.43 0 0 0 .05-.94 7.43 7.43 0 0 0-.05-.94l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.36 7.36 0 0 0-1.63-.94l-.36-2.54A.5.5 0 0 0 13.9 2h-3.8a.5.5 0 0 0-.49.42l-.36 2.54c-.58.23-1.12.54-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.71 8.48a.5.5 0 0 0 .12.64l2.03 1.58a7.43 7.43 0 0 0-.05.94c0 .32.02.63.05.94l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32c.13.22.39.3.6.22l2.39-.96c.5.4 1.05.72 1.63.94l.36 2.54c.04.24.25.42.49.42h3.8c.24 0 .45-.18.49-.42l.36-2.54c.58-.23 1.12-.54 1.63-.94l2.39.96c.22.08.47 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58ZM12 15.5A3.5 3.5 0 1 1 12 8a3.5 3.5 0 0 1 0 7.5Z" />
            </svg>
          </button>
          <Transition name="speed-menu">
            <div v-if="settingsOpen" class="settings-panel" role="dialog" :aria-label="t('player_settings')">
              <div class="settings-section">
                <div class="settings-section-title">{{ t('player_playback_speed') }}</div>
                <div class="speed-options" role="radiogroup" :aria-label="t('player_playback_speed')">
                  <button v-for="rate in PLAYBACK_RATES" :key="rate" type="button" role="radio"
                    :aria-checked="playbackRate === rate" class="speed-chip" :class="{ active: playbackRate === rate }"
                    @click="setPlaybackRate(rate)">
                    {{ rate }}×
                  </button>
                </div>
              </div>
              <slot name="settings" />
            </div>
          </Transition>
        </div>

        <button type="button" class="icon-btn p-0.5"
          :title="isFullscreen ? t('player_exit_fullscreen') : t('player_enter_fullscreen')"
          :aria-label="isFullscreen ? t('player_exit_fullscreen') : t('player_enter_fullscreen')"
          @click="toggleFullscreen">
          <svg v-if="isFullscreen" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z" />
          </svg>
          <svg v-else viewBox="0 0 24 24" aria-hidden="true">
            <path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z" />
          </svg>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.video-player {
  position: relative;
  /* Inline-size containment only, so descendant cqw units track the
     player width (subtitle font sizing) without letting the captions
     influence the player's own size. */
  container-type: inline-size;
  width: 100%;
  /* Fill the height left in the video column after the controls strip.
     min-height:0 lets it shrink below the video's intrinsic height
     instead of forcing overflow (which clipped the top). */
  min-height: 0;
  overflow: hidden;
  background: #000;
  isolation: isolate;
}

.video-player video {
  display: block;
  width: 100%;
  height: 100%;
  /* contain letterboxes the frame to the slot, so the video always fits
     the available space regardless of header/controls/info heights. */
  object-fit: contain;
  background: #000;
  cursor: pointer;
  outline: none;
}

.video-player video:focus-visible {
  outline: 2px solid var(--accent-primary);
  outline-offset: -4px;
}

.player-scrim {
  position: absolute;
  inset: 0;
  z-index: 1;
  background:
    linear-gradient(180deg, rgba(6, 7, 13, 0.7) 0%, transparent 22%, transparent 58%, rgba(6, 7, 13, 0.86) 100%);
  opacity: 1;
  pointer-events: none;
  transition: opacity var(--transition-normal);
}

/* ─── Now playing ─── */
.player-top {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  z-index: 3;
  display: flex;
  padding: 14px 18px;
  pointer-events: none;
  transition: opacity var(--transition-normal), transform var(--transition-normal);
}

.now-playing {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
  max-width: 100%;
  padding: 7px 13px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-full);
  background: rgba(6, 7, 13, 0.48);
  box-shadow: 0 8px 26px rgba(0, 0, 0, 0.35);
}

.now-dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent-green);
  box-shadow: none;

}

.now-kicker {
  flex: none;
  color: var(--accent-primary);
  font-size: 0.62rem;
  font-weight: 700;


  white-space: nowrap;
}

.now-title {
  min-width: 0;
  overflow: hidden;
  padding-left: 9px;
  border-left: 1px solid var(--border-subtle);
  color: var(--text-primary);
  font-size: 0.76rem;
  font-weight: 600;
  white-space: nowrap;
  text-overflow: ellipsis;
}

/* ─── Centered play / buffering ─── */
.center-play {
  position: absolute;
  top: 50%;
  left: 50%;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px solid rgba(255, 255, 255, 0.28);
  border-radius: 50%;
  background: var(--accent-primary);
  color: var(--bg-deep);
  box-shadow:
    0 0 0 8px rgba(123, 159, 212, 0.08),
    0 18px 44px rgba(0, 0, 0, 0.5);
  cursor: pointer;
  transform: translate(-50%, -50%);
  transition: transform var(--transition-fast), box-shadow var(--transition-fast), filter var(--transition-fast);
}

.center-play:hover {
  filter: brightness(1.06);
  transform: translate(-50%, -50%) scale(1.06);
  box-shadow:
    0 0 0 10px rgba(123, 159, 212, 0.1),
    0 22px 52px rgba(0, 0, 0, 0.55);
}

.center-play:active {
  transform: translate(-50%, -50%) scale(0.98);
}

.center-play svg {
  width: 30px;
  height: 30px;
  fill: currentColor;
}

.buffering-indicator {
  position: absolute;
  top: 50%;
  left: 50%;
  z-index: 2;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 11px;
  padding: 15px 19px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-lg);
  background: rgba(6, 7, 13, 0.62);
  color: var(--text-secondary);
  font-size: 0.68rem;
  font-weight: 600;


  transform: translate(-50%, -50%);
  pointer-events: none;
}

.buffering-ring {
  width: 34px;
  height: 34px;
  border: 3px solid rgba(255, 255, 255, 0.16);
  border-top-color: var(--accent-primary);
  border-right-color: var(--accent-secondary);
  border-radius: 50%;
  box-shadow: none;
  animation: player-spin 0.8s linear infinite;
}

/* ─── Control bar ─── */
.player-controls {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 3;
  border: 1px solid var(--border-subtle);
  background: linear-gradient(180deg, rgba(16, 20, 42, 0.88) 0%, rgba(6, 7, 13, 0.94) 100%);
  box-shadow:
    0 18px 50px rgba(0, 0, 0, 0.55),
    inset 0 1px 0 rgba(255, 255, 255, 0.06);
  transition: opacity var(--transition-normal), transform var(--transition-normal);
}

/* ─── Subtitle overlay ───
   At rest the captions sit near the bottom edge, like native cues.
   While the control bar is shown they ride up to --controls-lift (the
   bar's measured top edge plus a gap, set from JS), animating with the
   same easing the bar fades with. z-index stays under the bar so its
   popovers paint over captions rather than under them. */
.subtitle-overlay {
  position: absolute;
  left: 50%;
  bottom: 12px;
  z-index: 2;
  width: min(92%, 72ch);
  transform: translateX(-50%);
  color: #fff;
  font-size: clamp(13px, 2vw, 30px);
  font-size: clamp(13px, 2.2cqw, 34px);
  font-weight: 600;
  line-height: 1.4;
  text-align: center;
  pointer-events: none;
  transition: bottom var(--transition-normal);
}

.video-player:not(.is-idle) .subtitle-overlay {
  bottom: var(--controls-lift, 64px);
}

.subtitle-cue {
  display: inline-block;
  padding: 0.08em 0.34em;
  border-radius: 0.16em;
  background: rgba(0, 0, 0, 0.72);
  box-decoration-break: clone;
  -webkit-box-decoration-break: clone;
}

.timeline-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.time {
  flex: none;
  min-width: 38px;
  color: var(--text-muted);
  font-size: 0.64rem;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.02em;
}

.time.current {
  color: var(--text-secondary);
  text-align: right;
}

.timeline {
  display: flex;
  flex: 1;
  align-items: center;
  min-width: 0;
}

.timeline-slider {
  width: 100%;
  height: 18px;
  margin: 0;
  padding: 0;
  background: transparent;
  cursor: pointer;
  appearance: none;
  -webkit-appearance: none;
}

.timeline-slider:disabled {
  cursor: default;
  opacity: 0.5;
}

.timeline-slider::-webkit-slider-runnable-track {
  height: 5px;
  border-radius: var(--radius-full);
  background-color: rgba(255, 255, 255, 0.14);
  background-image:
    linear-gradient(90deg, var(--accent-primary), var(--accent-primary)),
    linear-gradient(90deg, rgba(255, 255, 255, 0.26), rgba(255, 255, 255, 0.26));
  background-repeat: no-repeat;
  background-size: var(--progress) 100%, var(--buffered) 100%;
  transition: height var(--transition-fast);
}

.timeline-slider::-webkit-slider-thumb {
  width: 14px;
  height: 14px;
  margin-top: -4.5px;
  border: 2px solid var(--accent-primary);
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 0 0 3px rgba(123, 159, 212, 0.14);
  appearance: none;
  -webkit-appearance: none;
  transition: transform var(--transition-fast);
}

.timeline-slider:hover::-webkit-slider-runnable-track,
.timeline-slider:focus-visible::-webkit-slider-runnable-track {
  height: 7px;
}

.timeline-slider:hover::-webkit-slider-thumb,
.timeline-slider:focus-visible::-webkit-slider-thumb {
  transform: scale(1.14);
}

.timeline-slider::-moz-range-track {
  height: 5px;
  border-radius: var(--radius-full);
  background-color: rgba(255, 255, 255, 0.14);
  background-image:
    linear-gradient(90deg, var(--accent-primary), var(--accent-primary)),
    linear-gradient(90deg, rgba(255, 255, 255, 0.26), rgba(255, 255, 255, 0.26));
  background-repeat: no-repeat;
  background-size: var(--progress) 100%, var(--buffered) 100%;
}

.timeline-slider::-moz-range-thumb {
  width: 12px;
  height: 12px;
  border: 2px solid var(--accent-primary);
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 0 0 3px rgba(123, 159, 212, 0.14);
}

.timeline-slider:focus-visible {
  outline: none;
}

.control-cluster {
  min-width: 0;
}

.icon-btn {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  border: 1px solid transparent;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-primary);
  cursor: pointer;
  transition: background var(--transition-fast), border-color var(--transition-fast), color var(--transition-fast), transform var(--transition-fast);
}

.icon-btn svg {
  width: 18px;
  height: 18px;
  fill: currentColor;
}

.icon-btn:hover {
  border-color: var(--border-subtle);
  background: var(--bg-surface-hover);
  color: var(--accent-primary);
}

.icon-btn:active {
  transform: scale(0.94);
}

.play-toggle {
  border-radius: 50%;
  background: var(--accent-primary);
  color: var(--bg-deep);
}

.play-toggle:hover {
  border-color: transparent;
  background: var(--accent-primary);
  color: var(--bg-deep);
  transform: scale(1.05);
}

.skip-cluster {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-left: 3px;
}

.skip-btn {
  min-width: 44px;
  padding: 5px 8px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-family: var(--font-sans);
  font-size: 0.7rem;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1.2;
  cursor: pointer;
  transition: background var(--transition-fast), border-color var(--transition-fast), color var(--transition-fast);
}

.skip-btn:hover {
  border-color: var(--border-hover);
  background: var(--bg-surface-hover);
  color: var(--text-primary);
}

.skip-btn:active {
  transform: translateY(1px);
}

.volume-group {
  position: relative;
  display: flex;
  align-items: center;
  margin-left: 2px;
}

/* Vertical volume flyout. It floats above the mute button so the control
   bar stays compact; hover and keyboard focus keep it open. */
.volume-popover {
  position: absolute;
  left: 50%;
  bottom: calc(100% + 10px);
  z-index: 15;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 10px 8px 9px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-secondary);
  box-shadow:
    0 16px 36px rgba(0, 0, 0, 0.5),
    inset 0 1px 0 rgba(255, 255, 255, 0.05);
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transform: translateX(-50%) translateY(6px);
  transition: opacity var(--transition-fast), transform var(--transition-fast), visibility var(--transition-fast);
}

/* Open state is driven by JS (see openVolumePopover / scheduleVolumeClose):
   hover, keyboard focus, and dragging all feed the same flag, and losing
   focus or the pointer closes it instead of pinning it open. */
.volume-popover.open {
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
  transform: translateX(-50%) translateY(0);
}

.volume-value {
  color: var(--text-secondary);
  font-size: 0.62rem;
  font-weight: 600;
  font-variant-numeric: tabular-nums;

}

.volume-slider {
  width: 26px;
  height: 104px;
  margin: 0;
  padding: 0;
  background: transparent;
  cursor: pointer;
  appearance: none;
  -webkit-appearance: none;
  writing-mode: vertical-lr;
  direction: rtl;
}

.volume-slider::-webkit-slider-runnable-track {
  width: 4px;
  height: 100%;
  border-radius: var(--radius-full);
  background-color: rgba(255, 255, 255, 0.16);
  background-image: linear-gradient(0deg, var(--accent-primary), var(--accent-primary));
  background-repeat: no-repeat;
  background-position: bottom center;
  background-size: 100% var(--volume);
}

.volume-slider::-webkit-slider-thumb {
  width: 12px;
  height: 12px;
  margin-left: -4px;
  border: 0;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 0 0 3px rgba(123, 159, 212, 0.14);
  appearance: none;
  -webkit-appearance: none;
}

.volume-slider::-moz-range-track {
  width: 4px;
  height: 100%;
  border-radius: var(--radius-full);
  background-color: rgba(255, 255, 255, 0.16);
  background-image: linear-gradient(0deg, var(--accent-primary), var(--accent-primary));
  background-repeat: no-repeat;
  background-position: bottom center;
  background-size: 100% var(--volume);
}

.volume-slider::-moz-range-thumb {
  width: 12px;
  height: 12px;
  border: 0;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 0 0 3px rgba(123, 159, 212, 0.14);
}

.volume-slider:focus-visible {
  outline: none;
}

.settings-root {
  position: relative;
}

.settings-panel {
  position: absolute;
  right: 0;
  bottom: calc(100% + 8px);
  z-index: 30;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 260px;
  max-width: min(320px, calc(100vw - 2rem));
  max-height: min(60vh, 420px);
  overflow: auto;
  padding: 12px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  background: var(--bg-secondary);
  box-shadow:
    0 18px 40px rgba(0, 0, 0, 0.55),
    inset 0 0 0 1px rgba(123, 159, 212, 0.08);
}

.settings-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.settings-section-title {
  color: var(--text-muted);
  font-size: 0.66rem;
  font-weight: 700;


}

.speed-options {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.speed-chip {
  padding: 5px 9px;
  border: 1px solid var(--border-subtle);
  border-radius: 5px;
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-family: var(--font-sans);
  font-size: 0.72rem;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: background var(--transition-fast), border-color var(--transition-fast), color var(--transition-fast);
}

.speed-chip:hover {
  background: var(--bg-surface-hover);
  border-color: var(--border-hover);
  color: var(--text-primary);
}

.speed-chip.active {
  background: var(--accent-primary-dim);
  border-color: rgba(123, 159, 212, 0.45);
  color: var(--accent-primary);
}

/* ─── Auto-hide ─── */
.video-player.is-idle {
  cursor: none;
}

.video-player.is-idle .player-controls {
  opacity: 0;
  transform: translateY(10px);
  pointer-events: none;
}

.video-player.is-idle .player-top {
  opacity: 0;
  transform: translateY(-8px);
}

.video-player.is-idle .player-scrim {
  opacity: 0;
}

/* ─── Fullscreen ─── */
.video-player:fullscreen,
.video-player.is-fullscreen {
  width: 100vw;
  height: 100vh;
  max-width: none;
  background: #000;
}

.video-player:fullscreen .player-controls {
  left: 20px;
  right: 20px;
  bottom: 20px;
}

.video-player:fullscreen .player-top {
  padding: 20px 24px;
}

/* ─── Transitions ─── */
.center-fade-enter-active,
.center-fade-leave-active {
  transition: opacity var(--transition-fast), transform var(--transition-fast);
}

.center-fade-enter-from,
.center-fade-leave-to {
  opacity: 0;
}

.speed-menu-enter-active,
.speed-menu-leave-active {
  transition: opacity var(--transition-fast), transform var(--transition-fast);
}

.speed-menu-enter-from,
.speed-menu-leave-to {
  opacity: 0;
  transform: translateY(4px) scale(0.98);
}

@keyframes player-spin {
  to {
    transform: rotate(360deg);
  }
}

@keyframes now-pulse {

  0%,
  100% {
    opacity: 1;
    box-shadow: none;
  }

  50% {
    opacity: 0.55;
    box-shadow: none;
  }
}

@media (max-width: 620px) {
  .player-top {
    padding: 10px 12px;
  }

  .now-kicker {
    display: none;
  }

  .now-title {
    padding-left: 0;
    border-left: 0;
  }

  .player-controls {
    left: 8px;
    right: 8px;
    bottom: 8px;
    padding: 8px 10px 9px;
  }

  .time {
    min-width: 34px;
    font-size: 0.68rem;
  }

  .skip-cluster {
    display: none;
  }

  .center-play {
    width: 62px;
    height: 62px;
  }

  .center-play svg {
    width: 25px;
    height: 25px;
  }
}
</style>
