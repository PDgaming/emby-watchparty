<script setup lang="ts">
defineProps<{
  msg: string
}>()
</script>

<template>
  <div class="flex flex-col gap-1">
    <h1 class="text-[clamp(1.8rem,4vw,2.8rem)] leading-[1.1] tracking-[-0.03em] ">
      {{ msg }}</h1>
    <p class="text-base text-text-secondary max-w-152 max-[640px]:text-[0.95rem]">
      <slot />
    </p>
  </div>
</template>
