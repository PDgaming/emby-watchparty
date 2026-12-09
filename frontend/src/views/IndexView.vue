<script setup lang="ts">
import { t } from '@/i18n'
import { computed, ref, onMounted, onUnmounted, defineAsyncComponent } from 'vue'
import { useRouter } from 'vue-router'
import { ApiError, api } from '@/api/client'
import { withPrefix } from '@/utils/appPrefix'
import { useAuthStore } from '@/stores/auth'
import { getClientId } from '@/stores/party'
import { getHiddenParties } from '@/utils/hiddenParties'

// Modal is only opened in the REQUIRE_LOGIN=true create flow,
// so defer loading until the user actually clicks Create.
const EmbyLoginModal = defineAsyncComponent(
  () => import('@/components/EmbyLoginModal.vue'),
)

const router = useRouter()
const auth = useAuthStore()
const partyCode = ref('')
const status = ref<string | (() => string)>('')
const displayedStatus = computed(() => typeof status.value === 'function' ? status.value() : status.value)
const creating = ref(false)

// Active-party listing (only shown when REQUIRE_LOGIN is off). Polled so
// parties appear / disappear and the "now watching" title stays current.
interface ActiveParty {
  code: string
  title: string | null
  user_count: number
  playing: boolean
  locked: boolean
}
const parties = ref<ActiveParty[]>([])
const partyListStatus = ref('')
let pollTimer: ReturnType<typeof setInterval> | null = null

async function loadParties() {
  if (auth.requireLogin) {
    parties.value = []
    return
  }
  try {
    const data = await api.listParties()
    const hidden = getHiddenParties()
    parties.value = (data.parties || []).filter((p: ActiveParty) => !hidden.includes(p.code))
    partyListStatus.value = ''
  } catch (error: unknown) {
    // Assign on every failure path, not just the rate-limited one. Setting it
    // only on 429 left the banner up for the rest of the session, so a later
    // backend outage was reported to the user as rate limiting. The empty
    // string keeps the base branch's "stay quiet, the next poll retries".
    partyListStatus.value =
      error instanceof ApiError && error.code === 'rate_limited' ? error.message : ''
  }
}

function joinListedParty(code: string) {
  // Reuses the normal join flow: a party that is mid-playback triggers
  // the late-joiner vote; an idle one joins straight away.
  router.push(`/party/${code}`)
}

// REQUIRE_LOGIN=true create flow: open the Emby login modal first,
// then post the credentials with /api/party/create so the creator
// becomes host atomically.
const showCreateModal = ref(false)
const createBusy = ref(false)
const createError = ref<string | (() => string) | null>(null)
const displayedCreateError = computed(() => typeof createError.value === 'function' ? createError.value() : createError.value)

onMounted(async () => {
  await auth.refresh().catch(() => { /* public index remains usable */ })
  try {
    const res = await fetch(withPrefix('/api/party/static-session'))
    const data = await res.json()
    if (data.party_id) {
      router.replace(`/party/${data.party_id}`)
      return
    }
  } catch {
    // No static session or error, show normal index
  }
  loadParties()
  pollTimer = setInterval(loadParties, 5000)
})

onUnmounted(() => {
  if (pollTimer) clearInterval(pollTimer)
})

async function createParty() {
  if (creating.value) return
  status.value = ''
  createError.value = null
  if (auth.requireLogin) {
    showCreateModal.value = true
    return
  }
  creating.value = true
  status.value = () => t('interface.index.creating_party')
  try {
    const data = await api.createParty({ client_id: getClientId() })
    if (data.party_id) {
      router.push(`/party/${data.party_id}`)
    } else {
      status.value = data.message || (() => t('interface.index.error_creating_party'))
      creating.value = false
    }
  } catch (error: unknown) {
    status.value = error instanceof Error ? error.message : (() => t('interface.index.error_creating_party'))
    creating.value = false
  }
}

