<template>
  <div class="modal-overlay" v-if="isVisible" @click="close">
    <div class="modal-content glass" @click.stop>
      <div class="modal-header">
        <h3>我的草稿箱 <span style="font-size: 12px; color: #86868b; font-weight: normal; margin-left: 8px;">(最多保留 15 份)</span></h3>
        <button class="close-btn" @click="close">✕</button>
      </div>
      
      <div class="modal-body">
        <div v-if="loading" class="loading-state">加载中...</div>
        <div v-else-if="drafts.length === 0" class="empty-state">
          <span>暂无保存的草稿</span>
          <p class="empty-desc">系统会每 5 分钟自动备份您正在编辑的文档</p>
        </div>
        
        <div v-else class="draft-list">
          <div v-for="draft in drafts" :key="draft.id" class="draft-item">
            <div class="draft-info">
              <div class="draft-name">{{ draft.name }}</div>
              <div class="draft-meta">
                <span>{{ formatTime(draft.timestamp) }}</span>
                <span class="dot">•</span>
                <span>{{ formatSize(draft.size) }}</span>
              </div>
            </div>
            <div class="draft-actions">
              <button class="action-btn restore-btn" @click="handleRestore(draft.id)">恢复</button>
              <button class="action-btn delete-btn" @click="handleDelete(draft.id)">删除</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, onMounted, watch } from 'vue';
import {
  deleteDraftByListItem,
  getActiveBackendDraft,
  getDraftByListItem,
  getDraftsList
} from '../utils/draftManager.js';
import { pdfState } from '../utils/pdfState.js';
import { redrawAllOverlays, renderPdfFromBytes } from '../utils/pdfManager.js';
import { createPdfTab, bindTabBytes } from '../utils/pdfRuntimeStore.js';

const props = defineProps({
  isVisible: Boolean
});

const emit = defineEmits(['close']);

const drafts = ref([]);
const loading = ref(false);

const fetchDrafts = async () => {
  loading.value = true;
  try {
    const localDrafts = await getDraftsList();
    const backendDraft = await getActiveBackendDraft().catch((err) => {
      console.warn('Failed to fetch backend draft', err);
      return null;
    });
    drafts.value = backendDraft ? [backendDraft, ...localDrafts] : localDrafts;
  } catch (err) {
    console.error('Failed to fetch drafts', err);
  } finally {
    loading.value = false;
  }
};

watch(() => props.isVisible, (newVal) => {
  if (newVal) {
    fetchDrafts();
  }
});

