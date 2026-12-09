<script setup lang="ts">
import { computed } from 'vue'
import {
  availableLanguages, languagePackError, languagePackLoading, languagePreference,
  refreshLanguagePacks, setLanguagePreference, t,
} from '@/i18n'
import type { LanguagePreference } from '@/i18n'

function changeLanguage(event: Event) {
  setLanguagePreference((event.target as HTMLSelectElement).value as LanguagePreference)
}

const unknownPreference = computed(() => languagePreference.value !== 'auto'
  && !availableLanguages.value.some(language => language.locale === languagePreference.value))
</script>

<template>
  <div class="inline-flex flex-col items-center max-w-full min-w-0 gap-[0.3rem]">
    <label class="inline-flex items-center flex-wrap gap-[0.4rem] text-text-secondary text-[0.8rem] max-w-full">
      <span>{{ t('core.language') }}</span>
      <select class="max-w-full min-w-0 overflow-hidden text-ellipsis px-[0.4rem] py-[0.3rem] border border-[var(--border-default)] rounded-[var(--radius-sm)] bg-bg-secondary text-text-primary text-[inherit]" :value="languagePreference" @change="changeLanguage">
        <option value="auto">{{ t('core.browser_language') }}</option>
        <option v-if="unknownPreference" :value="languagePreference">{{ languagePreference }}</option>
        <option v-for="language in availableLanguages" :key="language.locale" :value="language.locale" :lang="language.locale">{{ language.name }}</option>
      </select>
    </label>
    <span v-if="languagePackLoading" class="block max-w-[24rem] text-text-secondary text-[0.75rem]" role="status">{{ t('languageRuntime.loading') }}</span>
    <span v-else-if="languagePackError" class="block max-w-[24rem] text-text-secondary text-[0.75rem]" role="status">
      {{ t('languageRuntime.unavailable') }}
      <button type="button" class="ml-[0.4rem] text-accent font-[inherit] bg-transparent border-0 cursor-pointer" @click="refreshLanguagePacks()">{{ t('languageRuntime.retry') }}</button>
    </span>
  </div>
</template>
