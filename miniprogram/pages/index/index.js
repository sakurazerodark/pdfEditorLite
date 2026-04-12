Page({
  data: {
    webviewUrl: '',
    pdfFilePath: ''
  },

  onLoad() {
    // 假设 H5 部署在本地开发环境或使用云托管
    // 实际生产环境应替换为线上 H5 地址
    this.setData({
      webviewUrl: 'http://localhost:5173'
    });
  },

  choosePdf() {
    wx.chooseMessageFile({
      count: 1,
      type: 'file',
      extension: ['pdf'],
      success: (res) => {
        const tempFilePath = res.tempFiles[0].path;
        this.cacheAndLoadPdf(tempFilePath);
      },
      fail: (err) => {
        console.error('选择文件失败', err);
      }
    });
  },

  cacheAndLoadPdf(tempFilePath) {
    const fs = wx.getFileSystemManager();
    const savedFilePath = `${wx.env.USER_DATA_PATH}/cached_${Date.now()}.pdf`;
    
    fs.saveFile({
      tempFilePath,
      filePath: savedFilePath,
      success: (res) => {
        this.setData({
          pdfFilePath: res.savedFilePath
        });
        wx.showToast({
          title: '文件已缓存',
          icon: 'success'
        });
        this.sendPdfToWebview(res.savedFilePath);
      },
      fail: (err) => {
        console.error('缓存文件失败', err);
      }
    });
  },

  sendPdfToWebview(filePath) {
    const fs = wx.getFileSystemManager();
    // 读取文件为 base64
    fs.readFile({
      filePath: filePath,
      encoding: 'base64',
      success: (res) => {
        const base64Data = res.data;
        // 由于 base64 可能很大，通过 URL hash 传递需要分片
        this.sendDataInChunks(base64Data);
      },
      fail: (err) => {
        console.error('读取文件失败', err);
      }
    });
  },

  sendDataInChunks(base64Data) {
    const chunkSize = 50000; // 每次发送 50KB
    const totalChunks = Math.ceil(base64Data.length / chunkSize);
    let currentChunk = 0;
    const fileId = Date.now().toString();

    const sendNext = () => {
      if (currentChunk >= totalChunks) return;
      
      const chunk = base64Data.slice(currentChunk * chunkSize, (currentChunk + 1) * chunkSize);
      const message = {
        type: 'pdf_data_chunk',
        fileId,
        chunkIndex: currentChunk,
        totalChunks,
        data: chunk
      };
      
      const hash = encodeURIComponent(JSON.stringify(message));
      this.setData({
        webviewUrl: `http://localhost:5173/#${hash}`
      }, () => {
        currentChunk++;
        setTimeout(sendNext, 50); // 延迟发送下一片，避免 webview 无法及时响应
      });
    };

    sendNext();
  },

  onWebviewMessage(e) {
    console.log('收到 Webview 消息', e.detail);
    // 处理导出分享等逻辑
    const data = e.detail.data;
    if (data && data.length > 0) {
      const lastMessage = data[data.length - 1];
      if (lastMessage.action === 'export') {
        this.exportPdf(lastMessage.base64Data);
      }
    }
  },

  exportPdf(base64Data) {
    const fs = wx.getFileSystemManager();
    const filePath = `${wx.env.USER_DATA_PATH}/exported_${Date.now()}.pdf`;
    
    fs.writeFile({
      filePath,
      data: base64Data,
      encoding: 'base64',
      success: () => {
        wx.shareFileMessage({
          filePath,
          success() {
            console.log('分享成功');
          },
          fail(err) {
            console.error('分享失败', err);
          }
        });
      }
    });
  }
});