const formatTime = (ts) => {
  const d = new Date(ts);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString()}`;
};

const formatSize = (bytes) => {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
};

const close = () => {
  emit('close');
};

const getDraftListItem = (id) => drafts.value.find(draft => draft.id === id) || id;

const cloneJson = (value) => JSON.parse(JSON.stringify(value || []));

const normalizeDraftEdits = (draft) => ({
  annotations: draft?.edits?.annotations || draft?.annotations || [],
  formFieldsData: draft?.edits?.formFields || draft?.formFieldsData || [],
  editAreasData: draft?.edits?.editAreas || draft?.editAreasData || []
});

const restoreBackendDraft = async (draft) => {
  const currentTab = pdfState.tabs.find(tab => tab.id === pdfState.activeTabId);
  if (!currentTab || currentTab.documentId !== draft.documentId) {
    throw new Error('Backend draft can only be restored for the active document');
  }

  const edits = normalizeDraftEdits(draft);
  currentTab.annotations = cloneJson(edits.annotations);
  currentTab.formFieldsData = cloneJson(edits.formFieldsData);
  currentTab.editAreasData = cloneJson(edits.editAreasData);
  pdfState.annotations = cloneJson(edits.annotations);
  pdfState.formFieldsData = cloneJson(edits.formFieldsData);
  pdfState.editAreasData = cloneJson(edits.editAreasData);
  redrawAllOverlays();
};

const handleDelete = async (id) => {
  const isConfirmed = window.showConfirm ? await window.showConfirm({
    title: '删除草稿',
    message: '确定要删除这份草稿吗？删除后无法恢复。',
    confirmText: '删除',
    isDanger: true
  }) : confirm('确定要删除这份草稿吗？删除后无法恢复。');
  
  if (!isConfirmed) return;
  
  await deleteDraftByListItem(getDraftListItem(id));
  if (window.showToast) window.showToast('草稿已删除');
  await fetchDrafts();
};

const handleRestore = async (id) => {
  const loadingEl = document.getElementById('loading');
  if (loadingEl) {
    loadingEl.innerText = '正在恢复草稿...';
    loadingEl.style.display = 'block';
  }
  
  try {
    const draft = await getDraftByListItem(getDraftListItem(id));
    if (!draft) throw new Error('Draft not found');

    if (draft.source === 'backend') {
      await restoreBackendDraft(draft);
      if (window.showToast) window.showToast('草稿恢复成功');
      close();
      return;
    }
    
    // Check if already opened
    let tabExists = pdfState.tabs.find(t => t.id === draft.id);
    
    if (tabExists) {
      // Update existing tab with draft data
      bindTabBytes(tabExists, draft.bytes);
      tabExists.bytes = draft.bytes;
      tabExists.bytesId = Date.now().toString();
      tabExists.annotations = draft.annotations || [];
      tabExists.formFieldsData = draft.formFieldsData || [];
      tabExists.editAreasData = draft.editAreasData || [];
    } else {
      // Push as new tab
      pdfState.tabs.push(createPdfTab({
        id: draft.id,
        name: draft.name,
        bytes: draft.bytes,
        bytesId: Date.now().toString(),
        annotations: draft.annotations || [],
        formFieldsData: draft.formFieldsData || [],
        editAreasData: draft.editAreasData || []
      }));
    }
    
    pdfState.activeTabId = draft.id;
    await renderPdfFromBytes(draft.bytes, Date.now().toString());
    
    if (window.showToast) window.showToast('草稿恢复成功');
    close();
  } catch (err) {
    console.error('Restore draft error:', err);
    if (window.showToast) window.showToast('恢复草稿失败');
  } finally {
    if (loadingEl) loadingEl.style.display = 'none';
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
  z-index: 1000;
  backdrop-filter: blur(4px);
}
.modal-content {
  width: 90%;
  max-width: 400px;
  max-height: 80vh;
  display: flex;
  flex-direction: column;
  border-radius: 20px;
  overflow: hidden;
}
.glass {
  background: rgba(255, 255, 255, 0.95);
  box-shadow: 0 10px 40px rgba(0, 0, 0, 0.2);
}
.modal-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 16px 20px;
  border-bottom: 1px solid rgba(0,0,0,0.05);
}
.modal-header h3 {
  margin: 0;
  font-size: 18px;
  color: #1d1d1f;
}
.close-btn {
  background: rgba(0,0,0,0.05);
  border: none;
  width: 28px; height: 28px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  color: #86868b;
}
.modal-body {
  padding: 16px 20px;
  overflow-y: auto;
  flex: 1;
}
.loading-state, .empty-state {
  text-align: center;
  padding: 40px 0;
  color: #86868b;
}
.empty-desc {
  font-size: 12px;
  margin-top: 8px;
  opacity: 0.7;
}
.draft-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.draft-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 12px;
  background: rgba(0,0,0,0.03);
  border-radius: 12px;
}
.draft-info {
  flex: 1;
  overflow: hidden;
}
.draft-name {
  font-weight: 600;
  font-size: 14px;
  color: #1d1d1f;
  margin-bottom: 4px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.draft-meta {
  font-size: 12px;
  color: #86868b;
  display: flex;
  align-items: center;
  gap: 6px;
}
.dot { opacity: 0.5; }
.draft-actions {
  display: flex;
  gap: 8px;
  margin-left: 12px;
}
.action-btn {
  padding: 6px 12px;
  border-radius: 14px;
  font-size: 12px;
  font-weight: 600;
  border: none;
  cursor: pointer;
}
.restore-btn {
  background: #007aff;
  color: white;
}
.delete-btn {
  background: rgba(255, 59, 48, 0.1);
  color: #ff3b30;
}
</style>
