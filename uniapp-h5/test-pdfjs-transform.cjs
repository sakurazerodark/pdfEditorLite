const pdfjsLib = require('pdfjs-dist/build/pdf.js');

(async () => {
  const doc = await pdfjsLib.getDocument({ data: new Uint8Array(require('fs').readFileSync('test-hello.pdf')) }).promise;
  const page = await doc.getPage(1);
  const viewport = page.getViewport({ scale: 1.5 });
  
  console.log('viewport transform:', viewport.transform);
  console.log('viewport inverse:', viewport.transformInverse);
  console.log('convertToPdfPoint(0, 0):', viewport.convertToPdfPoint(0, 0));
  console.log('convertToPdfPoint(150, 150):', viewport.convertToPdfPoint(150, 150));
})();