const pdfjsLib = require('pdfjs-dist/build/pdf.js');
const fs = require('fs');

(async () => {
  const data = new Uint8Array(fs.readFileSync('test-cropbox.pdf'));
  const doc = await pdfjsLib.getDocument({ data }).promise;
  const page = await doc.getPage(1);
  const viewport = page.getViewport({ scale: 1.0 });
  
  console.log(`viewport size: ${viewport.width}x${viewport.height}`);
  console.log(`viewport offsetX: ${viewport.offsetX}, offsetY: ${viewport.offsetY}`);
  console.log(`viewport transform:`, viewport.transform);
  console.log(`convertToPdfPoint(0, 0):`, viewport.convertToPdfPoint(0, 0));
})();