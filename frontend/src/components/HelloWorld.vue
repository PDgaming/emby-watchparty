<script setup lang="ts">
defineProps<{
  msg: string
}>()
</script>

<template>
  <div class="flex flex-col gap-1">
    <p class="text-[0.8rem] font-semibold tracking-[0.12em] uppercase text-accent">Emby Watch Party</p>
    <h1
      class="text-[clamp(1.8rem,4vw,2.8rem)] leading-[1.1] tracking-[-0.03em] bg-[linear-gradient(135deg,var(--text-primary)_0%,var(--accent-primary)_100%)] bg-clip-text text-transparent">
      {{ msg }}</h1>
    <p class="text-base text-text-secondary max-w-152 max-[640px]:text-[0.95rem]">
      <slot />
    </p>
  </div>
</template>
