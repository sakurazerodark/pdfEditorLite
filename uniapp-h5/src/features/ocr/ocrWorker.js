export const createOcrWorker = async () => {
  const { createWorker } = await import('tesseract.js');
  return createWorker('eng+chi_sim');
};
