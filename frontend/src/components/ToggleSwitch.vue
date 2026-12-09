<script setup lang="ts">
// Default the model to `false` so the toggle never has an undefined
// state. With no default, defineModel<boolean>() yields Ref<boolean |
// undefined>, which forced every @update:model-value handler at every
// call site to accept (boolean | undefined) -- noisy and incorrect for
// a control that always represents a definite on/off.
const model = defineModel<boolean>({ default: false })

// Required on purpose. Every call site puts its wording in a sibling
// element, outside this component's <label>, so the native association
// never formed and the control announced as an unnamed checkbox -- the
// same "checkbox, not checked" for all eleven of them, with nothing
// saying which setting was being changed. Making it optional would let
// the next call site reintroduce exactly that, silently; required means
// vue-tsc refuses the build instead.
defineProps<{ label: string }>()
</script>

<template>
  <label class="relative inline-flex cursor-pointer">
    <!-- role="switch" rather than the default checkbox semantics: this is an
         on/off control, and screen readers then say "on"/"off" instead of
         "checked"/"not checked". It stays a real checkbox input so the
         keyboard behaviour and :checked styling below are the browser's. -->
    <input class="peer absolute opacity-0 w-0 h-0" type="checkbox" role="switch" :aria-label="label" v-model="model" />
    <span class="w-10 h-[22px] bg-[var(--bg-surface)] border border-[var(--border-default)] rounded-full transition-all duration-150 flex items-center p-[2px] peer-checked:bg-[var(--accent-primary-dim)] peer-checked:border-accent">
      <span class="w-4 h-4 bg-text-muted rounded-full transition-all duration-150 peer-checked:translate-x-[18px] peer-checked:bg-accent" />
    </span>
  </label>
</template>
