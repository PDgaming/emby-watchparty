<template>
  <div class="flex items-start gap-4 p-4 max-[640px]:px-4 max-[640px]:py-2 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-[var(--radius-md)]">
    <i class="grid place-items-center w-11 h-11 shrink-0 text-accent bg-[var(--accent-primary-dim)] border border-[rgba(123, 159, 212,0.18)] rounded-md">
      <slot name="icon"></slot>
    </i>
    <div class="flex-1 min-w-0">
      <h3 class="text-base font-semibold mb-1 text-text-primary">
        <slot name="heading"></slot>
      </h3>
      <div class="text-text-secondary text-[0.92rem] leading-[1.5]">
        <slot></slot>
      </div>
    </div>
  </div>
</template>
