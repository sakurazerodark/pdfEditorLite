const pdfjsLib = require('pdfjs-dist/build/pdf.js');
const fs = require('fs');

(async () => {
  const data = new Uint8Array(fs.readFileSync('test-form.pdf'));
  const doc = await pdfjsLib.getDocument({ data }).promise;
  const page = await doc.getPage(1);
  const viewport = page.getViewport({ scale: 1.5 });
  
  const pt = viewport.convertToPdfPoint(100, 100);
  
  console.log(`viewport size: ${viewport.width}x${viewport.height}`);
  console.log(`convertToPdfPoint(100, 100):`, pt);
  console.log(`Expected (100/1.5, (height-100)/1.5):`, [100/1.5, (viewport.height-100)/1.5]);
})();