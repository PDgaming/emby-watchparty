<script setup lang="ts">
import { t } from '@/i18n'
import LanguageSelector from '@/components/LanguageSelector.vue'
import HelloWorld from './HelloWorld.vue'
import WelcomeItem from './WelcomeItem.vue'
import ToolingIcon from './icons/IconTooling.vue'

defineProps<{ error?: string | null }>()
defineEmits<{ retry: [] }>()
</script>

<template>
  <main
    class="min-h-screen grid place-items-center p-[max(var(--space-lg),var(--safe-top))_max(var(--space-lg),var(--safe-right))_max(var(--space-lg),var(--safe-bottom))_max(var(--space-lg),var(--safe-left))]"
    role="status" aria-live="polite">
    <div
      class="glass w-full max-w-[760px] p-[clamp(1.25rem,3vw,2.5rem)] flex flex-col gap-6 shadow-[var(--shadow-lg)] max-[640px]:p-6">
      <div class="flex items-center justify-between gap-4 flex-wrap max-[640px]:items-start">
        <div class="badge badge-primary">Watch Party</div>
        <LanguageSelector class="ml-auto max-[640px]:ml-0" />
      </div>
      <HelloWorld :msg="t('interface.the_welcome.starting_watchparty')">
        {{ t('interface.the_welcome.vue_is_connecting_to_your_watchparty_server') }}
      </HelloWorld>
      <WelcomeItem class="mt-0">
        <template #icon>
          <ToolingIcon />
        </template>
        <template #heading>{{ error ? t('interface.the_welcome.server_unavailable') :
          t('interface.the_welcome.loading_session') }}</template>
        <template v-if="error">
          <div class="flex flex-col items-start gap-4">
            <span class="text-danger">{{ error }}</span>
            <button class="btn btn-primary" type="button" @click="$emit('retry')">{{ t('interface.the_welcome.retry')
              }}</button>
          </div>
        </template>
        <span v-else class="inline-flex items-center gap-2 text-text-secondary">
          <span
            class="w-4 h-4 border-2 border-white/20 border-t-accent rounded-full animate-[spin_0.8s_linear_infinite] shrink-0"
            aria-hidden="true" />
          {{ t('interface.the_welcome.checking_authentication_and_runtime_configuration') }}
        </span>
      </WelcomeItem>
    </div>
  </main>
</template>
