const pdfjsLib = require('pdfjs-dist/build/pdf.js');
const fs = require('fs');

(async () => {
  const data = new Uint8Array(fs.readFileSync('test-rotate.pdf'));
  const doc = await pdfjsLib.getDocument({ data }).promise;
  const page = await doc.getPage(1);
  const viewport = page.getViewport({ scale: 1.0 });
  
  console.log(`viewport size: ${viewport.width}x${viewport.height}`);
  console.log(`convertToPdfPoint(100, 100):`, viewport.convertToPdfPoint(100, 100));
  console.log(`convertToPdfPoint(200, 100):`, viewport.convertToPdfPoint(200, 100));
})();