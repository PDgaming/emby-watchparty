<script setup lang="ts">
import { t } from '@/i18n'
import LanguageSelector from '@/components/LanguageSelector.vue'
</script>

<template>
  <div class="not-found-page page-shell">
    <div class="not-found-card glass">
      <div class="not-found-top">
        <span class="badge badge-primary">404</span>
        <LanguageSelector />
      </div>
      <p class="eyebrow">Emby Watch Party</p>
      <h1>{{ t('interface.not_found.the_page_you_re_looking_for_doesn_t_exist') }}</h1>
      <p class="not-found-copy">The link may be stale, or the party page may have moved.</p>
      <div class="not-found-actions">
        <router-link to="/" class="btn btn-primary">{{ t('interface.not_found.go_home') }}</router-link>
      </div>
    </div>
  </div>
</template>

<style scoped>
.not-found-page {
  min-height: 100vh;
  min-height: 100dvh;
  display: grid;
  place-items: center;
}

.not-found-card {
  width: min(100%, 640px);
  padding: clamp(1.25rem, 3vw, 2.25rem);
  display: flex;
  flex-direction: column;
  gap: var(--space-md);
  box-shadow: var(--shadow-lg);
}

.not-found-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--space-md);
  flex-wrap: wrap;
}

.eyebrow {
  font-size: 0.8rem;
  font-weight: 600;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--accent-primary);
}

.not-found-card h1 {
  font-size: clamp(1.6rem, 4vw, 2.4rem);
  line-height: 1.15;
}

.not-found-copy {
  max-width: 34rem;
}

.not-found-actions {
  margin-top: var(--space-sm);
}
</style>
