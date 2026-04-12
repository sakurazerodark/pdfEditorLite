const { PDFDocument } = require('pdf-lib');
const fs = require('fs');

(async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([500, 800]);
  page.setRotation({ type: 'degrees', angle: 90 });
  
  page.drawRectangle({
    x: 0, y: 0, width: 100, height: 100
  });

  const bytes = await doc.save();
  fs.writeFileSync('test-rotate.pdf', bytes);
})();