async function submitCreateLogin(payload: { username: string; password: string }) {
  createBusy.value = true
  createError.value = null
  try {
    try {
      const data = await api.createParty({
        client_id: getClientId(),
        display_name: payload.username,
        username: payload.username,
        password: payload.password,
      })
      if (data.party_id) {
        showCreateModal.value = false
        router.push(`/party/${data.party_id}`)
      } else {
        createError.value = data.message || (() => t('interface.index.could_not_create_the_party'))
      }
    } catch (error: unknown) {
      createError.value = error instanceof Error ? error.message : (() => t('interface.index.could_not_create_the_party'))
    }
  } finally {
    createBusy.value = false
  }
}

function joinParty() {
  const code = partyCode.value.trim().replace(/[^a-zA-Z0-9]/g, '')
  if (!code) {
    status.value = () => t('interface.index.please_enter_a_valid_party_code')
    return
  }
  router.push(`/party/${code}`)
}

const canJoin = computed(() => partyCode.value.trim().replace(/[^a-zA-Z0-9]/g, '').length > 0)
</script>

<template>
  <div class="page-shell flex flex-col items-center justify-center min-h-screen min-h-dvh gap-8">
    <div class="text-center max-w-[760px]">
      <h1 class="text-[clamp(2rem,5vw,3.4rem)] tracking-[-0.04em] bg-[linear-gradient(135deg,var(--text-primary)_0%,var(--accent-primary)_100%)] bg-clip-text text-transparent">Emby Watch Party</h1>
      <p class="text-[clamp(1rem,2vw,1.15rem)] text-text-secondary mt-2">{{ t('interface.index.watch_together_wherever_you_are') }}</p>
    </div>

    <main class="grid grid-cols-2 max-[760px]:grid-cols-1 gap-6 max-w-[860px] w-full">
      <section class="action-card card text-left p-[clamp(1.25rem,2.5vw,2rem)] flex flex-col items-start gap-2 min-w-0">
        <div class="card-top">
          <div class="w-12 h-12 flex items-center justify-center text-2xl font-bold text-accent bg-[var(--accent-primary-dim)] rounded-[var(--radius-md)] mb-1" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>
          </div>
          <div>
            <h2 class="text-xl">{{ t('interface.index.create_party') }}</h2>
            <p class="text-[0.95rem] text-text-secondary mb-2 max-w-[28rem]">{{ t('interface.index.start_a_new_watch_party_and_invite_friends_to_join') }}</p>
          </div>
        </div>
        <button
          class="btn btn-primary mt-auto"
          type="button"
          :disabled="creating"
          @click="createParty"
        >
          {{ creating ? t('interface.index.creating_party') : t('interface.index.create_party') }}
        </button>
      </section>

      <section class="action-card card text-left p-[clamp(1.25rem,2.5vw,2rem)] flex flex-col items-start gap-2 min-w-0">
        <div class="card-top">
          <div class="w-12 h-12 flex items-center justify-center text-2xl font-bold text-accent bg-[var(--accent-primary-dim)] rounded-[var(--radius-md)] mb-1" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h4a2 2 0 012 2v14a2 2 0 01-2 2h-4M10 17l5-5-5-5M15 12H3"/></svg>
          </div>
          <div>
            <h2 class="text-xl">{{ t('interface.index.join_party') }}</h2>
            <p class="text-[0.95rem] text-text-secondary mb-2 max-w-[28rem]">{{ t('interface.index.enter_a_party_code_to_join_an_existing_watch_party') }}</p>
          </div>
        </div>
        <form class="grid grid-cols-[minmax(0,1fr)_auto] max-[760px]:grid-cols-1 gap-2 w-full mt-auto" @submit.prevent="joinParty">
          <label class="sr-only" for="party-code-input">{{ t('interface.index.party_code') }}</label>
          <input
            id="party-code-input"
            v-model="partyCode"
            class="text-center uppercase tracking-[0.15em] font-semibold min-w-0 placeholder:normal-case placeholder:tracking-normal placeholder:font-normal"
            :placeholder="t('interface.index.party_code')"
            type="text"
            maxlength="6"
            autocomplete="off"
            autocapitalize="characters"
            spellcheck="false"
            :aria-label="t('interface.index.party_code')"
          />
          <button class="btn btn-secondary max-[760px]:w-full" type="submit" :disabled="!canJoin">{{ t('interface.index.join') }}</button>
        </form>
      </section>
    </main>

    <div
      v-if="partyListStatus"
      class="text-text-secondary text-[0.9rem] text-center"
      data-testid="party-list-status"
      role="status"
    >
      {{ partyListStatus }}
    </div>

    <section v-if="!auth.requireLogin && parties.length" class="w-full max-w-[860px]">
      <div class="flex items-center justify-center gap-2 mb-4">
        <h2 class="text-[1.05rem] text-text-secondary m-0">{{ t('interface.index.active_parties') }}</h2>
        <span class="badge">{{ parties.length }}</span>
      </div>
      <ul class="list-none p-0 m-0 flex flex-col gap-2">
        <li
          v-for="p in parties"
          :key="p.code"
          class="card card-interactive grid grid-cols-[minmax(0,1fr)_auto] max-[760px]:grid-cols-1 items-center max-[760px]:items-start gap-4 px-6 py-4 cursor-pointer min-w-0"
          role="button"
          tabindex="0"
          @click="joinListedParty(p.code)"
          @keydown.enter.prevent="joinListedParty(p.code)"
          @keydown.space.prevent="joinListedParty(p.code)"
        >
          <div class="flex flex-col min-w-0 gap-[0.15rem]">
            <span class="text-[0.7rem] uppercase tracking-[0.08em] text-accent-secondary">{{ p.playing ? t('interface.index.now_watching') : t('interface.index.in_lobby') }}</span>
            <span class="text-[0.95rem] font-semibold text-text-primary whitespace-nowrap overflow-hidden text-ellipsis" :title="p.playing ? (p.title || '') : t('interface.index.no_video_selected_yet')">{{ p.playing ? p.title : t('interface.index.no_video_selected_yet') }}</span>
          </div>
          <div class="flex items-center gap-2 shrink-0 flex-wrap justify-end max-[760px]:justify-start">
            <span class="text-[0.85rem] text-text-secondary">{{ t('interface.index.people', { count: p.user_count }) }}</span>
            <span v-if="p.locked" class="text-[0.7rem] uppercase tracking-[0.05em] text-text-muted border border-[var(--border-subtle)] rounded-[var(--radius-sm)] px-[0.4rem] py-[0.1rem]">{{ t('interface.index.locked') }}</span>
            <span class="font-mono text-[0.85rem] tracking-[0.1em] text-accent">{{ p.code }}</span>
          </div>
        </li>
      </ul>
      <p class="mt-2 text-[0.8rem] text-text-muted text-center">{{ t('interface.index.joining_a_party_that_is_mid_playback_asks_the_current_watchers_to_let_you_in') }}</p>
    </section>

    <div v-if="displayedStatus" class="status-msg text-text-secondary text-[0.9rem] text-center" role="status" aria-live="polite">{{ displayedStatus }}</div>

    <EmbyLoginModal
      v-if="showCreateModal"
      :title="t('interface.index.login_to_create_a_party')"
      :description="t('interface.index.create_login_description', { provider: auth.mediaServerName })"
      :provider-name="auth.mediaServerName"
      :submit-label="t('interface.index.create_party')"
      :busy="createBusy"
      :error-message="displayedCreateError"
      @submit="submitCreateLogin"
      @cancel="showCreateModal = false"
    />

    <footer class="mt-4 text-[0.85rem] text-text-muted flex gap-2 items-center flex-wrap justify-center">
      <router-link to="/version">{{ t('interface.index.version_info') }}</router-link>
      <span class="opacity-40">&middot;</span>
      <a href="https://ko-fi.com/jedziah" target="_blank" rel="noopener">{{ t('interface.index.support_on_ko_fi') }}</a>
    </footer>
  </div>
</template>
