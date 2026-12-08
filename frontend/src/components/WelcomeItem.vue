<template>
  <div class="item">
    <i>
      <slot name="icon"></slot>
    </i>
    <div class="details">
      <h3>
        <slot name="heading"></slot>
      </h3>
      <div class="body">
        <slot></slot>
      </div>
    </div>
  </div>
</template>

<style scoped>
.item {
  display: flex;
  gap: var(--space-md);
  align-items: flex-start;
  padding: var(--space-md);
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
}

.details {
  flex: 1;
  min-width: 0;
}

i {
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  flex-shrink: 0;
  color: var(--accent-primary);
  background: var(--accent-primary-dim);
  border: 1px solid rgba(34, 211, 238, 0.18);
  border-radius: 12px;
}

h3 {
  font-size: 1rem;
  font-weight: 600;
  margin-bottom: 0.25rem;
  color: var(--text-primary);
}

.body {
  color: var(--text-secondary);
  font-size: 0.92rem;
  line-height: 1.5;
}

@media (max-width: 640px) {
  .item {
    padding: var(--space-sm) var(--space-md);
  }
}
</style>
