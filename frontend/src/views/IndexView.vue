<script setup lang="ts">
import { t } from '@/i18n'
import LanguageSelector from '@/components/LanguageSelector.vue'
import { computed, ref, onMounted, onUnmounted, defineAsyncComponent } from 'vue'
import { useRouter } from 'vue-router'
import { ApiError, api } from '@/api/client'
import { withPrefix } from '@/utils/appPrefix'
import { useAuthStore } from '@/stores/auth'
import { getClientId } from '@/stores/party'
import { getHiddenParties } from '@/utils/hiddenParties'
import { version } from '../../package.json'

const releaseLine = version.split('.').slice(0, 2).join('.')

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
  <div class="index-page page-shell">
    <div class="hero">
      <div class="hero-badge badge badge-primary">Watch Party {{ releaseLine }}</div>
      <h1>Emby Watch Party</h1>
      <p class="hero-tagline">{{ t('interface.index.watch_together_wherever_you_are') }}</p>
    </div>

    <main class="action-cards">
      <section class="action-card card action-card-create">
        <div class="card-top">
          <div class="card-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>
          </div>
          <div>
            <h2>{{ t('interface.index.create_party') }}</h2>
            <p>{{ t('interface.index.start_a_new_watch_party_and_invite_friends_to_join') }}</p>
          </div>
        </div>
        <button
          class="btn btn-primary card-action"
          type="button"
          :disabled="creating"
          @click="createParty"
        >
          {{ creating ? t('interface.index.creating_party') : t('interface.index.create_party') }}
        </button>
      </section>

      <section class="action-card card">
        <div class="card-top">
          <div class="card-icon card-icon-secondary" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h4a2 2 0 012 2v14a2 2 0 01-2 2h-4M10 17l5-5-5-5M15 12H3"/></svg>
          </div>
          <div>
            <h2>{{ t('interface.index.join_party') }}</h2>
            <p>{{ t('interface.index.enter_a_party_code_to_join_an_existing_watch_party') }}</p>
          </div>
        </div>
        <form class="join-form" @submit.prevent="joinParty">
          <label class="sr-only" for="party-code-input">{{ t('interface.index.party_code') }}</label>
          <input
            id="party-code-input"
            v-model="partyCode"
            :placeholder="t('interface.index.party_code')"
            type="text"
            maxlength="6"
            autocomplete="off"
            autocapitalize="characters"
            spellcheck="false"
            :aria-label="t('interface.index.party_code')"
          />
          <button class="btn btn-secondary" type="submit" :disabled="!canJoin">{{ t('interface.index.join') }}</button>
        </form>
      </section>
    </main>

    <div class="index-toolbar">
      <LanguageSelector />
    </div>

    <div
      v-if="partyListStatus"
      class="status-msg"
      data-testid="party-list-status"
      role="status"
    >
      {{ partyListStatus }}
    </div>

    <section v-if="!auth.requireLogin && parties.length" class="active-parties">
      <div class="section-head">
        <h2 class="ap-heading">{{ t('interface.index.active_parties') }}</h2>
        <span class="badge">{{ parties.length }}</span>
      </div>
      <ul class="ap-list">
        <li
          v-for="p in parties"
          :key="p.code"
          class="ap-item card card-interactive"
          role="button"
          tabindex="0"
          @click="joinListedParty(p.code)"
          @keydown.enter.prevent="joinListedParty(p.code)"
          @keydown.space.prevent="joinListedParty(p.code)"
        >
          <div class="ap-now">
            <span class="ap-label">{{ p.playing ? t('interface.index.now_watching') : t('interface.index.in_lobby') }}</span>
            <span class="ap-title" :title="p.playing ? (p.title || '') : t('interface.index.no_video_selected_yet')">{{ p.playing ? p.title : t('interface.index.no_video_selected_yet') }}</span>
          </div>
          <div class="ap-meta">
            <span class="ap-count">{{ t('interface.index.people', { count: p.user_count }) }}</span>
            <span v-if="p.locked" class="ap-badge">{{ t('interface.index.locked') }}</span>
            <span class="ap-code">{{ p.code }}</span>
          </div>
        </li>
      </ul>
      <p class="ap-hint">{{ t('interface.index.joining_a_party_that_is_mid_playback_asks_the_current_watchers_to_let_you_in') }}</p>
    </section>

    <div v-if="displayedStatus" class="status-msg" role="status" aria-live="polite">{{ displayedStatus }}</div>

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

    <footer class="index-footer">
      <router-link to="/version">{{ t('interface.index.version_info') }}</router-link>
      <span class="dot">&middot;</span>
      <a href="https://ko-fi.com/jedziah" target="_blank" rel="noopener">{{ t('interface.index.support_on_ko_fi') }}</a>
    </footer>
  </div>
