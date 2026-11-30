<template>
  <div v-if="promptState.open" class="prompt-overlay" @click.self="cancel" @keydown.esc.stop="cancel">
    <div class="prompt-box" role="dialog" aria-modal="true">
      <div class="prompt-title" v-if="promptState.title">{{ promptState.title }}</div>
      <div class="prompt-label" v-if="promptState.label">{{ promptState.label }}</div>
      <input
        ref="inputRef"
        v-model="promptState.value"
        class="prompt-input"
        type="text"
        :placeholder="promptState.placeholder"
        @keydown.enter.prevent="confirm"
        @keydown.esc.prevent="cancel"
      >
      <div class="prompt-actions">
        <button class="btn btn-sm btn-secondary" @click="cancel">{{ promptState.cancelText }}</button>
        <button class="btn btn-sm btn-primary" @click="confirm">{{ promptState.confirmText }}</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import { promptState, settlePrompt } from '../composables/usePromptDialog';

const inputRef = ref<HTMLInputElement | null>(null);

watch(
  () => promptState.open,
  async (open) => {
    if (!open) return;
    await nextTick();
    inputRef.value?.focus();
    inputRef.value?.select();
  },
);

function confirm() {
  const v = promptState.value.trim();
  if (!v && !promptState.allowEmpty) { cancel(); return; }
  settlePrompt(v);
}

function cancel() {
  settlePrompt(null);
}
</script>

<style scoped>
.prompt-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 2200;
}

.prompt-box {
  width: 380px;
  max-width: 90vw;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-lg);
  padding: 18px 18px 14px;
}

.prompt-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
  margin-bottom: 10px;
}

.prompt-label {
  font-size: 12px;
  color: var(--text-muted);
  margin-bottom: 8px;
  line-height: 1.5;
}

.prompt-input {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  font: inherit;
  font-size: 13px;
  color: var(--text-primary);
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  outline: none;
}

.prompt-input:focus {
  border-color: var(--primary);
  box-shadow: 0 0 0 3px rgba(var(--primary-rgb), 0.12);
}

.prompt-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 14px;
}
</style>
