<script setup lang="ts">
import { t } from '@/i18n'
import { qualityLabel } from '@/i18n/filters'
import { ref, computed, watch, onMounted } from 'vue'
import { api } from '@/api/client'

interface AudioStream {
  index: number
  language: string
  displayLanguage: string
  codec: string
  channels: number
  isDefault: boolean
  title: string
}

interface SubtitleStream {
  index: number
  language: string
  displayLanguage: string
  codec: string
  isDefault: boolean
  isForced: boolean
  isExternal: boolean
  isPGS: boolean
  title: string
}

interface StreamsResponse {
  audio: AudioStream[]
  subtitles: SubtitleStream[]
  media_source_id: string | null
  versions: Array<{ id: string; name: string; container: string | null; run_time_ticks: number | null }>
}

interface IntroData {
  start: number
  end: number
}

const props = defineProps<{
  partyId: string
  itemId: string
  streamUrl: string
  quality: string
  currentTime: number
  mediaSourceId?: string
  // The party's current selection, exactly as `quality` already works. The
  // detail view can set a non-default audio or subtitle track for everyone,
  // and without these the strip seeded itself from the source's IsDefault
  // instead, then re-emitted change_streams with that stale index and reverted
  // the party's choice for this viewer.
  audioIndex?: number | null
  subtitleIndex?: number | null
  // Binge-watching surface: shown only when the admin's master switch
  // is on (bingeAvailable), the current item is an Episode, and the
  // viewer is the host (PartyView gates this -- this component does
  // not check it again). bingeActive reflects the host's per-party
  // opt-in. When the modal fires the host (or any user) cancels via
  // a separate path; this button only toggles the master per-party
  // active flag.
  bingeAvailable?: boolean
  bingeActive?: boolean
  bingeVisible?: boolean
}>()

const emit = defineEmits<{
  'change-streams': [payload: { audioIndex: number; subtitleIndex: number; quality: string; mediaSourceId?: string }]
  'change-text-subtitle': [payload: { index: number; url: string | null }]
  'skip-intro': [endTime: number]
  'intro-available': [available: boolean]
  'toggle-binge': []
}>()

const audioTracks = ref<AudioStream[]>([])
const subtitleTracks = ref<SubtitleStream[]>([])
const selectedAudio = ref<number>(0)
const selectedSubtitle = ref<number>(-1)
const selectedQuality = ref(props.quality)
const versions = ref<StreamsResponse['versions']>([])
const selectedVersion = ref(props.mediaSourceId || '')
const intro = ref<IntroData | null>(null)
const appliedInitialSubtitleKey = ref<string | null>(null)

// Quality options are fetched from /api/quality-options on mount so the
// dropdown mirrors Emby's per-resolution table and respects the admin's
// ENABLED_QUALITY_OPTIONS / FORCE_TRANSCODE settings. See
// backend/src/quality.py for the source of truth.
interface QualityOption {
  id: string
  label: string
  resolution: string | null
  width: number | null
  height: number | null
  bitrate_kbps: number | null
}
const qualityOptions = ref<QualityOption[]>([])
const qualityDefaultId = ref<string>('auto')

async function loadQualityOptions() {
  try {
    const data = await api.qualityOptions()
    qualityOptions.value = data.options || []
    qualityDefaultId.value = data.default_id || 'auto'
    // If our currently-selected id isn't in the new option set (admin
    // tweaked the enabled list, or FORCE_TRANSCODE flipped Auto off),
    // snap to the server-provided default so the dropdown never opens
    // on a value it can't render.
    const valid = new Set(qualityOptions.value.map((o) => o.id))
    if (!valid.has(selectedQuality.value)) {
      selectedQuality.value = qualityDefaultId.value
    }
  } catch {
    // Leave the dropdown empty on failure; the controls strip still
    // works (audio / subtitle / skip-intro are independent).
  }
}

function formatAudioLabel(track: AudioStream): string {
  const lang = track.displayLanguage || track.language || t('library.unknown')
  const codec = (track.codec || '').toUpperCase()
  const ch = track.channels
  let channelLabel = t('library.audio_channels', { count: ch })
  if (ch === 2) channelLabel = '2.0'
  else if (ch === 6) channelLabel = '5.1'
  else if (ch === 8) channelLabel = '7.1'
  const def = track.isDefault ? ' *' : ''
  return `${lang} - ${codec} ${channelLabel}${def}`
}

