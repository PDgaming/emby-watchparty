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
  <main class="startup" role="status" aria-live="polite">
    <div class="startup-shell glass">
      <div class="startup-top">
        <div class="startup-badge badge badge-primary">Watch Party</div>
        <LanguageSelector class="startup-language" />
      </div>
      <HelloWorld :msg="t('interface.the_welcome.starting_watchparty')">
        {{ t('interface.the_welcome.vue_is_connecting_to_your_watchparty_server') }}
      </HelloWorld>
      <WelcomeItem class="startup-item">
        <template #icon>
          <ToolingIcon />
        </template>
        <template #heading>{{ error ? t('interface.the_welcome.server_unavailable') : t('interface.the_welcome.loading_session') }}</template>
        <template v-if="error">
          <div class="startup-state startup-state-error">
            <span class="startup-error">{{ error }}</span>
            <button class="btn btn-primary" type="button" @click="$emit('retry')">{{ t('interface.the_welcome.retry') }}</button>
          </div>
        </template>
        <span v-else class="startup-loading">
          <span class="spinner" aria-hidden="true" />
          {{ t('interface.the_welcome.checking_authentication_and_runtime_configuration') }}
        </span>
      </WelcomeItem>
    </div>
  </main>
</template>

<style scoped>
.startup {
  min-height: 100vh;
  min-height: 100dvh;
  display: grid;
  place-items: center;
  padding: max(var(--space-lg), var(--safe-top))
    max(var(--space-lg), var(--safe-right))
    max(var(--space-lg), var(--safe-bottom))
    max(var(--space-lg), var(--safe-left));
}

.startup-shell {
  width: min(100%, 760px);
  padding: clamp(1.25rem, 3vw, 2.5rem);
  display: flex;
  flex-direction: column;
  gap: var(--space-lg);
  box-shadow: var(--shadow-lg);
}

.startup-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-md);
  flex-wrap: wrap;
}

.startup-language {
  margin-left: auto;
}

.startup-item {
  margin-top: 0;
}

.startup-state {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-md);
}

.startup-error {
  color: var(--color-danger);
}

.startup-loading {
  display: inline-flex;
  align-items: center;
  gap: var(--space-sm);
  color: var(--text-secondary);
}

.spinner {
  width: 16px;
  height: 16px;
  border: 2px solid rgba(255, 255, 255, 0.18);
  border-top-color: var(--accent-primary);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
  flex-shrink: 0;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

@media (max-width: 640px) {
  .startup-shell {
    padding: var(--space-lg);
  }
  .startup-top {
    align-items: flex-start;
  }
  .startup-language {
    margin-left: 0;
  }
}
</style>
