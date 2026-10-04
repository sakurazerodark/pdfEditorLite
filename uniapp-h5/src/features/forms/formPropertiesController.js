export const createFormPropertiesController = ({  }) => {
  const saveFormProp = () => {
    if (!window.currentEditingField) return;
    const newId = document.getElementById('prop-id-input').value.trim();
    if (newId) window.currentEditingField.id = newId;
    
    window.currentEditingField.value = document.getElementById('prop-value-input').value;
    window.currentEditingField.fontSize = parseInt(document.getElementById('prop-fontsize-input').value, 10) || 14;
    window.currentEditingField.description = document.getElementById('prop-desc-input').value;
    window.currentEditingField.color = document.getElementById('prop-text-color').value || '#000000';
    
    window.currentEditingField.hasBg = !document.getElementById('prop-no-bg').checked;
    window.currentEditingField.bgColor = document.getElementById('prop-bg-color').value;
    window.currentEditingField.hasBorder = !document.getElementById('prop-no-border').checked;
    window.currentEditingField.borderColor = document.getElementById('prop-border-color').value;
    
    const container = document.getElementById(`container_${window.currentEditingField.id}`);
    if (container) {
      const input = container.querySelector('.form-field');
      if (input) {
        input.id = window.currentEditingField.id;
        input.style.fontSize = `${window.currentEditingField.fontSize}px`;
        input.title = window.currentEditingField.description || '';
        input.style.color = window.currentEditingField.color;
        
        input.style.backgroundColor = window.currentEditingField.hasBg ? window.currentEditingField.bgColor : 'transparent';
        input.style.border = window.currentEditingField.hasBorder ? `1px solid ${window.currentEditingField.borderColor}` : 'none';
  
        if (window.currentEditingField.type === 'checkbox') {
          input.checked = window.currentEditingField.value === 'Yes';
        } else {
          input.value = window.currentEditingField.value;
        }
      }
    }
    
    document.getElementById('form-prop-modal').style.display = 'none';
    if (window.showToast) {
      window.showToast('属性已保存');
    }
    if (window.saveHistoryState) {
      window.saveHistoryState();
    }
  };
  
  const saveEditProp = () => {
    if (!window.currentEditingArea) return;
    window.currentEditingArea.fontSize = parseInt(document.getElementById('edit-fontsize-input').value, 10) || 14;
    window.currentEditingArea.color = document.getElementById('edit-color-input').value || '#000000';
    
    window.currentEditingArea.hasBg = !document.getElementById('edit-no-bg').checked;
    window.currentEditingArea.bgColor = document.getElementById('edit-bg-color').value;
    window.currentEditingArea.hasBorder = !document.getElementById('edit-no-border').checked;
    window.currentEditingArea.borderColor = document.getElementById('edit-border-color').value;
    window.currentEditingArea.isBold = document.getElementById('edit-is-bold').checked;
    window.currentEditingArea.isItalic = document.getElementById('edit-is-italic').checked;
    window.currentEditingArea.isUnderline = document.getElementById('edit-is-underline').checked;
    
    const container = document.getElementById(`container_${window.currentEditingArea.id}`);
     if (container) {
       const textarea = container.querySelector('.edit-area-textarea');
       if (textarea) {
         textarea.style.fontSize = `${window.currentEditingArea.fontSize * 1.5}px`;
         textarea.style.color = window.currentEditingArea.color;
         textarea.style.backgroundColor = window.currentEditingArea.hasBg ? window.currentEditingArea.bgColor : 'transparent';
         textarea.style.border = window.currentEditingArea.hasBorder ? `1px solid ${window.currentEditingArea.borderColor}` : 'none';
         textarea.style.fontWeight = window.currentEditingArea.isBold ? 'bold' : 'normal';
         textarea.style.fontStyle = window.currentEditingArea.isItalic ? 'italic' : 'normal';
         textarea.style.textDecoration = window.currentEditingArea.isUnderline ? 'underline' : 'none';
       }
     }
    
    document.getElementById('edit-prop-modal').style.display = 'none';
    if (window.showToast) {
      window.showToast('格式已保存');
    }
    if (window.saveHistoryState) {
      window.saveHistoryState();
    }
  };

  return { saveFormProp, saveEditProp };
};
