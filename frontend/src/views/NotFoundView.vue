<script setup lang="ts">
import { t } from '@/i18n'
</script>

<template>
  <div class="page-shell min-h-screen min-h-dvh grid place-items-center">
    <div class="glass w-full max-w-[640px] flex flex-col gap-4 shadow-[var(--shadow-lg)]" style="padding:20px">
      <div class="flex justify-between items-center gap-4 flex-wrap">
        <span class="badge badge-primary">404</span>
      </div>
      <h1 class="text-[clamp(1.6rem,4vw,2.4rem)] leading-[1.15]">{{ t('interface.not_found.the_page_you_re_looking_for_doesn_t_exist') }}</h1>
      <p class="max-w-136 text-text-secondary">The link may be stale, or the party page may have moved.</p>
      <div class="mt-2">
        <router-link to="/" class="btn btn-primary">{{ t('interface.not_found.go_home') }}</router-link>
      </div>
    </div>
  </div>
</template>