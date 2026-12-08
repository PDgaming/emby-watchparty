<script setup lang="ts">
defineProps<{
  msg: string
}>()
</script>

<template>
  <div class="greetings">
    <p class="eyebrow">Emby Watch Party</p>
    <h1>{{ msg }}</h1>
    <p class="lead"><slot /></p>
  </div>
</template>

<style scoped>
.greetings {
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
}

.eyebrow {
  font-size: 0.8rem;
  font-weight: 600;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--accent-primary);
}

h1 {
  font-size: clamp(1.8rem, 4vw, 2.8rem);
  line-height: 1.1;
  letter-spacing: -0.03em;
  background: linear-gradient(135deg, var(--text-primary) 0%, var(--accent-primary) 100%);
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  background-clip: text;
}

.lead {
  font-size: 1rem;
  color: var(--text-secondary);
  max-width: 38rem;
}

@media (max-width: 640px) {
  .lead {
    font-size: 0.95rem;
  }
}
</style>
