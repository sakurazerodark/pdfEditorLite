export const createFormEditorController = ({ pdfState, updatePdfBoxMetrics }) => {
  const toggleEditArea = (e) => {
    const btn = e ? e.currentTarget : document.getElementById('btn-edit-area');
    window.pendingFormType = window.pendingFormType === 'edit_area' ? null : 'edit_area';
    window.ocrModeEnabled = false;
    
    if (btn) btn.classList.toggle('active', window.pendingFormType === 'edit_area');
    document.getElementById('add-text-field-btn')?.classList.remove('active');
    document.getElementById('add-checkbox-btn')?.classList.remove('active');
    document.getElementById('ocr-mode-btn')?.classList.remove('active');
    
    if (window.updateDrawingModeUI) window.updateDrawingModeUI();
    if (window.pendingFormType && window.showToast) window.showToast('请在页面上框选要编辑的文本区域');
  };
  
  const addTextField = (e) => {
    const btn = e ? e.currentTarget : document.getElementById('add-text-field-btn');
    window.pendingFormType = window.pendingFormType === 'text' ? null : 'text';
    window.ocrModeEnabled = false;
    
    if (btn) btn.classList.toggle('active', window.pendingFormType === 'text');
    document.getElementById('add-checkbox-btn')?.classList.remove('active');
    document.getElementById('ocr-mode-btn')?.classList.remove('active');
    document.getElementById('btn-edit-area')?.classList.remove('active');
    
    if (window.updateDrawingModeUI) window.updateDrawingModeUI();
    if (window.pendingFormType && window.showToast) window.showToast('请在页面上点击或拖拽以放置文本框');
  };
  
  const addCheckbox = (e) => {
    const btn = e ? e.currentTarget : document.getElementById('add-checkbox-btn');
    window.pendingFormType = window.pendingFormType === 'checkbox' ? null : 'checkbox';
    window.ocrModeEnabled = false;
    
    if (btn) btn.classList.toggle('active', window.pendingFormType === 'checkbox');
    document.getElementById('add-text-field-btn')?.classList.remove('active');
    document.getElementById('ocr-mode-btn')?.classList.remove('active');
    document.getElementById('btn-edit-area')?.classList.remove('active');
    
    if (window.updateDrawingModeUI) window.updateDrawingModeUI();
    if (window.pendingFormType && window.showToast) window.showToast('请在页面上点击或拖拽以放置复选框');
  };
  
  const showFormList = () => {
    const container = document.getElementById('form-list-container');
    if (!container) return;
    container.innerHTML = '';
    
    if (pdfState.formFieldsData.length === 0) {
      container.innerHTML = '<div style="color: #888; text-align: center; padding: 20px;">当前文件没有表单项</div>';
    } else {
      pdfState.formFieldsData.forEach((field, index) => {
        const item = document.createElement('div');
        item.style.padding = '12px';
        item.style.borderBottom = '1px solid #eee';
        item.style.display = 'flex';
        item.style.justifyContent = 'space-between';
        item.style.alignItems = 'center';
        
        const info = document.createElement('div');
        info.innerHTML = `<strong>${field.id}</strong> <span style="color:#888; font-size:12px;">(${field.type}, 第${field.pageNum}页)</span>`;
        
        const actions = document.createElement('div');
        const delBtn = document.createElement('button');
        delBtn.innerText = '删除';
        delBtn.style.padding = '4px 8px';
        delBtn.style.border = 'none';
        delBtn.style.borderRadius = '6px';
        delBtn.style.background = '#ff3b30';
        delBtn.style.color = 'white';
        delBtn.style.cursor = 'pointer';
        delBtn.addEventListener('click', () => {
          pdfState.formFieldsData.splice(index, 1);
          const el = document.getElementById(`container_${field.id}`);
          if (el) el.remove();
          if (window.saveHistoryState) window.saveHistoryState();
          showFormList(); 
        });
        
        actions.appendChild(delBtn);
        item.appendChild(info);
        item.appendChild(actions);
        container.appendChild(item);
      });
    }
    
    const modal = document.getElementById('form-list-modal');
    if (modal) modal.style.display = 'block';
  };
  
  const editCopy = () => {
    if (!window.activeFieldId) return window.showToast && window.showToast('请先选中一个表单或编辑区域');
    let field = pdfState.formFieldsData.find(f => f.id === window.activeFieldId);
    if (!field) field = pdfState.editAreasData.find(f => f.id === window.activeFieldId);
    
    if (field) {
      window.copiedFieldData = JSON.parse(JSON.stringify(field));
      if (window.showToast) window.showToast('已复制');
    }
  };
  
  const editCut = () => {
    if (!window.activeFieldId) return window.showToast && window.showToast('请先选中一个表单或编辑区域');
    editCopy();
    editDelete();
  };
  
  const editPaste = () => {
    if (!window.copiedFieldData) return window.showToast && window.showToast('剪贴板为空');
    if (window.selectedPageIndex === undefined || window.selectedPageIndex === -1) {
      return window.showToast && window.showToast('请先点击选择一个页面，以便确定粘贴位置');
    }
    
    const newField = JSON.parse(JSON.stringify(window.copiedFieldData));
    newField.x += 20;
    newField.y += 20;
    window.copiedFieldData.x += 20;
    window.copiedFieldData.y += 20;
    
    newField.id = `new_${newField.type}_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    newField.isNew = true;
    
    const targetPageNum = window.selectedPageIndex + 1;
    newField.pageNum = targetPageNum;
    
    const wrapper = document.querySelector(`.page-wrapper[data-page-num="${targetPageNum}"]`);
    if (wrapper) {
      const formOverlay = wrapper.querySelector('.form-overlay');
      if (formOverlay) {
        updatePdfBoxMetrics(newField, wrapper);
        
        if (newField.type === 'edit_area') {
          newField.originalX = newField.x;
          newField.originalY = newField.y;
          newField.originalPdfX = newField.pdfX;
          newField.originalPdfY = newField.pdfY;
          newField.originalPdfW = newField.pdfW;
          newField.originalPdfH = newField.pdfH;
          pdfState.editAreasData.push(newField);
          if (window.renderEditArea) window.renderEditArea(formOverlay, newField);
        } else {
          pdfState.formFieldsData.push(newField);
          if (window.renderFormField) window.renderFormField(formOverlay, newField);
        }
        
        if (window.showToast) window.showToast('已粘贴');
        if (window.saveHistoryState) {
          window.saveHistoryState();
        }
        
        document.querySelectorAll('.form-field-container').forEach(c => c.classList.remove('active'));
        const newEl = document.getElementById(`container_${newField.id}`);
        if (newEl) newEl.classList.add('active');
        window.activeFieldId = newField.id;
      }
    } else {
      if (window.showToast) window.showToast('无法在当前页面粘贴，请检查页面是否可见');
    }
  };
  
  const editDelete = () => {
    if (window.activeFieldId) {
      const idx = pdfState.formFieldsData.findIndex(f => f.id === window.activeFieldId);
      if (idx !== -1) pdfState.formFieldsData.splice(idx, 1);
  
      const areaIdx = pdfState.editAreasData.findIndex(a => a.id === window.activeFieldId);
      if (areaIdx !== -1) pdfState.editAreasData.splice(areaIdx, 1);
      const mask = document.getElementById(`mask_${window.activeFieldId}`);
      if (mask) mask.remove();
      
      const container = document.getElementById(`container_${window.activeFieldId}`);
      if (container) container.remove();
      
      window.activeFieldId = null;
      if (window.showToast) window.showToast('已删除');
      if (window.saveHistoryState) {
        window.saveHistoryState();
      }
    } else if (window.currentEditingArea) {
      const idx = pdfState.editAreasData.findIndex(a => a.id === window.currentEditingArea.id);
      if (idx !== -1) pdfState.editAreasData.splice(idx, 1);
      const container = document.getElementById(`container_${window.currentEditingArea.id}`);
      if (container) container.remove();
      const mask = document.getElementById(`mask_${window.currentEditingArea.id}`);
      if (mask) mask.remove();
      
      window.currentEditingArea = null;
      if (window.showToast) window.showToast('已删除');
      if (window.saveHistoryState) {
        window.saveHistoryState();
      }
    }
  };

  return { toggleEditArea, addTextField, addCheckbox, showFormList, editCopy, editCut, editPaste, editDelete };
};
