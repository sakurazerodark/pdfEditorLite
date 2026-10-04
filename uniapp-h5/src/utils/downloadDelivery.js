export const triggerDownload = (url, filename = 'exported_document.pdf') => {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
};

export const notifyMiniProgramDownload = (url) => {
  const message = { action: 'download', url };
  if (window.wx?.miniProgram?.postMessage) {
    window.wx.miniProgram.postMessage({ data: message });
    return true;
  }
  if (window.parent && window.parent !== window) {
    window.parent.postMessage(message, '*');
    return true;
  }
  return false;
};
