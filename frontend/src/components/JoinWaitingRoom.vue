<script setup lang="ts">
import { t, translationComposer } from '@/i18n'
import { I18nT } from 'vue-i18n'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { usePartyStore } from '@/stores/party'

const party = usePartyStore()

const now = ref(Date.now())
let tick: ReturnType<typeof setInterval> | null = null

onMounted(() => {
  tick = setInterval(() => {
    now.value = Date.now()
  }, 500)
})

onUnmounted(() => {
  if (tick) clearInterval(tick)
})

const secondsRemaining = computed(() => {
  if (!party.pendingVote) return 0
  return Math.max(0, Math.ceil((party.pendingVote.timeoutAt - now.value) / 1000))
})

const timerLabel = computed(() => {
  const s = secondsRemaining.value
  const mm = Math.floor(s / 60).toString().padStart(2, '0')
  const ss = (s % 60).toString().padStart(2, '0')
  return `${mm}:${ss}`
})

// Show anonymized progress to the late joiner. We don't leak which
// individual user voted which way -- only the aggregate count. This
// keeps the experience less awkward if the vote fails.
const progressText = computed(() => {
  if (!party.pendingVote) return ''
  const total = party.pendingVote.eligibleVoters.length
  const voted = Object.keys(party.pendingVote.votes).length
  return t('interface.join_waiting_room.progress', { voted, total })
})
</script>

<template>
  <div v-if="party.pendingVote && party.pendingVote.isPending" class="fixed inset-0 bg-bg-deep flex items-center justify-center z-[9500]">
    <div class="text-center max-w-[440px] p-10 text-text-primary">
      <div class="w-16 h-16 border-4 border-white/10 border-t-accent rounded-full animate-[spin_0.9s_linear_infinite] mx-auto mb-6"></div>
      <h2 class="m-0 mb-3 text-2xl">{{ t('interface.join_waiting_room.waiting_for_party_approval') }}</h2>
      <p class="m-0 mb-6 text-text-secondary text-[0.95rem] leading-[1.5]"> {{ t('interface.join_waiting_room.your_request_to_join_is_being_reviewed_the_party_will_decide_whether_to_restart_') }} </p>

      <I18nT keypath="interface.join_waiting_room.timer" :i18n="translationComposer" tag="div" class="text-base text-accent mb-2">
        <template #time><strong class="font-mono text-[1.2rem]">{{ timerLabel }}</strong></template>
      </I18nT>

      <div class="text-[0.9rem] text-text-muted">{{ progressText }}</div>
    </div>
  </div>
</template>