function formatSubtitleLabel(track: SubtitleStream): string {
  // Keep this in sync with the <track> label construction in
  // PartyView.vue's auto-load watcher so the dropdown and the browser's
  // native CC button menu show the same text for the same subtitle.
  let label = track.displayLanguage || track.language || t('library.unknown')
  if (track.title) label += ` (${track.title})`
  if (track.isForced) label += t('library.forced_suffix')
  if (track.isExternal) label += t('library.external_suffix')
  if (track.isPGS) label += t('library.burned_in_suffix')
  if (track.isDefault) label += ' *'
  return label
}

const showIntroButton = computed(() => {
  if (!intro.value) return false
  return props.currentTime >= intro.value.start && props.currentTime < intro.value.end
})

watch(showIntroButton, (available) => emit('intro-available', available), { immediate: true })

function selectedBurnedSubtitleIndex(): number {
  const track = subtitleTracks.value.find((t) => t.index === selectedSubtitle.value)
  return track?.isPGS ? track.index : -1
}

function applyInitialSubtitleSelection() {
  // Only auto-apply the default selection for PGS / image subs, which
  // need a backend stream restart with SubtitleMethod=Encode. Text-sub
  // auto-show is handled by PartyView's auto-load watcher, which sets
  // textTrack.mode='showing' on the default <track> as it preloads --
  // routing text subs through this path raced the auto-load and left
  // a stray ad-hoc 'Subtitles' track in the CC menu.
  const idx = selectedSubtitle.value
  const track = subtitleTracks.value.find((t) => t.index === idx)
  if (!track || !track.isPGS) return
  const key = `${props.itemId}:${idx}:burned`
  if (appliedInitialSubtitleKey.value === key) return
  onSubtitleChange()
  appliedInitialSubtitleKey.value = key
}

async function fetchStreams(mediaSourceId = props.mediaSourceId) {
  if (!props.itemId) return
  try {
    // Scope to the current version so audio/subtitle dropdowns reflect
    // the stream that's actually playing. The version itself is locked
    // at select_video time and chosen via the library picker -- this
    // strip never switches versions, it just describes the source the
    // party is on.
    const data: StreamsResponse = await api.itemStreams(
      props.itemId,
      mediaSourceId,
    )
    audioTracks.value = data.audio || []
    subtitleTracks.value = data.subtitles || []
    versions.value = data.versions || []
    selectedVersion.value = data.media_source_id || mediaSourceId || data.versions?.[0]?.id || ''

    // The party's selection wins over the source's default, the same
    // precedence `quality` already has. Falling back to IsDefault
    // unconditionally is what reverted a track chosen in the detail view.
    const partyAudio = props.audioIndex
    const partyAudioExists =
      partyAudio != null && audioTracks.value.some((t) => t.index === partyAudio)
    if (partyAudioExists) {
      selectedAudio.value = partyAudio
    } else {
      const defaultAudio = audioTracks.value.find((t) => t.isDefault)
      if (defaultAudio) selectedAudio.value = defaultAudio.index
    }

    const partySubtitle = props.subtitleIndex
    const partySubtitleExists =
      partySubtitle != null &&
      (partySubtitle === -1 || subtitleTracks.value.some((t) => t.index === partySubtitle))
    if (partySubtitleExists) {
      selectedSubtitle.value = partySubtitle
    } else {
      const defaultSub = subtitleTracks.value.find((t) => t.isDefault)
      selectedSubtitle.value = defaultSub ? defaultSub.index : -1
    }
    appliedInitialSubtitleKey.value = null
    applyInitialSubtitleSelection()
  } catch {
    audioTracks.value = []
    subtitleTracks.value = []
    versions.value = []
    appliedInitialSubtitleKey.value = null
  }
}

async function fetchIntro() {
  if (!props.itemId) return
  try {
    const data = await api.intro(props.itemId)
    if (data && data.start !== undefined && data.end !== undefined) {
      intro.value = { start: data.start, end: data.end }
    } else {
      intro.value = null
    }
  } catch {
    intro.value = null
  }
}

