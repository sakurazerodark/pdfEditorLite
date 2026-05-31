const config = {
  h5BaseUrl: 'http://localhost:5173',
  apiBaseUrl: 'http://localhost:8000'
};

const parseJson = (value) => {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch (err) {
    return null;
  }
};

Page({
  data: {
    webviewUrl: '',
    uploading: false
  },

  choosePdf() {
    wx.chooseMessageFile({
      count: 1,
      type: 'file',
      extension: ['pdf'],
      success: (res) => {
        const file = res.tempFiles && res.tempFiles[0];
        if (file) this.uploadPdf(file);
      },
      fail: (err) => {
        console.error('choose pdf failed', err);
      }
    });
  },

  uploadPdf(file) {
    this.setData({ uploading: true });
    wx.showLoading({ title: '上传中' });

    wx.uploadFile({
      url: `${config.apiBaseUrl}/documents`,
      filePath: file.path,
      name: 'file',
      formData: {
        fileName: file.name || 'document.pdf'
      },
      success: (res) => {
        const data = parseJson(res.data);
        const documentId = data && (data.id || data.documentId || data.fileId);
        if (!documentId) {
          console.error('upload response missing document id', res.data);
          wx.showToast({ title: '上传失败', icon: 'none' });
          return;
        }

        const params = encodeURIComponent(documentId);
        this.setData({
          webviewUrl: `${config.h5BaseUrl}?documentId=${params}`
        });
        wx.showToast({ title: '上传成功', icon: 'success' });
      },
      fail: (err) => {
        console.error('upload pdf failed', err);
        wx.showToast({ title: '上传失败', icon: 'none' });
      },
      complete: () => {
        wx.hideLoading();
        this.setData({ uploading: false });
      }
    });
  },

  onWebviewMessage(e) {
    const messages = e.detail && e.detail.data;
    const lastMessage = Array.isArray(messages) ? messages[messages.length - 1] : null;
    if (!lastMessage) return;

    if (lastMessage.action === 'download' && lastMessage.url) {
      this.downloadAndShare(lastMessage.url);
    }
  },

  downloadAndShare(url) {
    wx.downloadFile({
      url,
      success: (res) => {
        if (res.statusCode !== 200) {
          wx.showToast({ title: '下载失败', icon: 'none' });
          return;
        }
        wx.shareFileMessage({
          filePath: res.tempFilePath,
          fail(err) {
            console.error('share file failed', err);
          }
        });
      },
      fail: (err) => {
        console.error('download exported pdf failed', err);
        wx.showToast({ title: '下载失败', icon: 'none' });
      }
    });
  }
});
