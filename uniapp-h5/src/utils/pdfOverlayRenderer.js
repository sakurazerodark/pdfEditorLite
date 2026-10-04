/**
 * DOM renderers for interactive form fields and edit-area overlays.
 * PDF/page orchestration stays in pdfManager.js.
 */
export const createOverlayRenderer = ({ nextZIndex, ensureZIndex, setupDragAndResize }) => {
  const renderFormField = (overlay, fieldData) => {
    const container = document.createElement('div');
    container.className = 'form-field-container draggable';
    container.id = `container_${fieldData.id}`;
    container.style.left = `${fieldData.x}px`;
    container.style.top = `${fieldData.y}px`;
    container.style.width = `${fieldData.width}px`;
    container.style.height = `${fieldData.height}px`;

    container.style.zIndex = nextZIndex();

    const el = document.createElement('input');
    if (fieldData.type === 'checkbox') {
      el.type = 'checkbox';
      el.classList.add('custom-checkbox');
    } else {
      el.type = 'text';
    }
    
    el.className += ' form-field';
    el.id = fieldData.id;
    el.value = fieldData.value || '';
    if (fieldData.type === 'checkbox') el.checked = fieldData.value === 'Yes';
    if (fieldData.fontSize) el.style.fontSize = `${fieldData.fontSize}px`;
    if (fieldData.description) el.title = fieldData.description;
    if (fieldData.color) el.style.color = fieldData.color;
    
    el.style.backgroundColor = fieldData.hasBg ? fieldData.bgColor : 'transparent';
    el.style.border = fieldData.hasBorder ? `1px solid ${fieldData.borderColor}` : 'none';
    
    // Set a subtle placeholder if no text and no background/border to make it visible
    if (!fieldData.hasBg && !fieldData.hasBorder && fieldData.type === 'text') {
      el.placeholder = "点击输入文字...";
    }
    
    const resizeHandle = document.createElement('div');
    resizeHandle.className = 'resize-handle';
    
    const propHandle = document.createElement('div');
    propHandle.className = 'prop-handle';
    propHandle.innerText = '⚙️';
    propHandle.title = '设置属性';
    
    container.appendChild(el);
    container.appendChild(resizeHandle);
    container.appendChild(propHandle);
    
    propHandle.addEventListener('click', (e) => {
      e.stopPropagation();
      window.currentEditingField = fieldData;
      document.getElementById('prop-id-input').value = fieldData.id || '';
      document.getElementById('prop-value-input').value = fieldData.value || '';
      document.getElementById('prop-fontsize-input').value = fieldData.fontSize || 14;
      document.getElementById('prop-desc-input').value = fieldData.description || '';
      document.getElementById('prop-text-color').value = fieldData.color || '#000000';
      
      document.getElementById('prop-no-bg').checked = !fieldData.hasBg;
      document.getElementById('prop-no-bg').onchange = (e) => {
        document.getElementById('prop-bg-color').style.opacity = e.target.checked ? '0.3' : '1';
      };
      document.getElementById('prop-bg-color').value = fieldData.bgColor || '#ffffff';
      document.getElementById('prop-bg-color').style.opacity = !fieldData.hasBg ? '0.3' : '1';
      
      document.getElementById('prop-bg-color').onchange = () => {
        document.getElementById('prop-no-bg').checked = false;
        document.getElementById('prop-bg-color').style.opacity = '1';
      };
      
      document.getElementById('prop-no-border').checked = !fieldData.hasBorder;
      document.getElementById('prop-no-border').onchange = (e) => {
        document.getElementById('prop-border-color').style.opacity = e.target.checked ? '0.3' : '1';
      };
      document.getElementById('prop-border-color').value = fieldData.borderColor || '#000000';
      document.getElementById('prop-border-color').style.opacity = !fieldData.hasBorder ? '0.3' : '1';
      document.getElementById('prop-border-color').onchange = () => {
        document.getElementById('prop-no-border').checked = false;
        document.getElementById('prop-border-color').style.opacity = '1';
      };

      document.getElementById('form-prop-modal').style.display = 'block';
    });

    el.addEventListener('input', (e) => {
      if (fieldData.type === 'checkbox') fieldData.value = e.target.checked ? 'Yes' : 'Off';
      else fieldData.value = e.target.value;
    });

    el.addEventListener('change', () => {
      if (window.saveHistoryState) {
        window.saveHistoryState();
      }
    });

    setupDragAndResize(container, resizeHandle, propHandle, el, fieldData);
    
    overlay.appendChild(container);
  }
  const renderEditArea = (overlay, areaData) => {
    if (areaData.originalX !== undefined) {
      const mask = document.createElement('div');
      mask.className = 'whiteout-mask';
      mask.id = `mask_${areaData.id}`;
      mask.style.left = `${areaData.originalX}px`;
      mask.style.top = `${areaData.originalY}px`;
      mask.style.width = `${areaData.width}px`;
      mask.style.height = `${areaData.height}px`;
      overlay.appendChild(mask);
    }

    const container = document.createElement('div');
    container.className = 'form-field-container draggable';
    container.id = `container_${areaData.id}`;
    container.style.left = `${areaData.x}px`;
    container.style.top = `${areaData.y}px`;
    container.style.width = `${areaData.width}px`;
    container.style.height = `${areaData.height}px`;
    container.style.backgroundColor = 'transparent';
    
    if (areaData.zIndex) {
      container.style.zIndex = areaData.zIndex;
      ensureZIndex(areaData.zIndex);
    } else {
      container.style.zIndex = nextZIndex();
      areaData.zIndex = Number(container.style.zIndex);
    }

    const textarea = document.createElement('textarea');
    textarea.className = 'edit-area-textarea';
    textarea.style.fontSize = `${(areaData.fontSize || 14) * 1.5}px`;
    textarea.style.fontFamily = areaData.fontFamily || 'sans-serif';
    textarea.style.color = areaData.color || '#000000';
    textarea.value = areaData.text || '';
    
    textarea.style.backgroundColor = areaData.hasBg ? areaData.bgColor : 'transparent';
    textarea.style.border = areaData.hasBorder ? `1px solid ${areaData.borderColor}` : 'none';
    textarea.style.fontWeight = areaData.isBold ? 'bold' : 'normal';
    textarea.style.fontStyle = areaData.isItalic ? 'italic' : 'normal';
    textarea.style.textDecoration = areaData.isUnderline ? 'underline' : 'none';
    
    // Add placeholder if no content/bg/border to make it easily discoverable
    if (!areaData.hasBg && !areaData.hasBorder) {
      textarea.placeholder = "点击输入文字...";
    }
    
    const resizeHandle = document.createElement('div');
    resizeHandle.className = 'resize-handle';
    
    const propHandle = document.createElement('div');
    propHandle.className = 'prop-handle';
    propHandle.innerText = '⚙️';
    propHandle.title = '设置格式';
    
    container.appendChild(textarea);
    container.appendChild(resizeHandle);
    container.appendChild(propHandle);
    
    propHandle.addEventListener('click', (e) => {
      e.stopPropagation();
      window.currentEditingArea = areaData;
      document.getElementById('edit-fontsize-input').value = areaData.fontSize || 14;
      document.getElementById('edit-color-input').value = areaData.color || '#000000';
      
      document.getElementById('edit-no-bg').checked = !areaData.hasBg;
      document.getElementById('edit-no-bg').onchange = (e) => {
        document.getElementById('edit-bg-color').style.opacity = e.target.checked ? '0.3' : '1';
      };
      document.getElementById('edit-bg-color').value = areaData.bgColor || '#ffffff';
      document.getElementById('edit-bg-color').style.opacity = !areaData.hasBg ? '0.3' : '1';
      
      document.getElementById('edit-bg-color').onchange = () => {
        document.getElementById('edit-no-bg').checked = false;
        document.getElementById('edit-bg-color').style.opacity = '1';
      };
      
      document.getElementById('edit-no-border').checked = !areaData.hasBorder;
      document.getElementById('edit-no-border').onchange = (e) => {
        document.getElementById('edit-border-color').style.opacity = e.target.checked ? '0.3' : '1';
      };
      document.getElementById('edit-border-color').value = areaData.borderColor || '#000000';
      document.getElementById('edit-border-color').style.opacity = !areaData.hasBorder ? '0.3' : '1';
      document.getElementById('edit-border-color').onchange = () => {
        document.getElementById('edit-no-border').checked = false;
        document.getElementById('edit-border-color').style.opacity = '1';
      };

      document.getElementById('edit-is-bold').checked = !!areaData.isBold;
      document.getElementById('edit-is-italic').checked = !!areaData.isItalic;
      document.getElementById('edit-is-underline').checked = !!areaData.isUnderline;

      document.getElementById('edit-prop-modal').style.display = 'block';
    });

    textarea.addEventListener('input', (e) => {
      areaData.text = e.target.value;
    });

    textarea.addEventListener('change', () => {
      if (window.saveHistoryState) {
        window.saveHistoryState();
      }
    });

    setupDragAndResize(container, resizeHandle, propHandle, textarea, areaData);

    overlay.appendChild(container);
  }

  window.renderFormField = renderFormField;
  window.renderEditArea = renderEditArea;

  return { renderFormField, renderEditArea };
};