function onAudioChange() {
  emit('change-streams', {
    audioIndex: selectedAudio.value,
    subtitleIndex: selectedBurnedSubtitleIndex(),
    quality: selectedQuality.value,
    mediaSourceId: selectedVersion.value || undefined,
  })
}

// Track whether the previously-selected subtitle was a burned (PGS)
// one. If it was, a switch to None or to a text sub needs to rebuild
// the transcode to remove the burn. If it wasn't, we only need the
// client-side text-track flip and must NOT touch the stream URL --
// rebuilding the stream re-attaches HLS, which clears the cached cues
// in the preloaded <track> elements and surfaced as "after None the
// subs don't come back."
let wasBurnedSub = false

function onSubtitleChange() {
  const idx = selectedSubtitle.value
  const track = subtitleTracks.value.find((t) => t.index === idx)

  if (idx === -1 || !track) {
    // None selected. Clear the text sub locally. Only rebuild the
    // stream if the previous selection was a burned (PGS) sub --
    // otherwise we'd needlessly destroy/re-attach HLS.
    emit('change-text-subtitle', { index: -1, url: null })
    if (wasBurnedSub) {
      emit('change-streams', {
        audioIndex: selectedAudio.value,
        subtitleIndex: -1,
        quality: selectedQuality.value,
        mediaSourceId: selectedVersion.value || undefined,
      })
    }
    wasBurnedSub = false
  } else if (track.isPGS) {
    // Image-based sub -- needs burn-in via stream change.
    emit('change-text-subtitle', { index: -1, url: null })
    emit('change-streams', {
      audioIndex: selectedAudio.value,
      subtitleIndex: idx,
      quality: selectedQuality.value,
      mediaSourceId: selectedVersion.value || undefined,
    })
    wasBurnedSub = true
  } else {
    // Text-based sub -- load locally per user. Only rebuild the
    // stream if leaving a burned sub (to remove the burn).
    if (!selectedVersion.value) return
    const url = api.subtitleUrl(props.itemId, selectedVersion.value, idx)
    emit('change-text-subtitle', { index: idx, url })
    if (wasBurnedSub) {
      emit('change-streams', {
        audioIndex: selectedAudio.value,
        subtitleIndex: -1,
        quality: selectedQuality.value,
        mediaSourceId: selectedVersion.value || undefined,
      })
    }
    wasBurnedSub = false
  }
}

function onQualityChange() {
  emit('change-streams', {
    audioIndex: selectedAudio.value,
    subtitleIndex: selectedBurnedSubtitleIndex(),
    quality: selectedQuality.value,
    mediaSourceId: selectedVersion.value || undefined,
  })
}

async function onVersionChange() {
  await fetchStreams(selectedVersion.value)
  emit('change-streams', {
    audioIndex: selectedAudio.value,
    subtitleIndex: selectedBurnedSubtitleIndex(),
    quality: selectedQuality.value,
    mediaSourceId: selectedVersion.value || undefined,
  })
}

function onSkipIntro() {
  if (intro.value) {
    emit('skip-intro', intro.value.end)
  }
}

watch(
  () => props.itemId,
  () => {
    intro.value = null
    appliedInitialSubtitleKey.value = null
    fetchStreams()
    fetchIntro()
  },
)

watch(
  () => props.quality,
  (val) => {
    selectedQuality.value = val
  },
)

watch(
  () => props.mediaSourceId,
  (newId, oldId) => {
    // A media_source_id change while the item_id stays put means
    // either (a) a different alternate version was picked, or (b) the
    // host's own PlaySessionId rotated (same source, new transcode).
    // For (a) the audio/subtitle dropdowns need to be re-fetched so
    // they describe the new file. For (b) the lists are identical but
    // an extra fetch is cheap and avoids needing to distinguish the
    // cases. fetchStreams() also refreshes `selectedVersion` so the
    // version dropdown lands on the right entry.
    if (newId && newId !== oldId) {
      fetchStreams()
    }
    applyInitialSubtitleSelection()
  },
)

onMounted(() => {
  loadQualityOptions()
  if (props.itemId) {
    fetchStreams()
    fetchIntro()
  }
})
</script>

