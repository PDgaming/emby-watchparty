<script setup lang="ts">
import { t } from '@/i18n'
import { onMounted, onUnmounted, ref } from 'vue'

const emit = defineEmits<{
  confirm: []
  cancel: []
}>()

const cancelButton = ref<HTMLButtonElement | null>(null)

function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return
  event.preventDefault()
  emit('cancel')
}

// Focus the safe choice so Enter / Space after the dialog opens keeps the
// viewer in the party rather than dropping them out of it.
onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  cancelButton.value?.focus()
})

onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <div
    class="fixed inset-0 z-[10000] flex items-center justify-center bg-black/70 p-4"
    @click.self="emit('cancel')"
  >
    <div
      class="w-full max-w-[380px] rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-secondary)] p-[var(--space-lg)] shadow-[var(--shadow-lg)]"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="leave-party-title"
      aria-describedby="leave-party-message"
    >
      <h2 id="leave-party-title" class="m-0 mb-2 text-[1.1rem]">
        {{ t('party.leave_confirm_title') }}
      </h2>
      <p id="leave-party-message" class="m-0 mb-5 text-[0.9rem] leading-[1.5] text-text-secondary">
        {{ t('party.leave_confirm_message') }}
      </p>
      <div class="flex justify-end gap-2">
        <button
          ref="cancelButton"
          type="button"
          class="px-4 py-[7px] text-[13px] font-medium text-text-secondary bg-transparent border border-[var(--border-subtle)] rounded-[5px] cursor-pointer whitespace-nowrap transition hover:text-text-primary hover:bg-[var(--bg-surface)]"
          @click="emit('cancel')"
        >
          {{ t('party.stay') }}
        </button>
        <button
          type="button"
          class="px-4 py-[7px] text-[13px] font-medium text-[#fb7185] bg-[rgba(255,70,90,0.12)] border border-[rgba(255,70,90,0.4)] rounded-[5px] cursor-pointer whitespace-nowrap transition hover:bg-[rgba(255,70,90,0.22)]"
          @click="emit('confirm')"
        >
          {{ t('party.leave_party') }}
        </button>
      </div>
    </div>
  </div>
</template>