</template>

<style scoped>
.index-page {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: 100vh;
  min-height: 100dvh;
  gap: var(--space-xl);
}

.index-toolbar {
  width: min(100%, 860px);
  display: flex;
  justify-content: center;
}

.hero {
  text-align: center;
  max-width: 760px;
}

.hero-badge {
  margin-bottom: var(--space-md);
}

.hero h1 {
  font-size: clamp(2rem, 5vw, 3.4rem);
  letter-spacing: -0.04em;
  background: linear-gradient(135deg, var(--text-primary) 0%, var(--accent-primary) 100%);
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  background-clip: text;
}

.hero-tagline {
  font-size: clamp(1rem, 2vw, 1.15rem);
  color: var(--text-secondary);
  margin-top: var(--space-sm);
}

.action-cards {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-lg);
  max-width: 860px;
  width: 100%;
}

.action-card {
  text-align: left;
  padding: clamp(1.25rem, 2.5vw, 2rem);
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-sm);
  min-width: 0;
}

.card-icon {
  width: 48px;
  height: 48px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 1.5rem;
  font-weight: 700;
  color: var(--accent-primary);
  background: var(--accent-primary-dim);
  border-radius: var(--radius-md);
  margin-bottom: var(--space-xs);
}

.action-card h2 {
  font-size: 1.25rem;
}

.action-card p {
  font-size: 0.95rem;
  color: var(--text-secondary);
  margin-bottom: var(--space-sm);
  max-width: 28rem;
}

.card-action {
  margin-top: auto;
}

.join-form {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: var(--space-sm);
  width: 100%;
  margin-top: auto;
}

.join-form input {
  text-align: center;
  text-transform: uppercase;
  letter-spacing: 0.15em;
  font-weight: 600;
  min-width: 0;
}

.join-form input::placeholder {
  text-transform: none;
  letter-spacing: 0;
  font-weight: 400;
  font-size: 0.9em;
}

.status-msg {
  color: var(--text-secondary);
  font-size: 0.9rem;
  text-align: center;
}

/* ─── Active parties ─── */
.active-parties {
  width: min(100%, 860px);
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-sm);
  margin-bottom: var(--space-md);
}

.ap-heading {
  font-size: 1.05rem;
  color: var(--text-secondary);
  margin: 0;
}

.ap-list {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-sm);
}

.ap-item {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--space-md);
  padding: var(--space-md) var(--space-lg);
  cursor: pointer;
  min-width: 0;
}

.ap-now {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 0.15rem;
}

.ap-label {
  font-size: 0.7rem;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--accent-secondary);
}

.ap-title {
  font-size: 0.95rem;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ap-meta {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  flex-shrink: 0;
  flex-wrap: wrap;
  justify-content: flex-end;
}

.ap-count {
  font-size: 0.85rem;
  color: var(--text-secondary);
}

.ap-badge {
  font-size: 0.7rem;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-muted);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  padding: 0.1rem 0.4rem;
}

.ap-code {
  font-family: var(--font-mono);
  font-size: 0.85rem;
  letter-spacing: 0.1em;
  color: var(--accent-primary);
}

.ap-hint {
  margin-top: var(--space-sm);
  font-size: 0.8rem;
  color: var(--text-muted);
  text-align: center;
}

.index-footer {
  margin-top: var(--space-md);
  font-size: 0.85rem;
  color: var(--text-muted);
  display: flex;
  gap: var(--space-sm);
  align-items: center;
  flex-wrap: wrap;
  justify-content: center;
}

.dot { opacity: 0.4; }

@media (max-width: 760px) {
  .action-cards {
    grid-template-columns: 1fr;
  }
  .join-form {
    grid-template-columns: 1fr;
  }
  .join-form .btn {
    width: 100%;
  }
  .ap-item {
    grid-template-columns: 1fr;
    align-items: flex-start;
  }
  .ap-meta {
    justify-content: flex-start;
  }
}

@media (max-width: 420px) {
  .action-card {
    padding: var(--space-lg);
  }
}
</style>