<template>
  <div class="video-settings">
    <div v-if="versions.length > 1" class="setting-row">
      <label class="setting-label" for="version-select">{{ t('library.version') }}</label>
      <select id="version-select" v-model="selectedVersion" class="setting-select" @change="onVersionChange">
        <option v-for="version in versions" :key="version.id" :value="version.id">{{ version.name }}</option>
      </select>
    </div>

    <div v-if="qualityOptions.length" class="setting-row">
      <label class="setting-label" for="quality-select">{{ t('library.quality') }}</label>
      <select id="quality-select" v-model="selectedQuality" class="setting-select" @change="onQualityChange">
        <option v-for="option in qualityOptions" :key="option.id" :value="option.id">
          {{ qualityLabel(option) }}
        </option>
      </select>
    </div>

    <div v-if="audioTracks.length" class="setting-row">
      <label class="setting-label" for="audio-select">{{ t('library.audio') }}</label>
      <select id="audio-select" v-model="selectedAudio" class="setting-select" @change="onAudioChange">
        <option v-for="track in audioTracks" :key="track.index" :value="track.index">
          {{ formatAudioLabel(track) }}
        </option>
      </select>
    </div>

    <div v-if="subtitleTracks.length" class="setting-row">
      <label class="setting-label" for="subtitle-select">{{ t('library.subtitles') }}</label>
      <select id="subtitle-select" v-model="selectedSubtitle" class="setting-select" @change="onSubtitleChange">
        <option :value="-1">{{ t('library.none') }}</option>
        <option v-for="track in subtitleTracks" :key="track.index" :value="track.index">
          {{ formatSubtitleLabel(track) }}
        </option>
      </select>
    </div>

    <div class="setting-actions">
      <button v-if="bingeVisible && bingeAvailable" class="binge-btn" :class="{ active: bingeActive }"
        :title="bingeActive ? t('library.binge_watch_on_auto_advance_enabled_click_to_turn_off') : t('library.binge_watch_off_click_to_auto_play_the_next_episode_when_this_one_ends')"
        @click="emit('toggle-binge')">
        <span class="binge-dot" />
        {{ t(bingeActive ? 'library.binge_on' : 'library.binge_off') }}
      </button>

      <button v-show="showIntroButton" class="skip-intro-btn" @click="onSkipIntro">
        {{ t('library.skip_intro') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.video-settings {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.setting-row {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.setting-label {
  font-size: 0.68rem;
  font-weight: 600;
  color: var(--text-muted);
  letter-spacing: 0.04em;
}

.setting-select {
  width: 100%;
  min-width: 0;
  padding: 8px 28px 8px 10px;
  font-size: 12px;
  border-radius: 8px;
  background-position: right 6px center;
}

.setting-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding-top: 4px;
}

.jump-group {
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
  position: relative;
}

/* Binge button sits between the dropdowns and the jump-group. Active state gets
   the cyan-magenta gradient used for the LIVE badge. */
.binge-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  background: var(--bg-surface);
  color: var(--text-primary);
  border: 1px solid var(--border-subtle);
  border-radius: 9px;
  font-size: 12px;
  font-weight: 600;
  font-family: var(--font-sans);
  letter-spacing: 0.04em;
  text-transform: uppercase;
  cursor: pointer;
  transition: background var(--transition-fast), border-color var(--transition-fast);
  white-space: nowrap;
}

.binge-btn:hover {
  background: var(--bg-surface-hover);
  border-color: var(--border-hover);
}

.binge-btn.active {
  background: linear-gradient(90deg, rgba(0, 224, 255, 0.18), rgba(255, 62, 214, 0.18));
  border-color: rgba(0, 224, 255, 0.6);
  color: var(--text-primary);
  box-shadow: 0 0 12px rgba(0, 224, 255, 0.25);
}

.binge-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--text-secondary);
}

.binge-btn.active .binge-dot {
  background: var(--color-accent-cyan, #00e0ff);
  box-shadow: 0 0 6px var(--color-accent-cyan, #00e0ff);
}

.skip-intro-btn {
  padding: 6px 14px;
  background: var(--accent-primary);
  color: var(--bg-deep);
  border: none;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 600;
  font-family: var(--font-sans);
  cursor: pointer;
  box-shadow: 0 2px 8px rgba(34, 211, 238, 0.25);
  transition: background var(--transition-fast), box-shadow var(--transition-fast);
}

.skip-intro-btn:hover {
  background: #67e8f9;
  box-shadow: 0 0 18px var(--accent-primary-glow);
}
</style>
