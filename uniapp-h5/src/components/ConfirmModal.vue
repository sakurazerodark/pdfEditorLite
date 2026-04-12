<template>
  <transition name="modal-fade">
    <div class="modal-overlay" v-if="isVisible" @click="handleCancel">
      <div class="modal-content glass" @click.stop>
        <div class="modal-body">
          <div class="modal-title">{{ title }}</div>
          <div class="modal-message" v-if="message">{{ message }}</div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-cancel" @click="handleCancel">{{ cancelText }}</button>
          <button class="btn btn-confirm" :class="{ 'btn-danger': isDanger }" @click="handleConfirm">{{ confirmText }}</button>
        </div>
      </div>
    </div>
  </transition>
</template>

<script setup>
import { ref, onMounted } from 'vue';

const isVisible = ref(false);
const title = ref('提示');
const message = ref('');
const confirmText = ref('确定');
const cancelText = ref('取消');
const isDanger = ref(false);

let resolvePromise = null;

onMounted(() => {
  // Expose a global method that returns a Promise
  window.showConfirm = (options) => {
    title.value = options.title || '提示';
    message.value = options.message || '';
    confirmText.value = options.confirmText || '确定';
    cancelText.value = options.cancelText || '取消';
    isDanger.value = options.isDanger || false;
    isVisible.value = true;
    
    return new Promise((resolve) => {
      resolvePromise = resolve;
    });
  };
});

const handleConfirm = () => {
  isVisible.value = false;
  if (resolvePromise) {
    resolvePromise(true);
    resolvePromise = null;
  }
};

const handleCancel = () => {
  isVisible.value = false;
  if (resolvePromise) {
    resolvePromise(false);
    resolvePromise = null;
  }
};
</script>

<style scoped>
.modal-overlay {
  position: fixed;
  top: 0; left: 0; right: 0; bottom: 0;
  background: rgba(0,0,0,0.4);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 9999;
  backdrop-filter: blur(4px);
}
.modal-content {
  width: 85%;
  max-width: 320px;
  border-radius: 16px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  animation: scale-up 0.3s cubic-bezier(0.25, 0.8, 0.25, 1);
}
.glass {
  background: rgba(255, 255, 255, 0.95);
  box-shadow: 0 10px 40px rgba(0, 0, 0, 0.2);
}
.modal-body {
  padding: 24px 20px;
  text-align: center;
}
.modal-title {
  font-size: 17px;
  font-weight: 600;
  color: #1d1d1f;
  margin-bottom: 8px;
}
.modal-message {
  font-size: 14px;
  color: #86868b;
  line-height: 1.4;
}
.modal-footer {
  display: flex;
  border-top: 1px solid rgba(0,0,0,0.05);
}
.btn {
  flex: 1;
  padding: 14px 0;
  background: transparent;
  border: none;
  font-size: 16px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.2s;
}
.btn:active {
  background: rgba(0,0,0,0.05);
}
.btn-cancel {
  color: #007aff;
  border-right: 1px solid rgba(0,0,0,0.05);
}
.btn-confirm {
  color: #007aff;
  font-weight: 600;
}
.btn-danger {
  color: #ff3b30;
}

@keyframes scale-up {
  0% { transform: scale(0.9); opacity: 0; }
  100% { transform: scale(1); opacity: 1; }
}

.modal-fade-enter-active,
.modal-fade-leave-active {
  transition: opacity 0.3s;
}
.modal-fade-enter-from,
.modal-fade-leave-to {
  opacity: 0;
}
</style>
