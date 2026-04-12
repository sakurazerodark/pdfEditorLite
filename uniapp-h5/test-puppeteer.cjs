const puppeteer = require('puppeteer');
(async () => {
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
  const page = await browser.newPage();
  
  page.on('console', msg => console.log('PAGE LOG:', msg.text()));
  
  await page.goto('http://localhost:5173/');
  await page.waitForSelector('#browser-file-input');
  
  const fileInput = await page.$('#browser-file-input');
  await fileInput.uploadFile('test-rotate.pdf');
  
  await page.waitForSelector('.page-wrapper');
  
  console.log('PDF loaded!');
  
  // Click on a page to select it
  await page.click('.page-wrapper[data-page-num="1"]');
  
  // Click delete button
  await page.click('#btn-delete');
  await page.waitForSelector('#delete-page-modal', { visible: true });
  
  // Confirm delete
  await page.click('#btn-confirm-delete-page');
  
  await new Promise(r => setTimeout(r, 2000));
  
  console.log('Pages after delete:', await page.$$eval('.page-wrapper', els => els.length));
  
  // Click undo button
  const undoBtn = await page.$('#btn-undo');
  if (undoBtn) {
    const disabled = await page.evaluate(el => el.disabled, undoBtn);
    console.log('Undo button disabled?', disabled);
    if (!disabled) {
      await undoBtn.click();
      await new Promise(r => setTimeout(r, 2000));
      console.log('Pages after undo:', await page.$$eval('.page-wrapper', els => els.length));
    }
  } else {
    console.log('Undo button not found');
  }
  
  await browser.close();
})();
