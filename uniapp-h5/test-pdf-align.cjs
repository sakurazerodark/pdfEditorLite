const pdfjsLib = require('pdfjs-dist/build/pdf.js');
const { PDFDocument, rgb } = require('pdf-lib');
const fs = require('fs');

(async () => {
  // Let's create a PDF with a word at a specific location
  const doc = await PDFDocument.create();
  const page = doc.addPage([500, 500]);
  const font = await doc.embedFont('Helvetica');
  page.drawText('Hello', { x: 100, y: 100, font, size: 24 });
  const bytes = await doc.save();
  fs.writeFileSync('test-hello.pdf', bytes);

  // Now read it with pdfjs
  const data = new Uint8Array(bytes);
  const pdfjsDoc = await pdfjsLib.getDocument({ data }).promise;
  const pdfjsPage = await pdfjsDoc.getPage(1);
  const viewport = pdfjsPage.getViewport({ scale: 1.5 });

  // Get the text content to find 'Hello'
  const textContent = await pdfjsPage.getTextContent();
  const item = textContent.items[0];
  console.log('PDF.js text item:', item);
  
  // Transform from PDF.js item coordinates to Viewport coordinates
  const transform = pdfjsLib.Util.transform(viewport.transform, item.transform);
  const x = transform[4];
  const y = transform[5];
  console.log(`Viewport coords: x=${x}, y=${y}`);

  // Now convert back to PDF points
  const [pdfX, pdfY] = viewport.convertToPdfPoint(x, y);
  console.log(`Converted back to PDF points: x=${pdfX}, y=${pdfY}`);

  // Now draw a red box over it
  const doc2 = await PDFDocument.load(bytes);
  const page2 = doc2.getPage(0);
  page2.drawRectangle({
    x: pdfX, y: pdfY, width: 50, height: 24, color: rgb(1, 0, 0), opacity: 0.5
  });
  const bytes2 = await doc2.save();
  fs.writeFileSync('test-hello-box.pdf', bytes2);
  console.log("Wrote test-hello-box.pdf");
})();