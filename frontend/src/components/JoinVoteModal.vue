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

const hasVoted = computed(() => party.pendingVote?.myVote !== null)

const tallyText = computed(() => {
  if (!party.pendingVote) return ''
  const total = party.pendingVote.eligibleVoters.length
  const voted = Object.keys(party.pendingVote.votes).length
  return t('interface.join_vote.tally', { voted, total })
})

function vote(choice: 'yes' | 'no') {
  party.submitVote(choice)
}
</script>

<template>
  <div v-if="party.pendingVote && !party.pendingVote.isPending" class="fixed inset-0 bg-black/65 flex items-center justify-center z-[9000]">
    <div class="bg-bg-secondary text-text-primary border border-[var(--border-subtle)] rounded-[10px] px-7 py-8 min-w-[360px] max-w-[480px] shadow-[0_16px_48px_rgba(0,0,0,0.6)]">
      <h2 class="m-0 mb-2 text-[1.35rem]">{{ t('interface.join_vote.title', { username: party.pendingVote.lateJoinerUsername ?? '' }) }}</h2>
      <p class="m-0 mb-4 text-text-secondary text-[0.95rem]"> {{ t('interface.join_vote.accepting_will_restart_the_video_from_the_beginning_so_everyone_stays_in_sync') }} </p>

      <I18nT keypath="interface.join_vote.timer" :i18n="translationComposer" tag="div" class="text-[0.95rem] mb-4 text-accent">
        <template #time><strong class="font-mono text-[1.1rem]">{{ timerLabel }}</strong></template>
      </I18nT>

      <div v-if="!hasVoted" class="flex gap-3 mb-4">
        <button class="flex-1 px-4 py-2.5 border-0 rounded-md text-base font-semibold cursor-pointer transition-[filter] duration-150 hover:brightness-110 bg-[#2d8a5c] text-white" @click="vote('yes')">{{ t('interface.join_vote.accept') }}</button>
        <button class="flex-1 px-4 py-2.5 border-0 rounded-md text-base font-semibold cursor-pointer transition-[filter] duration-150 hover:brightness-110 bg-[#8a2d3a] text-white" @click="vote('no')">{{ t('interface.join_vote.decline') }}</button>
      </div>
      <div v-else class="p-3 bg-white/5 rounded-md text-center text-text-secondary mb-4"> {{ t('interface.join_vote.your_vote_was_recorded_waiting_for_others') }} </div>

      <div class="text-[0.85rem] text-text-secondary mb-2">{{ tallyText }}</div>
      <ul class="list-none p-0 m-0 flex flex-col gap-1.5">
        <li
          v-for="voter in party.pendingVote.eligibleVoters"
          :key="voter"
          class="flex justify-between items-center px-3 py-2 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-[9px] text-[0.9rem]"
          :class="{ 'bg-[var(--bg-surface-hover)]': party.pendingVote.votes[voter] !== undefined }"
        >
          {{ voter }}
          <span v-if="party.pendingVote.votes[voter] === 'yes'" class="text-[0.7rem] uppercase font-semibold px-[9px] py-0.5 rounded-full tracking-[0.04em] bg-[var(--accent-green-dim)] text-accent-green border border-[rgba(52,211,153,0.25)]">{{ t('interface.join_vote.yes') }}</span>
          <span v-else-if="party.pendingVote.votes[voter] === 'no'" class="text-[0.7rem] uppercase font-semibold px-[9px] py-0.5 rounded-full tracking-[0.04em] bg-[rgba(244,63,94,0.12)] text-[#fb7185] border border-[rgba(244,63,94,0.25)]">{{ t('interface.join_vote.no') }}</span>
          <span v-else class="text-[0.7rem] uppercase font-semibold px-[9px] py-0.5 rounded-full tracking-[0.04em] bg-[var(--bg-surface)] text-text-muted border border-[var(--border-subtle)]">{{ t('interface.join_vote.waiting') }}</span>
        </li>
      </ul>
    </div>
  </div>
</template>
