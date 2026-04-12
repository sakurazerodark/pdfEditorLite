<template>
  <view class="container">
    <web-view :src="h5Url" @message="onPostMessage"></web-view>
  </view>
</template>

<script setup>
import { ref } from 'vue';

const h5Url = ref('http://localhost:5173/'); // 部署后的 H5 地址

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
</style>
