<template>
  <view class="container">
    <!-- 未选择文件时显示上传按钮 -->
    <button v-if="!pdfUrl" @click="chooseMessageFile" class="upload-btn">从微信聊天选择 PDF</button>
    <!-- 选择后嵌套 H5 -->
    <web-view v-if="pdfUrl" :src="h5Url" @message="onPostMessage"></web-view>
  </view>
</template>

<script setup>
import { ref } from 'vue';

const pdfUrl = ref('');
const h5Url = ref('http://localhost:5173/'); // 部署后的 H5 地址

const chooseMessageFile = () => {
  uni.chooseMessageFile({
    count: 1,
    type: 'file',
    extension: ['.pdf'],
    success: (res) => {
      const tempFilePath = res.tempFiles[0].path;
      // 读取文件并转换为 base64 传递给 H5
      uni.getFileSystemManager().readFile({
        filePath: tempFilePath,
        encoding: 'base64',
        success: (readRes) => {
          // 这里可以利用 web-view 的 URL 传参或直接传递
          // 由于 base64 可能很大，最佳实践是在 H5 内直接暴露上传按钮，或通过服务端中转
          // 为演示完整性，暂时只设置一个标识，实际开发中建议H5内自己实现文件上传
          pdfUrl.value = tempFilePath;
        }
      });
    }
  });
};

const onPostMessage = (e) => {
  console.log('Received message from H5:', e.detail.data);
};
</script>

<style>
.container {
  display: flex;
  justify-content: center;
  align-items: center;
  height: 100vh;
  background-color: #f5f5f5;
}

.upload-btn {
  background-color: #007aff;
  color: white;
  padding: 10px 20px;
  border-radius: 8px;
  font-size: 16px;
  border: none;
}
</style>
